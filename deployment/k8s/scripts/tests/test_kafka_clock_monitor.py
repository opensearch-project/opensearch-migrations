"""Tests for the Kafka clock monitor script and the chart objects that run it."""
import ctypes
import http.server
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import socket
import struct
import subprocess
import sys
import threading
import unittest

K8S_DIRECTORY = Path(__file__).resolve().parents[2]
SOURCE_CHART = K8S_DIRECTORY / "charts/aggregates/migrationAssistantWithArgo"
STAGED_CHART = K8S_DIRECTORY / "build/helm-staging/migrationAssistantWithArgo"
SCRIPT = SOURCE_CHART / "files/kafka-clock-monitor/clock_monitor.py"
TEMPLATE = "templates/resources/kafkaClockMonitor.yaml"
HELM = os.environ.get("HELM", "helm")
EKS_SETTINGS = ("-f", str(STAGED_CHART / "valuesEks.yaml"), "--set-string",
                "stageName=verify,aws.region=us-east-2,aws.account=123456789012,aws.eksClusterName=verify")
REFERENCE_TIME = 1_797_559_200  # 2026-12-18T02:00:00Z

SPEC = importlib.util.spec_from_file_location("clock_monitor", SCRIPT)
monitor = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(monitor)


def fake_adjtimex(result, status=0, maxerror_micros=0):
    def adjtimex(reference):
        reference._obj.status = status
        reference._obj.maxerror = maxerror_micros
        if result == -1:
            ctypes.set_errno(1)
        return result
    return adjtimex


def sntp_reply(transmitted, receive_time, transmit_time, mode=4, leap=0, stratum=3):
    reply = bytearray(48)
    reply[0] = (leap << 6) | (4 << 3) | mode
    reply[1] = stratum
    struct.pack_into("!II", reply, 24, *transmitted)
    struct.pack_into("!II", reply, 32, *monitor.to_ntp(receive_time))
    struct.pack_into("!II", reply, 40, *monitor.to_ntp(transmit_time))
    return bytes(reply)


class KernelClockStateTest(unittest.TestCase):
    def test_timex_matches_the_64_bit_kernel_layout(self):
        self.assertEqual(ctypes.sizeof(monitor.Timex), 208)

    def test_synchronized_clock_reports_its_maximum_error(self):
        state = monitor.read_kernel_clock_state(fake_adjtimex(0, maxerror_micros=24_715))
        self.assertEqual(state, monitor.KernelClockState(unsynchronized=False, max_error_seconds=0.024715))

    def test_time_error_or_unsync_status_marks_the_clock_unsynchronized(self):
        for result, status in ((monitor.TIME_ERROR, 0), (0, monitor.STA_UNSYNC)):
            with self.subTest(result=result, status=status):
                state = monitor.read_kernel_clock_state(fake_adjtimex(result, status, 16_000_000))
                self.assertTrue(state.unsynchronized)
                self.assertEqual(state.max_error_seconds, 16.0)

    def test_failed_read_reports_the_error(self):
        self.assertEqual(monitor.read_kernel_clock_state(fake_adjtimex(-1)).error, os.strerror(1))

    @unittest.skipUnless(sys.platform.startswith("linux"), "adjtimex is Linux-only")
    def test_reads_this_hosts_kernel_without_privileges(self):
        state = monitor.read_kernel_clock_state(monitor.libc_adjtimex())
        self.assertIsNone(state.error)
        self.assertGreaterEqual(state.max_error_seconds, 0)

    def test_kernel_verdicts(self):
        cases = [
            (monitor.KernelClockState(error="Operation not permitted"), "Unknown", "ClockStateUnavailable"),
            (monitor.KernelClockState(unsynchronized=True, max_error_seconds=0.001), "True", "ClockUnsynchronized"),
            (monitor.KernelClockState(max_error_seconds=1.25), "True", "ClockErrorBoundExceeded"),
            (monitor.KernelClockState(max_error_seconds=1.249), "False", "ClockWithinBound"),
        ]
        for state, status, reason in cases:
            with self.subTest(state=state):
                verdict = monitor.evaluate_kernel_state(state, 1.25, 5)
                self.assertEqual((verdict.status, verdict.reason), (status, reason))
        self.assertIn("limit 1.250000s (S/4 of S=5s)", monitor.evaluate_kernel_state(cases[3][0], 1.25, 5).message)


class SntpTest(unittest.TestCase):
    T1 = REFERENCE_TIME + 0.5

    def test_offset_is_this_clock_minus_the_servers(self):
        transmitted = monitor.to_ntp(self.T1)
        # The server is 10 s behind this node; the request and reply each take 1 ms.
        reply = sntp_reply(transmitted, self.T1 - 10 + 0.001, self.T1 - 10 + 0.0012)
        measurement = monitor.parse_sntp_reply(reply, transmitted, self.T1, self.T1 + 0.0022)
        self.assertAlmostEqual(measurement.offset_seconds, 10.0, places=5)
        self.assertAlmostEqual(measurement.uncertainty_seconds, 0.001, places=5)
        self.assertAlmostEqual(measurement.error_bound_seconds, 10.001, places=5)

    def test_rejects_invalid_replies(self):
        transmitted = monitor.to_ntp(self.T1)
        cases = {
            "bytes": sntp_reply(transmitted, self.T1, self.T1)[:40],
            "not a server reply": sntp_reply(transmitted, self.T1, self.T1, mode=3),
            "unsynchronized": sntp_reply(transmitted, self.T1, self.T1, leap=3),
            "stratum 0": sntp_reply(transmitted, self.T1, self.T1, stratum=0),
            "doesn't answer this request": sntp_reply(monitor.to_ntp(self.T1 - 1), self.T1, self.T1),
            "changed during the request": sntp_reply(transmitted, self.T1, self.T1 + 1),
        }
        for expected, reply in cases.items():
            with self.subTest(expected=expected):
                with self.assertRaises(monitor.TimeServerError) as raised:
                    monitor.parse_sntp_reply(reply, transmitted, self.T1, self.T1 + 0.001)
                self.assertIn(expected.split()[-1], str(raised.exception))

    def test_queries_a_real_udp_server_and_keeps_the_shortest_round_trip(self):
        server = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        server.bind(("127.0.0.1", 0))
        delays = iter([0.05, 0.0, 0.02])

        def serve():
            for _ in range(3):
                request, client = server.recvfrom(48)
                transmitted = struct.unpack_from("!II", request, 40)
                sent = monitor.from_ntp(*transmitted)
                # Receive and transmit stamps 2 s behind the client, held for the scripted delay.
                server.sendto(sntp_reply(transmitted, sent - 2, sent - 2 + next(delays)), client)

        thread = threading.Thread(target=serve)
        thread.start()
        try:
            measurement = monitor.query_time_server("127.0.0.1", port=server.getsockname()[1], timeout=2)
        finally:
            thread.join(5)
            server.close()
        self.assertAlmostEqual(measurement.offset_seconds, 2.0, delta=0.01)
        self.assertLess(measurement.uncertainty_seconds, 0.01, "the sample without a held reply wins")

    def test_unreachable_server_raises(self):
        server = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        server.bind(("127.0.0.1", 0))  # Bound but never answers.
        try:
            with self.assertRaises(monitor.TimeServerError):
                monitor.query_time_server("127.0.0.1", port=server.getsockname()[1], samples=2, timeout=0.2)
        finally:
            server.close()


class ClockCheckerTest(unittest.TestCase):
    HEALTHY_KERNEL = monitor.KernelClockState(max_error_seconds=0.003)

    SKEWED = monitor.Measurement(10.0, 0.0001)
    IN_SYNC = monitor.Measurement(0.00005, 0.0001)

    def checker(self, results, skewed_check_limit=monitor.SKEWED_CHECK_LIMIT):
        results = iter(results)

        def measure():
            result = next(results)
            if isinstance(result, Exception):
                raise result
            return result
        return monitor.ClockChecker(1.25, 5, lambda: self.HEALTHY_KERNEL, measure,
                                    skewed_check_limit=skewed_check_limit)

    def statuses(self, checker, checks):
        return [o.verdict.status if o.verdict else None for o in (checker.check() for _ in range(checks))]

    def test_measurement_decides_even_when_the_kernel_reports_synchronized(self):
        checker = self.checker([self.SKEWED, self.SKEWED, self.SKEWED, self.IN_SYNC])
        self.assertIsNone(checker.check().verdict, "one skewed check keeps the last condition")
        self.assertIsNone(checker.check().verdict)
        third = checker.check()
        self.assertEqual((third.verdict.status, third.verdict.reason), ("True", "ClockOffsetExceeded"))
        self.assertIn("offset +10.000000s", third.verdict.message)
        self.assertTrue(third.verdict.message.endswith("; 3 checks in a row"), third.verdict.message)
        fourth = checker.check()
        self.assertEqual((fourth.verdict.status, fourth.verdict.reason), ("False", "ClockWithinBound"),
                         "a clock back within the limit is reported at once")

    def test_true_needs_the_configured_number_of_skewed_checks_in_a_row(self):
        self.assertEqual(self.statuses(self.checker([self.SKEWED] * 3, skewed_check_limit=1), 3),
                         ["True", "True", "True"])
        self.assertEqual(self.statuses(self.checker([self.SKEWED] * 5, skewed_check_limit=5), 5),
                         [None, None, None, None, "True"])

    def test_a_check_in_sync_or_without_a_reply_restarts_the_count(self):
        failure = monitor.TimeServerError("timed out")
        checker = self.checker([self.SKEWED, self.SKEWED, self.IN_SYNC, self.SKEWED, self.SKEWED, failure,
                                self.SKEWED, self.SKEWED, self.SKEWED, self.SKEWED])
        self.assertEqual(self.statuses(checker, 10),
                         [None, None, "False", None, None, None, None, None, "True", "True"])

    def test_uncertainty_counts_toward_the_limit(self):
        checker = self.checker([monitor.Measurement(-1.0, 0.25), monitor.Measurement(-1.0, 0.2499)],
                               skewed_check_limit=1)
        self.assertEqual(checker.check().verdict.status, "True")
        self.assertEqual(checker.check().verdict.status, "False")

    def test_unknown_only_after_consecutive_failures(self):
        failure = monitor.TimeServerError("timed out")
        checker = self.checker([failure, failure, monitor.Measurement(0.0, 0.0001), failure, failure, failure])
        self.assertIsNone(checker.check().verdict, "one failure keeps the last condition")
        self.assertIsNone(checker.check().verdict)
        self.assertEqual(checker.check().verdict.status, "False", "a reply resets the count")
        self.assertIsNone(checker.check().verdict)
        self.assertIsNone(checker.check().verdict)
        third = checker.check()
        self.assertEqual((third.verdict.status, third.verdict.reason), ("Unknown", "TimeServerUnreachable"))
        self.assertEqual(third.time_server_error, "timed out")

    def test_without_a_time_server_the_kernel_decides(self):
        checker = monitor.ClockChecker(1.25, 5, lambda: monitor.KernelClockState(unsynchronized=True))
        self.assertIsNone(checker.check().verdict, "the kernel's verdict needs the same checks in a row")
        self.assertIsNone(checker.check().verdict)
        observation = checker.check()
        self.assertIsNone(observation.measurement)
        self.assertEqual(observation.verdict.reason, "ClockUnsynchronized")

    def test_an_unreadable_kernel_state_is_unknown_at_once(self):
        checker = monitor.ClockChecker(1.25, 5, lambda: monitor.KernelClockState(error="Operation not permitted"))
        self.assertEqual(checker.check().verdict.status, "Unknown")


class RecordingApi:
    def __init__(self, existing=None):
        self.existing = existing
        self.patches = []

    def get_condition(self, node_name):
        return self.existing

    def patch_condition(self, node_name, condition):
        self.patches.append((node_name, condition))


class ConditionReporterTest(unittest.TestCase):
    HEALTHY = monitor.Verdict("False", "ClockWithinBound", "ok")
    UNSYNCHRONIZED = monitor.Verdict("True", "ClockUnsynchronized", "unsynchronized")
    OVER_LIMIT = monitor.Verdict("True", "ClockOffsetExceeded", "over the limit")

    def reporter(self, api, clock):
        return monitor.ConditionReporter(api, "node-a", wall_clock=lambda: clock[0], heartbeat_seconds=300)

    def test_writes_on_change_and_heartbeat_only(self):
        api, clock = RecordingApi(), [REFERENCE_TIME]
        reporter = self.reporter(api, clock)
        self.assertTrue(reporter.report(self.HEALTHY, 0))
        self.assertFalse(reporter.report(self.HEALTHY, 10))
        self.assertFalse(reporter.report(self.HEALTHY, 299))
        clock[0] += 300
        self.assertTrue(reporter.report(self.HEALTHY, 300), "heartbeat refresh")
        node, condition = api.patches[-1]
        self.assertEqual(node, "node-a")
        self.assertEqual(condition["lastHeartbeatTime"], "2026-12-18T02:05:00Z")
        self.assertEqual(condition["lastTransitionTime"], "2026-12-18T02:00:00Z")

    def test_transition_time_follows_status_not_reason(self):
        api, clock = RecordingApi(), [REFERENCE_TIME]
        reporter = self.reporter(api, clock)
        reporter.report(self.HEALTHY, 0)
        clock[0] += 60
        reporter.report(self.UNSYNCHRONIZED, 60)
        self.assertEqual(api.patches[-1][1]["lastTransitionTime"], "2026-12-18T02:01:00Z")
        clock[0] += 60
        self.assertTrue(reporter.report(self.OVER_LIMIT, 120), "a new reason is written at once")
        condition = api.patches[-1][1]
        self.assertEqual((condition["status"], condition["reason"]), ("True", "ClockOffsetExceeded"))
        self.assertEqual(condition["lastTransitionTime"], "2026-12-18T02:01:00Z")

    def test_restart_keeps_the_previous_pods_transition_time(self):
        existing = {"type": "ClockSkew", "status": "False", "reason": "ClockWithinBound",
                    "lastTransitionTime": "2026-12-01T00:00:00Z"}
        api, clock = RecordingApi(existing), [REFERENCE_TIME]
        reporter = self.reporter(api, clock)
        reporter.load()
        self.assertTrue(reporter.report(self.HEALTHY, 0), "the first check always refreshes the heartbeat")
        self.assertEqual(api.patches[-1][1]["lastTransitionTime"], "2026-12-01T00:00:00Z")

    def test_forced_stop_report(self):
        api, clock = RecordingApi(), [REFERENCE_TIME]
        reporter = self.reporter(api, clock)
        reporter.report(self.HEALTHY, 0)
        self.assertTrue(reporter.report(monitor.Verdict("Unknown", "MonitorStopped", "stopped"), 1, force=True))
        self.assertEqual(api.patches[-1][1]["status"], "Unknown")


class KubernetesApiTest(unittest.TestCase):
    def test_patch_is_a_strategic_merge_of_one_condition_on_the_status_subresource(self):
        calls = []
        api = monitor.KubernetesApi.__new__(monitor.KubernetesApi)
        api.request = lambda *args, **kwargs: calls.append((args, kwargs))
        api.patch_condition("ip-10-0-0-1.ec2.internal", {"type": "ClockSkew", "status": "False"})
        (method, path), kwargs = calls[0]
        self.assertEqual((method, path), ("PATCH", "/api/v1/nodes/ip-10-0-0-1.ec2.internal/status"))
        self.assertEqual(kwargs["content_type"], "application/strategic-merge-patch+json")
        self.assertEqual(kwargs["body"], {"status": {"conditions": [{"type": "ClockSkew", "status": "False"}]}})

    def test_node_names_are_path_escaped(self):
        self.assertEqual(monitor.KubernetesApi.node_path("a/b"), "/api/v1/nodes/a%2Fb")


def gauge_values(payload):
    scope = payload["resourceMetrics"][0]["scopeMetrics"][0]
    return {m["name"]: (m["unit"], m["gauge"]["dataPoints"][0]["asDouble"],
                        m["gauge"]["dataPoints"][0]["attributes"]) for m in scope["metrics"]}


class MetricsTest(unittest.TestCase):
    def test_gauges_for_a_measured_check(self):
        observation = monitor.Observation(kernel=monitor.KernelClockState(max_error_seconds=0.003),
                                          measurement=monitor.Measurement(-0.00005, 0.0001))
        payload = monitor.otlp_gauges("node-a", observation, 1_000, "False")
        self.assertEqual(payload["resourceMetrics"][0]["scopeMetrics"][0]["scope"]["name"], "kafkaClockMonitor")
        values = gauge_values(payload)
        node = [{"key": "node", "value": {"stringValue": "node-a"}}]
        self.assertEqual(values, {
            "kafkaNodeClockOffset": ("s", -0.00005, node),
            "kafkaNodeClockOffsetUncertainty": ("s", 0.0001, node),
            "kafkaNodeClockKernelMaxError": ("s", 0.003, node),
            "kafkaNodeClockKernelUnsynchronized": ("", 0.0, node),
            "kafkaNodeClockSkew": ("", 0.0, node),
            "kafkaNodeClockCheckUnknown": ("", 0.0, node),
        })

    def test_gauges_omit_values_that_were_not_observed(self):
        observation = monitor.Observation(kernel=monitor.KernelClockState(error="denied"))
        self.assertEqual(gauge_values(monitor.otlp_gauges("node-a", observation, 1_000, None)), {})
        values = gauge_values(monitor.otlp_gauges("node-a", observation, 1_000, "Unknown"))
        self.assertEqual({name: value[1] for name, value in values.items()},
                         {"kafkaNodeClockSkew": 0.0, "kafkaNodeClockCheckUnknown": 1.0})

    def test_exporter_posts_otlp_json(self):
        received = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                received.append((self.path, self.headers["Content-Type"],
                                 json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
                self.send_response(200)
                self.end_headers()

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.handle_request)
        thread.start()
        try:
            exporter = monitor.MetricsExporter(f"http://127.0.0.1:{server.server_port}/v1/metrics")
            exporter.export({"resourceMetrics": []})
        finally:
            thread.join(5)
            server.server_close()
        self.assertEqual(received, [("/v1/metrics", "application/json", {"resourceMetrics": []})])

    def test_exporter_rejects_a_non_http_endpoint(self):
        with self.assertRaises(SystemExit):
            monitor.MetricsExporter("otel-collector:4318")


def render(*extra, namespace="ma", check=True):
    result = subprocess.run(
        [HELM, "template", "verify", str(STAGED_CHART), "--namespace", namespace, "--kube-version", "1.35.0", *extra],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    if check and result.returncode:
        raise AssertionError(result.stdout)
    return result


def monitor_objects(*extra, namespace="ma"):
    """Return the rendered clock monitor objects keyed by kind, or {} when they aren't rendered."""
    result = render(*extra, "--show-only", TEMPLATE, namespace=namespace, check=False)
    if result.returncode:
        if "could not find template" in result.stdout:
            return {}
        raise AssertionError(result.stdout)
    documents = [d for d in result.stdout.split("\n---\n") if "kind:" in d]
    return {re.search(r"^kind: (\S+)$", d, re.MULTILINE).group(1): d for d in documents}


def env_value(daemonset, name):
    match = re.search(r"- name: " + name + r"\n\s+value: (\"[^\"]*\")", daemonset)
    return json.loads(match.group(1)) if match else None


@unittest.skipUnless(shutil.which(HELM), "requires Helm")
class ChartTest(unittest.TestCase):
    def test_default_render_runs_unprivileged_on_every_node(self):
        objects = monitor_objects()
        self.assertEqual(set(objects), {"ServiceAccount", "ConfigMap", "ClusterRole", "ClusterRoleBinding",
                                        "ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding",
                                        "DaemonSet"})
        daemonset = objects["DaemonSet"]
        self.assertNotIn("affinity:", daemonset, "without custom NodePools, brokers can run on any node")
        self.assertNotIn("tolerations:", daemonset)
        for setting in ("runAsNonRoot: true", "readOnlyRootFilesystem: true", "allowPrivilegeEscalation: false",
                        'drop: ["ALL"]', "type: RuntimeDefault"):
            self.assertIn(setting, daemonset)
        for forbidden in ("privileged", "hostPID", "hostNetwork", "hostPath", "add:"):
            self.assertNotIn(forbidden, daemonset)
        self.assertEqual(env_value(daemonset, "MAXIMUM_BACKWARD_SKEW_SECONDS"), "5")
        self.assertEqual(env_value(daemonset, "TIME_SERVER"), "")
        self.assertEqual(env_value(daemonset, "CHECK_INTERVAL_SECONDS"), "10")
        self.assertEqual(env_value(daemonset, "CONSECUTIVE_SKEWED_CHECKS"), "3")
        self.assertEqual(env_value(daemonset, "METRICS_ENDPOINT"), "http://otel-collector-local:4318/v1/metrics")

    def test_node_local_collector_service_accepts_otlp_http(self):
        rendered = render("--show-only", "templates/resources/otel/simpleCollectorAsIndependentDaemonset.yaml").stdout
        service = next(d for d in rendered.split("\n---\n") if "name: otel-collector-local" in d)
        self.assertIn("internalTrafficPolicy: Local", service)
        self.assertIn("- name: otlp-http\n      port: 4318\n      targetPort: otlp-http", service)
        self.assertIn("- name: otlp-grpc\n      port: 4317\n      targetPort: otlp-grpc", service)

    def test_configmap_carries_both_scripts_unchanged(self):
        configmap = monitor_objects()["ConfigMap"]
        for script in (SCRIPT, SCRIPT.with_name("clock_remediator.py")):
            with self.subTest(script=script.name):
                block = re.search(r"^  " + re.escape(script.name) + r": \|\n((?:    .*\n|\n)*)", configmap + "\n",
                                  re.MULTILINE).group(1)
                lines = [line[4:] for line in block.splitlines()]
                self.assertEqual("\n".join(lines).strip(), script.read_text().strip())

    def test_rbac_grants_only_get_nodes_and_patch_node_status(self):
        role = monitor_objects()["ClusterRole"]
        rules = re.findall(r'resources: \[([^\]]*)\]\n\s+verbs: \[([^\]]*)\]', role)
        self.assertEqual(rules, [('"nodes"', '"get"'), ('"nodes/status"', '"patch"')])
        self.assertIn("name: ma-kafka-clock-monitor", role)

    def test_admission_policy_limits_the_service_account_to_its_own_nodes_clock_skew_condition(self):
        objects = monitor_objects(namespace="migrations")
        policy = objects["ValidatingAdmissionPolicy"]
        self.assertIn('request.userInfo.username == "system:serviceaccount:migrations:kafka-clock-monitor"', policy)
        self.assertIn("request.userInfo.extra['authentication.kubernetes.io/node-name'] == [object.metadata.name]",
                      policy)
        self.assertIn("object.status.conditions.filter(c, c.type != 'ClockSkew') ==", policy)
        self.assertIn("failurePolicy: Fail", policy)
        self.assertIn('resources: ["nodes/status"]', policy)
        binding = objects["ValidatingAdmissionPolicyBinding"]
        self.assertIn("policyName: migrations-kafka-clock-monitor", binding)
        self.assertIn('validationActions: ["Deny"]', binding)

    def test_eks_measures_against_amazon_time_sync_on_the_kafka_node_pool(self):
        for mode, pool in (("isolated", "kafka-work-pool"), ("shared", "general-work-pool")):
            with self.subTest(mode=mode):
                daemonset = monitor_objects(*EKS_SETTINGS, "--set", f"workloadsNodePool.mode={mode}")["DaemonSet"]
                self.assertEqual(env_value(daemonset, "TIME_SERVER"), "169.254.169.123")
                self.assertEqual(env_value(daemonset, "MAXIMUM_BACKWARD_SKEW_SECONDS"), "5")
                self.assertIn(f'key: migrations.opensearch.org/workload-pool\n                    operator: In\n'
                              f'                    values: ["{pool}"]', daemonset)
                self.assertIn(f'value: "{pool}"\n          effect: NoSchedule', daemonset)
                provider = render(*EKS_SETTINGS, "--set", f"workloadsNodePool.mode={mode}",
                                  "--show-only", "templates/resources/providerConfig.yaml").stdout
                self.assertIn(f'kafkaNodePoolName: "{pool}"', provider)

    def test_metrics_endpoint_follows_metrics_enabled(self):
        daemonset = monitor_objects("--set", "metrics.enabled=false")["DaemonSet"]
        self.assertIsNone(env_value(daemonset, "METRICS_ENDPOINT"))

    def test_can_be_disabled(self):
        self.assertEqual(monitor_objects("--set", "kafkaObservability.clockMonitor.enabled=false"), {})

    def test_settings_are_passed_through_and_validated(self):
        daemonset = monitor_objects("--set", "kafkaObservability.clockMonitor.maximumBackwardSkewSeconds=0.0005",
                                    "--set", "kafkaObservability.clockMonitor.checkIntervalSeconds=2",
                                    "--set", "kafkaObservability.clockMonitor.consecutiveSkewedChecks=5",
                                    "--set", "kafkaObservability.clockMonitor.timeServer=time.example.com")["DaemonSet"]
        self.assertEqual(env_value(daemonset, "MAXIMUM_BACKWARD_SKEW_SECONDS"), "0.0005")
        self.assertEqual(env_value(daemonset, "CHECK_INTERVAL_SECONDS"), "2")
        self.assertEqual(env_value(daemonset, "CONSECUTIVE_SKEWED_CHECKS"), "5")
        self.assertEqual(env_value(daemonset, "TIME_SERVER"), "time.example.com")
        invalid = [("maximumBackwardSkewSeconds", "0", "must be positive"),
                   ("maximumBackwardSkewSeconds", "-1", "must be positive"),
                   ("checkIntervalSeconds", "0", "must be positive"),
                   ("consecutiveSkewedChecks", "0", "must be a whole number of at least 1"),
                   ("consecutiveSkewedChecks", "1.5", "must be a whole number of at least 1"),
                   ("timeServer", "time.example.com;rm", "must be a host name or IP address")]
        for setting, value, message in invalid:
            with self.subTest(setting=setting, value=value):
                result = render("--set-string" if setting == "timeServer" else "--set",
                                f"kafkaObservability.clockMonitor.{setting}={value}", check=False)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(f"kafkaObservability.clockMonitor.{setting} {message}", result.stdout)


if __name__ == "__main__":
    unittest.main()
