"""Verify RFS resource rules and, with RFS_TEST_COLLECTOR=1, the chart's ADOT processors in Docker."""
import base64
import json
import os
import re
import runpy
import shutil
import signal
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest
import yaml


REPO = Path(__file__).resolve().parents[4]
CHART = REPO / "deployment/k8s/charts/aggregates/migrationAssistantWithArgo"


def attributes(labels):
    return [{"key": key, "value": {"stringValue": value}} for key, value in labels.items()]


def payload(metrics, writer=None):
    resource = {"service.instance.id": writer} if writer else {}
    return {"resource": {"attributes": attributes(resource)},
            "scopeMetrics": [{"scope": {"name": "documentMigration"}, "metrics": metrics}]}


@pytest.mark.skipif(os.environ.get("RFS_TEST_COLLECTOR") != "1", reason="requires Docker and the chart's ADOT image")
def test_tier_sweeps_and_simultaneous_counter_writers(tmp_path, request):
    # Other tests import the console CLI, which sets SIGPIPE to its shell default. Let an early
    # HTTP probe raise BrokenPipeError for wait_for_receiver to retry while Docker starts ADOT.
    if hasattr(signal, "SIGPIPE"):
        previous = signal.signal(signal.SIGPIPE, signal.SIG_IGN)
        request.addfinalizer(lambda: signal.signal(signal.SIGPIPE, previous))
    source = yaml.safe_load(yaml.safe_load((CHART / "valuesEks.yaml").read_text())["metrics"]["collectorConfig"])
    image = yaml.safe_load((CHART / "valuesForLocalK8s.yaml").read_text())["otelCollectorImage"]
    # Exercise the same filter, batch and EMF exporter as the deployed collector.
    config = {"receivers": {}, "processors": {}, "exporters": {}, "service": {"pipelines": {}}}
    ports = {"rfs-tier": 4320}
    for name, port in ports.items():
        receiver = "otlp/" + name
        config["receivers"][receiver] = {"protocols": {"http": {"endpoint": f"0.0.0.0:{port}"}}}
        pipeline = source["service"]["pipelines"]["metrics/" + name]
        config["service"]["pipelines"]["metrics/" + name] = dict(pipeline, receivers=[receiver])
        for processor in pipeline["processors"]:
            config["processors"][processor] = source["processors"][processor]
        for exporter in pipeline["exporters"]:
            config["exporters"][exporter] = dict(source["exporters"][exporter],
                                                 output_destination="stdout", region="us-east-2")
    path = tmp_path / "config.json"
    path.write_text(json.dumps(config))
    bindings = [arg for port in ports.values() for arg in ("-p", f"127.0.0.1::{port}")]
    container = subprocess.check_output([
        "docker", "run", "-d", *bindings, "-v", f"{path}:/config.json:ro", "-e", "QUALIFIER=test",
        "-e", "AWS_EC2_METADATA_DISABLED=true", image, "--config=/config.json",
    ], text=True).strip()
    try:
        def post(name, resources):
            mapped = bindings_by_port[f"{ports[name]}/tcp"][0]["HostPort"]
            metric_request = urllib.request.Request(
                f"http://127.0.0.1:{mapped}/v1/metrics", json.dumps({"resourceMetrics": resources}).encode(),
                headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(metric_request, timeout=3) as response:
                assert not json.load(response).get("partialSuccess", {}).get("rejectedDataPoints")

        def wait_for_receiver():
            for attempt in range(50):
                try:
                    post("rfs-tier", [])
                    return
                except (urllib.error.URLError, ConnectionError):
                    if attempt == 49:
                        raise
                    time.sleep(0.1)

        def published_ports():
            return json.loads(subprocess.check_output(["docker", "inspect", container]))[0]["NetworkSettings"]["Ports"]

        bindings_by_port = published_ports()
        wait_for_receiver()
        started = time.time_ns()
        sweep = REPO / "orchestrationSpecs/packages/migration-workflow-templates/resources/scripts/rfsTierSweep.py"
        build_sweep = runpy.run_path(str(sweep))["build_fleet_metrics_payload"]
        for migration, desired in [("first", 4), ("second", 2)]:
            allocation = {"caps": {"12": desired}, "replicas": {"12": desired}}
            post("rfs-tier", build_sweep([{"tier": 12}], allocation, migration, started)["resourceMetrics"])

        def post_counts(counts):
            stamp = str(time.time_ns())
            writers = []
            for writer, count in zip(("a", "b"), counts):
                sample = {"startTimeUnixNano": str(started), "timeUnixNano": stamp, "asInt": str(count),
                          "attributes": attributes({"tier": "12"})}
                writers.append(payload([{"name": "workItemsEscalated", "sum": {
                    "aggregationTemporality": 2, "isMonotonic": True, "dataPoints": [sample]}}], writer))
            post("rfs-tier", writers)
            time.sleep(0.01)  # EMF has millisecond resolution.

        for counts in [(1, 2), (1, 2), (2, 2)]:
            post_counts(counts)
        subprocess.run(["docker", "restart", container], check=True, stdout=subprocess.DEVNULL)
        bindings_by_port = published_ports()
        wait_for_receiver()
        post_counts((2, 2))  # The workers reconnect with their existing cumulative totals.
        post_counts((3, 2))
        subprocess.run(["docker", "stop", container], check=True, stdout=subprocess.DEVNULL)
        output = subprocess.check_output(["docker", "logs", container], stderr=subprocess.STDOUT, text=True)
        events = [json.loads(line) for line in output.splitlines() if line.startswith("{") and '"_aws"' in line]

        def values(name, **labels):
            labels["tier"] = "12"
            return [e[name] for e in events if name in e and all(e.get(k) == v for k, v in labels.items())]

        assert values("tierReplicasDesired", migration="first") == [4]
        assert values("tierReplicasDesired", migration="second") == [2]
        assert sum(values("workItemsEscalated")) == 5
    finally:
        subprocess.run(["docker", "rm", "-f", container], check=True, stdout=subprocess.DEVNULL)


@pytest.mark.skipif(not shutil.which("helm") or not shutil.which("promtool"), reason="requires Helm and promtool")
def test_fleet_memory_rules_under_worker_churn_and_inventory_outage(tmp_path):
    stage_chart = REPO / "deployment/k8s/stageHelmChart.sh"
    chart = Path(subprocess.check_output([stage_chart], text=True).strip())
    rendered = subprocess.check_output([
        "helm", "template", "verify", str(chart), "--namespace", "ma", "--kube-version", "1.35.0",
        "-f", str(chart / "valuesEks.yaml"),
        "--set-string", "stageName=verify,aws.region=us-east-2,aws.account=123456789012,aws.eksClusterName=verify",
        "--show-only", "templates/childrenChartInstaller/installJob.yaml",
    ], text=True)
    encoded = re.search(r'Preparing chart: kube-prometheus-stack"\s+VALUES_B64="([^"]+)"', rendered).group(1)
    rules = yaml.safe_load(base64.b64decode(encoded))["additionalPrometheusRulesMap"]["rfs-fleet-memory"]
    (tmp_path / "rules.yaml").write_text(yaml.safe_dump(rules))
    fixture = Path(__file__).with_name("fixtures") / "rfs-fleet-memory.test.yaml"
    shutil.copy(fixture, tmp_path)
    subprocess.run(["promtool", "test", "rules", fixture.name], cwd=tmp_path, check=True)
