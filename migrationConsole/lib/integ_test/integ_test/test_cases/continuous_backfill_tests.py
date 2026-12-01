"""Successive snapshot backfills through the production workflow on EKS."""
import json
import logging
import subprocess
import time
import uuid

from console_link.models.cluster import HttpMethod

from ..cluster_version import CDC_MIGRATION_COMBINATIONS
from ..common_utils import convert_to_b64, execute_api_call
from .ma_argo_test_base import MATestBase, MATestUserArguments

logger = logging.getLogger(__name__)


class Test0090SuccessiveSnapshotBackfills(MATestBase):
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
        self.index_name = f"test_0090_{suffix}"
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
        self.versions_before_noop = None
        self.keep_workflows = False

    def _gate_name(self, snapshot: str) -> str:
        run = self.SNAPSHOTS.index(snapshot) + 1
        return f"documentbackfill.source1-target1-backfill-{run}-migration-0"

    def import_existing_clusters(self):
        super().import_existing_clusters()
        assert self.imported_clusters, "Test0090 requires --reuse_clusters and provisioned EKS test clusters"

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
        }
        backfill = {
            "skipApproval": False,
            "failedDocumentStream": {"type": "disabled"},
            "podReplicas": 2,
            "documentsPerBulkRequest": 1,
            "maxConnections": 4,
            "maxShardSizeBytes": 16000000,
            "resources": {
                "requests": {"cpu": "25m", "memory": "1Gi", "ephemeral-storage": "5Gi"},
                "limits": {"cpu": "1000m", "memory": "2Gi", "ephemeral-storage": "5Gi"},
            },
        }
        return {
            "skipApprovals": True,
            "sourceClusters": {"source1": source},
            "targetClusters": {"target1": self._cluster_config(self.target_cluster.config, source=False)},
            "snapshotMigrationConfigs": [{
                "fromSource": "source1",
                "toTarget": "target1",
                "backfill": {
                    "snapshot": {
                        "repoName": self.repo_name,
                        "createSnapshotConfig": {"indexAllowlist": [f"{self.index_name}*"]},
                    },
                    "metadataMigrationConfig": {},
                    "documentBackfillConfig": backfill,
                    "repeat": {
                        "maxRuns": self.MAX_RUNS,
                        **({"until": {"snapshotLag": self.SNAPSHOT_LAG}} if self.SNAPSHOT_LAG else {}),
                    },
                },
            }],
        }

    def prepare_workflow_parameters(self, keep_workflows: bool = False):
        self.keep_workflows = keep_workflows
        images = self.argo_service.get_configmap_data("migration-image-config")
        self.workflow_template = "full-migration-with-workflow-cli"
        self.parameters = {
            "migrationConfigBase64": convert_to_b64(self._config()),
            "imageMigrationConsoleLocation": images["migrationConsoleImage"],
            "imageMigrationConsolePullPolicy": images["migrationConsolePullPolicy"],
            "keepMigrationWorkflow": "true",
            "monitor-retry-limit": "90",
        }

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
        resource = self._resource("snapshotmigration", f"source1-target1-backfill-{run}-migration-0")
        decision = resource["status"]["backfillRepeat"]
        assert decision["run"] == run, decision
        assert decision["maxRuns"] == self.MAX_RUNS, decision
        assert decision["reason"] == reason, decision
        assert decision["snapshotLagSeconds"] > 0, decision
        snapshot = self._resource("datasnapshot", f"source1-backfill-{run}")
        assert snapshot["status"]["snapshotName"] == f"source1_backfill-{run}_{snapshot['metadata']['uid']}"
        logger.info("Verified backfill repeat decision: %s", json.dumps(decision, sort_keys=True))

    def _wait_for_gate(self, snapshot: str, timeout_seconds: int):
        deadline = time.monotonic() + timeout_seconds
        watcher = self.argo_service.parked_gate_watcher_for(self.workflow_name)
        while time.monotonic() < deadline:
            watcher.check()
            status = self.argo_service.get_workflow_status(self.workflow_name).value
            assert status.get("phase") not in ("Failed", "Error", "Succeeded"), status
            gates = json.loads(self._cli("approve", "step", "--list", "--output", "json"))
            if any(g["name"] == self._gate_name(snapshot) and g["status"] == "waiting" for g in gates):
                return
            time.sleep(5)
        raise TimeoutError(f"Backfill for {snapshot} did not reach its approval gate")

    def workflow_perform_migrations(self, timeout_seconds: int = 3600):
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
        self.argo_service.wait_for_ending_phase(self.workflow_name, timeout_seconds=900)
        self._assert_repeat_decision(self.MAX_RUNS, "runLimitReached")

    def verify_clusters(self):
        self._verify_current_round()

    def cleanup(self):
        if not self.keep_workflows:
            self.argo_service.delete_workflow(workflow_name="migration-workflow")


class Test0091BackfillStopsAtLagTarget(Test0090SuccessiveSnapshotBackfills):
    """A reachable lag target stops before creating unused planned snapshots."""

    SNAPSHOTS = ("initial",)
    MAX_RUNS = 3
    SNAPSHOT_LAG = "1d"

    def workflow_perform_migrations(self, timeout_seconds: int = 3600):
        self._wait_for_gate("initial", timeout_seconds)
        self._verify_current_round()
        self._cli("approve", "step", self._gate_name("initial"))
        self.argo_service.wait_for_ending_phase(self.workflow_name, timeout_seconds=900)
        self._assert_repeat_decision(1, "lagTargetMet")
        snapshots = execute_api_call(self.source_cluster, f"/_snapshot/{self.repo_name}/_all").json()["snapshots"]
        assert len(snapshots) == 1, snapshots
        logger.info("Verified lag target stopped the policy after one of three allowed backfills")


class Test0092BackfillReportsUnmetLagTarget(Test0090SuccessiveSnapshotBackfills):
    """Hitting the run budget must not report that an unmet lag target succeeded."""

    SNAPSHOTS = ("initial", "updated")
    MAX_RUNS = 2
    SNAPSHOT_LAG = "1s"

    def workflow_perform_migrations(self, timeout_seconds: int = 3600):
        for snapshot in self.SNAPSHOTS:
            self._wait_for_gate(snapshot, timeout_seconds)
            self._verify_current_round()
            self._cli("approve", "step", self._gate_name(snapshot))
        self.argo_service.wait_for_ending_phase(self.workflow_name, timeout_seconds=900)
        self._assert_repeat_decision(2, "lagTargetNotMet")
        snapshots = execute_api_call(self.source_cluster, f"/_snapshot/{self.repo_name}/_all").json()["snapshots"]
        assert len(snapshots) == self.MAX_RUNS, snapshots

    def test_after(self):
        status = self.argo_service.get_workflow_status(self.workflow_name).value
        assert status["phase"] == "Failed", status
        resource = self._resource("snapshotmigration", "source1-target1-backfill-2-migration-0")
        decision = resource["status"]["backfillRepeat"]
        assert decision["action"] == "fail", decision
        assert decision["snapshotLagSeconds"] > 1, decision
        logger.info("Verified the workflow failed explicitly when its run limit was reached before the lag target")
