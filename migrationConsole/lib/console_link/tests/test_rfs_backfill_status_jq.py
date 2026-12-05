"""Covers how the RFS monitor CronJob turns `console --json backfill status --deep-check` into
SnapshotMigration.status.documentBackfill: the rfsBackfillStatus.jq mapping, fed the console's own
status model, and rfsBackfillStatusLib.sh's patches, run against a stand-in kubectl.
"""
import json
import os
import shutil
import stat
import subprocess
from pathlib import Path

import pytest

from console_link.models.backfill_base import BackfillOverallStatus, ShardFailedDocuments
from console_link.models.step_state import StepStateWithPause

REPO_ROOT = Path(__file__).resolve().parents[4]
SCRIPTS = REPO_ROOT / "orchestrationSpecs/packages/migration-workflow-templates/resources/scripts"
JQ_SCRIPT = SCRIPTS / "rfsBackfillStatus.jq"
STATUS_LIB = SCRIPTS / "rfsBackfillStatusLib.sh"

pytestmark = pytest.mark.skipif(shutil.which("jq") is None, reason="jq is not installed")


NOW = "2026-11-20T07:03:02Z"


def document_backfill(console_json: dict, phase="Running", message="Document backfill is Running",
                      previous=None, updated_at=NOW) -> dict:
    result = subprocess.run(
        ["jq", "-c", "--arg", "phase", phase, "--arg", "message", message, "--arg", "updatedAt", updated_at,
         "--argjson", "previous", json.dumps(previous), "-f", str(JQ_SCRIPT)],
        input=json.dumps(console_json), capture_output=True, text=True, check=True)
    return json.loads(result.stdout)


def console_status(**fields) -> dict:
    """What `console --json backfill status --deep-check` prints: the status model, plus the stream keys."""
    stream = {k: fields.pop(k) for k in ("failed_document_stream_location", "failed_documents_present")
              if k in fields}
    return {**BackfillOverallStatus(**fields).model_dump(mode="json"), **stream}


def test_maps_progress_and_failed_document_counts():
    backfill = document_backfill(console_status(
        status=StepStateWithPause.RUNNING, percentage_completed=40.0, eta_ms=87452.6,
        started="2026-11-20T07:05:04+00:00", shard_total=5, shard_complete=2, shard_in_progress=1,
        shard_waiting=2, documents_failed=8, documents_failed_non_retryable=7,
        documents_failed_retries_exhausted=1,
        shards_with_failures=[ShardFailedDocuments(index="idx-b", shard=0, non_retryable=5, retries_exhausted=0),
                              ShardFailedDocuments(index="idx-a", shard=0, non_retryable=2, retries_exhausted=1)],
        failed_document_stream_location="s3://bucket/prefix/session=abc/", failed_documents_present=True))

    assert backfill["phase"] == "Running" and backfill["updatedAt"] == "2026-11-20T07:03:02Z"
    assert backfill["summary"] == {
        "percentageCompleted": 40.0, "etaMs": 87452.6, "started": "2026-11-20T07:05:04+00:00", "finished": None,
        "shardsTotal": 5, "shardsMigrated": 2, "shardsInProgress": 1, "shardsWaiting": 2,
        "documentsFailed": 8, "documentsFailedNonRetryable": 7, "documentsFailedRetriesExhausted": 1,
    }
    assert backfill["failures"] == {
        "shardCount": 2,
        "shards": [{"index": "idx-b", "shard": 0, "nonRetryable": 5, "retriesExhausted": 0},
                   {"index": "idx-a", "shard": 0, "nonRetryable": 2, "retriesExhausted": 1}],
        "indexCount": 2,
        "indices": [{"index": "idx-b", "nonRetryable": 5, "retriesExhausted": 0},
                    {"index": "idx-a", "nonRetryable": 2, "retriesExhausted": 1}],
        "countedAt": NOW,
        "countError": None,
        "streamLocation": "s3://bucket/prefix/session=abc/",
        "streamHasRecords": True,
    }


def test_paused_status_keeps_the_memory_ceiling_recovery_action_and_failed_document_count():
    from console_link.models.backfill_rfs import MemoryScalingBackfillStatus
    from console_link.workflow.resource_tree import ResourceNode, format_live_status
    from console_link.workflow.tree_utils import _format_snapshot_migration_backfill_status

    message = "Backfill paused. Raise memoryScaling.maxMemory with workflow configure edit, then run workflow submit."
    status = MemoryScalingBackfillStatus(status=StepStateWithPause.PAUSED, percentage_completed=60,
                                         shard_total=5, shard_complete=3, shards_blocked_by_max_memory=2,
                                         memory_scaling={"tiers": ["2Gi", "4Gi"]}, message=message,
                                         documents_failed=1, documents_failed_non_retryable=1,
                                         documents_failed_retries_exhausted=0)
    backfill = document_backfill(status.model_dump(mode="json"), phase=status.status.value, message=status.message)
    assert backfill["summary"]["shardsBlockedByMaxMemory"] == 2
    assert backfill["summary"]["maxMemory"] == "4Gi"

    resource = ResourceNode(name="sm-0", plural="snapshotmigrations", phase="Paused", depends_on=[], spec={},
                            status={"documentBackfill": backfill})
    resource_summary, _ = format_live_status(resource)
    for summary in (resource_summary, _format_snapshot_migration_backfill_status(backfill)):
        assert message in summary
        assert "failed docs 1" in summary


def test_keeps_the_20_shards_and_indices_with_the_most_failures_and_counts_all_of_them():
    shards = [ShardFailedDocuments(index=f"idx-{i % 30}", shard=i, non_retryable=100 - i, retries_exhausted=0)
              for i in range(45)]
    failures = document_backfill(console_status(
        status=StepStateWithPause.RUNNING, percentage_completed=50.0, documents_failed=sum(100 - i for i in range(45)),
        documents_failed_non_retryable=sum(100 - i for i in range(45)), documents_failed_retries_exhausted=0,
        shards_with_failures=shards))["failures"]

    assert (failures["shardCount"], len(failures["shards"])) == (45, 20)
    assert failures["shards"][0] == {"index": "idx-0", "shard": 0, "nonRetryable": 100, "retriesExhausted": 0}
    assert (failures["indexCount"], len(failures["indices"])) == (30, 20)
    # idx-0 has shards 0 and 30 (100 + 70), more than any other index.
    assert failures["indices"][0] == {"index": "idx-0", "nonRetryable": 170, "retriesExhausted": 0}


def test_without_a_status_result_reports_no_progress_and_unknown_failures():
    backfill = document_backfill({}, phase="Unknown", message="Status check is not available yet")

    assert backfill["summary"]["shardsTotal"] == 0
    assert backfill["summary"]["documentsFailed"] is None
    assert backfill["failures"] == {"shardCount": 0, "shards": [], "indexCount": 0, "indices": [],
                                    "countedAt": None, "countError": None,
                                    "streamLocation": None, "streamHasRecords": None}


EARLIER = "2026-11-20T07:02:01Z"


def counted_earlier() -> dict:
    """A documentBackfill the monitor wrote a minute ago, when it could count: 5 failed in idx/2."""
    return document_backfill(console_status(
        status=StepStateWithPause.RUNNING, percentage_completed=40.0, shard_total=5, shard_complete=2,
        documents_failed=5, documents_failed_non_retryable=5, documents_failed_retries_exhausted=0,
        shards_with_failures=[ShardFailedDocuments(index="idx", shard=2, non_retryable=5, retries_exhausted=0)]),
        updated_at=EARLIER)


def test_keeps_the_last_count_when_a_refresh_cannot_count():
    backfill = document_backfill(console_status(
        status=StepStateWithPause.RUNNING, percentage_completed=60.0, shard_total=5, shard_complete=3,
        failed_documents_count_error="ConnectionError: coordinator unreachable"), previous=counted_earlier())

    assert backfill["summary"]["shardsMigrated"] == 3  # progress is this refresh's
    assert (backfill["summary"]["documentsFailed"], backfill["summary"]["documentsFailedNonRetryable"]) == (5, 5)
    assert backfill["failures"]["shards"] == [{"index": "idx", "shard": 2, "nonRetryable": 5, "retriesExhausted": 0}]
    assert backfill["failures"]["countedAt"] == EARLIER
    assert backfill["failures"]["countError"] == "ConnectionError: coordinator unreachable"


def test_keeps_the_last_count_when_the_whole_status_check_failed():
    backfill = document_backfill({}, phase="Unknown", message="Status check failed", previous=counted_earlier())

    assert backfill["summary"]["documentsFailed"] == 5
    assert backfill["failures"]["countedAt"] == EARLIER


def test_a_new_count_replaces_the_carried_one():
    backfill = document_backfill(console_status(
        status=StepStateWithPause.RUNNING, percentage_completed=80.0, documents_failed=0,
        documents_failed_non_retryable=0, documents_failed_retries_exhausted=0, shards_with_failures=[]),
        previous=counted_earlier())

    assert backfill["summary"]["documentsFailed"] == 0
    assert (backfill["failures"]["shards"], backfill["failures"]["countedAt"]) == ([], NOW)


def test_views_mark_a_carried_count_as_a_lower_bound_and_say_why():
    from console_link.workflow.resource_tree import ResourceNode, format_live_status
    from console_link.workflow.tree_utils import _format_snapshot_migration_backfill_status

    backfill = document_backfill(console_status(
        status=StepStateWithPause.RUNNING, percentage_completed=60.0, shard_total=5, shard_complete=3,
        failed_documents_count_error="ConnectionError: coordinator unreachable"), previous=counted_earlier())
    resource = ResourceNode(name="sm-0", plural="snapshotmigrations", phase="Running", depends_on=[], spec={},
                            status={"documentBackfill": backfill})

    summary, details = format_live_status(resource)

    assert summary == "Backfill status: 60%, shards 3/5, failed docs at least 5"
    assert f"failed documents: at least 5 as of {EARLIER} (non-retryable 5, retries exhausted 0)" in details
    assert f"couldn't count failed documents at {NOW}: ConnectionError: coordinator unreachable" in details
    assert "failed docs at least 5)" in _format_snapshot_migration_backfill_status(backfill)


def test_views_say_the_count_is_missing_rather_than_zero_before_any_count():
    from console_link.workflow.resource_tree import ResourceNode, format_live_status

    backfill = document_backfill(console_status(
        status=StepStateWithPause.RUNNING, percentage_completed=60.0, shard_total=5, shard_complete=3,
        failed_documents_count_error="ConnectionError: coordinator unreachable"))
    resource = ResourceNode(name="sm-0", plural="snapshotmigrations", phase="Running", depends_on=[], spec={},
                            status={"documentBackfill": backfill})

    summary, details = format_live_status(resource)

    assert backfill["summary"]["documentsFailed"] is None
    assert "failed" not in summary
    assert "failed documents: not counted yet (ConnectionError: coordinator unreachable)" in details


def test_both_views_show_the_failed_documents_the_monitor_writes():
    """Console status -> the monitor's mapping -> `workflow status`'s resource view and step view."""
    from console_link.workflow.resource_tree import ResourceNode, format_live_status
    from console_link.workflow.tree_utils import _format_snapshot_migration_backfill_status

    shards = [ShardFailedDocuments(index="logs", shard=i, non_retryable=25 - i, retries_exhausted=0)
              for i in range(22)]
    backfill = document_backfill(console_status(
        status=StepStateWithPause.RUNNING, percentage_completed=40.0, shard_total=50, shard_complete=20,
        documents_failed=sum(25 - i for i in range(22)), documents_failed_non_retryable=319,
        documents_failed_retries_exhausted=0, shards_with_failures=shards,
        failed_document_stream_location="s3://bucket/prefix/session=abc/", failed_documents_present=True))
    resource = ResourceNode(name="sm-0", plural="snapshotmigrations", phase="Running", depends_on=[], spec={},
                            status={"documentBackfill": backfill})

    summary, details = format_live_status(resource)

    assert summary == "Backfill status: 40%, shards 20/50, failed docs 319"
    assert "failed documents: 319 (non-retryable 319, retries exhausted 0)" in details
    shard_lines = [d for d in details if d.startswith("failed in ")]
    assert (len(shard_lines), shard_lines[0], shard_lines[-1]) == (
        20, "failed in logs shard 0: 25", "failed in logs shard 19: 6")
    assert "... and 2 more shards with failures (console backfill status --deep-check lists them)" in details
    assert "failed document stream: s3://bucket/prefix/session=abc/" in details
    assert "failed docs 319)" in _format_snapshot_migration_backfill_status(backfill)


def test_both_views_show_large_counts_in_full():
    from console_link.workflow.resource_tree import ResourceNode, format_live_status
    from console_link.workflow.tree_utils import _format_snapshot_migration_backfill_status

    backfill = document_backfill(console_status(
        status=StepStateWithPause.RUNNING, percentage_completed=100 / 3, shard_total=3_000_000,
        shard_complete=1_000_000, documents_failed=1_234_567, documents_failed_non_retryable=1_234_567,
        documents_failed_retries_exhausted=0,
        shards_with_failures=[ShardFailedDocuments(index="logs", shard=0, non_retryable=1_234_567,
                                                   retries_exhausted=0)]))
    resource = ResourceNode(name="sm-0", plural="snapshotmigrations", phase="Running", depends_on=[], spec={},
                            status={"documentBackfill": backfill})

    assert format_live_status(resource)[0] == "Backfill status: 33%, shards 1000000/3000000, failed docs 1234567"
    assert "(33.3333%, shards 1000000/3000000, in progress 0, waiting 0, failed docs 1234567)" in (
        _format_snapshot_migration_backfill_status(backfill))


@pytest.mark.parametrize("value, shown", [
    (1_234_567, "1234567"), (1_234_567.0, "1234567"), (50.0, "50"), (45.5, "45.5"), (100 / 3, "33.3333"),
    (1_234_567.25, "1234567.25"), (0, "0"), (None, None), (True, None), ("12.3", "12.3"),
])
def test_step_view_numbers_are_never_in_exponent_notation(value, shown):
    from console_link.workflow.tree_utils import _format_number

    assert _format_number(value) == shown


def test_views_say_nothing_about_failures_when_none_were_counted():
    from console_link.workflow.resource_tree import ResourceNode, format_live_status
    from console_link.workflow.tree_utils import _format_snapshot_migration_backfill_status

    backfill = document_backfill(console_status(
        status=StepStateWithPause.RUNNING, percentage_completed=40.0, shard_total=5, shard_complete=2,
        documents_failed=0, documents_failed_non_retryable=0, documents_failed_retries_exhausted=0,
        shards_with_failures=[]))
    resource = ResourceNode(name="sm-0", plural="snapshotmigrations", phase="Running", depends_on=[], spec={},
                            status={"documentBackfill": backfill})

    summary, details = format_live_status(resource)

    assert "failed" not in summary and not any("failed" in d for d in details)
    assert "failed" not in _format_snapshot_migration_backfill_status(backfill)


def run_status_lib(tmp_path: Path, script: str, fail_json_patch: bool):
    """Run rfsBackfillStatusLib.sh with a kubectl that records each call and, optionally, rejects JSON patches
    (as it does before status exists)."""
    calls = tmp_path / "calls.jsonl"
    kubectl = tmp_path / "kubectl"
    reject_json_patch = 'case " $* " in *" --type=json "*) exit 1;; esac\n' if fail_json_patch else ""
    kubectl.write_text(
        "#!/usr/bin/env bash\n"
        f"python3 -c 'import json,sys; print(json.dumps(sys.argv[1:]))' \"$@\" >> {calls}\n"
        f"{reject_json_patch}exit 0\n")
    kubectl.chmod(kubectl.stat().st_mode | stat.S_IEXEC)
    env = {**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}", "SNAPSHOT_MIGRATION_NAME": "sm-0",
           "RFS_SCRIPT_DIR": str(SCRIPTS)}
    subprocess.run(["bash", "-c", f'set -eu; . "{STATUS_LIB}"; {script}'], env=env, check=True)
    return [json.loads(line) for line in calls.read_text().splitlines()]


def patch_of(call: list) -> tuple:
    return call[call.index("--type") + 1] if "--type" in call else next(
        a.split("=", 1)[1] for a in call if a.startswith("--type=")), json.loads(call[call.index("-p") + 1])


def test_replaces_document_backfill_whole_with_a_json_patch(tmp_path):
    calls = run_status_lib(tmp_path, 'replace_document_backfill "$(document_backfill Pending installed)" '
                                     '\'[{"op":"add","path":"/status/phase","value":"Completed"}]\'',
                           fail_json_patch=False)

    assert len(calls) == 1
    patch_type, patch = patch_of(calls[0])
    assert patch_type == "json"
    assert [(op["op"], op["path"]) for op in patch] == [("add", "/status/phase"), ("add", "/status/documentBackfill")]
    assert patch[1]["value"]["phase"] == "Pending" and patch[1]["value"]["message"] == "installed"


def test_document_backfill_keeps_the_count_of_the_status_it_replaces(tmp_path):
    previous = json.dumps(counted_earlier())
    script = f"replace_document_backfill \"$(document_backfill Unknown failed '' '{previous}')\""
    calls = run_status_lib(tmp_path, script, fail_json_patch=False)

    written = patch_of(calls[0])[1][0]["value"]
    assert (written["phase"], written["summary"]["documentsFailed"], written["failures"]["countedAt"]) == (
        "Unknown", 5, EARLIER)


def test_falls_back_to_a_merge_patch_before_status_exists(tmp_path):
    calls = run_status_lib(tmp_path, 'replace_document_backfill "$(document_backfill Pending installed)" '
                                     '\'[{"op":"add","path":"/status/phase","value":"Completed"}]\'',
                           fail_json_patch=True)

    assert [patch_of(call)[0] for call in calls] == ["json", "merge"]
    merge = patch_of(calls[1])[1]
    assert merge["status"]["phase"] == "Completed"
    assert merge["status"]["documentBackfill"]["phase"] == "Pending"


def test_a_failed_check_records_only_why_and_when(tmp_path):
    calls = run_status_lib(tmp_path, 'record_check_error "Error: coordinator unreachable"', fail_json_patch=False)

    assert len(calls) == 1
    patch_type, patch = patch_of(calls[0])
    assert patch_type == "json"
    assert [(op["op"], op["path"]) for op in patch] == [("add", "/status/documentBackfill/checkError"),
                                                        ("add", "/status/documentBackfill/checkedAt")]
    assert patch[0]["value"] == "Error: coordinator unreachable"


def test_a_failed_check_with_no_status_yet_writes_unknown(tmp_path):
    calls = run_status_lib(tmp_path, 'record_check_error "Error: coordinator unreachable"', fail_json_patch=True)

    written = patch_of(calls[-1])[1]["status"]["documentBackfill"]
    assert (written["phase"], written["checkError"]) == ("Unknown", "Error: coordinator unreachable")
    assert written["checkedAt"]


def test_failed_check_patch_retries_without_replacing_a_known_pause(tmp_path):
    calls = run_status_lib(tmp_path, """if record_check_error unreachable '{"phase":"Paused"}'; then exit 1; fi""",
                           fail_json_patch=True)
    assert len(calls) == 1
    _, ops = patch_of(calls[0])
    assert [op["path"] for op in ops] == ["/status/documentBackfill/checkError", "/status/documentBackfill/checkedAt"]


def test_views_keep_the_last_status_and_say_the_check_after_it_failed():
    from console_link.workflow.resource_tree import ResourceNode, format_live_status
    from console_link.workflow.tree_utils import _format_snapshot_migration_backfill_status

    backfill = {**counted_earlier(), "checkError": "Error: coordinator unreachable", "checkedAt": NOW}
    resource = ResourceNode(name="sm-0", plural="snapshotmigrations", phase="Running", depends_on=[], spec={},
                            status={"documentBackfill": backfill})

    summary, details = format_live_status(resource)

    assert summary == "Backfill status: 40%, shards 2/5, failed docs 5"
    assert f"last check failed at {NOW}: Error: coordinator unreachable" in details
    assert _format_snapshot_migration_backfill_status(backfill).endswith(
        f"failed docs 5) updated {EARLIER}, last check failed at {NOW}")
