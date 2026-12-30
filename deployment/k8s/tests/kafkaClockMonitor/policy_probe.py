#!/usr/bin/env python3
"""Admission checks that kafkaClockMonitorTest.sh runs inside a clock monitor or remediator pod.

Every request is a server-side dry run, so nothing changes. Usage:
  policy_probe.py monitor <own node> <other node>
  policy_probe.py remediator <NodeClaim in the Kafka pool> <NodeClaim in another pool> <a node>
Prints one JSON line per case and exits 1 if any case had an unexpected outcome.
"""
import json
import sys
import time

sys.path.insert(0, "/opt/kafka-clock-monitor")
from clock_monitor import ApiError, KubernetesApi  # noqa: E402

STRATEGIC = "application/strategic-merge-patch+json"
MERGE = "application/merge-patch+json"
MONITOR_POLICY = "ValidatingAdmissionPolicy"


def attempt(api, method, path, body, content_type):
    try:
        api.request(method, path, body=body, content_type=content_type)
        return "allowed", ""
    except ApiError as error:
        text = str(error)
        try:
            return "denied", json.loads(text.split(": ", 1)[1]).get("message", text)
        except ValueError:
            return "denied", text


def monitor_cases(own, other):
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    clock_skew = {"type": "ClockSkew", "status": "False", "reason": "ClockWithinBound", "message": "policy probe",
                  "lastHeartbeatTime": now, "lastTransitionTime": now}
    status = "/api/v1/nodes/{}/status?dryRun=All"
    return [
        ("own node, ClockSkew", "allowed", "", "PATCH", status.format(own),
         {"status": {"conditions": [clock_skew]}}, STRATEGIC),
        ("other node, ClockSkew", "denied", "only the node its pod runs on", "PATCH", status.format(other),
         {"status": {"conditions": [clock_skew]}}, STRATEGIC),
        ("own node, Ready", "denied", "only the ClockSkew node condition", "PATCH", status.format(own),
         {"status": {"conditions": [{"type": "Ready", "status": "False", "reason": "PolicyProbe"}]}}, STRATEGIC),
        ("own node, label through status", "denied", "labels or annotations", "PATCH", status.format(own),
         {"metadata": {"labels": {"policy-probe": "x"}}}, MERGE),
        ("cordon own node", "denied", "cannot patch resource", "PATCH", f"/api/v1/nodes/{own}?dryRun=All",
         {"spec": {"unschedulable": True}}, MERGE),
    ]


def remediator_cases(in_pool, other_pool, node):
    # dryRun goes in the body: with a DeleteOptions body, the API server ignores a ?dryRun query parameter.
    options = {"apiVersion": "v1", "kind": "DeleteOptions", "dryRun": ["All"]}
    claims = "/apis/karpenter.sh/v1/nodeclaims"
    return [
        ("delete a Kafka-pool NodeClaim", "allowed", "", "DELETE", f"{claims}/{in_pool}", options, "application/json"),
        ("delete another pool's NodeClaim", "denied", "may delete only NodeClaims of the kafka-work-pool NodePool",
         "DELETE", f"{claims}/{other_pool}", options, "application/json"),
        ("delete all NodeClaims", "denied", "cannot deletecollection resource", "DELETE", claims, options,
         "application/json"),
        ("delete a node", "denied", "cannot delete resource", "DELETE", "/api/v1/nodes/" + node, options,
         "application/json"),
    ]


def main():
    role, arguments = sys.argv[1], sys.argv[2:]
    cases = monitor_cases(*arguments) if role == "monitor" else remediator_cases(*arguments)
    api = KubernetesApi.in_cluster()
    failures = 0
    for name, expected, expected_message, method, path, body, content_type in cases:
        outcome, message = attempt(api, method, path, body, content_type)
        passed = outcome == expected and expected_message in message
        failures += not passed
        print(json.dumps({"passed": passed, "case": name, "expected": expected, "outcome": outcome,
                          "message": message[:240]}), flush=True)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
