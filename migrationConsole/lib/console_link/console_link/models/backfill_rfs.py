from dataclasses import dataclass
from datetime import datetime, timezone
from itertools import chain
import json
import os
from typing import Dict, List, Optional


import requests

from console_link.models.step_state import StepStateWithPause
from console_link.models.backfill_base import (Backfill, BackfillOverallStatus, BackfillStatus,
                                               DeepStatusNotYetAvailable, ShardFailedDocuments)
from console_link.models.client_options import ClientOptions
from console_link.models.cluster import Cluster, HttpMethod
from console_link.models.schema_tools import contains_one_of
from console_link.models.command_result import CommandResult
from console_link.models.kubectl_runner import DeploymentStatus, KubectlRunner

from cerberus import Validator

import logging

logger = logging.getLogger(__name__)

WORKING_STATE_INDEX = ".migrations_working_state"
JSON_HEADERS = {"Content-Type": "application/json"}
# Every status search names the same copy of the working-state index (it has a replica), so the queries
# behind one status, and successive statuses, never see that index at different points in time.
STATUS_SEARCH_PREFERENCE = "migration-console-status"


def search_path(index_name: str) -> str:
    """Every status search also refuses partial results: the cluster fails it rather than answering from the shards
    that responded, since a count over part of the working state reads as less work than there is."""
    return f"/{index_name}/_search?preference={STATUS_SEARCH_PREFERENCE}&allow_partial_search_results=false"


DOCKER_RFS_SCHEMA = {
    "type": "dict",
    "nullable": True,
    "schema": {
        "socket": {"type": "string", "required": False}
    }
}


K8S_RFS_SCHEMA = {
    "type": "dict",
    "schema": {
        "namespace": {"type": "string", "required": True},
        "deployment_name": {"type": "string", "required": True}
    }
}

# Argo supplies a one-entry policy for a fixed-memory backfill.
# tiers[n] is tier n's memory quantity; the deployment for tier n is <deployment_name>-t<n>.
MEMORY_SCALING_SCHEMA = {
    "type": "dict",
    "required": False,
    "schema": {
        "tiers": {"type": "list", "required": True, "schema": {"type": "string"}},
        "max_total_pods": {"type": "integer", "min": 1},
    }
}

RFS_BACKFILL_SCHEMA = {
    "reindex_from_snapshot": {
        "type": "dict",
        "schema": {
            "docker": DOCKER_RFS_SCHEMA,
            "k8s": K8S_RFS_SCHEMA,
            "snapshot_name": {"type": "string", "required": False},
            "snapshot_repo": {"type": "string", "required": False},
            "session_name": {"type": "string", "required": False},
            "backfill_session_name": {"type": "string", "required": False},
            "scale": {"type": "integer", "required": False, "min": 1},
            "memory_scaling": MEMORY_SCALING_SCHEMA
        },
        "check_with": contains_one_of({'docker', 'k8s'}),
    }
}


class RFSBackfill(Backfill):
    def __init__(self, config: Dict) -> None:
        super().__init__(config)

        v = Validator(RFS_BACKFILL_SCHEMA)
        if not v.validate(self.config):
            raise ValueError("Invalid config file for RFS backfill", v.errors)

    def create(self, *args, **kwargs) -> CommandResult:
        return CommandResult(1, "no-op")

    def start(self, *args, **kwargs) -> CommandResult:
        raise NotImplementedError()

    def stop(self, *args, **kwargs) -> CommandResult:
        raise NotImplementedError()

    def get_status(self, *args, **kwargs) -> CommandResult:
        raise NotImplementedError()

    def scale(self, units: int, *args, **kwargs) -> CommandResult:
        raise NotImplementedError()


class DockerRFSBackfill(RFSBackfill):
    def __init__(self, config: Dict, target_cluster: Cluster) -> None:
        super().__init__(config)
        self.target_cluster = target_cluster
        self.docker_config = self.config["reindex_from_snapshot"]["docker"]

    def pause(self, pipeline_name=None) -> CommandResult:
        raise NotImplementedError()

    def get_status(self, *args, **kwargs) -> CommandResult:
        return CommandResult(True, (BackfillStatus.RUNNING, "This is my running state message"))

    def scale(self, units: int, *args, **kwargs) -> CommandResult:
        raise NotImplementedError()

    def archive(self, *args, **kwargs) -> CommandResult:
        raise NotImplementedError()

    def build_backfill_status(self, has_failed_documents: Optional[bool] = None, *args) -> BackfillStatus:
        raise NotImplementedError()


class MemoryScalingBackfillStatus(BackfillOverallStatus):
    """BackfillOverallStatus plus the memory-tier-scaling fields.

    The orchestrated fleet supplies its tier table, including a single fixed tier.
    total = shard_complete + shard_in_progress + shard_waiting +
    shard_awaiting_memory; shard_waiting keeps its exact pre-feature meaning
    (eligible-and-unclaimed) for existing consumers.
    """
    shard_awaiting_memory: Optional[int] = None
    workers: Optional[Dict] = None
    memory_scaling: Optional[Dict] = None
    shards_blocked_by_max_memory: int = 0
    message: Optional[str] = None


class RfsWorkersInProgress(Exception):
    def __init__(self):
        super().__init__("RFS Workers are still in progress")


class WorkingIndexDoesntExist(Exception):
    def __init__(self, index_name: str):
        super().__init__(f"The working state index '{index_name}' does not exist")


class K8sRFSBackfill(RFSBackfill):
    def __init__(self, config: Dict, target_cluster: Cluster, client_options: Optional[ClientOptions] = None) -> None:
        super().__init__(config)
        self.client_options = client_options
        self.target_cluster = target_cluster
        self.default_scale = self.config["reindex_from_snapshot"].get("scale", 5)

        self.k8s_config = self.config["reindex_from_snapshot"]["k8s"]
        self.namespace = self.k8s_config["namespace"]
        self.deployment_name = self.k8s_config["deployment_name"]
        self.memory_scaling = self.config["reindex_from_snapshot"].get("memory_scaling")
        worker = f"{self.deployment_name}-t0" if self.memory_scaling else self.deployment_name
        self.kubectl_runner = KubectlRunner(namespace=self.namespace, deployment_name=worker)

    def _retrieve_tier_deployment_statuses(self) -> Dict[int, Optional[DeploymentStatus]]:
        """Per-tier DeploymentStatus for <deployment_name>-t<n>; None where the tier has no fleet."""
        statuses: Dict[int, Optional[DeploymentStatus]] = {}
        for tier in range(len(self.memory_scaling["tiers"])):
            runner = KubectlRunner(namespace=self.namespace,
                                   deployment_name=f"{self.deployment_name}-t{tier}")
            statuses[tier] = runner.retrieve_deployment_status()
        return statuses

    def start(self, *args, **kwargs) -> CommandResult:
        logger.info(f"Starting RFS backfill by setting desired count to {self.default_scale} instances")
        return self.kubectl_runner.perform_scale_command(replicas=self.default_scale)

    def pause(self, *args, **kwargs) -> CommandResult:
        logger.info("Pausing RFS backfill by setting desired count to 0 instances")
        return self.kubectl_runner.perform_scale_command(replicas=0)

    def stop(self, *args, **kwargs) -> CommandResult:
        logger.info("Stopping RFS backfill by setting desired count to 0 instances")
        return self.kubectl_runner.perform_scale_command(replicas=0)

    def scale(self, units: int, *args, **kwargs) -> CommandResult:
        logger.info(f"Scaling RFS backfill by setting desired count to {units} instances")
        return self.kubectl_runner.perform_scale_command(replicas=units)

    def archive(self, *args, archive_dir_path: str = None, archive_file_name: str = None, **kwargs) -> CommandResult:
        deployment_status = self.kubectl_runner.retrieve_deployment_status()
        return perform_archive(target_cluster=self.target_cluster,
                               deployment_status=deployment_status,
                               archive_dir_path=archive_dir_path,
                               archive_file_name=archive_file_name)

    def _get_memory_scaling_status(self, has_failed_documents: Optional[bool]) -> CommandResult:
        try:
            result = self.build_backfill_status(has_failed_documents=has_failed_documents)
        except DeepStatusNotYetAvailable:
            return CommandResult(True, (BackfillStatus.STARTING, "Waiting for RFS shard setup"))
        if result.shards_blocked_by_max_memory:
            return CommandResult(True, (BackfillStatus.PAUSED, result.message))
        workers = result.workers
        status = BackfillStatus.STOPPED
        if workers["running"]:
            status = BackfillStatus.RUNNING if workers["desired"] else BackfillStatus.TERMINATING
        elif workers["pending"] or workers["desired"]:
            status = BackfillStatus.STARTING
        return CommandResult(True, (status, format_shard_status(result)))

    def get_status(self, *args, has_failed_documents: Optional[bool] = None, **kwargs) -> CommandResult:
        if self.memory_scaling:
            return self._get_memory_scaling_status(has_failed_documents)
        logger.info("Getting status of RFS backfill")
        deployment_status = self.kubectl_runner.retrieve_deployment_status()
        if not deployment_status:
            return CommandResult(False, "Failed to get deployment status for RFS backfill")

        # Always perform deep check for K8s
        logger.info("config=" + str(self.config))
        session_name = self.config["reindex_from_snapshot"].get("backfill_session_name", "")
        logger.info(f"Using backfill_session_name for deep check: '{session_name}'")
        try:
            shard_status = get_detailed_status(target_cluster=self.target_cluster, session_name=session_name,
                                               has_failed_documents=has_failed_documents)
        except Exception:
            logger.exception(f"Failed to get detailed status for session '{session_name}'")
            shard_status = None
        
        status_parts = [
            f"Pods - Running: {deployment_status.running}, "
            f"Pending: {deployment_status.pending}, Desired: {deployment_status.desired}"
        ]
        if shard_status:
            status_parts.append(shard_status)
        
        status_str = "\n".join(status_parts)

        if deployment_status.terminating > 0 and deployment_status.desired == 0:
            return CommandResult(True, (BackfillStatus.TERMINATING, status_str))
        if deployment_status.running > 0:
            return CommandResult(True, (BackfillStatus.RUNNING, status_str))
        if deployment_status.pending > 0:
            return CommandResult(True, (BackfillStatus.STARTING, status_str))
        return CommandResult(True, (BackfillStatus.STOPPED, status_str))

    def build_backfill_status(self, has_failed_documents: Optional[bool] = None) -> BackfillOverallStatus:
        # Get backfill_session_name from config
        session_name = self.config["reindex_from_snapshot"].get("backfill_session_name", "")
        if self.memory_scaling:
            tier_statuses = self._retrieve_tier_deployment_statuses()
            active_workers = any(s is not None and s.desired != 0 for s in tier_statuses.values())
        else:
            deployment = self.kubectl_runner.retrieve_deployment_status()
            # A failed lookup does not imply that the migration is paused.
            active_workers = deployment is None or deployment.desired != 0
        base = get_detailed_status_obj(target_cluster=self.target_cluster,
                                       session_name=session_name,
                                       active_workers=active_workers,
                                       has_failed_documents=has_failed_documents)
        if not self.memory_scaling:
            return base
        return build_memory_scaling_status(
            base=base,
            target_cluster=self.target_cluster,
            session_name=session_name,
            memory_scaling_config=self.memory_scaling,
            tier_statuses=tier_statuses)


def get_detailed_status(target_cluster: Cluster, session_name: str,
                        has_failed_documents: Optional[bool] = None) -> Optional[str]:
    values = get_detailed_status_obj(target_cluster=target_cluster,
                                     session_name=session_name,
                                     active_workers=True,  # Assume active workers
                                     has_failed_documents=has_failed_documents)
    return format_shard_status(values)


def format_shard_status(values: BackfillOverallStatus) -> str:
    # Check if shards are initializing
    if (values.shard_total is None and values.shard_complete is None and
            values.shard_in_progress is None and values.shard_waiting is None):
        return "Shards are initializing"

    eta_str = _format_duration_ms(values.eta_ms) if values.eta_ms else "N/A"
    start_time = values.started.isoformat(sep=" ", timespec="seconds") if values.started else ''
    finish_time = values.finished.isoformat(sep=" ", timespec="seconds") if values.finished else ''
    lines = [
        f"Backfill status: {values.status.value}",
        f"Start time: {start_time}",
        f"Finished time: {finish_time}",
        f"Percent completed: {values.percentage_completed:.1f}%",
        f"Estimated time to completion: {eta_str}",
        f"Total shards: {values.shard_total}",
        f"Completed shards: {values.shard_complete}",
        f"In progress shards: {values.shard_in_progress}",
        f"Waiting shards: {values.shard_waiting}",
    ]
    if values.failed_documents_count_error:
        lines.append(f"Failed documents: couldn't be counted ({values.failed_documents_count_error})")
    elif values.documents_failed is not None:
        lines.append(f"Failed documents: {values.documents_failed} (non-retryable "
                     f"{values.documents_failed_non_retryable}, retries exhausted "
                     f"{values.documents_failed_retries_exhausted})")
    for shard in values.shards_with_failures or []:
        lines.append(f"  {shard.index} shard {shard.shard}: {shard.non_retryable + shard.retries_exhausted} "
                     f"(non-retryable {shard.non_retryable}, retries exhausted {shard.retries_exhausted})")
    return "\n".join(lines)


def _format_duration_ms(millis: float) -> str:
    """Format milliseconds as human-readable duration."""
    seconds = int(millis / 1000)
    minutes, seconds = divmod(seconds, 60)
    hours, minutes = divmod(minutes, 60)
    return f"{hours}h {minutes}m {seconds}s"


def _get_shard_setup_started_epoch(cluster, index_name: str) -> Optional[int]:
    """
    Try to read the special shard_setup doc and take its completedAt (epoch seconds) as 'started'.
    Returns None if not present.
    """
    try:
        resp = cluster.call_api(f"/{index_name}/_doc/shard_setup")
        body = resp.json()
        src = body.get("_source") or {}
        started_epoch = src.get("completedAt")
        if isinstance(started_epoch, (int, float)) and started_epoch > 0:
            return int(started_epoch)
    except requests.exceptions.RequestException as e:
        logger.debug(f"shard_setup doc not available: {e}")
    except Exception as e:
        logger.debug(f"Failed to parse shard_setup doc: {e}")
    return None


def _get_max_completed_epoch(cluster, index_name: str) -> Optional[int]:
    """
    Return the maximum completedAt (epoch seconds) across all docs.
    Only used once we've confirmed everything is completed.
    """
    body = {
        "size": 0,
        "aggs": {"max_completed": {"max": {"field": "completedAt"}}},
        "query": {"exists": {"field": "completedAt"}},
    }
    val = _search(cluster, index_name, body).get("aggregations", {}).get("max_completed", {}).get("value")
    return int(val) if isinstance(val, (int, float)) and val > 0 else None


def _estimate_eta_ms_from_shards(started_epoch: Optional[int], pct: float) -> Optional[float]:
    """
    Simple ETA based on shard completion rate:
      remaining_time ~= elapsed * ((100 - pct) / pct)
    """
    if not started_epoch:
        return None
    if pct <= 0.0 or pct >= 100.0:
        return None
    now = datetime.now(timezone.utc).timestamp()
    elapsed_sec = max(now - started_epoch, 0.001)
    remaining_factor = (100.0 - pct) / pct
    return elapsed_sec * remaining_factor * 1000.0


@dataclass
class ShardStatusCounts:
    total: int = 0
    completed: int = 0
    incomplete: int = 0
    in_progress: int = 0
    unclaimed: int = 0


def working_state_index(session_name: Optional[str]) -> str:
    return f"{WORKING_STATE_INDEX}_{session_name}" if session_name else WORKING_STATE_INDEX


def _get_shard_status_counts(target_cluster: Cluster, index_name: str) -> ShardStatusCounts:
    values = {key: count_work_items(query, target_cluster, index_name)
              for key, query in generate_progress_queries().items()}
    counts = ShardStatusCounts(
        total=values["total"],
        completed=values["completed"],
        incomplete=values["incomplete"],
        in_progress=values["in progress"],
        unclaimed=values["unclaimed"],
    )
    if counts.incomplete and counts.completed >= counts.total:
        # The independent progress reads crossed a checkpoint update. Retry before committing completion.
        raise RuntimeError("RFS shard counts changed during the status check")
    return counts


def get_detailed_status_obj(target_cluster: Cluster,
                            session_name: str = None,
                            active_workers: bool = True,
                            has_failed_documents: Optional[bool] = None) -> BackfillOverallStatus:
    # Check whether the working state index exists. If not, we can't run queries.
    index_to_check = working_state_index(session_name)
    logger.info("Checking status for index: " + index_to_check)
    try:
        target_cluster.call_api("/" + index_to_check)
    except requests.exceptions.RequestException as e:
        logger.debug(f"Working state index does not yet exist, deep status checks can't be performed. {e}")
        raise DeepStatusNotYetAvailable
    _refresh_working_state(target_cluster, index_to_check)

    # Check shard_setup separately
    shard_setup_query = generate_shard_setup_query()
    shard_setup_completed = parse_shard_setup_response(shard_setup_query, target_cluster, index_to_check)
    
    if not shard_setup_completed:
        # Shards are still initializing, return minimal status
        return BackfillOverallStatus(
            status=StepStateWithPause.RUNNING,
            percentage_completed=0.0,
            eta_ms=None,
            started=None,
            finished=None,
            shard_total=None,
            shard_complete=None,
            shard_in_progress=None,
            shard_waiting=None
        )

    counts = _get_shard_status_counts(target_cluster, index_to_check)

    # started: read shard_setup.completedAt if available
    started_epoch = _get_shard_setup_started_epoch(target_cluster, index_to_check)
    started_iso = datetime.fromtimestamp(started_epoch, tz=timezone.utc).isoformat() if started_epoch else None

    # Counted after the progress queries, against the same copy, so a status that reports every shard
    # done includes the failures those shards' last work items committed.
    failure_fields = _failed_document_fields(target_cluster, index_to_check)
    failed_documents = failure_fields.get("documents_failed")

    # finished: only if everything is done, take max completedAt
    finished_iso, percentage_completed, eta_ms, status = compute_dervived_values(
        target_cluster, index_to_check, counts.total, counts.completed, started_epoch, active_workers,
        has_failed_documents, failed_documents=failed_documents,
        failed_documents_counted=failed_documents is not None)

    return BackfillOverallStatus(
        status=status,
        percentage_completed=percentage_completed,
        eta_ms=eta_ms,
        started=started_iso,
        finished=finished_iso,
        shard_total=counts.total,
        shard_complete=counts.completed,
        shard_in_progress=counts.in_progress,
        shard_waiting=counts.unclaimed,
        **failure_fields,
    )


def compute_dervived_values(target_cluster, index_to_check, total, completed, started_epoch, active_workers: bool,
                            has_failed_documents: Optional[bool] = None, failed_documents: Optional[int] = None,
                            failed_documents_counted: bool = True):
    """``has_failed_documents`` is None only when the stream was not configured, so never
    consulted; an unreadable stream raises upstream rather than arriving here as None.
    ``failed_documents`` is the count the work items committed, so it sees failures even when no
    stream is configured. ``failed_documents_counted`` is False when that count couldn't be read."""
    # Consider it completed if there's nothing to do (total = 0) or we've completed all shards
    if total == 0 or (total > 0 and completed >= total):
        if not failed_documents_counted:
            # Every shard is done, but whether it finished with errors isn't known yet. Report it still running,
            # so nothing records it finished (the RFS monitor commits only Completed/CompletedWithErrors).
            return None, 100.0, None, StepStateWithPause.RUNNING
        return (_finished_iso(target_cluster, index_to_check), 100.0, None,
                _finished_status(has_failed_documents, failed_documents))
    percentage_completed = (completed / total * 100.0) if total > 0 else 0.0
    if not active_workers:
        return None, percentage_completed, None, StepStateWithPause.PAUSED
    return (None, percentage_completed, _estimate_eta_ms_from_shards(started_epoch, percentage_completed),
            StepStateWithPause.RUNNING)


def _finished_iso(target_cluster, index_to_check) -> str:
    """When the last shard completed, or now if no shard records it."""
    max_completed_epoch = _get_max_completed_epoch(target_cluster, index_to_check)
    finished = (datetime.fromtimestamp(max_completed_epoch, tz=timezone.utc) if max_completed_epoch
                else datetime.now(timezone.utc))
    return finished.isoformat()


def _finished_status(has_failed_documents: Optional[bool], failed_documents: Optional[int]) -> StepStateWithPause:
    # Only a definite True or a positive count downgrades to CompletedWithErrors; None means not consulted.
    if has_failed_documents is True or (failed_documents or 0) > 0:
        return StepStateWithPause.COMPLETED_WITH_ERRORS
    return StepStateWithPause.COMPLETED


# Each work item RFS commits records, under committed_metrics, the documents it gave up on. A work item
# covers its own range of one shard, and its metrics are written once (OpenSearchWorkCoordinator rejects
# replacing them), so summing every work item's is exact on every refresh. It lags only the items in flight.
FAILURE_METRICS = "committed_metrics.metrics.failures"
FAILED_SHARDS_PAGE_SIZE = 500


@dataclass
class FailedDocumentCounts:
    non_retryable: int
    retries_exhausted: int
    shards: List[ShardFailedDocuments]

    @property
    def total(self) -> int:
        return self.non_retryable + self.retries_exhausted


class FailedDocumentCountUnavailable(Exception):
    """The working state couldn't be queried for failed documents, so how many there are isn't known."""


def get_failed_document_counts(cluster: Cluster, index_name: str) -> FailedDocumentCounts:
    """Failed documents summed over every committed work item, overall and per shard. Raises
    FailedDocumentCountUnavailable rather than reporting a count it couldn't read."""
    try:
        response = _search(cluster, index_name, {
            "size": 0,
            "query": {"exists": {"field": "committed_metrics"}},
            "aggs": _failure_sums(),
        })
        totals = response["aggregations"]
        shards = _shards_with_failures(cluster, index_name)
    except Exception as e:
        logger.warning(f"Could not count failed documents in {index_name}: {e}")
        raise FailedDocumentCountUnavailable(f"{type(e).__name__}: {e}") from e
    return FailedDocumentCounts(non_retryable=_sum_value(totals, "non_retryable"),
                                retries_exhausted=_sum_value(totals, "retries_exhausted"),
                                shards=shards)


def _failed_document_fields(cluster: Cluster, index_name: str) -> dict:
    """BackfillOverallStatus's failed-document fields: the counts, or, when they couldn't be taken, only why."""
    try:
        failures = get_failed_document_counts(cluster, index_name)
    except FailedDocumentCountUnavailable as e:
        return {"failed_documents_count_error": str(e)}
    return {"documents_failed": failures.total,
            "documents_failed_non_retryable": failures.non_retryable,
            "documents_failed_retries_exhausted": failures.retries_exhausted,
            "shards_with_failures": failures.shards}


def _refresh_working_state(cluster: Cluster, index_name: str) -> None:
    """Make every committed work item searchable before the status reads it: RFS refreshes the index only
    for its own checks, and it's created with a 30s refresh interval. Best effort: without it the status
    just lags by up to that interval."""
    try:
        cluster.call_api(f"/{index_name}/_refresh", method=HttpMethod.POST)
    except Exception as e:
        logger.warning(f"Could not refresh {index_name}; status may lag recent work items: {e}")


def _search(cluster: Cluster, index_name: str, body: dict) -> dict:
    """A search that fails outright, partly (a shard failed) or by timing out raises: a count or sum over part of
    the working state would undercount."""
    response = cluster.call_api(search_path(index_name), method=HttpMethod.POST, data=json.dumps(body),
                                headers=JSON_HEADERS).json()
    shards = response.get("_shards") or {}
    if response.get("timed_out") or shards.get("failed"):
        raise RuntimeError(f"incomplete search of {index_name}: timed_out={response.get('timed_out')}, "
                           f"_shards={shards}")
    return response


def _failure_sums() -> dict:
    return {"non_retryable": {"sum": {"field": f"{FAILURE_METRICS}.nonRetryable"}},
            "retries_exhausted": {"sum": {"field": f"{FAILURE_METRICS}.retryableExhausted"}}}


def _sum_value(aggregations: dict, name: str) -> int:
    return int((aggregations.get(name) or {}).get("value") or 0)


def _shards_with_failures(cluster: Cluster, index_name: str) -> List[ShardFailedDocuments]:
    """Every shard with a failed document, most failures first. Only work items that failed something are
    grouped, so this stays small however many shards the migration has."""
    query = {"bool": {"should": [{"range": {f"{FAILURE_METRICS}.nonRetryable": {"gt": 0}}},
                                 {"range": {f"{FAILURE_METRICS}.retryableExhausted": {"gt": 0}}}],
                      "minimum_should_match": 1}}
    shards = []
    after_key = None
    while True:
        composite = {"size": FAILED_SHARDS_PAGE_SIZE,
                     "sources": [{"index": {"terms": {"field": "committed_metrics.indexName"}}},
                                 {"shard": {"terms": {"field": "committed_metrics.shardNumber"}}}]}
        if after_key:
            composite["after"] = after_key
        page = _search(cluster, index_name, {"size": 0, "query": query, "aggs": {
            "shards": {"composite": composite, "aggs": _failure_sums()}}})["aggregations"]["shards"]
        for bucket in page["buckets"]:
            shards.append(ShardFailedDocuments(index=bucket["key"]["index"], shard=int(bucket["key"]["shard"]),
                                               non_retryable=_sum_value(bucket, "non_retryable"),
                                               retries_exhausted=_sum_value(bucket, "retries_exhausted")))
        after_key = page.get("after_key")
        if len(page["buckets"]) < FAILED_SHARDS_PAGE_SIZE or not after_key:
            break
    return sorted(shards, key=lambda s: (-(s.non_retryable + s.retries_exhausted), s.index, s.shard))


def count_query(filter_query):
    """Counts every matching work item. Without track_total_hits, hits.total stops at 10,000, so a migration with
    more work items than that would read as finished once 10,000 had completed. The total and completed queries
    leave out work items that a successor replaced, so each counts one work item per shard."""
    return {"size": 0, "track_total_hits": True, "query": filter_query}


def generate_progress_queries():
    current_epoch_seconds = int(datetime.now(timezone.utc).timestamp())
    total_query = count_query({"bool": {"must_not": [{"match": {"_id": "shard_setup"}},
                                                     {"exists": {"field": "successor_items"}}]}})
    complete_query = count_query({"bool": {"must": [{"exists": {"field": "completedAt"}}],
                                           "must_not": [{"match": {"_id": "shard_setup"}},
                                                        {"exists": {"field": "successor_items"}}]}})
    incomplete_query = count_query({"bool": {"must_not": [{"exists": {"field": "completedAt"}},
                                                          {"match": {"_id": "shard_setup"}}]}})
    in_progress_query = count_query({"bool": {"must": [
        {"range": {"expiration": {"gte": current_epoch_seconds}}},
        {"bool": {"must_not": [{"exists": {"field": "completedAt"}},
                               {"match": {"_id": "shard_setup"}}]}}
    ]}})
    unclaimed_query = count_query({"bool": {"must": [
        {"range": {"expiration": {"lt": current_epoch_seconds}}},
        {"bool": {"must_not": [{"exists": {"field": "completedAt"}},
                               {"match": {"_id": "shard_setup"}}]}}
    ]}})
    return {
        "total": total_query,
        "completed": complete_query,
        "incomplete": incomplete_query,
        "in progress": in_progress_query,
        "unclaimed": unclaimed_query
    }


def generate_shard_setup_query():
    return {"query": {"match": {"_id": "shard_setup"}}}


# ── Memory-tier scaling (all of this is reached only when memory_scaling is configured) ──────────

def generate_awaiting_memory_query(max_active_tier: int):
    """Incomplete, unclaimed items whose requiredMemoryTier exceeds every active fleet's tier.

    A missing requiredMemoryTier IS tier 0, so when any fleet is active (max_active_tier >= 0)
    the plain range query is correct: missing-field docs never match a range. With no active
    fleet at all, every unclaimed item is awaiting a fleet.
    """
    current_epoch_seconds = int(datetime.now(timezone.utc).timestamp())
    must = [{"range": {"expiration": {"lt": current_epoch_seconds}}}]
    if max_active_tier >= 0:
        must.append({"range": {"requiredMemoryTier": {"gt": max_active_tier}}})
    return {
        "size": 0,
        "track_total_hits": True,
        "query": {"bool": {
            "must": must,
            "must_not": [{"exists": {"field": "completedAt"}}, {"ids": {"values": ["shard_setup"]}}],
        }},
    }


def count_memory_blocked_shards(cluster: Cluster, index_name: str, max_tier: int) -> int:
    """Count distinct shards only if *all* unfinished items are unleased and above the ceiling."""
    now = int(datetime.now(timezone.utc).timestamp())
    search = {
        "size": 1000,
        "_source": ["requiredMemoryTier", "expiration"],
        "query": {"bool": {"must_not": [{"exists": {"field": "completedAt"}}, {"ids": {"values": ["shard_setup"]}}]}},
    }
    shards = set()
    for hit in chain.from_iterable(cluster.scroll_hit_pages(index_name, search)):
        source = hit["_source"]
        if source.get("requiredMemoryTier", 0) <= max_tier or source.get("expiration", 0) >= now:
            return 0
        # Continuations share the encoded index and shard number, but have different start offsets.
        index, shard, _offset = hit["_id"].rsplit("__", 2)
        shards.add((index, int(shard)))
    return len(shards)


def live_lease_holders_by_tier(cluster: Cluster, index_name: str, now: int) -> Dict[int, list]:
    """Read all current lease holders. A partial list is unsafe for the monitor's scale-down."""
    search = {
        "size": 1000,
        "_source": ["leaseHolderId", "requiredMemoryTier"],
        "query": {"bool": {
            "must": [{"range": {"expiration": {"gte": now}}}],
            "must_not": [{"exists": {"field": "completedAt"}}],
        }},
    }
    holders: Dict[int, list] = {}
    for hit in chain.from_iterable(cluster.scroll_hit_pages(index_name, search)):
        source = hit["_source"]
        if source.get("leaseHolderId"):
            tier = int(source.get("requiredMemoryTier") or 0)
            holders.setdefault(tier, []).append(source["leaseHolderId"])
    return holders


def count_busy_pods_by_tier(target_cluster: Cluster, index_name: str) -> Dict[int, int]:
    now = int(datetime.now(timezone.utc).timestamp())
    try:
        holders = live_lease_holders_by_tier(target_cluster, index_name, now)
    except Exception as e:  # noqa: BLE001
        logger.error("Failed to count busy pods: %s", e)
        return {}
    return {tier: len({holder.rsplit("_", 1)[0] for holder in ids}) for tier, ids in holders.items()}


def _aggregate_worker_counts(tier_statuses: Dict[int, Optional[DeploymentStatus]]) -> dict:
    workers = {"desired": 0, "running": 0, "pending": 0}
    for status in tier_statuses.values():
        if status is None:
            continue
        workers["desired"] += status.desired or 0
        workers["running"] += status.running or 0
        workers["pending"] += status.pending or 0
    return workers


def _active_tier_list(tier_statuses: Dict[int, Optional[DeploymentStatus]],
                      busy_by_tier: Dict[int, int]) -> list:
    return [{"tier": tier, "replicas": status.desired or 0, "busy": busy_by_tier.get(tier, 0)}
            for tier, status in sorted(tier_statuses.items())
            if status and (status.desired or status.running or status.pending or busy_by_tier.get(tier))]


def build_memory_scaling_status(base: BackfillOverallStatus,
                                target_cluster: Cluster,
                                session_name: str,
                                memory_scaling_config: dict,
                                tier_statuses: Dict[int, Optional[DeploymentStatus]]
                                ) -> "MemoryScalingBackfillStatus":
    """Include worker demand and ceiling pauses for an orchestrated backfill."""
    index_name = working_state_index(session_name)
    tiers = memory_scaling_config["tiers"]
    max_tier = len(tiers) - 1
    active_tiers = [t for t, s in tier_statuses.items() if s is not None and s.desired > 0]
    max_active_tier = max(active_tiers) if active_tiers else -1

    awaiting = count_work_items(generate_awaiting_memory_query(max_active_tier), target_cluster, index_name)
    shard_waiting = base.shard_waiting
    if shard_waiting is not None:
        shard_waiting = max(0, shard_waiting - awaiting)

    workers = _aggregate_worker_counts(tier_statuses)
    active = _active_tier_list(tier_statuses, count_busy_pods_by_tier(target_cluster, index_name))
    blocked = 0
    if awaiting and base.shard_in_progress == 0:
        blocked = count_memory_blocked_shards(target_cluster, index_name, max_tier)
    message = None
    if blocked:
        subject = "1 shard needs" if blocked == 1 else f"{blocked} shards need"
        message = (f"Backfill paused. {subject} more than the configured {tiers[-1]} maximum. "
                   f"Set memoryScaling.maxMemory above {tiers[-1]} with workflow configure edit, "
                   "then run workflow submit.")

    return MemoryScalingBackfillStatus(
        **base.model_dump(exclude={"status", "eta_ms", "shard_waiting"}),
        status=StepStateWithPause.PAUSED if blocked else base.status,
        eta_ms=None if blocked else base.eta_ms,
        shard_waiting=shard_waiting,
        shard_awaiting_memory=awaiting,
        workers=workers,
        memory_scaling={
            "tiers": tiers,
            "max_total_pods": memory_scaling_config.get("max_total_pods"),
            "active": active,
        },
        shards_blocked_by_max_memory=blocked,
        message=message,
    )


def perform_archive(target_cluster: Cluster,
                    deployment_status: DeploymentStatus,
                    archive_dir_path: str = None,
                    archive_file_name: str = None) -> CommandResult:
    logger.info("Confirming there are no currently in-progress workers")
    if deployment_status.running > 0 or deployment_status.pending > 0 or deployment_status.desired > 0:
        return CommandResult(False, RfsWorkersInProgress())

    try:
        backup_path = get_working_state_index_backup_path(archive_dir_path, archive_file_name)
        logger.info(f"Backing up working state index to {backup_path}")
        backup_working_state_index(target_cluster, WORKING_STATE_INDEX, backup_path)
        logger.info("Working state index backed up successful")

        logger.info("Cleaning up working state index on target cluster")
        target_cluster.call_api(
            f"/{WORKING_STATE_INDEX}",
            method=HttpMethod.DELETE,
            params={"ignore_unavailable": "true"}
        )
        logger.info("Working state index cleaned up successful")
        return CommandResult(True, backup_path)
    except requests.HTTPError as e:
        if e.response.status_code == 404:
            return CommandResult(False, WorkingIndexDoesntExist(WORKING_STATE_INDEX))
        return CommandResult(False, e)


def get_working_state_index_backup_path(archive_dir_path: str = None, archive_file_name: str = None) -> str:
    shared_logs_dir = os.getenv("SHARED_LOGS_DIR_PATH", None)
    if archive_dir_path:
        backup_dir = archive_dir_path
    elif shared_logs_dir is None:
        backup_dir = "./backfill_working_state"
    else:
        backup_dir = os.path.join(shared_logs_dir, "backfill_working_state")

    if archive_file_name:
        file_name = archive_file_name
    else:
        file_name = f"working_state_backup_{datetime.now().strftime('%Y%m%d%H%M%S')}.json"
    return os.path.join(backup_dir, file_name)


def backup_working_state_index(cluster: Cluster, index_name: str, backup_path: str):
    # Ensure the backup directory exists
    backup_dir = os.path.dirname(backup_path)
    os.makedirs(backup_dir, exist_ok=True)

    # Backup the docs in the working state index as a JSON array containing batches of documents
    with open(backup_path, 'w') as outfile:
        outfile.write("[\n")  # Start the JSON array
        first_batch = True

        for batch in cluster.fetch_all_documents(index_name=index_name):
            if not first_batch:
                outfile.write(",\n")
            else:
                first_batch = False

            # Dump the batch of documents as an entry in the array
            batch_json = json.dumps(batch, indent=4)
            outfile.write(batch_json)

        outfile.write("\n]")  # Close the JSON array


def count_work_items(query: dict, cluster: Cluster, index_name: str) -> int:
    """The exact number of work items `query` matches; raises when the search fails, is partial or isn't exact."""
    total = _search(cluster, index_name, query)["hits"]["total"]
    if total.get("relation", "eq") != "eq":
        raise RuntimeError(f"inexact count of {index_name}: {total}")
    return int(total["value"])


def parse_shard_setup_response(query: dict, cluster: Cluster, index_name: str) -> bool:
    """Whether the shard_setup document has completedAt set. A failed search raises rather than reading as not
    yet."""
    hits = _search(cluster, index_name, query).get("hits", {}).get("hits", [])
    return bool(hits) and "completedAt" in (hits[0].get("_source") or {})
