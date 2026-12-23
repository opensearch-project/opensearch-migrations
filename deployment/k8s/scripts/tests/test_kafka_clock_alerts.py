"""Render checks for the Kafka clock alerts passed to kube-prometheus-stack."""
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
MONITOR = "kafkaObservability.clockMonitor"
ALERTS = ("MigrationAssistantKafkaNodeClockSkew", "MigrationAssistantKafkaNodeClockSkewPersisting",
          "MigrationAssistantKafkaBrokerClocksApart", "MigrationAssistantKafkaNodeClockUnchecked",
          "MigrationAssistantKafkaClockMonitorUnavailable")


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


def clock_rules(*extra, namespace="ma"):
    return rule_block(stack_values(*extra, namespace=namespace), "kafka-clock-skew")


@unittest.skipUnless(shutil.which(HELM), "requires Helm")
class KafkaClockAlertsTest(unittest.TestCase):
    def test_rendered_by_default_without_alertmanager(self):
        values = stack_values()
        self.assertIn("alertmanager:\n  enabled: false", values)
        rules = rule_block(values, "kafka-clock-skew")
        self.assertIsNotNone(rules)
        self.assertEqual(re.findall(r"- alert: (\S+)", rules), list(ALERTS))
        condition = 'kube_node_status_condition{job="kube-state-metrics",condition="ClockSkew",status="%s"}'
        self.assertEqual(rules.count(f"max by (node) ({condition % 'true'}) == 1"), 2)
        self.assertIn(f"max by (node) ({condition % 'unknown'}) == 1", rules)
        offset = 'kafkaNodeClockOffset_seconds{namespace="ma",exported_job="kafka-clock-monitor"}'
        self.assertIn(f"max({offset}) - min({offset}) >= 5\n", rules)
        self.assertIn('kube_daemonset_status_number_unavailable{job="kube-state-metrics",namespace="ma",'
                      'daemonset="kafka-clock-monitor"}) > 0', rules)
        self.assertEqual(re.findall(r"\n\s+for: (\S+)", rules), ["15m", "10m", "10m"])
        self.assertEqual(re.findall(r"severity: (\S+)", rules),
                         ["warning", "critical", "critical", "warning", "warning"])

    def test_thresholds_follow_s(self):
        rules = clock_rules("--set", f"{MONITOR}.maximumBackwardSkewSeconds=8")
        self.assertIn(">= 8\n", rules)
        text = " ".join(rules.split())  # toYaml folds long annotations.
        self.assertIn("its clock is 2s (S/4) or more from the time server", text)
        self.assertIn("at least S=8s", text)

    def test_selectors_follow_the_release_namespace(self):
        rules = clock_rules(namespace="migrations")
        self.assertEqual(rules.count('namespace="migrations"'), 3)
        self.assertNotIn('namespace="ma"', rules)

    def test_not_rendered_without_the_monitor_metrics_prometheus_or_kube_state_metrics(self):
        for setting in (
            f"{MONITOR}.prometheusAlerts.enabled=false",
            f"{MONITOR}.enabled=false",
            "metrics.enabled=false",
            "conditionalPackageInstalls.kube-prometheus-stack=false",
            f"{STACK}.prometheus.enabled=false",
            f"{STACK}.kubeStateMetrics.enabled=false",
            f"{STACK}.prometheus.agentMode=true",
        ):
            with self.subTest(setting=setting):
                self.assertIsNone(clock_rules("--set", setting))

    def test_coexists_with_rfs_fleet_memory_rules(self):
        values = stack_values(
            "-f", str(CHART_DIRECTORY / "valuesEks.yaml"),
            "--set-string", "stageName=verify,aws.region=us-east-2,aws.account=123456789012,aws.eksClusterName=verify",
        )
        self.assertIsNotNone(rule_block(values, "rfs-fleet-memory"))
        self.assertIsNotNone(rule_block(values, "kafka-clock-skew"))


if __name__ == "__main__":
    unittest.main()
