"""End-to-end tests for RFS crash escalation and memory-tier scaling
(docs/rfsMemoryTierScaling.md).

The memory pressure is real and deterministic: a JavaScript document transformer
(jsonJSTransformer) makes exactly ONE typed-array allocation per weighted index per worker
process (held in a module-level map for the life of the process). Typed arrays materialize
real JVM heap immediately — the heap runs at -XX:MaxRAMPercentage=80 of the container limit —
so a worker whose tier cannot hold an index's weight OOMs on that index's first document,
every time (ExitOnOutOfMemoryError, exit 3), and completes once the tier's heap fits the
allocation. Cumulative per-document retention was tried first and rejected: engine string/GC
behavior let shards slip through tiers they were meant to overflow.

Sizing: tiers 1400Mi -> 2800Mi -> 5600Mi  =>  heaps ~1120 / 2240 / 4480 MiB
  tier-1-weight indices allocate 1300MiB (overflow tier 0, fit tier 1)
  tier-2-weight / heavy indices allocate 2600MiB (overflow tiers 0 and 1, fit tier 2)

These tests are long (each climbs the ladder on OOM-restart + 1-minute monitor sweeps), so they
only run when selected explicitly via --test_ids.
"""

from contextlib import closing
import json
import logging
import os
import re
import time
import uuid

import yaml
from kubernetes import client, watch
from kubernetes.client.rest import ApiException
from kubernetes.stream import stream as k8s_stream

from console_link.models.backfill_rfs import working_state_index
from console_link.workflow.commands.crd_utils import CRD_GROUP, CRD_VERSION
from ..common_utils import convert_to_b64
from ..cluster_version import ElasticsearchV7_X, OpensearchV2_X
from .basic_tests import INNER_WORKFLOW_NAME, SNAPSHOT_MIGRATION_PLURAL
from .change_restriction_override_tests import run_workflow_cli_ok
from .cdc_base import load_k8s_config
from .ma_argo_test_base import MATestBase, MigrationType, MATestUserArguments

logger = logging.getLogger(__name__)

COMPONENT_SELECTOR = "migrations.opensearch.org/component=rfs-worker"
TIER_LABEL = "migrations.opensearch.org/rfs-memory-tier"
BULK_LOADER_CONTAINER = "bulk-loader"

HEAVY_DOCS = 760          # ~380 per shard across 2 shards
HEAVY_SHARDS = 2
ORDINARY_DOCS = 50
HEAVY_RETAINED_MIB = 2600   # one allocation: overflows tier-0 AND tier-1 heaps, fits tier 2

# Worker resources: the smallest limit that still comfortably boots RFS in this suite's
# environment (the suite's other tests boot at 1Gi); requests == limits as memoryScaling requires.
TIER0_MEMORY = "1400Mi"

MEMORY_HOG_TRANSFORM_SCRIPT = """
var allocatedByIndex = {};
function main(context) {
  // {indexName: MiB retained} — memory pressure keyed by SOURCE INDEX NAME. Exactly ONE
  // deterministic allocation per index per worker process: typed arrays materialize real heap
  // immediately (unlike lazy string ropes), so a worker whose tier cannot hold the index's
  // weight OOMs on the first document, every time. Chunked to stay under Java's max array size.
  var weights = JSON.parse(context.get("indexRetainedMiBJson"));
  // Optional per-document delay so dashboards get runs long enough to read: a busy-wait, since
  // the sandboxed JS has no sleep. The worker's CPU limit bounds the burn.
  var delayMs = 0;
  try { delayMs = parseInt(context.get("perDocDelayMs")) || 0; } catch (e) {}
  return (documents) => {
    for (const doc of documents) {
      if (delayMs > 0) {
        var end = Date.now() + delayMs;
        while (Date.now() < end) {}
      }
      var operation = doc.get("operation");
      var indexName = operation ? operation.get("_index") : null;
      var mib = indexName ? weights[indexName] : null;
      if (mib && !(indexName in allocatedByIndex)) {
        var chunks = [];
        var remaining = mib;
        while (remaining > 0) {
          var size = Math.min(remaining, 650);
          chunks.push(new Uint8Array(size * 1024 * 1024));
          remaining -= size;
        }
        allocatedByIndex[indexName] = chunks;
      }
    }
    return documents;
  };
}
(() => main)();
"""


def _memory_hog_transform(index_retained_mib: dict, per_doc_delay_ms: int = 0) -> dict:
    bindings = {"indexRetainedMiBJson": json.dumps(index_retained_mib)}
    if per_doc_delay_ms:
        bindings["perDocDelayMs"] = str(per_doc_delay_ms)
    return {
        "JsonJSTransformerProvider": {
            "initializationScript": MEMORY_HOG_TRANSFORM_SCRIPT,
            "bindingsObject": json.dumps(bindings),
        }
    }


class MemoryTierTestBase(MATestBase):
    requires_explicit_selection = True

    def __init__(self, user_args: MATestUserArguments, description: str):
        super().__init__(
            user_args=user_args,
            description=description,
            migrations_required=[MigrationType.BACKFILL],
            allow_source_target_combinations=[(ElasticsearchV7_X, OpensearchV2_X)],
        )
        suffix = f"{self.unique_id}-{uuid.uuid4().hex[:4]}"
        self.heavy_index = f"memtier-heavy-{suffix}"
        self.ordinary_indices = [f"memtier-plain-a-{suffix}", f"memtier-plain-b-{suffix}"]
        self.namespace = self.argo_service.namespace
        self.tier_observations = []
        # k8s clients are built lazily: test cases are constructed during pytest collection,
        # where no cluster may be reachable.
        self._apps = None
        self._core = None
        self._custom = None

    @property
    def apps(self):
        if self._apps is None:
            load_k8s_config()
            self._apps = client.AppsV1Api()
        return self._apps

    @property
    def core(self):
        if self._core is None:
            load_k8s_config()
            self._core = client.CoreV1Api()
        return self._core

    @property
    def custom(self):
        if self._custom is None:
            load_k8s_config()
            self._custom = client.CustomObjectsApi()
        return self._custom

    # ── seeding ────────────────────────────────────────────────────────────────

    def prepare_clusters(self):
        self.source_operations.create_index(
            index_name=self.heavy_index, cluster=self.source_cluster,
            data=json.dumps({"settings": {"number_of_shards": HEAVY_SHARDS, "number_of_replicas": 0}}))
        for index in self.ordinary_indices:
            self.source_operations.create_index(
                index_name=index, cluster=self.source_cluster,
                data=json.dumps({"settings": {"number_of_shards": 1, "number_of_replicas": 0}}))
        self._bulk_seed(self.heavy_index, HEAVY_DOCS)
        for index in self.ordinary_indices:
            self._bulk_seed(index, ORDINARY_DOCS)
        self.source_operations.refresh_index(
            cluster=self.source_cluster,
            index_name=",".join([self.heavy_index] + self.ordinary_indices))

    def _bulk_seed(self, index_name: str, count: int):
        from console_link.models.cluster import HttpMethod
        lines = []
        for i in range(count):
            lines.append(json.dumps({"index": {"_index": index_name, "_id": str(i)}}))
            lines.append(json.dumps({"n": i, "marker": f"{index_name}-{i}"}))
        body = "\n".join(lines) + "\n"
        response = self.source_cluster.call_api(
            "/_bulk", method=HttpMethod.POST, data=body,
            headers={"Content-Type": "application/x-ndjson"})
        assert not response.json().get("errors"), f"bulk seed into {index_name} had errors"

    # ── config ─────────────────────────────────────────────────────────────────

    def backfill_config(self, max_memory: str, memory_scaling: bool = True,
                        with_transform: bool = True, initial_lease: str = "PT10M") -> dict:
        config = {
            "failedDocumentStream": {"type": "disabled"},
            "maxShardSizeBytes": 64000000,
            "initialLeaseDuration": initial_lease,
            "indexAllowlist": [self.heavy_index] + self.ordinary_indices,
            "resources": {
                "requests": {"cpu": "25m", "memory": TIER0_MEMORY, "ephemeral-storage": "5Gi"},
                "limits": {"cpu": "1000m", "memory": TIER0_MEMORY, "ephemeral-storage": "5Gi"},
            },
        }
        # Extra worker JVM options for profiling a run, e.g. Native Memory Tracking:
        #   MEMTIER_EXTRA_JVM_ARGS="-XX:NativeMemoryTracking=summary -XX:+UnlockDiagnosticVMOptions
        #   -XX:+PrintNMTStatistics"
        if os.environ.get("MEMTIER_EXTRA_JVM_ARGS"):
            config["jvmArgs"] = os.environ["MEMTIER_EXTRA_JVM_ARGS"]
        if with_transform:
            config["docTransformerConfigBase64"] = convert_to_b64(
                [_memory_hog_transform({self.heavy_index: HEAVY_RETAINED_MIB})])
        if memory_scaling:
            config["memoryScaling"] = {
                "growthFactor": 2,
                "maxMemory": max_memory,
            }
            config["maxTotalPods"] = 4
        else:
            config["podReplicas"] = 2
        return config

    # ── observation helpers ────────────────────────────────────────────────────

    def rfs_deployments(self) -> dict:
        """{deployment name: (tier label value or None, desired replicas)}"""
        items = self.apps.list_namespaced_deployment(
            self.namespace, label_selector=COMPONENT_SELECTOR).items
        return {d.metadata.name: ((d.metadata.labels or {}).get(TIER_LABEL), d.spec.replicas or 0)
                for d in items}

    def observe_tiers(self):
        deployments = self.rfs_deployments()
        active = sorted(int(t) for t, replicas in deployments.values()
                        if t is not None and replicas > 0)
        self.tier_observations.append(active)
        return deployments

    def snapshot_migration_status(self) -> dict:
        """Empty dict until the workflow's initializer has created the CR — pollers treat
        a missing resource as not-yet-started, never as a failure."""
        items = self.custom.list_namespaced_custom_object(
            group=CRD_GROUP, version=CRD_VERSION, namespace=self.namespace,
            plural=SNAPSHOT_MIGRATION_PLURAL).get("items", []) or []
        if not items:
            return {}
        return items[0].get("status", {}) or {}

    def wait_observing_tiers(self, timeout_seconds: int, poll_seconds: int = 15,
                             until_phase=("Completed", "Failed")):
        """Poll the SnapshotMigration while recording which tier fleets are active."""
        deadline = time.time() + timeout_seconds
        while time.time() < deadline:
            self.observe_tiers()
            phase = self.snapshot_migration_status().get("phase", "")
            if phase in until_phase:
                return phase
            time.sleep(poll_seconds)
        raise AssertionError(
            f"SnapshotMigration never reached {until_phase} within {timeout_seconds}s; "
            f"tier observations: {self.tier_observations[-20:]}")

    def verify_ordinary_indices_on_target(self):
        self.target_operations.check_doc_counts_match(
            cluster=self.target_cluster,
            expected_index_details={index: {"count": ORDINARY_DOCS}
                                    for index in self.ordinary_indices},
            max_attempts=20, delay=6.0)


class Test0090MemoryTierEscalationCompletes(MemoryTierTestBase):
    """(a) Heavy shards OOM at tier 0, are escalated, climb through tier 1 to tier 2, and
    complete. Ordinary shards finish at tier 0 without waiting for the heavy ones (greedy, not
    lockstep). The per-tier Deployments appear during the run and are cleaned up afterwards."""

    def __init__(self, user_args: MATestUserArguments):
        super().__init__(user_args, "Memory-tier scaling: heavy shards escalate to tier 2 and complete.")

    def prepare_workflow_snapshot_and_migration_config(self):
        self.workflow_snapshot_and_migration_config = [{
            "migrations": [{"documentBackfillConfig": self.backfill_config(max_memory="5600Mi")}]
        }]

    def workflow_perform_migrations(self, timeout_seconds: int = 3600):
        if not self.workflow_name:
            raise ValueError("Workflow name is not available")
        if not self.imported_clusters:
            self.argo_service.resume_workflow(workflow_name=self.workflow_name)
        phase = self.wait_observing_tiers(timeout_seconds=timeout_seconds)
        assert phase == "Completed", f"expected Completed, got {phase}"
        if not self.imported_clusters:
            self.argo_service.wait_for_suspend(workflow_name=self.workflow_name,
                                               timeout_seconds=600)

    def verify_clusters(self):
        self.verify_ordinary_indices_on_target()
        self.target_operations.check_doc_counts_match(
            cluster=self.target_cluster,
            expected_index_details={self.heavy_index: {"count": HEAVY_DOCS}},
            max_attempts=20, delay=6.0)

        observed_tiers = {tier for active in self.tier_observations for tier in active}
        assert 1 in observed_tiers or 2 in observed_tiers, \
            f"no escalated tier fleet was ever observed: {self.tier_observations}"
        assert 2 in observed_tiers, \
            f"tier 2 never activated (heavy shards need it to complete): {self.tier_observations}"
        # Greedy, not lockstep: at some instant a higher-tier fleet ran WHILE tier 0 still ran.
        assert any(0 in active and any(t > 0 for t in active)
                   for active in self.tier_observations), \
            f"tiers never ran in parallel (lockstep behavior?): {self.tier_observations}"

        # The monitor's terminal teardown removes every tier deployment and the policy ConfigMap.
        deadline = time.time() + 300
        while time.time() < deadline and self.rfs_deployments():
            time.sleep(10)
        assert self.rfs_deployments() == {}, \
            f"RFS tier deployments were not cleaned up: {self.rfs_deployments()}"

        status = self.snapshot_migration_status()
        backfill = status.get("documentBackfill", {})
        assert backfill.get("phase") == "Completed", f"documentBackfill status: {backfill}"
        summary = backfill.get("summary", {})
        expected_shards = HEAVY_SHARDS + len(self.ordinary_indices)
        assert summary.get("shardsTotal") == expected_shards, f"summary: {summary}"
        assert summary.get("shardsMigrated") == expected_shards, f"summary: {summary}"


class Test0091MemoryTierExhaustionPausesAndResumes(MemoryTierTestBase):
    """Preserve a partly completed migration through a ceiling pause and an operator resubmission."""

    initial_limit = "2400Mi"
    initial_scaling = True

    def __init__(self, user_args: MATestUserArguments):
        super().__init__(user_args, "Raise maxMemory on a paused backfill and finish its original shards.")

    def prepare_workflow_snapshot_and_migration_config(self):
        config = self.backfill_config(max_memory=self.initial_limit, memory_scaling=self.initial_scaling)
        # Both ceilings are below 1400Mi × 4. Recovery must preserve the old clamped tier 1
        # and add tier 2 for the pending shards, even though a fresh ladder has just two tiers.
        if self.initial_scaling:
            config["memoryScaling"]["growthFactor"] = 4
        # Keep the working index observable after normal monitor cleanup.
        config["useTargetClusterForWorkCoordination"] = True
        self.workflow_snapshot_and_migration_config = [{"migrations": [{"documentBackfillConfig": config}]}]

    def _checkpoints(self, index):
        query = {"size": 100, "_source": ["indexName", "completedAt", "requiredMemoryTier"],
                 "query": {"bool": {"must_not": [{"ids": {"values": ["shard_setup"]}}]}}}
        return {hit["_id"]: hit["_source"] for page in self.target_cluster.scroll_hit_pages(index, query)
                for hit in page}

    def workflow_perform_migrations(self, timeout_seconds: int = 3600):
        if not self.imported_clusters:
            self.argo_service.resume_workflow(workflow_name=self.workflow_name)
        migration = self._wait_for_pause(timeout_seconds)
        name, uid = migration["metadata"]["name"], migration["metadata"]["uid"]
        session = migration["status"]["rfsSessionName"]
        backfill = migration["status"]["documentBackfill"]
        assert backfill["phase"] == "Paused"
        assert backfill["summary"]["shardsBlockedByMaxMemory"] == HEAVY_SHARDS
        assert backfill["summary"]["maxMemory"] == self.initial_limit
        for text in (f"{HEAVY_SHARDS} shards", self.initial_limit, "workflow configure edit", "workflow submit"):
            assert text in backfill["message"]
        status_text = " ".join(run_workflow_cli_ok(["status"]).replace("│", " ").split())
        assert backfill["message"] in status_text
        original = self.argo_service._get_workflow_status_json(INNER_WORKFLOW_NAME)
        assert original["status"]["phase"] == "Running"
        selector = f"{COMPONENT_SELECTOR},migrations.opensearch.org/migration-resource-uid={uid}"
        monitor_name = f"{session}-rfs-done"
        batch = client.BatchV1Api()
        monitor_uid = batch.read_namespaced_cron_job(monitor_name, self.namespace).metadata.uid
        self._wait_for_workers_to_drain(selector)

        index = working_state_index(session)
        index_uuid = self.target_cluster.call_api(f"/{index}").json()[index]["settings"]["index"]["uuid"]
        before = self._checkpoints(index)
        completed = {k: v["completedAt"] for k, v in before.items() if "completedAt" in v}
        assert {before[k]["indexName"] for k in completed} == set(self.ordinary_indices)
        pending = before.keys() - completed.keys()
        assert len(pending) == HEAVY_SHARDS
        next_tier = 2 if self.initial_scaling else 1
        assert all(before[k]["requiredMemoryTier"] == next_tier for k in pending)
        self.verify_ordinary_indices_on_target()

        self._raise_ceiling_and_submit()
        replacement = self.argo_service._get_workflow_status_json(INNER_WORKFLOW_NAME)
        assert replacement["metadata"]["uid"] != original["metadata"]["uid"]
        self._wait_for_monitor_claim(batch, monitor_name, monitor_uid, replacement["metadata"]["uid"])
        self._wait_for_worker_settings(selector, [TIER0_MEMORY, "2400Mi", "4800Mi"]
                                       if self.initial_scaling else [TIER0_MEMORY, "4800Mi"])
        self._wait_for_replacement_to_finish(replacement, timeout_seconds)
        final = self.custom.get_namespaced_custom_object(
            CRD_GROUP, CRD_VERSION, self.namespace, SNAPSHOT_MIGRATION_PLURAL, name)
        assert final["metadata"]["uid"] == uid
        assert final["status"]["rfsSessionName"] == session
        assert final["status"]["documentBackfill"]["phase"] == "Completed"
        assert self.target_cluster.call_api(f"/{index}").json()[index]["settings"]["index"]["uuid"] == index_uuid
        after = self._checkpoints(index)
        assert {k: after[k]["completedAt"] for k in completed} == completed
        assert all(after[k]["completedAt"] for k in pending)
        if self.imported_clusters:
            self.argo_service.wait_for_ending_phase(self.workflow_name, timeout_seconds=600)
        else:
            self.argo_service.wait_for_suspend(workflow_name=self.workflow_name, timeout_seconds=600)

        self._wait_for_cleanup(batch, monitor_name, selector, session)

    def _wait_for_pause(self, timeout_seconds):
        deadline = time.monotonic() + timeout_seconds
        while time.monotonic() < deadline:
            snapshots = self.custom.list_namespaced_custom_object(
                CRD_GROUP, CRD_VERSION, self.namespace, SNAPSHOT_MIGRATION_PLURAL)["items"]
            migration = next((sm for sm in snapshots
                              if self.heavy_index in sm["spec"].get("documentBackfillIndexAllowlist", [])), None)
            phase = migration.get("status", {}).get("phase") if migration else None
            if phase == "Paused":
                return migration
            assert phase not in ("Completed", "Failed", "Error"), f"Expected ceiling pause, saw {phase}"
            time.sleep(5)
        raise AssertionError("SnapshotMigration did not pause at the memory ceiling")

    def _wait_for_workers_to_drain(self, selector):
        deadline = time.monotonic() + 600
        while time.monotonic() < deadline:
            deployments = self.apps.list_namespaced_deployment(self.namespace, label_selector=selector).items
            pods = self.core.list_namespaced_pod(self.namespace, label_selector=selector).items
            if deployments and all(d.spec.replicas == 0 for d in deployments) and not pods:
                break
            time.sleep(5)
        else:
            raise AssertionError(f"RFS workers did not drain for {selector}")

    def _raise_ceiling_and_submit(self):
        config = yaml.safe_load(run_workflow_cli_ok(["configure", "view"]))
        backfill, = [
            row["documentBackfillConfig"] for group in config["snapshotMigrationConfigs"]
            for rows in group["perSnapshotConfig"].values() for row in rows
            if self.heavy_index in row.get("documentBackfillConfig", {}).get("indexAllowlist", [])
        ]
        backfill.setdefault("memoryScaling", {"growthFactor": 4})["maxMemory"] = "4800Mi"
        backfill.setdefault("logLevels", {})["root"] = "warn"
        run_workflow_cli_ok(["configure", "edit", "--stdin"], stdin=yaml.safe_dump(config))
        run_workflow_cli_ok(["submit"])

    def _wait_for_monitor_claim(self, batch, monitor_name, monitor_uid, replacement_uid):
        deadline = time.monotonic() + 600
        while time.monotonic() < deadline:
            metadata = batch.read_namespaced_cron_job(monitor_name, self.namespace).metadata
            assert metadata.uid == monitor_uid
            if metadata.labels["migrations.opensearch.org/rfs-monitor-workflow-uid"] == replacement_uid:
                break
            time.sleep(2)
        else:
            raise AssertionError(f"The replacement workflow did not claim the existing monitor {monitor_name}")

    def _wait_for_worker_settings(self, selector, tier_sizes):
        deadline = time.monotonic() + 600
        while time.monotonic() < deadline:
            workers = self.apps.list_namespaced_deployment(self.namespace, label_selector=selector).items
            current = {}
            for worker in workers:
                container = worker.spec.template.spec.containers[0]
                level = next(e.value for e in container.env if e.name == "MIGRATIONS_ROOT_LOG_LEVEL")
                current[int(worker.metadata.labels[TIER_LABEL])] = (
                    container.resources.requests["memory"], container.resources.limits["memory"], level)
            if current == {i: (size, size, "warn") for i, size in enumerate(tier_sizes)}:
                return
            time.sleep(2)
        raise AssertionError("Updated log levels did not reach every worker Deployment")

    def _wait_for_replacement_to_finish(self, replacement, timeout_seconds):
        # Watch from the submitted object's version, so the fixture can clean up a successful
        # workflow immediately without racing the assertion.
        events = watch.Watch().stream(
            self.custom.list_namespaced_custom_object, "argoproj.io", "v1alpha1", self.namespace, "workflows",
            field_selector=f"metadata.name={INNER_WORKFLOW_NAME}",
            resource_version=replacement["metadata"]["resourceVersion"],
            timeout_seconds=timeout_seconds)
        with closing(events):
            for event in events:
                workflow = event["object"]
                assert workflow["metadata"]["uid"] == replacement["metadata"]["uid"]
                phase = workflow.get("status", {}).get("phase")
                if phase in ("Succeeded", "Failed", "Error"):
                    assert phase == "Succeeded", workflow["status"].get("message")
                    break
            else:
                raise AssertionError("The replacement workflow did not finish")

    def _wait_for_cleanup(self, batch, monitor_name, selector, session):
        deadline = time.monotonic() + 300
        while time.monotonic() < deadline:
            monitors = batch.list_namespaced_cron_job(self.namespace, field_selector=f"metadata.name={monitor_name}")
            policy = self.core.list_namespaced_config_map(
                self.namespace, field_selector=f"metadata.name={session}-rfs-tier-policy")
            workers = self.apps.list_namespaced_deployment(self.namespace, label_selector=selector)
            if not (monitors.items or policy.items or workers.items):
                break
            time.sleep(5)
        else:
            raise AssertionError(f"Completed backfill still has runtime resources for {session}")

    def verify_clusters(self):
        self.verify_ordinary_indices_on_target()
        self.target_operations.check_doc_counts_match(
            cluster=self.target_cluster, expected_index_details={self.heavy_index: {"count": HEAVY_DOCS}},
            max_attempts=20, delay=6.0)


class Test0092NonOomCrashDoesNotEscalate(MemoryTierTestBase):
    """(c) A non-OOM hard crash (kill -9 of the worker JVM): the lease is recovered immediately
    by the same pod's next process (no waiting for natural expiry), and there is NO tier bump —
    a bare 137 without an OOMKilled reason is not OOM evidence."""

    def __init__(self, user_args: MATestUserArguments):
        super().__init__(user_args, "Memory-tier scaling: kill -9 recovers the lease with no tier bump.")
        # No heavy index for this scenario: just enough ordinary work to catch a worker mid-shard.
        self.killed = False

    def prepare_clusters(self):
        for index in self.ordinary_indices:
            self.source_operations.create_index(
                index_name=index, cluster=self.source_cluster,
                data=json.dumps({"settings": {"number_of_shards": 1, "number_of_replicas": 0}}))
            self._bulk_seed(index, ORDINARY_DOCS * 40)  # enough docs to not finish instantly
        self.source_operations.refresh_index(
            cluster=self.source_cluster, index_name=",".join(self.ordinary_indices))

    def prepare_workflow_snapshot_and_migration_config(self):
        config = self.backfill_config(max_memory="5600Mi", with_transform=False,
                                      initial_lease="PT30M")
        config["indexAllowlist"] = self.ordinary_indices
        self.workflow_snapshot_and_migration_config = [{
            "migrations": [{"documentBackfillConfig": config}]
        }]

    def _kill_one_worker(self):
        pods = self.core.list_namespaced_pod(
            self.namespace, label_selector=f"{COMPONENT_SELECTOR},{TIER_LABEL}=0").items
        running = [p for p in pods if p.status.phase == "Running"]
        if not running:
            return False
        pod = running[0].metadata.name
        # SIGKILL the worker JVM in place: the container restarts in the SAME pod, so the next
        # process's dirty-lease sweep (not natural lease expiry) must recover the lease.
        k8s_stream(self.core.connect_get_namespaced_pod_exec, pod, self.namespace,
                   container=BULK_LOADER_CONTAINER,
                   command=["/bin/sh", "-c", "pkill -9 java || kill -9 $(pidof java)"],
                   stderr=True, stdin=False, stdout=True, tty=False)
        logger.info("kill -9'd the worker JVM in pod %s", pod)
        return True

    def workflow_perform_migrations(self, timeout_seconds: int = 2400):
        if not self.workflow_name:
            raise ValueError("Workflow name is not available")
        if not self.imported_clusters:
            self.argo_service.resume_workflow(workflow_name=self.workflow_name)
        # Wait for a running tier-0 worker, kill it, then let the migration finish.
        kill_deadline = time.time() + 900
        while not self.killed and time.time() < kill_deadline:
            self.observe_tiers()
            self.killed = self._kill_one_worker()
            if not self.killed:
                time.sleep(10)
        assert self.killed, "never found a running tier-0 worker to kill"
        phase = self.wait_observing_tiers(timeout_seconds=timeout_seconds)
        # With a 30-minute initial lease, completing inside this window proves the lease was
        # recovered by the startup sweep rather than by natural expiration.
        assert phase == "Completed", f"expected Completed, got {phase}"
        if not self.imported_clusters:
            self.argo_service.wait_for_suspend(workflow_name=self.workflow_name,
                                               timeout_seconds=600)

    def verify_clusters(self):
        self.target_operations.check_doc_counts_match(
            cluster=self.target_cluster,
            expected_index_details={index: {"count": ORDINARY_DOCS * 40}
                                    for index in self.ordinary_indices},
            max_attempts=20, delay=6.0)
        escalated = {tier for active in self.tier_observations for tier in active if tier > 0}
        assert not escalated, \
            f"a non-OOM crash must never climb the memory ladder; saw tiers {escalated}"


class Test0093SingleFleetScalesDown(MemoryTierTestBase):
    """A fixed-memory Deployment sheds surplus workers while its two shards finish."""

    def __init__(self, user_args: MATestUserArguments):
        super().__init__(user_args, "Single fixed-memory RFS fleet scales down and completes.")

    def prepare_clusters(self):
        for index in self.ordinary_indices:
            self.source_operations.create_index(
                index_name=index, cluster=self.source_cluster,
                data=json.dumps({"settings": {"number_of_shards": 1, "number_of_replicas": 0}}))
            self._bulk_seed(index, ORDINARY_DOCS)
        self.source_operations.refresh_index(
            cluster=self.source_cluster, index_name=",".join(self.ordinary_indices))

    def prepare_workflow_snapshot_and_migration_config(self):
        config = self.backfill_config(max_memory="", memory_scaling=False, with_transform=False)
        config["indexAllowlist"] = self.ordinary_indices
        config["podReplicas"] = 4
        # Keep both shards running across a monitor tick, without inducing any memory pressure.
        config["docTransformerConfigBase64"] = convert_to_b64([_memory_hog_transform({}, per_doc_delay_ms=3000)])
        self.workflow_snapshot_and_migration_config = [{
            "migrations": [{"documentBackfillConfig": config}]
        }]

    def workflow_perform_migrations(self, timeout_seconds: int = 1800):
        if not self.workflow_name:
            raise ValueError("Workflow name is not available")
        if not self.imported_clusters:
            self.argo_service.resume_workflow(workflow_name=self.workflow_name)
        replica_counts = set()
        deadline = time.time() + timeout_seconds
        while time.time() < deadline:
            deployments = self.rfs_deployments()
            if deployments:
                assert len(deployments) == 1, f"expected one RFS deployment, saw {deployments}"
                name, (tier, replicas) = next(iter(deployments.items()))
                assert name.endswith("-rfs-t0") and tier == "0", f"unexpected fixed-memory tier {name}: {tier}"
                replica_counts.add(replicas)
            phase = self.snapshot_migration_status().get("phase", "")
            if phase in ("Completed", "Failed"):
                assert phase == "Completed", f"expected Completed, got {phase}"
                break
            time.sleep(10)
        else:
            raise AssertionError("fixed-memory backfill did not complete before the timeout")
        assert 4 in replica_counts and any(0 < n <= len(self.ordinary_indices) for n in replica_counts), \
            f"expected four replicas at startup and at most two before cleanup, observed {replica_counts}"
        if not self.imported_clusters:
            self.argo_service.wait_for_suspend(workflow_name=self.workflow_name,
                                               timeout_seconds=600)

    def verify_clusters(self):
        self.verify_ordinary_indices_on_target()


LADDER_INDICES = 30        # one 1-shard index per work item; enough for several tier-0 rounds
LADDER_DOCS = 90           # with the 1s per-doc delay, each shard runs ~1.5 minutes
LADDER_DOC_DELAY_MS = 1000  # per-document busy-wait so dashboards get readable runs
LADDER_TIER1_COUNT = 6     # discovered at random times, so tier 1 activates in waves
LADDER_TIER2_COUNT = 2
TIER1_RETAINED_MIB = 1300  # one allocation: overflows tier-0 heap (~1120MiB), fits tier 1 (~2240MiB)
TIER2_RETAINED_MIB = 2600  # one allocation: overflows tier-1 heap, fits tier 2 (~4480MiB)


class Test0094MemoryTierLadder(MemoryTierTestBase):
    """(e) Diversity ladder, sized for dashboard observation: thirty small dummy indices (one
    shard, 90 tiny docs each) created on an in-test source cluster. A per-document 1s delay makes
    every worker run ~1.5 minutes per shard, and per-index transform weights land six indices on
    tier 1 (1300MiB single allocation) and two on tier 2 (2600MiB), leaving twenty-two at tier 0.
    Acquisition order is random, so the heavy indices are discovered (and escalate) at scattered
    times across the ~10-20 minute run, giving the dashboards a varied fleet history to read
    (deliberately not asserted: the shape depends on discovery timing). Everything is created inside
    the test: no external snapshot, no bucket access, runs anywhere the full (with-clusters) tests run."""

    def __init__(self, user_args: MATestUserArguments):
        super().__init__(user_args, "Memory-tier scaling: thirty dummy indices spread across three tiers.")
        suffix = self.heavy_index.rsplit("memtier-heavy-", 1)[-1]
        self.ladder_indices = [f"memtier-{i:02d}-{suffix}" for i in range(LADDER_INDICES)]
        self.tier2_indices = self.ladder_indices[-LADDER_TIER2_COUNT:]
        heavy = self.ladder_indices[-(LADDER_TIER1_COUNT + LADDER_TIER2_COUNT):]
        self.tier1_indices = heavy[:LADDER_TIER1_COUNT]

    def prepare_clusters(self):
        for index in self.ladder_indices:
            self.source_operations.create_index(
                index_name=index, cluster=self.source_cluster,
                data=json.dumps({"settings": {"number_of_shards": 1, "number_of_replicas": 0}}))
            self._bulk_seed(index, LADDER_DOCS)
        self.source_operations.refresh_index(
            cluster=self.source_cluster, index_name=",".join(self.ladder_indices))

    def prepare_workflow_snapshot_and_migration_config(self):
        config = self.backfill_config(max_memory="5600Mi", with_transform=False)
        config["indexAllowlist"] = self.ladder_indices
        config["maxTotalPods"] = 6
        weights = {index: TIER1_RETAINED_MIB for index in self.tier1_indices}
        weights.update({index: TIER2_RETAINED_MIB for index in self.tier2_indices})
        config["docTransformerConfigBase64"] = convert_to_b64(
            [_memory_hog_transform(weights, per_doc_delay_ms=LADDER_DOC_DELAY_MS)])
        self.workflow_snapshot_and_migration_config = [{
            "migrations": [{"documentBackfillConfig": config}]
        }]

    def workflow_perform_migrations(self, timeout_seconds: int = 3600):
        if not self.workflow_name:
            raise ValueError("Workflow name is not available")
        if not self.imported_clusters:
            self.argo_service.resume_workflow(workflow_name=self.workflow_name)
        phase = self.wait_observing_tiers(timeout_seconds=timeout_seconds)
        assert phase == "Completed", f"expected Completed, got {phase}"
        if not self.imported_clusters:
            self.argo_service.wait_for_suspend(workflow_name=self.workflow_name,
                                               timeout_seconds=600)

    def verify_clusters(self):
        self.target_operations.check_doc_counts_match(
            cluster=self.target_cluster,
            expected_index_details={index: {"count": LADDER_DOCS}
                                    for index in self.ladder_indices},
            max_attempts=20, delay=6.0)

        observed_tiers = {tier for active in self.tier_observations for tier in active}
        assert {0, 1, 2} <= observed_tiers, \
            f"expected all of tiers 0, 1, 2 to activate; observed {self.tier_observations}"
        # Greedy, not lockstep: tier 0 kept running while at least one escalated fleet worked.
        assert any(0 in active and any(t > 0 for t in active)
                   for active in self.tier_observations), \
            f"tiers never ran in parallel: {self.tier_observations}"


CRASH_EVIDENCE_ANNOTATION = "migrations.opensearch.org/rfs-predecessor-crashes"
# The worker sweep's escalation log line: "Predecessor <id> died of OOM (<reason>) holding <item>;
# escalate to tier >= <n> applied".
ESCALATION_LOG_RE = re.compile(r"died of OOM \((\w+)\) holding (\S+); escalate to tier >= (\d+) applied")
# A heap larger than every tier's container: the JVM never refuses the memory-hog allocation, so the
# container exceeds its cgroup limit and the kernel kills it. (MaxRAMPercentage can't do this: it is
# capped at 100, and a heap capped at the container limit refuses the allocation, giving exit 3.)
KERNEL_OOM_JVM_ARGS = "-Xmx8g"


class Test0095MemoryTierKernelOomWitness(Test0094MemoryTierLadder):
    """(f) Kernel-OOM witness: the Test0094 ladder with KERNEL_OOM_JVM_ARGS, so every OOM is a kernel
    (cgroup) kill of the whole container, supervisor included, and nothing in the container can record
    why it died. Escalation then depends on the fleet monitor seeing the kubelet's OOMKilled record,
    annotating the pod with the dead launch's instance id, the downward-API file carrying that to the
    restarted supervisor, and the next worker's sweep escalating with OOMKilled as the reason."""

    def __init__(self, user_args: MATestUserArguments):
        super().__init__(user_args)
        self.description = "Memory-tier scaling: the ladder escalated only through kernel-OOM witness evidence."
        self.oom_killed_pods = set()
        self.witness_annotations = {}
        self.escalations = set()  # (reason, work item, destination tier)

    def prepare_workflow_snapshot_and_migration_config(self):
        super().prepare_workflow_snapshot_and_migration_config()
        config = self.workflow_snapshot_and_migration_config[0]["migrations"][0]["documentBackfillConfig"]
        config["jvmArgs"] = KERNEL_OOM_JVM_ARGS

    def observe_tiers(self):
        deployments = super().observe_tiers()
        self.observe_kernel_oom_witness()
        return deployments

    def observe_kernel_oom_witness(self):
        pods = self.core.list_namespaced_pod(self.namespace, label_selector=COMPONENT_SELECTOR).items
        for pod in pods:
            name = pod.metadata.name
            for status in (pod.status.container_statuses or []) if pod.status else []:
                terminated = status.last_state.terminated if status.last_state else None
                if status.name == BULK_LOADER_CONTAINER and terminated and terminated.reason == "OOMKilled":
                    self.oom_killed_pods.add(name)
            annotation = (pod.metadata.annotations or {}).get(CRASH_EVIDENCE_ANNOTATION)
            if annotation:
                self.witness_annotations[name] = annotation
            # The escalating sweep runs in the container after a kill, which a later kill makes the
            # previous one, so read both.
            for previous in (False, True):
                try:
                    logs = self.core.read_namespaced_pod_log(
                        name, self.namespace, container=BULK_LOADER_CONTAINER, previous=previous, tail_lines=2000)
                except ApiException:
                    continue
                for match in ESCALATION_LOG_RE.finditer(logs):
                    self.escalations.add((match.group(1), match.group(2), int(match.group(3))))

    def verify_clusters(self):
        super().verify_clusters()
        logger.info("Kernel-OOM witness: OOMKilled pods %s; annotations %s; escalations %s",
                    sorted(self.oom_killed_pods), self.witness_annotations, sorted(self.escalations))
        assert self.oom_killed_pods, \
            f"no worker was OOM-killed by the kernel; is {KERNEL_OOM_JVM_ARGS} reaching the workers?"
        annotated = self.oom_killed_pods & set(self.witness_annotations)
        assert annotated, \
            f"the monitor annotated none of the OOM-killed pods {sorted(self.oom_killed_pods)}"
        for pod, annotation in self.witness_annotations.items():
            outcomes = {entry.split("=", 1)[-1] for entry in annotation.split(",") if entry}
            assert outcomes == {"OOMKilled"}, f"{pod}: unexpected witness evidence {annotation!r}"
        assert self.escalations, "no escalation was observed in worker logs"
        reasons = {reason for reason, _, _ in self.escalations}
        # The heap never refuses an allocation, so a heap OOM (exit 3) means the override didn't apply
        # and the witness wasn't what moved the work.
        assert reasons == {"OOMKilled"}, \
            f"escalations not driven by kernel-OOM evidence: {sorted(self.escalations)}"
        assert {1, 2} <= {tier for _, _, tier in self.escalations}, \
            f"expected witness-driven escalations into tiers 1 and 2: {sorted(self.escalations)}"


class Test0096FixedMemoryBackfillPausesAndEnablesScaling(Test0091MemoryTierExhaustionPausesAndResumes):
    """Exhaust tier zero, enable memoryScaling, and resume from the same shard checkpoints."""

    initial_limit = TIER0_MEMORY
    initial_scaling = False
