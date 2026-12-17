"""Exercise successive backfill data, lifecycle and scale through the installed workflow CLI."""
import copy
import json
import logging
import re
import subprocess
import time
import uuid

import yaml

from console_link.models.cluster import HttpMethod

from ..cluster_version import CDC_MIGRATION_COMBINATIONS
from ..common_utils import execute_api_call
from .cdc_base import make_proxy_cluster, wait_for_proxy_ready, wait_for_replayer_consuming
from .ma_argo_test_base import MATestBase, MATestUserArguments

logger = logging.getLogger(__name__)
PARENT = "migration-workflow"
PARENT_LABEL = "migrations.opensearch.org/parent-workflow"
SOURCE = "source1"
TARGET = "target1"
SLICE = "main"
# The snapshot every repeat round is generated from; round N migrates the snapshot "<FROM_SNAPSHOT>-N".
FROM_SNAPSHOT = "backfill"
KAFKA = "default"
KAFKA_TOPIC = "capture-proxy"
# A TrafficReplay resource takes its replayer's name.
REPLAYER = "replay1"


def round_label(run: int) -> str:
    """Label of the snapshot a repeat round migrates."""
    return f"{FROM_SNAPSHOT}-{run}"


def data_snapshot_name(label: str) -> str:
    """DataSnapshot resource for a snapshot label."""
    return f"{SOURCE}-{label}"


def source_snapshot_name(label: str, uid: str) -> str:
    """Name the snapshot is given in the source cluster's repository."""
    return f"{SOURCE}_{label}_{uid}"


def migration_name(label: str) -> str:
    """SnapshotMigration resource named from the source, target, snapshot label and slice."""
    return f"{SOURCE}-{TARGET}-{label}-{SLICE}"


def round_name_pattern() -> str:
    """Matches a repeat round's SnapshotMigration name and captures the round number."""
    return rf"^{re.escape(f'{SOURCE}-{TARGET}-{FROM_SNAPSHOT}-')}(\d+)-{re.escape(SLICE)}$"


BASELINE = migration_name(round_label(1))


class _SnapshotBackfill(MATestBase):
    """Baseline, document changes, segment merges, and a no-op delta in one workflow.

    Approval gates make source mutations deterministic: the next snapshot must not
    start until the preceding backfill has finished and its gate is approved.
    Target-only data and document versions detect accidental full reindexing.
    """
    requires_explicit_selection = True
    SNAPSHOTS = ("initial", "updated", "merged", "unchanged")
    MAX_RUNS = 4
    SNAPSHOT_LAG = None

    def __init__(self, user_args: MATestUserArguments):
        super().__init__(
            user_args=user_args,
            description="Successive snapshot backfills preserve exact contents through updates, deletes and merges.",
            allow_source_target_combinations=CDC_MIGRATION_COMBINATIONS,
        )
        suffix = f"{self.unique_id}-{uuid.uuid4().hex[:6]}"
        self.index_name = f"test_0100_{suffix}"
        self.removed_index = f"{self.index_name}-removed"
        self.new_index = f"{self.index_name}-new"
        self.repo_name = f"continuous-{suffix}"
        self.expected = {
            self.index_name: {
                "stable": {"value": "unchanged"},
                "updated": {"value": "before"},
                # A deleted document's source must never be interpreted as another bulk action.
                "deleted": {"delete": {"_index": self.index_name, "_id": "sentinel"}},
                "nested": {"children": [{"value": "one"}, {"value": "two"}]},
            },
            self.removed_index: {"gone": {"value": "removed index"}},
        }
        self.argo_service.expected_parked_gate_names = [
            self._gate_name(snapshot) for snapshot in self.SNAPSHOTS
        ]
        self.keep_workflows = False

    def _gate_name(self, snapshot: str) -> str:
        run = self.SNAPSHOTS.index(snapshot) + 1
        return f"documentbackfill.{migration_name(round_label(run))}"

    @staticmethod
    def _cluster_config(config: dict, source: bool) -> dict:
        result = {"endpoint": config["endpoint"]}
        if source:
            result["version"] = config["version"].replace("_", " ")
        if "allow_insecure" in config:
            result["allowInsecure"] = config["allow_insecure"]
        if "sigv4" in config:
            result["authConfig"] = {"sigv4": config["sigv4"]}
        elif "basic_auth" in config:
            result["authConfig"] = {"basic": {"secretName": config["basic_auth"]["k8s_secret_name"]}}
        return result

    def _config(self):
        deployment = self.argo_service.get_configmap_data("migrations-default-s3-config")
        repo = {"repoPathUri": f"{deployment['BUCKET_URI']}/{self.repo_name}"}
        for source_key, target_key in (
            ("ENDPOINT", "endpoint"), ("SNAPSHOT_ROLE_ARN", "s3RoleArn"), ("AWS_REGION", "awsRegion")
        ):
            if deployment.get(source_key):
                repo[target_key] = deployment[source_key]
        source = self._cluster_config(self.source_cluster.config, source=True)
        source["snapshotInfo"] = {
            "repos": {self.repo_name: repo},
            "snapshots": {FROM_SNAPSHOT: {
                "repoName": self.repo_name,
                "config": {"createSnapshotConfig": {"indexAllowlist": [f"{self.index_name}*"]}},
            }},
        }
        backfill = {
            **self.workflow_snapshot_and_migration_config[0]["migrations"][0]["documentBackfillConfig"],
            "skipApproval": False,
            "podReplicas": 2,
            "documentsPerBulkRequest": 1,
            "maxConnections": 4,
        }
        return {
            "skipApprovals": True,
            "sourceClusters": {SOURCE: source},
            "targetClusters": {TARGET: self._cluster_config(self.target_cluster.config, source=False)},
            "snapshotMigrationConfigs": [{
                "fromSource": SOURCE,
                "toTarget": TARGET,
                "fromSnapshot": FROM_SNAPSHOT,
                "slice": SLICE,
                "metadataMigrationConfig": {},
                "documentBackfillConfig": backfill,
                "repeat": {
                    "maxRuns": self.MAX_RUNS,
                    **({"until": {"snapshotLag": self.SNAPSHOT_LAG}} if self.SNAPSHOT_LAG else {}),
                },
            }],
        }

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

    def prepare_clusters(self):
        mappings = {"properties": {"children": {"type": "nested"}}}
        if self.source_version.cluster_type == "ES" and self.source_version.major_version < 7:
            mappings = {self.source_operations.resolve_doc_type(None): mappings}
        for index, documents in self.expected.items():
            self.source_operations.create_index(
                cluster=self.source_cluster, index_name=index,
                data=json.dumps({
                    "settings": {
                        "number_of_shards": 2, "number_of_replicas": 0, "refresh_interval": "-1",
                        "merge.policy.floor_segment": "1mb", "merge.policy.max_merged_segment": "1mb",
                    },
                    "mappings": mappings,
                }),
            )
            for doc_id, body in documents.items():
                self._put(index, doc_id, body)
        self._flush()

    def _put(self, index: str, doc_id: str, body: dict, update: bool = False):
        self.source_operations.create_document(
            cluster=self.source_cluster, index_name=index, doc_id=doc_id, data=body,
            expected_status_code=200 if update else 201,
        )

    def _flush(self):
        execute_api_call(self.source_cluster, f"/{self.index_name}*/_refresh", method=HttpMethod.POST)
        execute_api_call(self.source_cluster, f"/{self.index_name}*/_flush", method=HttpMethod.POST)

    def _target_documents(self, index: str) -> dict:
        execute_api_call(self.target_cluster, f"/{index}/_refresh", method=HttpMethod.POST)
        result = execute_api_call(self.target_cluster, f"/{index}/_search?size=1000&version=true").json()
        assert not result.get("timed_out"), result
        assert result["_shards"]["failed"] == 0, result
        return {hit["_id"]: (hit["_source"], hit["_version"]) for hit in result["hits"]["hits"]}

    def _verify_current_round(self) -> dict:
        versions = {}
        for index, expected in self.expected.items():
            actual = self._target_documents(index)
            assert {doc_id: doc[0] for doc_id, doc in actual.items()} == expected, (index, actual, expected)
            versions[index] = {doc_id: doc[1] for doc_id, doc in actual.items()}
        return versions

    @staticmethod
    def _command(*args, stdin=None, timeout=180):
        result = subprocess.run(args, input=stdin, capture_output=True, text=True, timeout=timeout)
        if result.returncode:
            logger.error("Command %s failed:\n%s\n%s", args, result.stdout, result.stderr)
        assert result.returncode == 0, (args, result.stdout, result.stderr)
        return result.stdout

    @classmethod
    def _cli(cls, *args, stdin=None, timeout=180):
        return cls._command("workflow", *args, stdin=stdin, timeout=timeout)

    @classmethod
    def _resource(cls, kind: str, name: str) -> dict:
        return json.loads(cls._command("kubectl", "get", kind, name, "-o", "json", timeout=60))

    def _assert_repeat_decision(self, run: int, reason: str):
        resource = self._resource("snapshotmigration", migration_name(round_label(run)))
        decision = resource["status"]["backfillRepeat"]
        assert decision["run"] == run, decision
        assert decision["maxRuns"] == self.MAX_RUNS, decision
        assert decision["reason"] == reason, decision
        assert decision["snapshotLagSeconds"] > 0, decision
        snapshot = self._resource("datasnapshot", data_snapshot_name(round_label(run)))
        assert snapshot["status"]["snapshotName"] == source_snapshot_name(round_label(run), snapshot["metadata"]["uid"])
        logger.info("Verified backfill repeat decision: %s", json.dumps(decision, sort_keys=True))

    def _wait_for_gate(self, snapshot: str, timeout_seconds: int):
        watcher = self.argo_service.parked_gate_watcher_for(PARENT)

        def waiting():
            watcher.check()
            status = self.argo_service.get_workflow_status(PARENT).value
            assert status.get("phase") not in ("Failed", "Error", "Succeeded"), status
            return self._gate(name=self._gate_name(snapshot))

        self._wait(waiting, f"backfill approval for {snapshot}", timeout=timeout_seconds)

    def verify_clusters(self):
        self._verify_current_round()

    def cleanup(self):
        if not self.keep_workflows:
            self._command("kubectl", "delete", "workflow", PARENT,
                          "--namespace", self.argo_service.namespace, "--ignore-not-found")
        if self.setup_template:
            self._command("kubectl", "delete", "workflowtemplate", self.setup_template, "--ignore-not-found")

    def workflow_start(self):
        if self.imported_clusters:
            self.workflow_name = PARENT
        else:
            MATestBase.workflow_start(self)

    def workflow_finish(self):
        if not self.imported_clusters:
            MATestBase.workflow_finish(self)
        else:
            self._wait(self._finished, "completed migration")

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

    def _gate(self, kind="step", name=None):
        gates = json.loads(self._cli("approve", kind, "--list", "--output", "json"))
        return next((gate for gate in gates if gate.get("status") == "waiting" and
                     (name is None or gate["name"] == name)), None)


class Test0100SuccessiveSnapshotBackfills(_SnapshotBackfill):
    def workflow_perform_migrations(self, timeout_seconds: int = 3600):
        self._submit(self._config())
        for round_number, snapshot in enumerate(self.SNAPSHOTS):
            self._wait_for_gate(snapshot, timeout_seconds)
            versions = self._verify_current_round()
            snapshots = execute_api_call(self.source_cluster, f"/_snapshot/{self.repo_name}/_all").json()
            assert len(snapshots["snapshots"]) == round_number + 1, snapshots
            if snapshot == "initial":
                # Data outside the snapshot must survive all later backfills.
                sentinel = {"value": "target only"}
                self.target_operations.create_document(
                    cluster=self.target_cluster, index_name=self.index_name, doc_id="sentinel",
                    data=sentinel, expected_status_code=201,
                )
                self.expected[self.index_name]["sentinel"] = sentinel
                self.source_operations.delete_document(
                    cluster=self.source_cluster, index_name=self.index_name, doc_id="deleted")
                del self.expected[self.index_name]["deleted"]
                self._put(self.index_name, "updated", {"value": "after"}, update=True)
                self.expected[self.index_name]["updated"] = {"value": "after"}
                self._put(self.index_name, "added", {"value": "new"})
                self.expected[self.index_name]["added"] = {"value": "new"}
                self.source_operations.delete_index(cluster=self.source_cluster, index_name=self.removed_index)
                self.expected[self.removed_index] = {}
                self._put(self.new_index, "new-index-doc", {"value": "new index"})
                self.expected[self.new_index] = {"new-index-doc": {"value": "new index"}}
                self._flush()
                self.stable_version = versions[self.index_name]["stable"]
            elif snapshot == "updated":
                assert versions[self.index_name]["stable"] == self.stable_version, versions
                self._put(self.index_name, "updated", {"value": "after merge"}, update=True)
                self.expected[self.index_name]["updated"] = {"value": "after merge"}
                # Recreated indices may reuse Lucene segment names for unrelated contents.
                self.source_operations.delete_index(cluster=self.source_cluster, index_name=self.new_index)
                self._put(self.new_index, "replacement", {"value": "recreated index"})
                self.expected[self.new_index] = {"replacement": {"value": "recreated index"}}
                self._flush()
                response = execute_api_call(
                    self.source_cluster, f"/{self.index_name}/_forcemerge?max_num_segments=1",
                    method=HttpMethod.POST, timeout=180,
                ).json()
                assert response["_shards"]["failed"] == 0, response
            elif snapshot == "merged":
                self.versions_before_noop = versions
            else:
                assert versions == self.versions_before_noop, "An unchanged snapshot rewrote target documents"
            logger.info("Verified successive snapshot round %s", snapshot)
            self._cli("approve", "step", self._gate_name(snapshot))
        self.argo_service.wait_for_ending_phase(PARENT, timeout_seconds=900)
        self._assert_repeat_decision(self.MAX_RUNS, "runLimitReached")


class Test0101BackfillReportsUnmetLagTarget(_SnapshotBackfill):
    """Hitting the run budget must not report that an unmet lag target succeeded."""

    SNAPSHOTS = ("initial", "updated")
    MAX_RUNS = 2
    SNAPSHOT_LAG = "1s"

    def workflow_perform_migrations(self, timeout_seconds: int = 3600):
        self._submit(self._config())
        for snapshot in self.SNAPSHOTS:
            self._wait_for_gate(snapshot, timeout_seconds)
            self._verify_current_round()
            self._cli("approve", "step", self._gate_name(snapshot))
        self.argo_service.wait_for_ending_phase(PARENT, timeout_seconds=900)
        self._assert_repeat_decision(2, "lagTargetNotMet")
        snapshots = execute_api_call(self.source_cluster, f"/_snapshot/{self.repo_name}/_all").json()["snapshots"]
        assert len(snapshots) == self.MAX_RUNS, snapshots

    def workflow_finish(self):
        if not self.imported_clusters:
            MATestBase.workflow_finish(self)

    def test_after(self):
        if not self.imported_clusters:
            super().test_after()
        status = self.argo_service.get_workflow_status(PARENT).value
        assert status["phase"] == "Failed", status
        resource = self._resource("snapshotmigration", migration_name(round_label(2)))
        decision = resource["status"]["backfillRepeat"]
        assert decision["action"] == "fail", decision
        assert decision["snapshotLagSeconds"] > 1, decision
        logger.info("Verified the workflow failed explicitly when its run limit was reached before the lag target")


class Test0102SuccessiveBackfillFeatureInterplay(_SnapshotBackfill):
    """Recover an approved round, exercise admission overrides, then rebuild from an external baseline."""
    SNAPSHOTS = ("initial",)
    MAX_RUNS = 1001
    SNAPSHOT_LAG = "1d"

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
        metadata_gate = f"evaluatemetadata.{BASELINE}"
        config["snapshotMigrationConfigs"][0]["metadataMigrationConfig"]["skipEvaluateApproval"] = False
        config["traffic"] = {
            "kafkaClusters": {KAFKA: {
                "autoCreate": {
                    "clusterSpecOverrides": {"kafka": {"config": {
                        "offsets.topic.replication.factor": 1,
                        "transaction.state.log.replication.factor": 1,
                        "transaction.state.log.min.isr": 1,
                        "default.replication.factor": 1,
                        "min.insync.replicas": 1,
                    }}},
                    "nodePoolSpecOverrides": {"replicas": 1},
                },
                "topics": {KAFKA_TOPIC: {"specOverrides": {"partitions": 2, "replicas": 1}}},
            }},
            "proxies": {"capture-proxy": {
                "source": SOURCE, "kafka": KAFKA, "kafkaTopic": KAFKA_TOPIC,
                "proxyConfig": {
                    "listenPort": 9201, "noCapture": False, "podReplicas": 1,
                    "serviceType": self.capture_proxy_service_type,
                },
            }},
            "replayers": {REPLAYER: {
                "fromCapturedTraffic": "capture-proxy", "toTarget": TARGET,
                "replayerConfig": {"speedupFactor": self.speedup_factor,
                                   "useLocalStack": not self.imported_clusters, "podReplicas": 1},
            }},
        }
        self._submit(config)
        self._wait(lambda: self._gate(name=metadata_gate), "metadata evaluation approval")
        assert self._resource("snapshotmigration", BASELINE)["status"]["phase"] == "Pending"

        # Exercise the override before completion permanently seals the SnapshotMigration.
        target = config["targetClusters"][TARGET]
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
        self._wait(lambda: self._gate(name=metadata_gate), "metadata evaluation after override")
        assert self._resource("snapshotmigration", BASELINE)["spec"]["targetEndpoint"] == target["endpoint"]
        self._cli("approve", "step", metadata_gate)
        self._backfill_gate()
        first_child = self._assert_child()
        snapshot = self._resource("datasnapshot", data_snapshot_name(round_label(1)))
        identity = snapshot["metadata"]["uid"], snapshot["status"]["snapshotName"]
        status = self._cli("status", "--all", "--no-live-status")
        assert round_label(1) in status, status
        assert first_child["metadata"]["name"] in status or "snapshot" in status.lower(), status

        # Resubmit while approval is waiting: restart the supervisor without taking another snapshot.
        self._submit()
        self._backfill_gate()
        second_child = self._assert_child()
        assert second_child["metadata"]["uid"] != first_child["metadata"]["uid"]
        current = self._resource("datasnapshot", data_snapshot_name(round_label(1)))
        assert (current["metadata"]["uid"], current["status"]["snapshotName"]) == identity
        assert self._marker()["run"] == 1

        self._cli("stop", "--workflow-name", PARENT)
        self._wait(lambda: all(
            child.get("status", {}).get("phase") in ("Failed", "Error", "Succeeded")
            for child in self._children()), "stopped child workflows")
        self._submit()
        self._backfill_gate()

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
        snapshots = execute_api_call(self.source_cluster, f"/_snapshot/{self.repo_name}/_all").json()["snapshots"]
        assert len(snapshots) == 1, snapshots
        assert self._resource("snapshotmigration", BASELINE)["status"]["backfillRepeat"]["action"] == "stop"
        assert not self._children()
        wait_for_replayer_consuming(self.argo_service.namespace, workflow_name=PARENT)
        self.expected[self.index_name]["captured"] = captured
        self._wait(lambda: self._target_documents(self.index_name).get("captured", (None,))[0] == captured,
                   "captured document replayed after early stop")
        assert self._resource("trafficreplay", REPLAYER)["status"]["phase"] == "Ready"

        # Reset the completed chain, then use the retained snapshot as an external baseline.
        self._cli("reset", "--all", "--include-proxies", "--delete-storage", timeout=600)
        assert not self._children()
        assert not json.loads(self._command("kubectl", "get", "snapshotmigrations", "-o", "json"))["items"]
        for index in self.expected:
            execute_api_call(self.target_cluster, f"/{index}", method=HttpMethod.DELETE)
        config.pop("traffic")
        source = config["sourceClusters"][SOURCE]
        source["snapshotInfo"]["snapshots"] = {
            "baseline": {"repoName": self.repo_name, "config": {"externallyManagedSnapshotName": identity[1]}},
            "next": {"repoName": self.repo_name, "config": {
                "createSnapshotConfig": {"indexAllowlist": [f"{self.index_name}*"]}}},
        }
        # An explicit sequence is ordinary flat entries chained by previousSnapshot (same source, target, slice).
        entry = config["snapshotMigrationConfigs"][0]
        entry.pop("repeat")
        entry["metadataMigrationConfig"]["skipEvaluateApproval"] = True
        entry["documentBackfillConfig"]["skipApproval"] = True
        config["snapshotMigrationConfigs"] = [
            {**entry, "fromSnapshot": "baseline"},
            {**entry, "fromSnapshot": "next", "previousSnapshot": "baseline"},
        ]
        self._submit(config)
        self._wait(self._finished, "external baseline followed by a delta")
        assert self._resource("snapshotmigration", migration_name("baseline"))["spec"][
            "externalSnapshotName"] == identity[1]
        assert not self._children()


class Test0103BackfillSequenceScale(_SnapshotBackfill):
    """Run the production supervisor/materializer with only the expensive round body replaced."""
    SNAPSHOTS = ("initial",)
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
name = migration["resourceName"]
run = int(re.search(os.environ["ROUND_NAME_PATTERN"], name).group(1))
snapshot = migration["snapshotNameResolution"]["dataSnapshotResourceName"]
now = datetime.datetime.now(datetime.timezone.utc)
patch("datasnapshot", snapshot, {"status": {
    "phase": "Completed", "snapshotName": "noop-" + snapshot,
    "snapshotStartTimeMillis": int(now.timestamp() * 1000) - 1000}}, True)
patch("snapshotmigration", name, {"status": {
    "phase": "Completed", "configChecksum": migration["configChecksum"],
    "sequenceCompletionChecksum": migration["configChecksum"],
    "documentBackfill": {"phase": "Completed", "updatedAt": now.isoformat()}}}, True)
if run in json.loads(os.environ["CHECKPOINTS"]):
    patch("configmap", os.environ["CONTROL"], {"data": {"waitingAt": str(run)}})
    while int(json.loads(kubectl("get", "configmap", os.environ["CONTROL"], "-o", "json"))
              ["data"]["releaseThrough"]) < run:
        time.sleep(1)
"""
        noop = {"name": "noop", "inputs": round_inputs, "script": {
            "image": "{{inputs.parameters.imageMigrationConsoleLocation}}",
            "imagePullPolicy": "{{inputs.parameters.imageMigrationConsolePullPolicy}}",
            "command": ["python3"], "source": script,
            "env": [{"name": "MIGRATION", "value": "{{inputs.parameters.snapshotMigrationConfig}}"},
                    {"name": "CONTROL", "value": self.scale_control},
                    {"name": "CHECKPOINTS", "value": json.dumps(self.CHECKPOINTS)},
                    # Round N's resource is named <source>-<target>-<fromSnapshot>-N-<slice>.
                    {"name": "ROUND_NAME_PATTERN", "value": round_name_pattern()}],
        }}
        self._apply({"apiVersion": "argoproj.io/v1alpha1", "kind": "WorkflowTemplate",
                     "metadata": {"name": self.scale_control}, "spec": {"templates": [noop]}})
        sequence = next(t for t in template["spec"]["templates"] if t["name"] == "runsnapshotsequence")
        # Reduce CPU throttling during the manual 1000-round job.
        sequence["container"]["resources"]["limits"]["cpu"] = "2"
        next(p for p in sequence["inputs"]["parameters"] if p["name"] == "roundTemplate")[
            "value"] = f"{self.scale_control}/noop"
        template["metadata"] = {"name": "full-migration"}
        template.pop("status", None)
        self._apply(template)

    def workflow_perform_migrations(self, timeout_seconds=None):
        self.routing = {"staticCollectionRouting": [{"sourceIndex": self.index_name, "collection": "scale-target"}]}
        self._install_noop_round()
        config = self._config()
        # Inspect routing in materialized CRs without requiring a live AOSS endpoint.
        config["targetClusters"][TARGET] = {
            "endpoint": "https://routed-target.invalid", "collectionRouted": True,
            "authConfig": {"sigv4": {"region": "us-east-1", "service": "aoss"}},
        }
        config["snapshotMigrationConfigs"][0].update(self.routing)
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
            assert marker["run"] == run, marker
            migration = self._resource(
                "snapshotmigration", children[0]["metadata"]["labels"]["migrations.opensearch.org/snapshot-migration"])
            # The child is still running after persisting completion; retry must wait for that same child.
            assert migration["status"]["sequenceCompletionChecksum"] == migration["status"]["configChecksum"]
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
        decision = self._resource("snapshotmigration", migration["metadata"]["name"])["status"]["backfillRepeat"]
        assert decision["run"] == self.MAX_RUNS and decision["action"] == "stop", decision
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


class Test0104ThousandBackfillRounds(Test0103BackfillSequenceScale):
    """Explicit nightly/manual variant of the same growth assertions, including a four-digit round."""
    MAX_RUNS = 1000
    CHECKPOINTS = (10, 100, 1000)
    CHECKPOINT_TIMEOUT_SECONDS = 18000
