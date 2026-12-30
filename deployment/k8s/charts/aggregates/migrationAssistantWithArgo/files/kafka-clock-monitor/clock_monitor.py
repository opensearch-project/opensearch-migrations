#!/usr/bin/env python3
"""Report a Kafka broker node's clock health as the node's ClockSkew condition and as metrics.

One DaemonSet pod runs on every node that can host a Kafka broker
(docs/captureAndReplay/managedFleetCaptureRecovery.md section 2.1). Broker-time expiration is safe
only while broker clocks stay within S of each other, where S is the replayer's
maximumBackwardSkewSeconds. Two brokers can be wrong in opposite directions, so a node is flagged
once its clock is S/4 or more from true time, which leaves time to replace it.

Each check reads two things, neither of which needs privileges:

- When a time server is configured (on EKS, the Amazon Time Sync Service), the monitor asks it for
  the time with a short SNTP exchange and measures this node's offset directly. The measured offset
  decides the condition: the kernel reports the time daemon's belief, which can stay "synchronized"
  for minutes after the clock jumps.
- The kernel's clock-synchronization state, from a read-only adjtimex(2) call. Without a time
  server, this decides the condition: an unsynchronized clock, or a maximum error of S/4 or more.

The ClockSkew condition is True once several checks in a row (CONSECUTIVE_SKEWED_CHECKS, 3 by
default) find the clock S/4 or more off, so one bad measurement can't get a node replaced. It is
False as soon as a check finds the clock within S/4, and Unknown when the clock couldn't be checked
(the time server stopped answering, or the kernel state couldn't be read) or the monitor stopped.
kube-state-metrics exports it as kube_node_status_condition{condition="ClockSkew"}. The monitor also sends gauges to the
OpenTelemetry collector over OTLP/HTTP, which forwards them to Prometheus and, on EKS, CloudWatch.

The script uses only the Python standard library.
"""
import ctypes
import ctypes.util
import datetime
import http.client
import json
import os
import signal
import socket
import ssl
import struct
import sys
import threading
import time
import urllib.parse
from dataclasses import dataclass
from typing import Optional

CONDITION_TYPE = "ClockSkew"
# adjtimex(2) return value and status bit for an unsynchronized clock (linux/timex.h).
TIME_ERROR = 5
STA_UNSYNC = 0x0040
# While nothing changes, refresh lastHeartbeatTime this often, as node-problem-detector does.
HEARTBEAT_SECONDS = 300
API_TIMEOUT_SECONDS = 10
SERVICE_ACCOUNT_DIR = "/var/run/secrets/kubernetes.io/serviceaccount"
# Consecutive checks without an answer from the time server before the condition becomes Unknown.
TIME_SERVER_FAILURE_LIMIT = 3
# Consecutive checks that must find the clock S/4 or more off before the condition becomes True.
SKEWED_CHECK_LIMIT = 3
NTP_PORT = 123
NTP_EPOCH_OFFSET = 2_208_988_800  # Seconds from 1900-01-01 (NTP) to 1970-01-01 (Unix).
NTP_SAMPLES = 3
NTP_TIMEOUT_SECONDS = 1.0
METRICS_SCOPE = "kafkaClockMonitor"


class Timeval(ctypes.Structure):
    _fields_ = [("tv_sec", ctypes.c_long), ("tv_usec", ctypes.c_long)]


class Timex(ctypes.Structure):
    """struct timex from linux/timex.h, laid out as on 64-bit Linux (208 bytes)."""
    _fields_ = [
        ("modes", ctypes.c_uint), ("offset", ctypes.c_long), ("freq", ctypes.c_long),
        ("maxerror", ctypes.c_long), ("esterror", ctypes.c_long), ("status", ctypes.c_int),
        ("constant", ctypes.c_long), ("precision", ctypes.c_long), ("tolerance", ctypes.c_long),
        ("time", Timeval), ("tick", ctypes.c_long), ("ppsfreq", ctypes.c_long),
        ("jitter", ctypes.c_long), ("shift", ctypes.c_int), ("stabil", ctypes.c_long),
        ("jitcnt", ctypes.c_long), ("calcnt", ctypes.c_long), ("errcnt", ctypes.c_long),
        ("stbcnt", ctypes.c_long), ("tai", ctypes.c_int), ("reserved", ctypes.c_int * 11),
    ]


@dataclass(frozen=True)
class KernelClockState:
    unsynchronized: bool = False
    max_error_seconds: float = 0.0
    error: Optional[str] = None


@dataclass(frozen=True)
class Measurement:
    """This node's clock minus the time server's clock, and half the network round trip."""
    offset_seconds: float
    uncertainty_seconds: float

    @property
    def error_bound_seconds(self):
        return abs(self.offset_seconds) + self.uncertainty_seconds


@dataclass(frozen=True)
class Verdict:
    status: str
    reason: str
    message: str


class TimeServerError(Exception):
    pass


def libc_adjtimex():
    libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
    libc.adjtimex.argtypes = [ctypes.POINTER(Timex)]
    libc.adjtimex.restype = ctypes.c_int
    return libc.adjtimex


def read_kernel_clock_state(adjtimex) -> KernelClockState:
    timex = Timex()  # modes = 0 reads the state without changing anything.
    result = adjtimex(ctypes.byref(timex))
    if result == -1:
        return KernelClockState(error=os.strerror(ctypes.get_errno()))
    return KernelClockState(
        unsynchronized=result == TIME_ERROR or bool(timex.status & STA_UNSYNC),
        max_error_seconds=timex.maxerror / 1_000_000,
    )


def to_ntp(unix_seconds):
    seconds = int(unix_seconds) + NTP_EPOCH_OFFSET
    return seconds, int((unix_seconds % 1) * 2**32)


def from_ntp(seconds, fraction):
    return seconds - NTP_EPOCH_OFFSET + fraction / 2**32


def parse_sntp_reply(reply, transmitted, t1, t4) -> Measurement:
    """Validate one server reply (RFC 4330) and return this clock's offset from the server."""
    if len(reply) < 48:
        raise TimeServerError(f"reply has {len(reply)} bytes")
    leap, mode, stratum = reply[0] >> 6, reply[0] & 0x7, reply[1]
    if mode != 4:
        raise TimeServerError(f"reply mode {mode} is not a server reply")
    if leap == 3 or not 1 <= stratum <= 15:
        raise TimeServerError(f"the server is unsynchronized (leap {leap}, stratum {stratum})")
    if struct.unpack_from("!II", reply, 24) != transmitted:
        raise TimeServerError("the reply doesn't answer this request")
    t2 = from_ntp(*struct.unpack_from("!II", reply, 32))
    t3 = from_ntp(*struct.unpack_from("!II", reply, 40))
    round_trip = (t4 - t1) - (t3 - t2)
    if round_trip < 0:
        raise TimeServerError("the local clock changed during the request")
    return Measurement(offset_seconds=((t1 - t2) + (t4 - t3)) / 2, uncertainty_seconds=round_trip / 2)


def query_time_server(server, port=NTP_PORT, samples=NTP_SAMPLES, timeout=NTP_TIMEOUT_SECONDS,
                      wall_clock=time.time, open_socket=socket.socket) -> Measurement:
    """Ask the server for the time a few times and keep the sample with the shortest round trip."""
    family, socktype, proto, _, address = socket.getaddrinfo(server, port, type=socket.SOCK_DGRAM)[0]
    best, last_error = None, None
    for _ in range(samples):
        sock = open_socket(family, socktype, proto)
        try:
            sock.settimeout(timeout)
            request = bytearray(48)
            request[0] = 0x23  # Leap 0, version 4, mode 3 (client).
            t1 = wall_clock()
            transmitted = to_ntp(t1)
            struct.pack_into("!II", request, 40, *transmitted)
            sock.sendto(bytes(request), address)
            reply, _ = sock.recvfrom(512)
            t4 = wall_clock()
            measurement = parse_sntp_reply(reply, transmitted, t1, t4)
            if best is None or measurement.uncertainty_seconds < best.uncertainty_seconds:
                best = measurement
        except (OSError, TimeServerError) as error:
            last_error = error
        finally:
            sock.close()
    if best is None:
        raise TimeServerError(f"no valid reply from {server}: {last_error}")
    return best


def evaluate_measurement(measurement: Measurement, limit_seconds, skew_bound_seconds) -> Verdict:
    detail = (f"offset {measurement.offset_seconds:+.6f}s from the time server, uncertainty "
              f"{measurement.uncertainty_seconds:.6f}s, limit {limit_seconds:.6f}s (S/4 of S={skew_bound_seconds:g}s)")
    if measurement.error_bound_seconds >= limit_seconds:
        return Verdict("True", "ClockOffsetExceeded", f"The clock is too far from the time server ({detail})")
    return Verdict("False", "ClockWithinBound", f"The clock is within the limit ({detail})")


def evaluate_kernel_state(state: KernelClockState, limit_seconds, skew_bound_seconds) -> Verdict:
    if state.error is not None:
        return Verdict("Unknown", "ClockStateUnavailable", f"Couldn't read the kernel clock state: {state.error}")
    detail = (f"maximum clock error {state.max_error_seconds:.6f}s, limit {limit_seconds:.6f}s "
              f"(S/4 of S={skew_bound_seconds:g}s)")
    if state.unsynchronized:
        return Verdict("True", "ClockUnsynchronized", f"The kernel reports the clock unsynchronized ({detail})")
    if state.max_error_seconds >= limit_seconds:
        return Verdict("True", "ClockErrorBoundExceeded", f"The clock's maximum error reached the limit ({detail})")
    return Verdict("False", "ClockWithinBound", f"The clock is synchronized within the limit ({detail})")


@dataclass
class Observation:
    kernel: KernelClockState
    measurement: Optional[Measurement] = None
    time_server_error: Optional[str] = None
    verdict: Optional[Verdict] = None


class ClockChecker:
    """Decides the condition from one check, counting consecutive skewed checks and time-server failures.

    A verdict of None keeps the last condition: while too few checks in a row found the clock skewed,
    or the time server hasn't failed often enough to report Unknown.
    """

    def __init__(self, limit_seconds, skew_bound_seconds, read_kernel, measure=None,
                 failure_limit=TIME_SERVER_FAILURE_LIMIT, skewed_check_limit=SKEWED_CHECK_LIMIT):
        self.limit_seconds = limit_seconds
        self.skew_bound_seconds = skew_bound_seconds
        self.read_kernel = read_kernel
        self.measure = measure
        self.failure_limit = failure_limit
        self.skewed_check_limit = skewed_check_limit
        self.consecutive_failures = 0
        self.consecutive_skewed = 0

    def confirm(self, verdict: Optional[Verdict]) -> Optional[Verdict]:
        """Hold back True until enough checks in a row found the clock skewed; anything else resets the count."""
        if verdict is None or verdict.status != "True":
            self.consecutive_skewed = 0
            return verdict
        self.consecutive_skewed += 1
        if self.consecutive_skewed < self.skewed_check_limit:
            return None
        return Verdict(verdict.status, verdict.reason, f"{verdict.message}; {self.consecutive_skewed} checks in a row")

    def check(self) -> Observation:
        observation = Observation(kernel=self.read_kernel())
        if self.measure is None:
            observation.verdict = self.confirm(evaluate_kernel_state(observation.kernel, self.limit_seconds,
                                                                     self.skew_bound_seconds))
            return observation
        try:
            observation.measurement = self.measure()
        except (OSError, TimeServerError) as error:
            self.consecutive_failures += 1
            observation.time_server_error = str(error)
            if self.consecutive_failures >= self.failure_limit:
                observation.verdict = Verdict(
                    "Unknown", "TimeServerUnreachable",
                    f"The time server didn't answer {self.consecutive_failures} checks in a row: {error}")
            # A check without a measurement doesn't count toward True, and breaks a run of skewed checks.
            observation.verdict = self.confirm(observation.verdict)
            return observation
        self.consecutive_failures = 0
        observation.verdict = self.confirm(evaluate_measurement(observation.measurement, self.limit_seconds,
                                                                self.skew_bound_seconds))
        return observation


def rfc3339(epoch_seconds: float) -> str:
    return datetime.datetime.fromtimestamp(int(epoch_seconds), datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class ApiError(Exception):
    def __init__(self, status, body):
        super().__init__(f"HTTP {status}: {body}")
        self.status = status


class KubernetesApi:
    """The two node requests the monitor makes, authenticated with the pod's service-account token."""

    def __init__(self, host, port, service_account_dir=SERVICE_ACCOUNT_DIR):
        self.host = host
        self.port = int(port)
        self.token_path = os.path.join(service_account_dir, "token")
        self.context = ssl.create_default_context(cafile=os.path.join(service_account_dir, "ca.crt"))
        # The API server's Date header from the last response: a clock that doesn't depend on this node's.
        self.last_response_date = None

    @classmethod
    def in_cluster(cls):
        return cls(os.environ["KUBERNETES_SERVICE_HOST"], os.environ["KUBERNETES_SERVICE_PORT"])

    def request(self, method, path, body=None, content_type=None):
        # The kubelet rotates the projected token, so read it for every request.
        with open(self.token_path) as token_file:
            headers = {"Authorization": "Bearer " + token_file.read().strip(), "Accept": "application/json"}
        payload = None
        if body is not None:
            payload = json.dumps(body).encode()
            headers["Content-Type"] = content_type
        connection = http.client.HTTPSConnection(self.host, self.port, context=self.context,
                                                 timeout=API_TIMEOUT_SECONDS)
        try:
            connection.request(method, path, body=payload, headers=headers)
            response = connection.getresponse()
            data = response.read()
        finally:
            connection.close()
        self.last_response_date = response.getheader("Date")
        if response.status >= 300:
            raise ApiError(response.status, data.decode(errors="replace")[:500])
        return json.loads(data) if data else None

    @staticmethod
    def node_path(node_name):
        return "/api/v1/nodes/" + urllib.parse.quote(node_name, safe="")

    def get_condition(self, node_name):
        node = self.request("GET", self.node_path(node_name))
        conditions = node.get("status", {}).get("conditions") or []
        return next((c for c in conditions if c.get("type") == CONDITION_TYPE), None)

    def patch_condition(self, node_name, condition):
        # Strategic merge patch: conditions merge on "type", so no other condition is touched.
        self.request("PATCH", self.node_path(node_name) + "/status",
                     body={"status": {"conditions": [condition]}},
                     content_type="application/strategic-merge-patch+json")


class ConditionReporter:
    """Writes the ClockSkew condition when its status or reason changes, and as a periodic heartbeat."""

    def __init__(self, api, node_name, wall_clock=time.time, heartbeat_seconds=HEARTBEAT_SECONDS):
        self.api = api
        self.node_name = node_name
        self.wall_clock = wall_clock
        self.heartbeat_seconds = heartbeat_seconds
        self.written = None
        self.last_transition_time = None
        self.last_write_monotonic = None

    def load(self):
        """Adopt the condition a previous monitor pod wrote, so a restart keeps its transition time."""
        existing = self.api.get_condition(self.node_name)
        if existing:
            self.written = (existing.get("status"), existing.get("reason"))
            self.last_transition_time = existing.get("lastTransitionTime")

    def report(self, verdict: Verdict, monotonic_now: float, force=False) -> bool:
        changed = self.written != (verdict.status, verdict.reason)
        heartbeat_due = (self.last_write_monotonic is None
                         or monotonic_now - self.last_write_monotonic >= self.heartbeat_seconds)
        if not (changed or heartbeat_due or force):
            return False
        now = rfc3339(self.wall_clock())
        if self.written is None or self.written[0] != verdict.status or self.last_transition_time is None:
            self.last_transition_time = now
        self.api.patch_condition(self.node_name, {
            "type": CONDITION_TYPE,
            "status": verdict.status,
            "reason": verdict.reason,
            "message": verdict.message,
            "lastHeartbeatTime": now,
            "lastTransitionTime": self.last_transition_time,
        })
        self.written = (verdict.status, verdict.reason)
        self.last_write_monotonic = monotonic_now
        return True


def otlp_gauges(node_name, observation: Observation, time_unix_nano, current_status):
    """Build an OTLP/JSON metrics request with one gauge point per value known after this check."""
    values = []
    if observation.measurement is not None:
        values.append(("kafkaNodeClockOffset", "s", observation.measurement.offset_seconds,
                       "This node's clock minus the time server's clock"))
        values.append(("kafkaNodeClockOffsetUncertainty", "s", observation.measurement.uncertainty_seconds,
                       "Half the round trip of the time-server measurement"))
    if observation.kernel.error is None:
        values.append(("kafkaNodeClockKernelMaxError", "s", observation.kernel.max_error_seconds,
                       "The kernel's maximum clock error, kept by the node's time daemon"))
        values.append(("kafkaNodeClockKernelUnsynchronized", "", int(observation.kernel.unsynchronized),
                       "1 while the kernel reports the clock unsynchronized"))
    if current_status is not None:
        values.append(("kafkaNodeClockSkew", "", int(current_status == "True"),
                       "1 while the node's ClockSkew condition is True"))
        values.append(("kafkaNodeClockCheckUnknown", "", int(current_status == "Unknown"),
                       "1 while the node's clock can't be checked"))
    attributes = [{"key": "node", "value": {"stringValue": node_name}}]
    metrics = [{"name": name, "unit": unit, "description": description,
                "gauge": {"dataPoints": [{"timeUnixNano": str(time_unix_nano), "asDouble": float(value),
                                          "attributes": attributes}]}}
               for name, unit, value, description in values]
    return {"resourceMetrics": [{
        "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "kafka-clock-monitor"}}]},
        "scopeMetrics": [{"scope": {"name": METRICS_SCOPE}, "metrics": metrics}],
    }]}


class MetricsExporter:
    """Posts OTLP/JSON metrics to the collector's OTLP/HTTP receiver."""

    def __init__(self, endpoint, timeout=API_TIMEOUT_SECONDS):
        parsed = urllib.parse.urlsplit(endpoint)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise SystemExit(f"METRICS_ENDPOINT must be an http(s) URL, got {endpoint!r}")
        self.parsed = parsed
        self.timeout = timeout

    def export(self, payload):
        connection_type = http.client.HTTPSConnection if self.parsed.scheme == "https" else http.client.HTTPConnection
        connection = connection_type(self.parsed.hostname, self.parsed.port, timeout=self.timeout)
        try:
            connection.request("POST", self.parsed.path or "/v1/metrics", body=json.dumps(payload).encode(),
                               headers={"Content-Type": "application/json"})
            response = connection.getresponse()
            body = response.read()
        finally:
            connection.close()
        if response.status >= 300:
            raise ApiError(response.status, body.decode(errors="replace")[:500])


def positive_float(name):
    value = float(os.environ[name])
    if not value > 0:
        raise SystemExit(f"{name} must be positive, got {value}")
    return value


def positive_int(name):
    value = int(os.environ[name])
    if value < 1:
        raise SystemExit(f"{name} must be at least 1, got {value}")
    return value


def log(event, **fields):
    print(" ".join([f"event={event}"] + [f"{key}={value}" for key, value in fields.items()]), flush=True)


def main():
    node_name = os.environ["NODE_NAME"]
    skew_bound = positive_float("MAXIMUM_BACKWARD_SKEW_SECONDS")
    limit = skew_bound / 4
    interval = positive_float("CHECK_INTERVAL_SECONDS")
    skewed_check_limit = positive_int("CONSECUTIVE_SKEWED_CHECKS")
    time_server = os.environ.get("TIME_SERVER", "").strip()
    metrics_endpoint = os.environ.get("METRICS_ENDPOINT", "").strip()
    adjtimex = libc_adjtimex()
    checker = ClockChecker(limit, skew_bound, lambda: read_kernel_clock_state(adjtimex),
                           (lambda: query_time_server(time_server)) if time_server else None,
                           skewed_check_limit=skewed_check_limit)
    exporter = MetricsExporter(metrics_endpoint) if metrics_endpoint else None
    reporter = ConditionReporter(KubernetesApi.in_cluster(), node_name)
    stopping = threading.Event()
    for signum in (signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, lambda *_: stopping.set())
    log("clock_monitor_started", node=node_name, maximumBackwardSkewSeconds=skew_bound, limitSeconds=limit,
        timeServer=time_server or "none", checkIntervalSeconds=interval, consecutiveSkewedChecks=skewed_check_limit,
        metrics=metrics_endpoint or "none")

    loaded = False
    time_server_failing = False
    while not stopping.is_set():
        observation = checker.check()
        if observation.time_server_error and not time_server_failing:
            log("clock_monitor_time_server_failed", node=node_name, error=json.dumps(observation.time_server_error))
        elif observation.measurement and time_server_failing:
            log("clock_monitor_time_server_recovered", node=node_name)
        time_server_failing = observation.time_server_error is not None
        try:
            if not loaded:
                reporter.load()
                loaded = True
            verdict = observation.verdict
            if verdict is not None and reporter.report(verdict, time.monotonic()):
                fields = {"status": verdict.status, "reason": verdict.reason}
                if observation.measurement:
                    fields["offsetSeconds"] = f"{observation.measurement.offset_seconds:+.6f}"
                    fields["uncertaintySeconds"] = f"{observation.measurement.uncertainty_seconds:.6f}"
                fields.update(kernelUnsynchronized=observation.kernel.unsynchronized,
                              kernelMaxErrorSeconds=f"{observation.kernel.max_error_seconds:.6f}",
                              limitSeconds=limit)
                log("clock_monitor_condition", node=node_name, **fields)
        except (ApiError, OSError) as failure:
            log("clock_monitor_api_failed", node=node_name, error=json.dumps(str(failure)))
        if exporter is not None:
            current_status = reporter.written[0] if reporter.written else None
            try:
                exporter.export(otlp_gauges(node_name, observation, time.time_ns(), current_status))
            except (ApiError, OSError) as failure:
                log("clock_monitor_metrics_failed", node=node_name, error=json.dumps(str(failure)))
        stopping.wait(interval)

    try:
        reporter.report(Verdict("Unknown", "MonitorStopped", "The clock monitor stopped, so the clock isn't checked"),
                        time.monotonic(), force=True)
    except (ApiError, OSError) as failure:
        log("clock_monitor_api_failed", node=node_name, error=json.dumps(str(failure)))
    log("clock_monitor_stopped", node=node_name)
    return 0


if __name__ == "__main__":
    sys.exit(main())
