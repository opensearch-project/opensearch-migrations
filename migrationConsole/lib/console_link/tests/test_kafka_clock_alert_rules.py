"""Run the chart's Kafka clock alert rules through promtool."""
import base64
import re
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml

REPO = Path(__file__).resolve().parents[4]


@pytest.mark.skipif(not shutil.which("helm") or not shutil.which("promtool"), reason="requires Helm and promtool")
def test_kafka_clock_alerts(tmp_path):
    stage_chart = REPO / "deployment/k8s/stageHelmChart.sh"
    chart = Path(subprocess.check_output([stage_chart], text=True).strip())
    rendered = subprocess.check_output([
        "helm", "template", "verify", str(chart), "--namespace", "ma", "--kube-version", "1.35.0",
        "--show-only", "templates/childrenChartInstaller/installJob.yaml",
    ], text=True)
    encoded = re.search(r'Preparing chart: kube-prometheus-stack"\s+VALUES_B64="([^"]+)"', rendered).group(1)
    rules = yaml.safe_load(base64.b64decode(encoded))["additionalPrometheusRulesMap"]["kafka-clock-skew"]
    (tmp_path / "rules.yaml").write_text(yaml.safe_dump(rules))
    fixture = Path(__file__).with_name("fixtures") / "kafka-clock-skew.test.yaml"
    shutil.copy(fixture, tmp_path)
    subprocess.run(["promtool", "check", "rules", "rules.yaml"], cwd=tmp_path, check=True)
    subprocess.run(["promtool", "test", "rules", fixture.name], cwd=tmp_path, check=True)
