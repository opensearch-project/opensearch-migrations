"""Exercise child snapshot workflows through the installed templates and workflow CLI."""
import base64
import copy
import json
import logging
import subprocess
import time

import yaml

from console_link.models.cluster import HttpMethod

from ..common_utils import execute_api_call
from .cdc_base import make_proxy_cluster, wait_for_proxy_ready, wait_for_replayer_consuming
from .continuous_backfill_tests import Test0090SuccessiveSnapshotBackfills as _SnapshotBackfill
from .ma_argo_test_base import MATestBase

logger = logging.getLogger(__name__)
PARENT = "migration-workflow"
PARENT_LABEL = "migrations.opensearch.org/parent-workflow"
BASELINE = "source1-target1-backfill-1-migration-0"


class _ChildWorkflowTest(_SnapshotBackfill):
    SNAPSHOTS = ("initial",)

    @staticmethod
    def _command(*args, stdin=None, timeout=180):
        result = subprocess.run(args, input=stdin, text=True, capture_output=True, timeout=timeout)
        if result.returncode:
            logger.error("Command %s failed:\n%s\n%s", args, result.stdout, result.stderr)
        assert result.returncode == 0, (args, result.stdout, result.stderr)
        return result.stdout

    @classmethod
    def _cli(cls, *args, stdin=None, timeout=180):
        return cls._command("workflow", *args, stdin=stdin, timeout=timeout)

    @staticmethod
    def _wait(check, description, timeout=900):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            value = check()
            if value:
                return value
            time.sleep(2)
        raise AssertionError(f"Timed out waiting for {description}")

    def _apply(self, resource):
        self._command("kubectl", "apply", "-f", "-", stdin=json.dumps(resource))

    def _children(self):
        return json.loads(self._command(
            "kubectl", "get", "workflows", "-l", f"{PARENT_LABEL}={PARENT}", "-o", "json"))["items"]

    def _marker(self):
        return self._resource("snapshotmigration", BASELINE).get("status", {}).get("backfillSequence", {})

    def _submit(self, config=None):
        if config is not None:
            self._cli("configure", "edit", "--stdin", stdin=yaml.safe_dump(config))
        self._cli("submit")

    def _finished(self):
        phase = self._resource("workflow", PARENT).get("status", {}).get("phase")
        assert phase not in ("Failed", "Error"), f"Migration ended in {phase}"
        return phase == "Succeeded"

    def import_existing_clusters(self):
        MATestBase.import_existing_clusters(self)

    def prepare_workflow_parameters(self, keep_workflows=False):
        self.keep_workflows = keep_workflows
        self.setup_template = None
        if self.imported_clusters:
            return
        # Keep the existing cluster setup/cleanup, with the migration driven by this test's CLI calls.
        template = self._resource("workflowtemplate", "full-migration-with-clusters")
        self.setup_template = f"backfill-test-clusters-{self.unique_id[:12]}"
        template["metadata"] = {"name": self.setup_template}
        template.pop("status", None)
        main = next(t for t in template["spec"]["templates"] if t["name"] == "main")
        main["steps"] = [step for step in main["steps"] if step[0]["name"] not in (
            "generate-migration-configs", "run-full-migration-with-workflow-cli",
            "pause-for-migration-verification")]
        self._apply(template)
        MATestBase.prepare_workflow_parameters(self, keep_workflows)
        self.workflow_template = self.setup_template

    def workflow_start(self):
        if self.imported_clusters:
            self.workflow_name = PARENT
        else:
            MATestBase.workflow_start(self)

    def _config(self):
        # Reuse the real backfill fixture's repo, credentials, image and resource settings.
        saved = self.workflow_template, self.parameters
        _SnapshotBackfill.prepare_workflow_parameters(self, self.keep_workflows)
        config = json.loads(base64.b64decode(self.parameters["migrationConfigBase64"]))
        self.workflow_template, self.parameters = saved
        return config

    def workflow_finish(self):
        if not self.imported_clusters:
            MATestBase.workflow_finish(self)
        else:
            self._wait(self._finished, "completed migration")

    def cleanup(self):
        if not self.keep_workflows:
            self._command("kubectl", "delete", "workflow", PARENT, "--ignore-not-found")
        if self.setup_template:
            self._command("kubectl", "delete", "workflowtemplate", self.setup_template, "--ignore-not-found")


class Test0093SuccessiveBackfillFeatureInterplay(_ChildWorkflowTest):
    """Recover an approved round, exercise admission overrides, then rebuild from an external baseline."""
    MAX_RUNS = 1001
    SNAPSHOT_LAG = "1d"

    def _gate(self, kind="step", name=None):
        gates = json.loads(self._cli("approve", kind, "--list", "--output", "json"))
        return next((gate for gate in gates if gate.get("status") == "waiting" and
                     (name is None or gate["name"] == name)), None)

    def _backfill_gate(self):
        return self._wait(lambda: self._gate(name=f"documentbackfill.{BASELINE}"), "child approval")

    def _assert_child(self):
        children = self._children()
        assert len(children) == 1, children
        parent = self._resource("workflow", PARENT)
        assert children[0]["metadata"]["ownerReferences"][0]["uid"] == parent["metadata"]["uid"]
        assert children[0]["metadata"]["labels"]["migrations.opensearch.org/snapshot-migration"] == BASELINE
        assert "onExit" not in children[0]["spec"]
        return children[0]

    def workflow_perform_migrations(self, timeout_seconds=3600):
        config = self._config()
        config["kafkaClusterConfiguration"] = {"default": {"autoCreate": {
            "nodePoolSpecOverrides": {"replicas": 1},
            "topicSpecOverrides": {"partitions": 2, "replicas": 1},
        }}}
        config["traffic"] = {
            "proxies": {"capture-proxy": {"source": "source1", "proxyConfig": {
                "listenPort": 9201, "noCapture": False, "podReplicas": 1,
                "serviceType": self.capture_proxy_service_type,
            }}},
            "replayers": {"replay1": {
                "fromCapturedTraffic": "capture-proxy", "toTarget": "target1",
                "replayerConfig": {"speedupFactor": self.speedup_factor,
                                   "useLocalStack": not self.imported_clusters, "podReplicas": 1},
            }},
        }
        self._submit(config)
        self._backfill_gate()
        first_child = self._assert_child()
        snapshot = self._resource("datasnapshot", "source1-backfill-1")
        identity = snapshot["metadata"]["uid"], snapshot["status"]["snapshotName"]
        status = self._cli("status", "--all", "--no-live-status")
        assert "backfill-1" in status, status
        assert first_child["metadata"]["name"] in status or "snapshot" in status.lower(), status

        # Resubmit while approval is waiting: restart the supervisor without taking another snapshot.
        self._submit()
        self._backfill_gate()
        second_child = self._assert_child()
        assert second_child["metadata"]["uid"] != first_child["metadata"]["uid"]
        current = self._resource("datasnapshot", "source1-backfill-1")
        assert (current["metadata"]["uid"], current["status"]["snapshotName"]) == identity
        assert self._marker()["run"] == 1

        self._cli("stop", "--workflow-name", PARENT)
        self._wait(lambda: all(
            child.get("status", {}).get("phase") in ("Failed", "Error", "Succeeded")
            for child in self._children()), "stopped child workflows")
        self._submit()
        self._backfill_gate()

        # A trailing slash keeps the same target but changes an Impossible SnapshotMigration field.
        target = config["targetClusters"]["target1"]
        endpoint = target["endpoint"]
        target["endpoint"] = endpoint.rstrip("/") if endpoint.endswith("/") else endpoint + "/"
        self._submit(config)
        gate = self._wait(lambda: self._gate("retry"), "change restriction retry")
        assert "targetEndpoint" in gate.get("reason", ""), gate
        resource_ref = f"snapshotmigration.{BASELINE}"
        plain = subprocess.run(["workflow", "approve", "retry", resource_ref],
                               text=True, capture_output=True, timeout=60)
        assert plain.returncode != 0, plain.stdout
        self._cli("approve", "retry", resource_ref, "--override-change-restrictions", "--yes")
        self._backfill_gate()
        assert self._resource("snapshotmigration", BASELINE)["spec"]["targetEndpoint"] == target["endpoint"]
        self._verify_current_round()
        deployments = json.loads(self._command("kubectl", "get", "deployments", "-o", "json"))["items"]
        assert not any(owner.get("kind") == "TrafficReplay" for deployment in deployments
                       for owner in deployment["metadata"].get("ownerReferences", [])), deployments
        assert not self._resource("snapshotmigration", BASELINE)["status"].get("checksumForReplayer")
        wait_for_proxy_ready(self.argo_service.namespace, timeout_seconds, workflow_name=PARENT)
        captured = {"value": "captured after snapshot"}
        self.source_operations.create_document(
            cluster=make_proxy_cluster(self.source_cluster), index_name=self.index_name,
            doc_id="captured", data=captured, expected_status_code=201)
        self._cli("approve", "step", f"documentbackfill.{BASELINE}")
        self._wait(self._finished, "early stop")
        self._assert_repeat_decision(1, "lagTargetMet")
        assert self._marker()["action"] == "stop"
        assert not self._children()
        wait_for_replayer_consuming(self.argo_service.namespace, workflow_name=PARENT)
        self.expected[self.index_name]["captured"] = captured
        self._wait(lambda: self._target_documents(self.index_name).get("captured", (None,))[0] == captured,
                   "captured document replayed after early stop")
        assert self._resource("trafficreplay", "replay1")["status"]["phase"] == "Ready"

        # Reset the completed chain, then use the retained snapshot as an external baseline.
        self._cli("reset", "--all", "--include-proxies", "--delete-storage", timeout=600)
        assert not self._children()
        assert not json.loads(self._command("kubectl", "get", "snapshotmigrations", "-o", "json"))["items"]
        for index in self.expected:
            execute_api_call(self.target_cluster, f"/{index}", method=HttpMethod.DELETE)
        config.pop("traffic")
        config.pop("kafkaClusterConfiguration")
        source = config["sourceClusters"]["source1"]
        source["snapshotInfo"]["snapshots"] = {
            "baseline": {"repoName": self.repo_name, "config": {"externallyManagedSnapshotName": identity[1]}},
            "next": {"repoName": self.repo_name, "config": {
                "createSnapshotConfig": {"indexAllowlist": [f"{self.index_name}*"]}}},
        }
        migration = config["snapshotMigrationConfigs"][0]
        round_options = migration.pop("backfill")
        round_options["documentBackfillConfig"]["skipApproval"] = True
        migration.update(snapshotSequence=["baseline", "next"], perSnapshotConfig={
            name: [{key: round_options[key] for key in ("metadataMigrationConfig", "documentBackfillConfig")}]
            for name in ("baseline", "next")
        })
        self._submit(config)
        self._wait(self._finished, "external baseline followed by a delta")
        assert self._resource("snapshotmigration", "source1-target1-baseline-migration-0")["spec"][
            "externalSnapshotName"] == identity[1]
        assert not self._children()
        self._verify_current_round()


class Test0094BackfillSequenceScale(_ChildWorkflowTest):
    """Run the production supervisor/materializer with only the expensive round body replaced."""
    MAX_RUNS = 100
    CHECKPOINTS = (10, 100)
    CHECKPOINT_TIMEOUT_SECONDS = 7200
    SNAPSHOT_LAG = None

    def prepare_clusters(self):
        pass

    def verify_clusters(self):
        pass

    def _restart_supervisor(self, child):
        def supervisor():
            pods = json.loads(self._command(
                "kubectl", "get", "pods", "-l", f"workflows.argoproj.io/workflow={PARENT}", "-o", "json"))["items"]
            return next((pod for pod in pods
                         if any(env["name"] == "SEQUENCE_NAME"
                                for container in pod["spec"]["containers"]
                                for env in container.get("env", [])) and
                         any(container["name"] == "main" and "running" in container.get("state", {})
                             for container in pod.get("status", {}).get("containerStatuses", []))), None)

        old = self._wait(supervisor, "running sequence supervisor")
        self._command("kubectl", "delete", "pod", old["metadata"]["name"], "--grace-period=30", "--wait=true")

        def replacement():
            pod = supervisor()
            return pod if pod and pod["metadata"]["uid"] != old["metadata"]["uid"] else None

        new = self._wait(replacement, "retried sequence supervisor")
        self._wait(lambda: f"Waiting for {child['metadata']['name']}" in self._command(
            "kubectl", "logs", new["metadata"]["name"], "-c", "main"), "supervisor reattached to existing round")
        children = self._children()
        assert len(children) == 1 and children[0]["metadata"]["uid"] == child["metadata"]["uid"], children
        assert not children[0]["spec"].get("shutdown"), children[0]
        logger.info("Retried supervisor %s reused child %s",
                    new["metadata"]["name"], child["metadata"]["name"])
        return children

    def _install_noop_round(self):
        self.original_template = self._resource("workflowtemplate", "full-migration")
        template = copy.deepcopy(self.original_template)
        self.scale_control = f"backfill-scale-{self.unique_id[:12]}"
        self._apply({"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": self.scale_control},
                     "data": {"releaseThrough": "0", "waitingAt": "0"}})
        round_inputs = copy.deepcopy(next(t["inputs"] for t in template["spec"]["templates"]
                                          if t["name"] == "runsnapshotround"))
        script = """
import datetime, json, os, re, subprocess, time
def kubectl(*args):
    return subprocess.check_output(["kubectl", *args], text=True)
def patch(kind, name, value, status=False):
    args = ["patch", kind, name, "--type=merge", "-p", json.dumps(value)]
    kubectl(*(args + (["--subresource=status"] if status else [])))
migration = json.loads(os.environ["MIGRATION"])
assert json.loads(migration["documentBackfillConfig"]["collectionRouting"]) == json.loads(os.environ["ROUTING"])
name = migration["resourceName"]
run = int(re.search(r"-backfill-(\\d+)-migration-", name).group(1))
if run in json.loads(os.environ["CHECKPOINTS"]):
    patch("configmap", os.environ["CONTROL"], {"data": {"waitingAt": str(run)}})
    while int(json.loads(kubectl("get", "configmap", os.environ["CONTROL"], "-o", "json"))
              ["data"]["releaseThrough"]) < run:
        time.sleep(1)
snapshot = migration["snapshotNameResolution"]["dataSnapshotResourceName"]
now = datetime.datetime.now(datetime.timezone.utc)
patch("datasnapshot", snapshot, {"status": {
    "phase": "Completed", "snapshotName": "noop-" + snapshot,
    "snapshotStartTimeMillis": int(now.timestamp() * 1000) - 1000}}, True)
patch("snapshotmigration", name, {"status": {
    "phase": "Completed", "configChecksum": migration["configChecksum"],
    "sequenceCompletionChecksum": migration["configChecksum"],
    "documentBackfill": {"phase": "Completed", "updatedAt": now.isoformat()}}}, True)
"""
        noop = {"name": "noop", "inputs": round_inputs, "script": {
            "image": "{{inputs.parameters.imageMigrationConsoleLocation}}",
            "imagePullPolicy": "{{inputs.parameters.imageMigrationConsolePullPolicy}}",
            "command": ["python3"], "source": script,
            "env": [{"name": "MIGRATION", "value": "{{inputs.parameters.snapshotMigrationConfig}}"},
                    {"name": "CONTROL", "value": self.scale_control},
                    {"name": "ROUTING", "value": json.dumps(self.routing)},
                    {"name": "CHECKPOINTS", "value": json.dumps(self.CHECKPOINTS)}],
        }}
        self._apply({"apiVersion": "argoproj.io/v1alpha1", "kind": "WorkflowTemplate",
                     "metadata": {"name": self.scale_control}, "spec": {"templates": [noop]}})
        sequence = next(t for t in template["spec"]["templates"] if t["name"] == "runsnapshotsequence")
        next(p for p in sequence["inputs"]["parameters"] if p["name"] == "roundTemplate")[
            "value"] = f"{self.scale_control}/noop"
        template["metadata"] = {"name": "full-migration"}
        template.pop("status", None)
        self._apply(template)

    def workflow_perform_migrations(self, timeout_seconds=None):
        self.routing = {"staticCollectionRouting": [{"sourceIndex": self.index_name, "collection": "scale-target"}]}
        self._install_noop_round()
        config = self._config()
        # The no-op body checks routing through every materialized round; actual AOSS requests remain
        # covered by the AOSS suite. This kind job needs no AWS endpoint or credentials.
        config["targetClusters"]["target1"] = {
            "endpoint": "https://routed-target.invalid", "collectionRouted": True,
            "authConfig": {"sigv4": {"region": "us-east-1", "service": "aoss"}},
        }
        config["snapshotMigrationConfigs"][0]["backfill"].update(self.routing)
        self._submit(config)
        measurements = []
        for run in self.CHECKPOINTS:
            self._wait(lambda: self._resource("configmap", self.scale_control)["data"]["waitingAt"] == str(run),
                       f"scale round {run}", timeout=timeout_seconds or self.CHECKPOINT_TIMEOUT_SECONDS)
            children = self._children()
            assert len(children) == 1, children
            if run == self.CHECKPOINTS[0]:
                children = self._restart_supervisor(children[0])
            marker = self._marker()
            assert marker["run"] == run and not marker["completed"], marker
            migration = self._resource("snapshotmigration", marker["currentMigrationName"])
            assert json.loads(migration["spec"]["documentBackfillCollectionRouting"]) == self.routing
            parent_status = self._resource("workflow", PARENT)["status"]
            child_status = children[0]["status"]
            measurement = {
                "run": run, "parentBytes": len(json.dumps(parent_status)),
                "childBytes": len(json.dumps(child_status)), "liveChildren": len(children),
                "parentNodes": len(parent_status.get("nodes", {})),
                "childNodes": len(child_status.get("nodes", {})),
            }
            logger.info("Snapshot workflow growth: %s", measurement)
            if measurements:
                baseline = measurements[0]
                for field in ("parentNodes", "childNodes", "liveChildren"):
                    assert measurement[field] == baseline[field], measurements + [measurement]
                for field in ("parentBytes", "childBytes"):
                    assert measurement[field] <= baseline[field] * 1.10 + 2048, measurements + [measurement]
            measurements.append(measurement)
            self._command("kubectl", "patch", "configmap", self.scale_control, "--type=merge",
                          "-p", json.dumps({"data": {"releaseThrough": str(run)}}))
        self._wait(self._finished, "completed no-op round chain")
        assert self._marker()["run"] == self.MAX_RUNS
        assert self._marker()["action"] == "stop"
        assert not self._children()
        if not self.keep_workflows:
            # The fixture requires an empty namespace before each case; these snapshots are synthetic.
            self._command("kubectl", "delete", "snapshotmigrations,datasnapshots", "--all",
                          "--ignore-not-found")

    def cleanup(self):
        if getattr(self, "original_template", None):
            self.original_template["metadata"] = {"name": "full-migration"}
            self.original_template.pop("status", None)
            self._apply(self.original_template)
            self._command("kubectl", "delete", "workflowtemplate,configmap", self.scale_control,
                          "--ignore-not-found")
        super().cleanup()


class Test0095ThousandBackfillRounds(Test0094BackfillSequenceScale):
    """Explicit nightly/manual variant of the same growth assertions, including a four-digit round."""
    MAX_RUNS = 1000
    CHECKPOINTS = (10, 100, 1000)
    CHECKPOINT_TIMEOUT_SECONDS = 18000
