"""Render checks for the replayer fatal-termination alerts passed to kube-prometheus-stack."""
import base64
import os
from pathlib import Path
import re
import shutil
import subprocess
import unittest

K8S_DIRECTORY = Path(__file__).resolve().parents[2]
CHART_DIRECTORY = K8S_DIRECTORY / "build/helm-staging/migrationAssistantWithArgo"
HELM = os.environ.get("HELM", "helm")
STACK = "charts.kube-prometheus-stack.values"


def stack_values(*extra, namespace="ma"):
    """Return the kube-prometheus-stack values YAML that the children installer passes to Helm."""
    rendered = subprocess.check_output([
        HELM, "template", "verify", str(CHART_DIRECTORY), "--namespace", namespace, "--kube-version", "1.35.0",
        "--show-only", "templates/childrenChartInstaller/installJob.yaml", *extra,
    ], text=True)
    match = re.search(r'Preparing chart: kube-prometheus-stack"\s+VALUES_B64="([^"]+)"', rendered)
    return base64.b64decode(match.group(1)).decode() if match else ""


def rule_block(values, key):
    """Return one additionalPrometheusRulesMap entry as text, or None when it is absent."""
    lines = values.splitlines()
    try:
        start = lines.index("additionalPrometheusRulesMap:")
        start = lines.index(f"  {key}:", start)
    except ValueError:
        return None
    block = []
    for line in lines[start + 1:]:
        if line.strip() and len(line) - len(line.lstrip(" ")) <= 2:
            break
        block.append(line)
    return "\n".join(block)


@unittest.skipUnless(shutil.which(HELM), "requires Helm")
class ReplayerAlertsTest(unittest.TestCase):
    def replayer_rules(self, *extra, namespace="ma"):
        return rule_block(stack_values(*extra, namespace=namespace), "replayer-fatal-termination")

    def test_rendered_by_default_without_alertmanager(self):
        values = stack_values()
        self.assertIn("alertmanager:\n  enabled: false", values)
        rules = rule_block(values, "replayer-fatal-termination")
        self.assertIsNotNone(rules)
        selector = 'job="kube-state-metrics",namespace="ma",container="replayer"'
        restarted = (f"max by (namespace, pod, container) (increase(kube_pod_container_status_restarts_total"
                     f"{{{selector}}}[15m])) > 0")
        self.assertIn("- alert: MigrationAssistantReplayerContainerRestarted", rules)
        self.assertIn("- alert: MigrationAssistantReplayerFatalEventLoopTermination", rules)
        self.assertIn(f"expr: |\n          {restarted}\n", rules)
        self.assertIn(f"({restarted})\n          and on (namespace, pod, container)\n", rules)
        self.assertIn(f"kube_pod_container_status_last_terminated_exitcode{{{selector}}}) == 80)", rules)
        self.assertIn("severity: warning", rules)
        self.assertIn("severity: critical", rules)
        self.assertIn("{{ $labels.pod }}", rules)
        self.assertNotRegex(rules, r"\n\s+for:", "the alerts have no waiting period")

    def test_selectors_follow_release_namespace_and_container_name(self):
        rules = self.replayer_rules(
            "--set", "replayerObservability.prometheusAlerts.containerName=custom-replayer",
            namespace="migrations")
        self.assertEqual(rules.count('namespace="migrations",container="custom-replayer"'), 3)
        self.assertNotIn('namespace="ma"', rules)

    def test_not_rendered_without_a_rule_evaluating_prometheus_and_kube_state_metrics(self):
        for setting in (
            "replayerObservability.prometheusAlerts.enabled=false",
            "metrics.enabled=false",
            "conditionalPackageInstalls.kube-prometheus-stack=false",
            f"{STACK}.prometheus.enabled=false",
            f"{STACK}.kubeStateMetrics.enabled=false",
            f"{STACK}.prometheus.agentMode=true",
        ):
            with self.subTest(setting=setting):
                self.assertIsNone(self.replayer_rules("--set", setting))

    def test_coexists_with_rfs_fleet_memory_rules(self):
        values = stack_values(
            "-f", str(CHART_DIRECTORY / "valuesEks.yaml"),
            "--set-string", "stageName=verify,aws.region=us-east-2,aws.account=123456789012,aws.eksClusterName=verify",
        )
        self.assertIsNotNone(rule_block(values, "rfs-fleet-memory"))
        self.assertIsNotNone(rule_block(values, "replayer-fatal-termination"))


if __name__ == "__main__":
    unittest.main()
