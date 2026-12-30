"""Tests for the Kafka clock remediator script and the chart objects that run it."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import unittest
from unittest import mock
import urllib.parse

K8S_DIRECTORY = Path(__file__).resolve().parents[2]
SCRIPT = K8S_DIRECTORY / "charts/aggregates/migrationAssistantWithArgo/files/kafka-clock-monitor/clock_remediator.py"
STAGED_CHART = K8S_DIRECTORY / "build/helm-staging/migrationAssistantWithArgo"
TEMPLATE = "templates/resources/kafkaClockRemediator.yaml"
HELM = os.environ.get("HELM", "helm")
EKS_SETTINGS = ("-f", str(STAGED_CHART / "valuesEks.yaml"), "--set-string",
                "stageName=verify,aws.region=us-east-2,aws.account=123456789012,aws.eksClusterName=verify")
NOW = 1_797_559_200.0  # 2026-12-18T02:00:00Z
COOLDOWN = 600
WINDOW = 86_400
STATE_PATH = "/api/v1/namespaces/ma/configmaps/kafka-clock-remediator-state"
PODS_PATH = "/api/v1/namespaces/ma/pods"
MONITOR_SELECTOR = "app.kubernetes.io/name=kafka-clock-monitor,app.kubernetes.io/instance=ma"

SPEC = importlib.util.spec_from_file_location("clock_remediator", SCRIPT)
remediator = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(remediator)
POLICY = remediator.Policy(cooldown_seconds=COOLDOWN, budget=3, window_seconds=WINDOW)


def node(name, status="False", claim="", since="2026-12-18T01:00:00Z"):
    return remediator.NodeState(name=name, clock_skew=status, reason="ClockOffsetExceeded" if status == "True" else "",
                                since=since, nodeclaim=claim or f"claim-{name}")


def claim(node_name, created=NOW - 86_400, deleting=False, name=""):
    return remediator.NodeClaimState(name=name or f"claim-{node_name}", uid=f"uid-{node_name}", node_name=node_name,
                                     created=created, deleting=deleting)


def pool(*nodes):
    return list(nodes), [claim(n.name) for n in nodes if n.nodeclaim == f"claim-{n.name}"]


class DecideTest(unittest.TestCase):
    def decide(self, nodes, claims, replacement_times=(), policy=POLICY, monitor_nodes=None, broker_nodes=None):
        if monitor_nodes is None:
            monitor_nodes = {n.name for n in nodes}
        return remediator.decide(nodes, claims, NOW, list(replacement_times), policy,
                                 monitor_nodes=frozenset(monitor_nodes), broker_nodes=broker_nodes)

    def test_nothing_to_do_while_no_node_is_flagged(self):
        nodes, claims = pool(node("a"), node("b"), node("c", status="Unknown"))
        self.assertEqual(self.decide(nodes, claims).action, "none")

    def test_replaces_a_flagged_karpenter_node_immediately(self):
        nodes, claims = pool(node("a"), node("b", status="True"), node("c"))
        decision = self.decide(nodes, claims)
        self.assertEqual((decision.action, decision.node, decision.nodeclaim), ("replace", "b", claims[1]))
        self.assertEqual(decision.reason, "ClockOffsetExceeded")

    def test_unknown_is_never_replaced(self):
        nodes, claims = pool(node("a", status="Unknown"), node("b"), node("c"))
        self.assertEqual(self.decide(nodes, claims).action, "none")

    def test_a_node_without_a_nodeclaim_is_alert_only(self):
        nodes = [remediator.NodeState("a", "True", "ClockOffsetExceeded", "", None), node("b"), node("c")]
        decision = self.decide(nodes, [claim("b"), claim("c")])
        self.assertEqual((decision.action, decision.reason, decision.alert_only),
                         ("hold", "NotKarpenterManaged", ("a",)))

    def test_a_nodeclaim_of_another_node_or_pool_is_never_deleted(self):
        nodes = [node("a", status="True"), node("b"), node("c")]
        claims = [claim("other-node", name="claim-a"), claim("b"), claim("c")]
        self.assertEqual(self.decide(nodes, claims).reason, "NotKarpenterManaged", "the NodeClaim names another node")
        self.assertEqual(self.decide(nodes, claims[1:]).reason, "NotKarpenterManaged",
                         "the NodeClaim isn't in the pool")

    def test_one_replacement_at_a_time(self):
        nodes, claims = pool(node("a"), node("b", status="True"), node("c"))
        claims[0] = claim("a", deleting=True)
        decision = self.decide(nodes, claims)
        self.assertEqual((decision.action, decision.reason, decision.detail),
                         ("hold", "ReplacementInProgress", "deleting=claim-a"))

    def test_holds_when_most_nodes_are_flagged(self):
        cases = [(["True", "True", "False"], "hold"), (["True", "False", "False"], "replace"),
                 (["True"], "replace"), (["True", "True"], "hold"), (["True", "False"], "replace"),
                 (["True", "True", "False", "False", "False"], "replace"),
                 (["True", "True", "True", "False", "False"], "hold")]
        for statuses, action in cases:
            with self.subTest(statuses=statuses):
                nodes, claims = pool(*[node(f"n{i}", status=s) for i, s in enumerate(statuses)])
                decision = self.decide(nodes, claims)
                self.assertEqual(decision.action, action)
                if action == "hold":
                    self.assertEqual(decision.reason, "MostNodesFlagged")

    def test_nodes_the_monitor_hasnt_reported_dont_count_as_monitored(self):
        nodes = [node("a", status="True"), node("b", status="True"), node("c", status=None), node("d", status=None)]
        decision = self.decide(nodes, [claim(n.name) for n in nodes])
        self.assertEqual(decision.reason, "MostNodesFlagged")

    def test_cooldown_after_a_replacement_or_a_new_node(self):
        nodes, claims = pool(node("a", status="True"), node("b"), node("c"))
        decision = self.decide(nodes, claims, [NOW - COOLDOWN + 30])
        self.assertEqual((decision.reason, decision.detail), ("Cooldown", "secondsLeft=30"))
        self.assertEqual(self.decide(nodes, claims, [NOW - COOLDOWN]).action, "replace")
        claims[2] = claim("c", created=NOW - 60)
        self.assertEqual(self.decide(nodes, claims).reason, "Cooldown", "a node of the pool was just created")

    def test_budget_stops_replacements_until_the_oldest_leaves_the_window(self):
        nodes, claims = pool(node("a", status="True"), node("b"), node("c"))
        times = [NOW - 20_000, NOW - 10_000, NOW - 5_000]
        decision = self.decide(nodes, claims, times)
        self.assertEqual((decision.action, decision.reason), ("hold", "ReplacementBudgetExhausted"))
        self.assertEqual(decision.detail,
                         f"replacements=3 budget=3 windowSeconds={WINDOW} secondsLeft={WINDOW - 20_000}")
        aged = [NOW - WINDOW, NOW - 10_000, NOW - 5_000]
        self.assertEqual(self.decide(nodes, claims, aged).action, "replace", "a replacement left the window")

    def test_budget_is_checked_before_the_cooldown(self):
        nodes, claims = pool(node("a", status="True"), node("b"), node("c"))
        decision = self.decide(nodes, claims, [NOW - 30], policy=remediator.Policy(COOLDOWN, 1, WINDOW))
        self.assertEqual(decision.reason, "ReplacementBudgetExhausted")

    def test_the_node_flagged_longest_goes_first(self):
        nodes = [node("a", status="True", since="2026-12-18T01:30:00Z"),
                 node("b", status="True", since="2026-12-18T01:10:00Z"), node("c"), node("d"), node("e")]
        decision = self.decide(nodes, [claim(n.name) for n in nodes])
        self.assertEqual(decision.node, "b")
        self.assertEqual(decision.detail, "flagged=a,b")

    def test_a_node_without_a_running_monitor_pod_is_not_replaced(self):
        nodes, claims = pool(node("a"), node("b", status="True"), node("c"))
        decision = self.decide(nodes, claims, monitor_nodes={"a", "c"})
        self.assertEqual((decision.action, decision.reason, decision.detail),
                         ("hold", "MonitorNotRunning", "flagged=b held=b:MonitorNotRunning"))
        self.assertEqual(self.decide(nodes, claims, monitor_nodes=set()).reason, "MonitorNotRunning")

    def test_in_the_shared_pool_only_a_node_with_a_kafka_broker_is_replaced(self):
        nodes, claims = pool(node("a"), node("b", status="True"), node("c"))
        decision = self.decide(nodes, claims, broker_nodes=frozenset({"a", "c"}))
        self.assertEqual((decision.action, decision.reason, decision.detail),
                         ("hold", "NoKafkaBroker", "flagged=b held=b:NoKafkaBroker"))
        self.assertEqual(self.decide(nodes, claims, broker_nodes=frozenset({"b"})).node, "b")
        self.assertEqual(self.decide(nodes, claims, broker_nodes=None).node, "b",
                         "outside the shared pool every node of the Kafka pool can be replaced")

    def test_a_missing_monitor_is_reported_before_a_missing_broker(self):
        nodes, claims = pool(node("a"), node("b", status="True"), node("c"))
        decision = self.decide(nodes, claims, monitor_nodes={"a", "c"}, broker_nodes=frozenset())
        self.assertEqual(decision.reason, "MonitorNotRunning")

    def test_a_held_node_doesnt_stop_another_flagged_node_from_being_replaced(self):
        nodes = [node("a", status="True", since="2026-12-18T01:10:00Z"),
                 node("b", status="True", since="2026-12-18T01:30:00Z"), node("c"), node("d"), node("e")]
        decision = self.decide(nodes, [claim(n.name) for n in nodes], broker_nodes=frozenset({"b"}))
        self.assertEqual((decision.action, decision.node), ("replace", "b"))
        self.assertEqual(decision.detail, "flagged=a,b held=a:NoKafkaBroker")

    def test_most_nodes_flagged_counts_nodes_without_a_broker(self):
        nodes, claims = pool(node("a", status="True"), node("b", status="True"), node("c"))
        self.assertEqual(self.decide(nodes, claims, broker_nodes=frozenset({"a"})).reason, "MostNodesFlagged",
                         "a time-source problem shows on every node of the shared pool")


class ParsingTest(unittest.TestCase):
    def test_node_state(self):
        raw = {"metadata": {"name": "i-1", "ownerReferences": [
            {"apiVersion": "karpenter.sh/v1", "kind": "NodeClaim", "name": "kafka-work-pool-ww8bq"}]},
            "status": {"conditions": [
                {"type": "Ready", "status": "True"},
                {"type": "ClockSkew", "status": "True", "reason": "ClockOffsetExceeded",
                 "lastTransitionTime": "2026-12-18T21:54:01Z"}]}}
        self.assertEqual(remediator.node_state(raw), remediator.NodeState(
            "i-1", "True", "ClockOffsetExceeded", "2026-12-18T21:54:01Z", "kafka-work-pool-ww8bq"))
        bare = remediator.node_state({"metadata": {"name": "i-2", "ownerReferences": [
            {"apiVersion": "v1", "kind": "NodeClaim", "name": "lookalike"}]}})
        self.assertEqual((bare.clock_skew, bare.nodeclaim), (None, None))

    def test_running_monitor_nodes_needs_a_running_ready_pod_that_isnt_being_deleted(self):
        pods = [raw_pod("m1", "a"), raw_pod("m2", "b", ready="False"), raw_pod("m3", "c", phase="Pending"),
                raw_pod("m4", "d", deleting=True), raw_pod("m5", None), raw_pod("m6", "e", conditions=False)]
        self.assertEqual(remediator.running_monitor_nodes(pods), frozenset({"a"}))

    def test_broker_nodes_are_the_nodes_of_running_broker_pods(self):
        pods = [raw_pod("k0", "a", ready="False"), raw_pod("k1", "b", phase="Pending"), raw_pod("k2", None),
                raw_pod("k3", "c", phase="Failed")]
        self.assertEqual(remediator.broker_nodes_of(pods), frozenset({"a"}))

    def test_nodeclaim_state(self):
        raw = {"metadata": {"name": "kafka-work-pool-ww8bq", "uid": "u-1", "creationTimestamp": "2026-12-18T02:00:00Z",
                            "deletionTimestamp": "2026-12-18T03:00:00Z"}, "status": {"nodeName": "i-1"}}
        self.assertEqual(remediator.nodeclaim_state(raw),
                         remediator.NodeClaimState("kafka-work-pool-ww8bq", "u-1", "i-1", NOW, True))


def raw_pod(name, node_name, phase="Running", ready="True", deleting=False, conditions=True):
    metadata = {"name": name}
    if deleting:
        metadata["deletionTimestamp"] = "2026-12-18T01:59:00Z"
    status = {"phase": phase}
    if conditions:
        status["conditions"] = [{"type": "PodScheduled", "status": "True"}, {"type": "Ready", "status": ready}]
    return {"metadata": metadata, "spec": {"nodeName": node_name} if node_name else {}, "status": status}


class FakeApi:
    def __init__(self, nodes, nodeclaims, state=None, date="Fri, 18 Dec 2026 02:00:00 GMT", fail=(),
                 monitor_pods=None, broker_pods=None):
        self.nodes = nodes
        self.nodeclaims = nodeclaims
        names = [n["metadata"]["name"] for n in nodes]
        self.monitor_pods = monitor_pods if monitor_pods is not None else [raw_pod(f"m-{n}", n) for n in names]
        self.broker_pods = broker_pods if broker_pods is not None else [raw_pod(f"k-{n}", n) for n in names]
        self.state = state if state is not None else {"metadata": {"resourceVersion": "7"}}
        self.fail = set(fail)
        self.requests = []
        self.last_response_date = date

    def request(self, method, path, body=None, content_type=None):
        self.requests.append((method, path, body, content_type))
        if (method, path.split("?")[0]) in self.fail:
            raise remediator.ApiError(409 if method == "PATCH" else 404, "{}")
        if path.startswith("/api/v1/nodes?"):
            return {"items": self.nodes}
        if path.startswith(remediator.NODECLAIMS_PATH + "?"):
            return {"items": self.nodeclaims}
        if path.startswith(PODS_PATH + "?"):
            selector = urllib.parse.parse_qs(path.split("?", 1)[1])["labelSelector"][0]
            return {"items": self.broker_pods if selector == remediator.BROKER_POD_SELECTOR else self.monitor_pods}
        if method == "GET" and path == STATE_PATH:
            return self.state
        return {}


def raw_node(name, status):
    return {"metadata": {"name": name, "ownerReferences": [
        {"apiVersion": "karpenter.sh/v1", "kind": "NodeClaim", "name": f"claim-{name}"}]},
        "status": {"conditions": [{"type": "ClockSkew", "status": status, "reason": "ClockOffsetExceeded",
                                   "lastTransitionTime": "2026-12-18T01:00:00Z"}]}}


def raw_claim(name):
    return {"metadata": {"name": f"claim-{name}", "uid": f"uid-{name}", "creationTimestamp": "2026-12-01T00:00:00Z"},
            "status": {"nodeName": name}}


def flagged_pool():
    return [raw_node("a", "False"), raw_node("b", "True"), raw_node("c", "False")], [raw_claim(n) for n in "abc"]


class ReplacementLogTest(unittest.TestCase):
    def test_configmap_log_reads_and_appends_with_a_resource_version_precondition(self):
        state = {"metadata": {"resourceVersion": "42"}, "data": {"replacements": json.dumps([
            {"time": "2026-12-16T00:00:00Z", "node": "old", "nodeclaim": "claim-old"},
            {"time": "2026-12-17T12:00:00Z", "node": "x", "nodeclaim": "claim-x"}])}}
        api = FakeApi([], [], state=state)
        replacement_log = remediator.ConfigMapReplacementLog(api, "ma", "kafka-clock-remediator-state", WINDOW)
        self.assertEqual(replacement_log.times(), [NOW - 2 * 86_400 - 7_200, NOW - 50_400])
        replacement_log.record(NOW, "b", "claim-b")
        method, path, body, content_type = api.requests[-1]
        self.assertEqual((method, path, content_type), ("PATCH", STATE_PATH, "application/merge-patch+json"))
        self.assertEqual(body["metadata"], {"resourceVersion": "42"})
        self.assertEqual(json.loads(body["data"]["replacements"]), [
            {"time": "2026-12-17T12:00:00Z", "node": "x", "nodeclaim": "claim-x"},
            {"time": "2026-12-18T02:00:00Z", "node": "b", "nodeclaim": "claim-b"}],
            "entries outside the window are dropped")

    def test_configmap_log_starts_empty(self):
        api = FakeApi([], [], state={"metadata": {"resourceVersion": "1"}})
        replacement_log = remediator.ConfigMapReplacementLog(api, "ma", "kafka-clock-remediator-state", WINDOW)
        self.assertEqual(replacement_log.times(), [])

    def test_memory_log_drops_entries_outside_the_window(self):
        replacement_log = remediator.MemoryReplacementLog(WINDOW)
        replacement_log.record(NOW - WINDOW, "a", "claim-a")
        replacement_log.record(NOW, "b", "claim-b")
        self.assertEqual(replacement_log.times(), [NOW])


class RemediatorTest(unittest.TestCase):
    def remediator_for(self, api, dry_run=False, policy=POLICY, require_broker=False, pool_name="kafka-work-pool"):
        replacement_log = (remediator.MemoryReplacementLog(policy.window_seconds) if dry_run else
                           remediator.ConfigMapReplacementLog(api, "ma", "kafka-clock-remediator-state",
                                                              policy.window_seconds))
        return remediator.Remediator(api, pool_name, policy, replacement_log, dry_run, namespace="ma",
                                     monitor_pod_selector=MONITOR_SELECTOR, require_broker=require_broker)

    def run_checks(self, instance, checks=1):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            decisions = [instance.check() for _ in range(checks)]
        return decisions, output.getvalue()

    def test_records_the_replacement_and_then_deletes_with_a_uid_precondition(self):
        api = FakeApi(*flagged_pool())
        _, output = self.run_checks(self.remediator_for(api))
        self.assertEqual([r[:2] for r in api.requests], [
            ("GET", "/api/v1/nodes?labelSelector=migrations.opensearch.org%2Fworkload-pool%3Dkafka-work-pool"),
            ("GET", "/apis/karpenter.sh/v1/nodeclaims?labelSelector=karpenter.sh%2Fnodepool%3Dkafka-work-pool"),
            ("GET", PODS_PATH + "?" + urllib.parse.urlencode({"labelSelector": MONITOR_SELECTOR})),
            ("GET", STATE_PATH),
            ("PATCH", STATE_PATH),
            ("DELETE", "/apis/karpenter.sh/v1/nodeclaims/claim-b"),
        ])
        self.assertEqual(json.loads(api.requests[4][2]["data"]["replacements"]),
                         [{"time": "2026-12-18T02:00:00Z", "node": "b", "nodeclaim": "claim-b"}],
                         "timed by the API server's Date header")
        self.assertEqual(api.requests[5][2:], ({"apiVersion": "v1", "kind": "DeleteOptions",
                                                "preconditions": {"uid": "uid-b"}}, "application/json"))
        self.assertIn("event=clock_remediator_replacing node=b nodeclaim=claim-b", output)
        self.assertIn("dryRun=false replacementsInWindow=1/3", output)

    def test_nothing_is_deleted_when_the_record_cant_be_read_or_written(self):
        for failing in (("GET", STATE_PATH), ("PATCH", STATE_PATH)):
            with self.subTest(failing=failing):
                api = FakeApi(*flagged_pool(), fail=[failing])
                with self.assertRaises(remediator.ApiError):
                    self.remediator_for(api).check()
                self.assertNotIn("DELETE", [r[0] for r in api.requests])

    def test_a_restarted_remediator_keeps_the_recorded_budget(self):
        recorded = [{"time": t, "node": "x", "nodeclaim": "claim-x"}
                    for t in ("2026-12-17T20:00:00Z", "2026-12-17T22:00:00Z", "2026-12-18T00:00:00Z")]
        api = FakeApi(*flagged_pool(), state={"metadata": {"resourceVersion": "9"},
                                              "data": {"replacements": json.dumps(recorded)}})
        decisions, _ = self.run_checks(self.remediator_for(api))
        self.assertEqual(decisions[0].reason, "ReplacementBudgetExhausted")
        self.assertNotIn("DELETE", [r[0] for r in api.requests])

    def test_dry_run_puts_dry_run_in_the_body_and_keeps_its_budget_in_memory(self):
        api = FakeApi(*flagged_pool())
        decisions, output = self.run_checks(self.remediator_for(api, dry_run=True), checks=2)
        deletes = [r for r in api.requests if r[0] == "DELETE"]
        # The API server ignores ?dryRun when a DeleteOptions body is sent (verified on EKS 1.35, where a
        # query-only dry run deleted 18 NodeClaims), so the dry run must be in the body.
        self.assertEqual(deletes, [("DELETE", "/apis/karpenter.sh/v1/nodeclaims/claim-b",
                                    {"apiVersion": "v1", "kind": "DeleteOptions", "preconditions": {"uid": "uid-b"},
                                     "dryRun": ["All"]}, "application/json")])
        self.assertNotIn(STATE_PATH, [r[1] for r in api.requests], "a dry run must not use up the real budget")
        self.assertEqual([d.action for d in decisions], ["replace", "hold"])
        self.assertEqual(decisions[1].reason, "Cooldown")
        self.assertIn("dryRun=true", output)

    def test_holds_while_the_flagged_nodes_monitor_pod_isnt_running(self):
        nodes, claims = flagged_pool()
        api = FakeApi(nodes, claims, monitor_pods=[raw_pod("m-a", "a"), raw_pod("m-b", "b", ready="False"),
                                                   raw_pod("m-c", "c")])
        decisions, output = self.run_checks(self.remediator_for(api))
        self.assertEqual(decisions[0].reason, "MonitorNotRunning")
        self.assertNotIn("DELETE", [r[0] for r in api.requests])
        self.assertIn("event=clock_remediator_decision action=hold reason=MonitorNotRunning", output)

    def test_in_the_shared_pool_lists_broker_pods_and_holds_without_one(self):
        nodes, claims = flagged_pool()
        api = FakeApi(nodes, claims, broker_pods=[raw_pod("k-a", "a"), raw_pod("k-c", "c")])
        decisions, _ = self.run_checks(self.remediator_for(api, require_broker=True))
        self.assertEqual(decisions[0].reason, "NoKafkaBroker")
        self.assertIn(("GET", PODS_PATH + "?labelSelector=strimzi.io%2Fkind%3DKafka%2Cstrimzi.io%2Fbroker-role%3Dtrue"),
                      [r[:2] for r in api.requests])
        self.assertNotIn("DELETE", [r[0] for r in api.requests])
        api = FakeApi(*flagged_pool())
        decisions, _ = self.run_checks(self.remediator_for(api, require_broker=True))
        self.assertEqual((decisions[0].action, decisions[0].node), ("replace", "b"))

    def test_pods_are_listed_only_while_a_node_is_flagged(self):
        api = FakeApi([raw_node("a", "False"), raw_node("b", "Unknown")], [raw_claim("a"), raw_claim("b")])
        self.run_checks(self.remediator_for(api, require_broker=True))
        self.assertFalse([r for r in api.requests if r[1].startswith(PODS_PATH)])

    def test_decisions_are_logged_once_until_they_change(self):
        api = FakeApi([raw_node("a", "False")], [raw_claim("a")])
        _, output = self.run_checks(self.remediator_for(api), checks=3)
        self.assertEqual(output.count("event=clock_remediator_decision action=none reason=NoNodeFlagged"), 1)


class SettingsTest(unittest.TestCase):
    def test_boolean_settings_accept_only_true_or_false(self):
        for value, expected in (("true", True), ("false", False)):
            with mock.patch.dict(os.environ, {"DRY_RUN": value}):
                self.assertIs(remediator.boolean_setting("DRY_RUN"), expected)
        for value in ("yes", "no", "True", "1", "", " true"):
            with self.subTest(value=value), mock.patch.dict(os.environ, {"DRY_RUN": value}):
                with self.assertRaisesRegex(SystemExit, 'DRY_RUN must be "true" or "false"'):
                    remediator.boolean_setting("DRY_RUN")
        with mock.patch.dict(os.environ, clear=True), self.assertRaises(SystemExit):
            remediator.boolean_setting("DRY_RUN")


def render(*extra, namespace="ma", check=True):
    result = subprocess.run(
        [HELM, "template", "verify", str(STAGED_CHART), "--namespace", namespace, "--kube-version", "1.35.0", *extra],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    if check and result.returncode:
        raise AssertionError(result.stdout)
    return result


def remediator_objects(*extra, namespace="ma"):
    result = render(*extra, "--show-only", TEMPLATE, namespace=namespace, check=False)
    if result.returncode:
        if "could not find template" in result.stdout:
            return {}
        raise AssertionError(result.stdout)
    documents = [d for d in result.stdout.split("\n---\n") if "kind:" in d]
    return {re.search(r"^kind: (\S+)$", d, re.MULTILINE).group(1): d for d in documents}


def env_value(deployment, name):
    match = re.search(r"- name: " + name + r"\n\s+value: (\"[^\"]*\")", deployment)
    return json.loads(match.group(1)) if match else None


@unittest.skipUnless(shutil.which(HELM), "requires Helm")
class ChartTest(unittest.TestCase):
    def test_only_installed_with_the_charts_karpenter_node_pools(self):
        self.assertEqual(remediator_objects(), {}, "without Karpenter NodePools nothing replaces a removed node")
        self.assertEqual(set(remediator_objects(*EKS_SETTINGS)),
                         {"ServiceAccount", "ConfigMap", "Role", "RoleBinding", "ClusterRole", "ClusterRoleBinding",
                          "ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding", "Deployment"})

    def test_can_be_disabled_alone_or_with_the_monitor(self):
        for setting in ("kafkaObservability.clockMonitor.remediation.enabled=false",
                        "kafkaObservability.clockMonitor.enabled=false"):
            with self.subTest(setting=setting):
                self.assertEqual(remediator_objects(*EKS_SETTINGS, "--set", setting), {})

    def test_rbac_grants_only_list_nodes_and_list_or_delete_nodeclaims(self):
        role = remediator_objects(*EKS_SETTINGS)["ClusterRole"]
        rules = re.findall(r'apiGroups: \[([^\]]*)\]\n\s+resources: \[([^\]]*)\]\n\s+verbs: \[([^\]]*)\]', role)
        self.assertEqual(rules, [('""', '"nodes"', '"list"'), ('"karpenter.sh"', '"nodeclaims"', '"list", "delete"')])
        self.assertIn("name: ma-kafka-clock-remediator", role)

    def test_budget_state_is_one_configmap_it_may_only_read_and_patch(self):
        objects = remediator_objects(*EKS_SETTINGS)
        configmap = objects["ConfigMap"]
        self.assertIn("name: kafka-clock-remediator-state", configmap)
        self.assertNotRegex(configmap, r"(?m)^data:", "with no data in the manifest, Helm upgrades keep the record")
        role = objects["Role"]
        self.assertIn('resources: ["configmaps"]\n    resourceNames: ["kafka-clock-remediator-state"]\n'
                      '    verbs: ["get", "patch"]', role)
        rules = re.findall(r'resources: \[([^\]]*)\]\n(?:\s+resourceNames: .*\n)?\s+verbs: \[([^\]]*)\]', role)
        self.assertEqual(rules,
                         [('"configmaps"', '"get", "patch"'), ('"pods"', '"list"')],
                         "in its own namespace it may also list pods, to find monitor and broker pods")
        self.assertIn("kind: Role\n  name: kafka-clock-remediator", objects["RoleBinding"])
        deployment = objects["Deployment"]
        self.assertEqual(env_value(deployment, "STATE_CONFIGMAP"), "kafka-clock-remediator-state")
        self.assertIn("- name: POD_NAMESPACE\n              valueFrom:\n                fieldRef:\n"
                      "                  fieldPath: metadata.namespace", deployment)

    def test_admission_policy_limits_deletion_to_the_kafka_node_pool(self):
        for mode, pool_name in (("isolated", "kafka-work-pool"), ("shared", "general-work-pool")):
            with self.subTest(mode=mode):
                objects = remediator_objects(*EKS_SETTINGS, "--set", f"workloadsNodePool.mode={mode}",
                                             namespace="migrations")
                policy = objects["ValidatingAdmissionPolicy"]
                self.assertIn('request.userInfo.username == "system:serviceaccount:migrations:kafka-clock-remediator"',
                              policy)
                self.assertIn(f"oldObject.metadata.labels['karpenter.sh/nodepool'] == \"{pool_name}\"", policy)
                self.assertIn('operations: ["DELETE"]', policy)
                self.assertIn('resources: ["nodeclaims"]', policy)
                self.assertIn("failurePolicy: Fail", policy)
                self.assertIn('validationActions: ["Deny"]', objects["ValidatingAdmissionPolicyBinding"])
                self.assertEqual(env_value(objects["Deployment"], "KAFKA_NODE_POOL"), pool_name)

    def test_deployment_runs_one_unprivileged_pod(self):
        deployment = remediator_objects(*EKS_SETTINGS)["Deployment"]
        self.assertIn("replicas: 1", deployment)
        self.assertIn("type: Recreate", deployment)
        for setting in ("runAsNonRoot: true", "readOnlyRootFilesystem: true", "allowPrivilegeEscalation: false",
                        'drop: ["ALL"]', "type: RuntimeDefault"):
            self.assertIn(setting, deployment)
        for forbidden in ("privileged", "hostPID", "hostNetwork", "hostPath", "tolerations:"):
            self.assertNotIn(forbidden, deployment)
        self.assertIn('command: ["python3", "/opt/kafka-clock-monitor/clock_remediator.py"]', deployment)
        expected = {"CHECK_INTERVAL_SECONDS": "10", "REPLACEMENT_COOLDOWN_MINUTES": "10", "REPLACEMENT_BUDGET": "3",
                    "REPLACEMENT_BUDGET_WINDOW_HOURS": "24", "DRY_RUN": "false",
                    "MONITOR_POD_SELECTOR":
                        "app.kubernetes.io/name=kafka-clock-monitor,app.kubernetes.io/instance=verify",
                    "REQUIRE_KAFKA_BROKER": "false"}
        self.assertEqual({name: env_value(deployment, name) for name in expected}, expected)

    def test_monitor_pod_selector_matches_the_monitor_daemonset(self):
        rendered = render(*EKS_SETTINGS, "--show-only", "templates/resources/kafkaClockMonitor.yaml").stdout
        daemonset = next(d for d in rendered.split("\n---\n") if "kind: DaemonSet" in d)
        match_labels = re.search(r"matchLabels:\n((?:\s{6}\S.*\n)+)", daemonset).group(1)
        labels = dict(line.strip().split(": ", 1) for line in match_labels.splitlines())
        selector = env_value(remediator_objects(*EKS_SETTINGS)["Deployment"], "MONITOR_POD_SELECTOR")
        self.assertEqual(dict(term.split("=", 1) for term in selector.split(",")), labels)

    def test_requires_a_kafka_broker_only_in_the_shared_pool(self):
        for mode, required in (("isolated", "false"), ("shared", "true")):
            with self.subTest(mode=mode):
                deployment = remediator_objects(*EKS_SETTINGS, "--set", f"workloadsNodePool.mode={mode}")["Deployment"]
                self.assertEqual(env_value(deployment, "REQUIRE_KAFKA_BROKER"), required)

    def test_settings_are_passed_through_and_validated(self):
        prefix = "kafkaObservability.clockMonitor.remediation"
        deployment = remediator_objects(*EKS_SETTINGS, "--set", f"{prefix}.dryRun=true",
                                        "--set", f"{prefix}.replacementCooldownMinutes=2",
                                        "--set", f"{prefix}.checkIntervalSeconds=5",
                                        "--set", f"{prefix}.replacementBudget=5",
                                        "--set", f"{prefix}.replacementBudgetWindowHours=6")["Deployment"]
        self.assertEqual([env_value(deployment, name) for name in (
            "DRY_RUN", "REPLACEMENT_COOLDOWN_MINUTES", "CHECK_INTERVAL_SECONDS", "REPLACEMENT_BUDGET",
            "REPLACEMENT_BUDGET_WINDOW_HOURS")], ["true", "2", "5", "5", "6"])
        invalid = [("replacementCooldownMinutes", "0", "must be positive"),
                   ("checkIntervalSeconds", "0", "must be positive"),
                   ("replacementBudget", "0", "must be a whole number of at least 1"),
                   ("replacementBudget", "1.5", "must be a whole number of at least 1"),
                   ("replacementBudgetWindowHours", "0", "must be positive")]
        for setting, value, message in invalid:
            with self.subTest(setting=setting, value=value):
                result = render("--set", f"{prefix}.{setting}={value}", check=False)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(f"{prefix}.{setting} {message}", result.stdout)

    def test_dry_run_must_be_a_boolean(self):
        prefix = "kafkaObservability.clockMonitor.remediation"
        self.assertEqual(env_value(remediator_objects(*EKS_SETTINGS, "--set", f"{prefix}.dryRun=false")["Deployment"],
                                   "DRY_RUN"), "false")
        # Before this check, --set dryRun=yes rendered DRY_RUN="yes", which the remediator read as a real run.
        for flag, value, kind in (("--set", "yes", "string"), ("--set", "1", "int64"),
                                  ("--set-string", "true", "string"), ("--set", "null", "invalid")):
            with self.subTest(flag=flag, value=value):
                result = render(*EKS_SETTINGS, flag, f"{prefix}.dryRun={value}", check=False)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(f"{prefix}.dryRun must be true or false, got the {kind}", result.stdout)


if __name__ == "__main__":
    unittest.main()
