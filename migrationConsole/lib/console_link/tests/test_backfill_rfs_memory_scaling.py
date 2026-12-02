"""Status reporting and the recoverable memory ceiling for tiered RFS workers."""

import pytest
from kubernetes import config

import console_link.models.backfill_rfs as backfill_rfs
from console_link.models.backfill_base import BackfillOverallStatus, BackfillStatus
from console_link.models.backfill_rfs import (
    K8sRFSBackfill,
    MemoryScalingBackfillStatus,
    build_memory_scaling_status,
    count_memory_blocked_shards,
    generate_awaiting_memory_query,
)
from console_link.models.factories import get_backfill
from console_link.models.step_state import StepStateWithPause
from console_link.models.utils import DeploymentStatus
from tests.utils import create_valid_cluster


@pytest.fixture(autouse=True)
def mock_kube_config(monkeypatch):
    monkeypatch.setattr(config, "load_incluster_config", lambda: None)
    monkeypatch.setattr(config, "load_kube_config", lambda: None)


MEMORY_SCALING = {
    "tiers": ["7000Mi", "14000Mi", "28000Mi"],
    "max_total_pods": 24,
}


def make_backfill(with_memory_scaling: bool):
    rfs = {
        "k8s": {"namespace": "ma", "deployment_name": "sess-rfs"},
        "backfill_session_name": "sess",
    }
    if with_memory_scaling:
        rfs["memory_scaling"] = MEMORY_SCALING
    return get_backfill({"reindex_from_snapshot": rfs}, target_cluster=create_valid_cluster())


def base_status(**overrides):
    values = dict(status=StepStateWithPause.RUNNING, percentage_completed=50.0, eta_ms=1000.0,
                  started=None, finished=None, shard_total=10, shard_complete=5,
                  shard_in_progress=2, shard_waiting=3)
    values.update(overrides)
    return BackfillOverallStatus(**values)


def test_memory_scaling_config_is_accepted_and_optional():
    assert isinstance(make_backfill(True), K8sRFSBackfill)
    plain = make_backfill(False)
    assert isinstance(plain, K8sRFSBackfill)
    assert plain.memory_scaling is None


def test_invalid_memory_scaling_config_is_rejected():
    with pytest.raises(ValueError):
        get_backfill({"reindex_from_snapshot": {
            "k8s": {"namespace": "ma", "deployment_name": "d"},
            "memory_scaling": {"tiers": "not-a-list", "max_total_pods": 24},
        }}, target_cluster=create_valid_cluster())


def test_services_config_without_tier_policy_returns_plain_status(mocker):
    backfill = make_backfill(False)
    mocker.patch.object(backfill.kubectl_runner, "retrieve_deployment_status",
                        return_value=DeploymentStatus(running=1, pending=0, desired=1))
    plain = base_status()
    mocker.patch.object(backfill_rfs, "get_detailed_status_obj", return_value=plain)
    result = backfill.build_backfill_status()
    assert type(result) is BackfillOverallStatus
    assert result.model_dump(mode="json") == plain.model_dump(mode="json")


def test_feature_on_appends_the_new_fields(mocker):
    backfill = make_backfill(True)
    tier_statuses = {
        0: DeploymentStatus(running=4, pending=1, desired=5),
        1: DeploymentStatus(running=2, pending=0, desired=2),
        2: DeploymentStatus(running=0, pending=0, desired=0),
    }
    mocker.patch.object(K8sRFSBackfill, "_retrieve_tier_deployment_statuses",
                        return_value=tier_statuses)
    base = base_status(documents_failed=3, documents_failed_non_retryable=1, documents_failed_retries_exhausted=2,
                       shards_with_failures=[{"index": "logs", "shard": 2, "non_retryable": 1, "retries_exhausted": 2}])
    mocker.patch.object(backfill_rfs, "get_detailed_status_obj", return_value=base)
    mocker.patch.object(backfill_rfs, "count_work_items", return_value=1)  # awaiting_memory
    mocker.patch.object(backfill_rfs, "count_busy_pods_by_tier", return_value={0: 4, 1: 2})

    result = backfill.build_backfill_status()
    assert isinstance(result, MemoryScalingBackfillStatus)
    payload = result.model_dump(mode="json")
    for key in ("documents_failed", "documents_failed_non_retryable", "documents_failed_retries_exhausted",
                "shards_with_failures"):
        assert payload[key] == base.model_dump(mode="json")[key]
    assert payload["shard_awaiting_memory"] == 1
    # shard_waiting keeps its eligible-and-unclaimed meaning: awaiting shards move out of it.
    assert payload["shard_waiting"] == 2
    assert payload["shard_total"] == 10
    # total = complete + in_progress + waiting + awaiting_memory
    assert (payload["shard_complete"] + payload["shard_in_progress"] +
            payload["shard_waiting"] + payload["shard_awaiting_memory"]) == payload["shard_total"]
    assert payload["workers"] == {"desired": 7, "running": 6, "pending": 1}
    assert payload["memory_scaling"]["tiers"] == MEMORY_SCALING["tiers"]
    assert payload["memory_scaling"]["active"] == [
        {"tier": 0, "replicas": 5, "busy": 4},
        {"tier": 1, "replicas": 2, "busy": 2},
    ]
    assert payload["status"] == "Running"
    assert "indices" not in payload
    assert payload["shards_blocked_by_max_memory"] == 0


def test_ceiling_pause_reports_count_limit_and_operator_commands(mocker):
    backfill = make_backfill(True)
    backfill.memory_scaling = {"tiers": ["28000Mi"]}
    mocker.patch.object(K8sRFSBackfill, "_retrieve_tier_deployment_statuses",
                        return_value={0: DeploymentStatus(running=0, pending=0, desired=0)})
    mocker.patch.object(backfill_rfs, "get_detailed_status_obj",
                        return_value=base_status(status=StepStateWithPause.PAUSED,
                                                 shard_complete=8, shard_in_progress=0,
                                                 shard_waiting=2, failed_documents_count_error="query timed out"))
    mocker.patch.object(backfill_rfs, "count_work_items", return_value=2)
    mocker.patch.object(backfill_rfs, "count_busy_pods_by_tier", return_value={})
    mocker.patch.object(backfill_rfs, "count_memory_blocked_shards", return_value=2)

    result = backfill.build_backfill_status()
    assert result.status == StepStateWithPause.PAUSED
    assert result.failed_documents_count_error == "query timed out"
    assert result.shards_blocked_by_max_memory == 2
    assert result.message == ("Backfill paused. 2 shards need more than the configured 28000Mi maximum. "
                              "Set memoryScaling.maxMemory above 28000Mi with workflow configure edit, "
                              "then run workflow submit.")
    assert backfill.get_status().value == (BackfillStatus.PAUSED, result.message)


def test_backfill_defers_completion_until_checkpoint_counts_agree(mocker):
    cluster = create_valid_cluster()
    mocker.patch.object(cluster, "call_api")
    mocker.patch.object(backfill_rfs, "parse_shard_setup_response", return_value=True)
    # Total and completed agree, but the subsequent incomplete and unclaimed queries still find a shard.
    mocker.patch.object(backfill_rfs, "count_work_items", side_effect=[10001, 10001, 1, 0, 1])
    with pytest.raises(RuntimeError, match="shard counts changed"):
        backfill_rfs.get_detailed_status_obj(cluster, "sess")


def test_awaiting_memory_query_uses_tier_range_only_when_a_fleet_is_active():
    with_fleet = generate_awaiting_memory_query(max_active_tier=1)
    must = with_fleet["query"]["bool"]["must"]
    assert {"range": {"requiredMemoryTier": {"gt": 1}}} in must

    no_fleet = generate_awaiting_memory_query(max_active_tier=-1)
    must = no_fleet["query"]["bool"]["must"]
    assert all("requiredMemoryTier" not in list(clause.get("range", {})) for clause in must)


def test_live_leases_cover_every_page_before_scale_down(requests_mock):
    cluster = create_valid_cluster()
    index = ".migrations_working_state_run"
    start = requests_mock.post(f"{cluster.endpoint}/{index}/_search?scroll=1m", json={
        "_scroll_id": "first", "hits": {"hits": [
            {"_source": {"leaseHolderId": f"pod-{n}_launch"}} for n in range(1000)
        ]},
    })
    requests_mock.post(f"{cluster.endpoint}/_search/scroll", [
        {"json": {"_scroll_id": "next", "hits": {"hits": [
            {"_source": {"leaseHolderId": "last-pod_launch", "requiredMemoryTier": 1}},
        ]}}},
        {"json": {"_scroll_id": "last", "hits": {"hits": []}}},
    ])
    cleanup = requests_mock.delete(f"{cluster.endpoint}/_search/scroll")

    holders = backfill_rfs.live_lease_holders_by_tier(cluster, index, now=123)

    assert len(holders[0]) == 1000
    assert holders[1] == ["last-pod_launch"]
    assert start.last_request.json()["query"]["bool"]["must"] == [{"range": {"expiration": {"gte": 123}}}]
    assert cleanup.last_request.json() == {"scroll_id": "last"}


def test_live_lease_read_rejects_partial_results(requests_mock):
    cluster = create_valid_cluster()
    requests_mock.post(f"{cluster.endpoint}/work/_search?scroll=1m", json={
        "_scroll_id": "first", "hits": {"hits": [{"_source": {"leaseHolderId": "pod-0_launch"}}]},
    })
    requests_mock.post(f"{cluster.endpoint}/_search/scroll", json={
        "_scroll_id": "partial", "_shards": {"failed": 1}, "hits": {"hits": []},
    })
    cleanup = requests_mock.delete(f"{cluster.endpoint}/_search/scroll")
    with pytest.raises(RuntimeError, match="Incomplete search response"):
        backfill_rfs.live_lease_holders_by_tier(cluster, "work", now=123)
    assert cleanup.last_request.json() == {"scroll_id": "partial"}


def test_ceiling_count_only_scans_unfinished_items_and_counts_shards_once(mocker):
    cluster = create_valid_cluster()
    pages = mocker.patch.object(cluster, "scroll_hit_pages", return_value=[
        [{"_id": "logs__3__0", "_source": {"requiredMemoryTier": 3, "expiration": 0}}],
        [{"_id": "logs__3__100", "_source": {"requiredMemoryTier": 3, "expiration": 0}},
         {"_id": "orders__3__0", "_source": {"requiredMemoryTier": 3, "expiration": 0}}]])
    assert count_memory_blocked_shards(cluster, "work", 2) == 2
    excludes = pages.call_args.args[1]["query"]["bool"]["must_not"]
    assert {"exists": {"field": "completedAt"}} in excludes
    assert {"ids": {"values": ["shard_setup"]}} in excludes


@pytest.mark.parametrize("other", [{"requiredMemoryTier": 2}, {},
                                   {"requiredMemoryTier": 3, "expiration": 2 ** 40}])
def test_runnable_item_or_live_lease_prevents_pause(mocker, other):
    cluster = create_valid_cluster()
    pages = mocker.patch.object(cluster, "scroll_hit_pages", return_value=[
        [{"_id": "logs__3__0", "_source": {"requiredMemoryTier": 3}}],
        [{"_id": "orders__0__0", "_source": other}]])
    assert count_memory_blocked_shards(cluster, "work", 2) == 0
    pages.return_value = []
    assert count_memory_blocked_shards(cluster, "work", 2) == 0


def test_build_memory_scaling_status_with_no_fleets_counts_all_unclaimed_as_awaiting(mocker):
    mocker.patch.object(backfill_rfs, "count_work_items", return_value=3)
    mocker.patch.object(backfill_rfs, "count_busy_pods_by_tier", return_value={})
    result = build_memory_scaling_status(
        base=base_status(shard_waiting=3, shard_in_progress=2),
        target_cluster=create_valid_cluster(),
        session_name="sess",
        memory_scaling_config=MEMORY_SCALING,
        tier_statuses={0: None, 1: None, 2: None})
    assert result.shard_awaiting_memory == 3
    assert result.shard_waiting == 0
    assert result.workers == {"desired": 0, "running": 0, "pending": 0}
    assert result.memory_scaling["active"] == []
