#!/usr/bin/env python3
"""Replace Kafka broker nodes that the Kafka clock monitor flagged with ClockSkew=True.

docs/captureAndReplay/managedFleetCaptureRecovery.md section 2.1 requires a node whose clock is
unhealthy to be replaced. Restarting the broker isn't enough, because it could start again on the
same node with the same clock. This remediator runs as a single pod on clusters where Karpenter
provisions the Kafka nodes. Each check it lists the nodes of the Kafka NodePool and their
NodeClaims, and when a node's ClockSkew condition is True it deletes that node's NodeClaim. Karpenter
then launches a replacement, taints and drains the node (eviction respects the Kafka
PodDisruptionBudget), and terminates the instance.

Without Karpenter nothing would bring back a removed node, so the chart doesn't install the
remediator there and ClockSkew only raises an alert.

Replacing a node is disruptive, so it holds back when replacing would not help or could cascade:

- Only True counts. Unknown means the clock couldn't be checked, not that it is wrong.
- Only a node whose clock monitor pod is running and ready. Without it nothing keeps checking the
  node's clock, so its condition could be out of date.
- In the shared workload pool (workloadsNodePool.mode=shared), only a node that runs a Kafka broker.
  That pool also runs RFS workers, capture proxies and replayers, and replacing their nodes would
  only disrupt them.
- One node at a time: nothing happens while any NodeClaim of the pool is being deleted.
- When more than half of the monitored nodes (and more than one) are flagged at once, the time
  source or the configured S is the likelier cause, and replacing nodes would not fix it.
- At most a budget of replacements per window (3 per 24 hours by default). When replacing nodes
  hasn't fixed the clocks, the cause is the settings or the time source, so further replacements
  would only restart brokers. The replacements are recorded in a ConfigMap before each NodeClaim is
  deleted, so a restarted remediator keeps its budget; if the record can't be read or written,
  nothing is deleted.
- After a replacement, or after any node of the pool was created, it waits the cooldown before the
  next replacement, which gives a replaced broker time to catch up.

Times are compared against the API server's clock (its Date header), not this pod's.
"""
import datetime
import email.utils
import json
import os
import signal
import sys
import threading
import time
import urllib.parse
from dataclasses import dataclass
from typing import Optional, Tuple

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from clock_monitor import (CONDITION_TYPE, ApiError, KubernetesApi, log, positive_float, positive_int,  # noqa: E402
                           rfc3339)

NODECLAIMS_PATH = "/apis/karpenter.sh/v1/nodeclaims"
NODEPOOL_LABEL = "karpenter.sh/nodepool"
WORKLOAD_POOL_LABEL = "migrations.opensearch.org/workload-pool"
# The pods of Strimzi Kafka node pools with the broker role (in the remediator's namespace).
BROKER_POD_SELECTOR = "strimzi.io/kind=Kafka,strimzi.io/broker-role=true"


@dataclass(frozen=True)
class NodeState:
    name: str
    clock_skew: Optional[str]  # The condition's status, or None while the monitor hasn't reported.
    reason: str
    since: str  # The condition's lastTransitionTime.
    nodeclaim: Optional[str]  # The owning Karpenter NodeClaim, or None when Karpenter doesn't manage the node.


@dataclass(frozen=True)
class NodeClaimState:
    name: str
    uid: str
    node_name: str
    created: float
    deleting: bool


@dataclass(frozen=True)
class Policy:
    cooldown_seconds: float
    budget: int
    window_seconds: float


@dataclass(frozen=True)
class Decision:
    action: str  # "replace", "hold" or "none".
    reason: str
    detail: str = ""
    node: Optional[str] = None
    nodeclaim: Optional[NodeClaimState] = None
    alert_only: Tuple[str, ...] = ()


def parse_timestamp(value) -> float:
    return datetime.datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc).timestamp()


def node_state(node) -> NodeState:
    metadata = node["metadata"]
    conditions = node.get("status", {}).get("conditions") or []
    condition = next((c for c in conditions if c.get("type") == CONDITION_TYPE), {})
    owner = next((o for o in metadata.get("ownerReferences") or []
                  if o.get("kind") == "NodeClaim" and o.get("apiVersion", "").startswith("karpenter.sh/")), None)
    return NodeState(name=metadata["name"], clock_skew=condition.get("status"), reason=condition.get("reason", ""),
                     since=condition.get("lastTransitionTime", ""), nodeclaim=owner["name"] if owner else None)


def nodeclaim_state(nodeclaim) -> NodeClaimState:
    metadata = nodeclaim["metadata"]
    return NodeClaimState(name=metadata["name"], uid=metadata["uid"],
                          node_name=nodeclaim.get("status", {}).get("nodeName", ""),
                          created=parse_timestamp(metadata["creationTimestamp"]),
                          deleting="deletionTimestamp" in metadata)


def running_monitor_nodes(pods):
    """The nodes whose clock monitor pod is running, ready and not being deleted."""
    nodes = set()
    for pod in pods:
        status = pod.get("status") or {}
        ready = any(c.get("type") == "Ready" and c.get("status") == "True" for c in status.get("conditions") or [])
        if status.get("phase") == "Running" and ready and "deletionTimestamp" not in pod["metadata"]:
            nodes.add((pod.get("spec") or {}).get("nodeName"))
    nodes.discard(None)
    return frozenset(nodes)


def broker_nodes_of(pods):
    """The nodes that run a Kafka broker pod."""
    return frozenset(pod["spec"]["nodeName"] for pod in pods
                     if (pod.get("status") or {}).get("phase") == "Running" and (pod.get("spec") or {}).get("nodeName"))


def decide(nodes, nodeclaims, now, replacement_times, policy: Policy, *, monitor_nodes, broker_nodes) -> Decision:
    """Decide what to do this check.

    monitor_nodes are the names of the nodes whose clock monitor pod is running. broker_nodes are the
    names of the nodes that run a Kafka broker, or None when a node needn't run one to be replaced.
    """
    monitored = [n for n in nodes if n.clock_skew is not None]
    flagged = [n for n in monitored if n.clock_skew == "True"]
    if not flagged:
        return Decision("none", "NoNodeFlagged")
    claims = {c.name: c for c in nodeclaims}
    replaceable = [n for n in flagged if n.nodeclaim in claims and claims[n.nodeclaim].node_name == n.name]
    alert_only = tuple(sorted(n.name for n in flagged if n not in replaceable))
    flagged_names = ",".join(sorted(n.name for n in flagged))
    if not replaceable:
        return Decision("hold", "NotKarpenterManaged", f"flagged={flagged_names}", alert_only=alert_only)
    held = {}
    for n in replaceable:
        if n.name not in monitor_nodes:
            held[n.name] = "MonitorNotRunning"
        elif broker_nodes is not None and n.name not in broker_nodes:
            held[n.name] = "NoKafkaBroker"
    detail = f"flagged={flagged_names}"
    if held:
        detail += " held=" + ",".join(f"{name}:{reason}" for name, reason in sorted(held.items()))
    eligible = [n for n in replaceable if n.name not in held]
    if not eligible:
        first = min(replaceable, key=lambda n: (n.since, n.name))
        return Decision("hold", held[first.name], detail, alert_only=alert_only)
    deleting = sorted(c.name for c in nodeclaims if c.deleting)
    if deleting:
        return Decision("hold", "ReplacementInProgress", f"deleting={','.join(deleting)}", alert_only=alert_only)
    if len(flagged) > 1 and 2 * len(flagged) > len(monitored):
        return Decision("hold", "MostNodesFlagged", f"flagged={flagged_names} monitored={len(monitored)}",
                        alert_only=alert_only)
    recent = sorted(t for t in replacement_times if now - t < policy.window_seconds)
    if len(recent) >= policy.budget:
        # A replacement becomes available when enough recorded ones leave the window.
        resumes = recent[len(recent) - policy.budget] + policy.window_seconds
        return Decision("hold", "ReplacementBudgetExhausted",
                        f"replacements={len(recent)} budget={policy.budget} "
                        f"windowSeconds={int(policy.window_seconds)} secondsLeft={int(resumes - now)}",
                        alert_only=alert_only)
    latest = max([c.created for c in nodeclaims] + recent + [0.0])
    if now - latest < policy.cooldown_seconds:
        return Decision("hold", "Cooldown", f"secondsLeft={int(policy.cooldown_seconds - (now - latest))}",
                        alert_only=alert_only)
    # The node flagged longest goes first.
    target = min(eligible, key=lambda n: (n.since, n.name))
    return Decision("replace", target.reason, detail, node=target.name,
                    nodeclaim=claims[target.nodeclaim], alert_only=alert_only)


class MemoryReplacementLog:
    """Replacement times kept in memory, for dry runs: a dry run must not use up the real budget."""

    def __init__(self, window_seconds):
        self.window_seconds = window_seconds
        self.recorded = []

    def times(self):
        return list(self.recorded)

    def record(self, now, node, nodeclaim):
        self.recorded = [t for t in self.recorded if now - t < self.window_seconds] + [now]


class ConfigMapReplacementLog:
    """Replacement times in a ConfigMap the chart creates, so a restarted remediator keeps its budget."""

    KEY = "replacements"

    def __init__(self, api, namespace, name, window_seconds):
        self.api = api
        self.path = (f"/api/v1/namespaces/{urllib.parse.quote(namespace, safe='')}"
                     f"/configmaps/{urllib.parse.quote(name, safe='')}")
        self.window_seconds = window_seconds
        self.entries = []
        self.resource_version = None

    def times(self):
        configmap = self.api.request("GET", self.path)
        self.resource_version = configmap["metadata"]["resourceVersion"]
        self.entries = json.loads((configmap.get("data") or {}).get(self.KEY) or "[]")
        return [parse_timestamp(entry["time"]) for entry in self.entries]

    def record(self, now, node, nodeclaim):
        kept = [e for e in self.entries if now - parse_timestamp(e["time"]) < self.window_seconds]
        kept.append({"time": rfc3339(now), "node": node, "nodeclaim": nodeclaim})
        # The resourceVersion makes the patch fail with a conflict if the ConfigMap changed since it was read.
        self.api.request("PATCH", self.path,
                         body={"metadata": {"resourceVersion": self.resource_version},
                               "data": {self.KEY: json.dumps(kept)}},
                         content_type="application/merge-patch+json")
        self.entries = kept


class Remediator:
    def __init__(self, api: KubernetesApi, pool, policy: Policy, replacement_log, dry_run, *, namespace,
                 monitor_pod_selector, require_broker, wall_clock=time.time):
        self.api = api
        self.pool = pool
        self.policy = policy
        self.replacement_log = replacement_log
        self.dry_run = dry_run
        self.pods_path = f"/api/v1/namespaces/{urllib.parse.quote(namespace, safe='')}/pods"
        self.monitor_pod_selector = monitor_pod_selector
        self.require_broker = require_broker
        self.wall_clock = wall_clock
        self.last_logged = None

    def api_time(self) -> float:
        if self.api.last_response_date:
            return email.utils.parsedate_to_datetime(self.api.last_response_date).timestamp()
        return self.wall_clock()

    def list_items(self, path, selector):
        query = urllib.parse.urlencode({"labelSelector": selector})
        return self.api.request("GET", f"{path}?{query}").get("items") or []

    def delete_nodeclaim(self, nodeclaim: NodeClaimState):
        path = f"{NODECLAIMS_PATH}/{urllib.parse.quote(nodeclaim.name, safe='')}"
        # The UID precondition deletes exactly the NodeClaim that was examined, never a later one.
        options = {"apiVersion": "v1", "kind": "DeleteOptions", "preconditions": {"uid": nodeclaim.uid}}
        if self.dry_run:
            # dryRun must be in the body: when a DeleteOptions body is sent, the API server ignores a
            # ?dryRun query parameter and deletes for real.
            options["dryRun"] = ["All"]
        self.api.request("DELETE", path, body=options, content_type="application/json")

    def check(self) -> Decision:
        nodes = [node_state(n) for n in self.list_items("/api/v1/nodes", f"{WORKLOAD_POOL_LABEL}={self.pool}")]
        nodeclaims = [nodeclaim_state(c) for c in self.list_items(NODECLAIMS_PATH, f"{NODEPOOL_LABEL}={self.pool}")]
        monitor_nodes, broker_nodes = frozenset(), None
        # The pods matter only for a flagged node, so they're listed only then.
        if any(n.clock_skew == "True" for n in nodes):
            monitor_nodes = running_monitor_nodes(self.list_items(self.pods_path, self.monitor_pod_selector))
            if self.require_broker:
                broker_nodes = broker_nodes_of(self.list_items(self.pods_path, BROKER_POD_SELECTOR))
        now = self.api_time()
        replacement_times = self.replacement_log.times()
        decision = decide(nodes, nodeclaims, now, replacement_times, self.policy, monitor_nodes=monitor_nodes,
                          broker_nodes=broker_nodes)
        if decision.action == "replace":
            # Record first: if the record can't be written, nothing is deleted.
            self.replacement_log.record(now, decision.node, decision.nodeclaim.name)
            self.delete_nodeclaim(decision.nodeclaim)
            in_window = sum(1 for t in replacement_times if now - t < self.policy.window_seconds) + 1
            log("clock_remediator_replacing", node=decision.node, nodeclaim=decision.nodeclaim.name,
                reason=decision.reason, dryRun=str(self.dry_run).lower(),
                replacementsInWindow=f"{in_window}/{self.policy.budget}", detail=decision.detail)
            self.last_logged = None
        elif (decision.action, decision.reason, decision.alert_only) != self.last_logged:
            log("clock_remediator_decision", action=decision.action, reason=decision.reason,
                alertOnly=",".join(decision.alert_only) or "none", detail=decision.detail or "none")
            self.last_logged = (decision.action, decision.reason, decision.alert_only)
        return decision


def boolean_setting(name):
    """Read a setting that must be exactly "true" or "false", so a typo can't turn a dry run into deletions."""
    value = os.environ.get(name)
    if value not in ("true", "false"):
        raise SystemExit(f'{name} must be "true" or "false", got {value!r}')
    return value == "true"


def main():
    pool = os.environ["KAFKA_NODE_POOL"].strip()
    if not pool:
        raise SystemExit("KAFKA_NODE_POOL must name the Kafka NodePool")
    interval = positive_float("CHECK_INTERVAL_SECONDS")
    policy = Policy(cooldown_seconds=positive_float("REPLACEMENT_COOLDOWN_MINUTES") * 60,
                    budget=positive_int("REPLACEMENT_BUDGET"),
                    window_seconds=positive_float("REPLACEMENT_BUDGET_WINDOW_HOURS") * 3600)
    dry_run = boolean_setting("DRY_RUN")
    require_broker = boolean_setting("REQUIRE_KAFKA_BROKER")
    monitor_pod_selector = os.environ["MONITOR_POD_SELECTOR"].strip()
    if not monitor_pod_selector:
        raise SystemExit("MONITOR_POD_SELECTOR must select the clock monitor pods")
    namespace = os.environ["POD_NAMESPACE"]
    api = KubernetesApi.in_cluster()
    if dry_run:
        replacement_log = MemoryReplacementLog(policy.window_seconds)
    else:
        replacement_log = ConfigMapReplacementLog(api, namespace, os.environ["STATE_CONFIGMAP"], policy.window_seconds)
    remediator = Remediator(api, pool, policy, replacement_log, dry_run, namespace=namespace,
                            monitor_pod_selector=monitor_pod_selector, require_broker=require_broker)
    stopping = threading.Event()
    for signum in (signal.SIGTERM, signal.SIGINT):
        signal.signal(signum, lambda *_: stopping.set())
    log("clock_remediator_started", pool=pool, checkIntervalSeconds=interval,
        replacementCooldownSeconds=policy.cooldown_seconds, replacementBudget=policy.budget,
        replacementBudgetWindowSeconds=policy.window_seconds, dryRun=str(dry_run).lower(),
        requireKafkaBroker=str(require_broker).lower(), monitorPodSelector=monitor_pod_selector)
    while not stopping.is_set():
        try:
            remediator.check()
        except (ApiError, OSError, KeyError, ValueError) as failure:
            log("clock_remediator_failed", error=repr(str(failure)))
        stopping.wait(interval)
    log("clock_remediator_stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
