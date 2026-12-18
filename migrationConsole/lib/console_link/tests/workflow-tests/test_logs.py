import threading
import time
from types import SimpleNamespace

import pytest

from console_link.workflow.application import logs as logs_module
from console_link.workflow.application.logs import (
    KubernetesLogSource,
    LogRecord,
    LogSelection,
    LogStreamService,
    LogUnavailable,
    MIGRATION_RESOURCE_UID_LABEL,
    resource_log_selector,
)


def _pod(
    name="capture-0",
    uid="pod-uid",
    *,
    restart_count=0,
    node_id=None,
):
    annotations = {}
    if node_id:
        annotations["workflows.argoproj.io/node-id"] = node_id
    return {
        "metadata": {
            "name": name,
            "uid": uid,
            "annotations": annotations,
        },
        "spec": {
            "containers": [
                {"name": "capture-proxy"},
                {"name": "metrics"},
            ],
        },
        "status": {
            "containerStatuses": [
                {
                    "name": "capture-proxy",
                    "restartCount": restart_count,
                },
                {
                    "name": "metrics",
                    "restartCount": 0,
                },
            ],
        },
    }


def test_resource_log_selector_uses_exact_resource_ownership():
    selector = resource_log_selector({
        "metadata": {
            "uid": "resource-uid",
            "labels": {
                "migrations.opensearch.org/source": "source-a",
                "migrations.opensearch.org/run-number": "4",
                "migrations.opensearch.org/workflow-name": "migration",
                "strimzi.io/cluster": "capture-kafka",
                "unrelated": "ignored",
            },
        },
    })

    assert selector == f"{MIGRATION_RESOURCE_UID_LABEL}=resource-uid"


def test_resource_log_selector_requires_a_resource_uid():
    with pytest.raises(LogUnavailable, match="no Kubernetes UID"):
        resource_log_selector({"metadata": {"labels": {"unrelated": "x"}}})


class _CustomObjects:
    def __init__(self, resource):
        self.resource = resource
        self.request = None

    def get_namespaced_custom_object(self, **kwargs):
        self.request = kwargs
        return self.resource


class _Core:
    def __init__(self, pods):
        self.pods = pods
        self.selector = None
        self.log_requests = []

    def list_namespaced_pod(self, namespace, label_selector):
        self.selector = label_selector
        return SimpleNamespace(items=self.pods)

    def read_namespaced_pod_log(self, **kwargs):
        self.log_requests.append(kwargs)
        return (
            "2026-08-13T20:00:00.123456Z first line\n"
            "2026-08-13T20:00:01Z second line\n"
        )


def test_kubernetes_source_lists_aggregate_current_and_previous_targets():
    custom = _CustomObjects({
        "metadata": {
            "uid": "capture-resource-uid",
            "labels": {
                "migrations.opensearch.org/capture": "p2",
            },
        },
    })
    core = _Core([_pod(restart_count=2)])
    source = KubernetesLogSource(
        namespace="ma",
        workflow_name="migration",
        core_api=core,
        custom_api=custom,
    )

    selections = source.resolve("logs:captureproxies:p2")

    assert [selection.kind for selection in selections] == [
        "aggregate",
        "container",
        "container",
        "container",
    ]
    assert selections[0].label == "All matching containers"
    assert selections[1].container == "capture-proxy"
    assert selections[1].previous is False
    assert selections[2].container == "capture-proxy"
    assert selections[2].previous is True
    assert selections[2].restart_count == 1
    assert selections[3].container == "metrics"
    assert core.selector == (
        f"{MIGRATION_RESOURCE_UID_LABEL}=capture-resource-uid"
    )
    assert custom.request["plural"] == "captureproxies"
    assert custom.request["name"] == "p2"


def test_kubernetes_source_resolves_workflow_step_by_argo_node_annotation():
    core = _Core([
        _pod(name="other", uid="other", node_id="node-other"),
        _pod(name="wanted", uid="wanted", node_id="node-123"),
    ])
    source = KubernetesLogSource(
        namespace="ma",
        workflow_name="migration",
        core_api=core,
        custom_api=_CustomObjects({}),
    )

    selections = source.resolve("logs:workflow-step:node-123")

    assert selections[0].kind == "aggregate"
    assert selections[0].label == "All containers for this step"
    assert all(
        selection.pod_name == "wanted"
        for selection in selections[1:]
    )
    assert core.selector == "workflows.argoproj.io/workflow=migration"


def test_workflow_step_selector_follows_the_shared_pod_label_and_reads_the_workflow_once():
    workflow = {"spec": {"podMetadata": {"labels": {"migrations.opensearch.org/workflow": "migration"}}}}
    reads = []

    class _Workflows(_CustomObjects):
        def get_namespaced_custom_object(self, **kwargs):
            reads.append(kwargs)
            return workflow

    core = _Core([_pod(name="round-pod", uid="r", node_id="node-9")])
    source = KubernetesLogSource(
        namespace="ma", workflow_name="migration", core_api=core, custom_api=_Workflows({}))

    first = source.resolve("logs:workflow-step:node-9")
    source.resolve("logs:workflow-step:node-9")

    assert core.selector == "migrations.opensearch.org/workflow=migration"
    assert first[0].selector == "migrations.opensearch.org/workflow=migration"
    assert len(reads) == 1
    assert reads[0]["plural"] == "workflows"
    assert reads[0]["name"] == "migration"


def test_workflow_step_selector_falls_back_when_the_workflow_cannot_be_read():
    class _Broken(_CustomObjects):
        def get_namespaced_custom_object(self, **kwargs):
            raise RuntimeError("api down")

    core = _Core([_pod(name="wanted", uid="wanted", node_id="node-1")])
    source = KubernetesLogSource(
        namespace="ma", workflow_name="migration", core_api=core, custom_api=_Broken({}))

    source.resolve("logs:workflow-step:node-1")

    assert core.selector == "workflows.argoproj.io/workflow=migration"


def test_workflow_step_selector_does_not_remember_a_missing_workflow():
    # The web server starts before the first submit; the workflow it names can appear later with snapshot rounds.
    workflow = {"spec": {"podMetadata": {"labels": {"migrations.opensearch.org/workflow": "migration"}}}}
    answers = [RuntimeError("not found"), workflow]

    class _Workflows(_CustomObjects):
        def get_namespaced_custom_object(self, **kwargs):
            answer = answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer

    core = _Core([_pod(name="round-pod", uid="r", node_id="node-9")])
    source = KubernetesLogSource(
        namespace="ma", workflow_name="migration", core_api=core, custom_api=_Workflows({}))

    source.resolve("logs:workflow-step:node-9")
    assert core.selector == "workflows.argoproj.io/workflow=migration"

    source.resolve("logs:workflow-step:node-9")
    assert core.selector == "migrations.opensearch.org/workflow=migration"


def test_workflow_step_selector_is_read_again_after_it_expires(monkeypatch):
    # A submit from the same server can replace a workflow that ran snapshot rounds with one that does not.
    answers = [
        {"spec": {"podMetadata": {"labels": {"migrations.opensearch.org/workflow": "migration"}}}},
        {"spec": {}},
    ]

    class _Workflows(_CustomObjects):
        def get_namespaced_custom_object(self, **kwargs):
            return answers.pop(0)

    clock = [100.0]
    monkeypatch.setattr(logs_module.time, "monotonic", lambda: clock[0])
    core = _Core([_pod(name="step-pod", uid="s", node_id="node-9")])
    source = KubernetesLogSource(
        namespace="ma", workflow_name="migration", core_api=core, custom_api=_Workflows({}))

    source.resolve("logs:workflow-step:node-9")
    assert core.selector == "migrations.opensearch.org/workflow=migration"

    clock[0] += logs_module.STEP_POD_SELECTOR_TTL_SECONDS + 1
    source.resolve("logs:workflow-step:node-9")
    assert core.selector == "workflows.argoproj.io/workflow=migration"


def test_kubernetes_history_decodes_stringified_bytes_from_client():
    core = _Core([_pod()])
    core.read_namespaced_pod_log = lambda **_kwargs: (
        "b'2026-08-13T20:00:00.123456789Z first line\\n"
        "2026-08-13T20:00:01Z second line\\n'"
    )
    source = KubernetesLogSource(
        namespace="ma",
        workflow_name="migration",
        core_api=core,
        custom_api=_CustomObjects({
            "metadata": {
                "uid": "capture-resource-uid",
                "labels": {
                    "migrations.opensearch.org/capture": "p2",
                },
            },
        }),
    )
    selection = source.resolve("logs:captureproxies:p2")[1]

    records = source.history(selection, 20)

    assert [record.timestamp for record in records] == [
        "2026-08-13T20:00:00.123456789Z",
        "2026-08-13T20:00:01Z",
    ]
    assert [record.message for record in records] == [
        "first line",
        "second line",
    ]


def test_kubernetes_history_combines_distinct_log_sources():
    core = _Core([])
    source = KubernetesLogSource(
        namespace="ma",
        workflow_name="migration",
        core_api=core,
        custom_api=_CustomObjects({}),
    )
    selections = tuple(
        LogSelection(
            kind="container",
            label=f"{container}-pod / {container}",
            selector=None,
            pod_name=f"{container}-pod",
            pod_uid=f"{container}-uid",
            container=container,
            restart_count=0,
            previous=False,
        )
        for container in ("main", "wait")
    )
    combined = LogSelection(
        kind="aggregate",
        label="All sources",
        selector=None,
        pod_name=None,
        pod_uid=None,
        container=None,
        restart_count=None,
        previous=False,
        members=selections,
    )

    records = source.history(combined, 20)

    assert {record.container for record in records} == {"main", "wait"}
    assert [request["container"] for request in core.log_requests] == [
        "main",
        "wait",
    ]


class _Source:
    def __init__(self):
        self.selection = LogSelection(
            kind="container",
            label="capture-0 / capture-proxy",
            selector=None,
            pod_name="capture-0",
            pod_uid="pod-uid",
            container="capture-proxy",
            restart_count=0,
            previous=False,
        )
        self.follow_started = False
        self.follow_stopped = False

    def resolve(self, capability_target_id):
        assert capability_target_id == "logs:captureproxies:p2"
        return (self.selection,)

    def history(self, selection, tail_lines):
        assert selection == self.selection
        assert tail_lines == 4
        return tuple(
            LogRecord(
                timestamp=f"2026-08-13T20:00:0{index}Z",
                pod_name="capture-0",
                pod_uid="pod-uid",
                container="capture-proxy",
                restart_count=0,
                previous=False,
                message=f"line {index}",
            )
            for index in range(4)
        )

    def follow(self, selection, emit, stop, register_response):
        self.follow_started = True
        emit(LogRecord(
            timestamp="2026-08-13T20:00:04Z",
            pod_name="capture-0",
            pod_uid="pod-uid",
            container="capture-proxy",
            restart_count=0,
            previous=False,
            message="followed line",
        ))
        stop.wait(1)
        self.follow_stopped = True


def test_log_stream_pages_are_bounded_cursor_based_and_cancellable():
    source = _Source()
    service = LogStreamService(
        source,
        max_lines=4,
        max_bytes=1024,
    )
    inventory = service.list_targets(
        "resource:captureproxies:p2",
        "logs:captureproxies:p2",
    )

    stream = service.start(
        inventory.targets[0].id,
        tail_lines=4,
        follow=True,
        page_size=2,
    )
    followed = service.wait_for_events(
        stream.id,
        after_sequence=stream.page.events[-1].sequence,
        timeout=1,
    )
    latest = service.page(stream.id, limit=2)
    older = service.page(
        stream.id,
        before=latest.before_cursor,
        limit=2,
    )

    assert [event.message for event in followed] == ["followed line"]
    assert [event.message for event in latest.events] == [
        "line 3",
        "followed line",
    ]
    assert [event.message for event in older.events] == ["line 1", "line 2"]
    assert older.at_available_start is True
    assert older.history_truncated is True

    stopped = service.stop(stream.id)
    assert stopped.state == "stopped"
    assert source.follow_stopped is True
    service.shutdown()


def test_log_stream_service_issues_composite_target_from_opaque_targets():
    source = _Source()
    service = LogStreamService(source)
    first = service.list_targets(
        "resource:captureproxies:p2",
        "logs:captureproxies:p2",
    ).targets[0]
    second = service.list_targets(
        "resource:captureproxies:p2",
        "logs:captureproxies:p2",
    ).targets[0]

    combined = service.combine_targets(
        (first.id, second.id),
        label="All sources",
    )

    assert combined.label == "All sources"
    assert combined.kind == "aggregate"
    assert combined.supports_follow is True
    assert combined.id not in {first.id, second.id}


def test_kubernetes_follow_bounds_only_the_connection_attempt():
    from console_link.workflow.timeouts import STREAMING_REQUEST_TIMEOUT

    custom = _CustomObjects({
        "metadata": {
            "uid": "capture-resource-uid",
            "labels": {"migrations.opensearch.org/capture": "p2"},
        },
    })
    core = _Core([_pod(restart_count=0)])
    source = KubernetesLogSource(
        namespace="ma",
        workflow_name="migration",
        core_api=core,
        custom_api=custom,
    )
    container = next(
        selection
        for selection in source.resolve("logs:captureproxies:p2")
        if selection.kind == "container" and not selection.previous
    )

    source.follow(container, lambda _record: None, threading.Event(), lambda _response: None)

    follow_request = core.log_requests[-1]
    assert follow_request["follow"] is True
    assert follow_request["_request_timeout"] == STREAMING_REQUEST_TIMEOUT


def test_stopping_a_log_stream_forgets_its_session_and_is_idempotent():
    source = _Source()
    service = LogStreamService(source)
    inventory = service.list_targets("resource:captureproxies:capture", "logs:captureproxies:p2")
    stream = service.start(inventory.targets[0].id, tail_lines=4, follow=False)

    first = service.stop(stream.id)
    assert first.state == "stopped"
    # The session is gone, so a page read reports the stream unavailable...
    with pytest.raises(LogUnavailable):
        service.page(stream.id)
    # ...while a repeated stop (double click, race with the sweep) stays calm.
    assert service.stop(stream.id).state == "stopped"


def test_abandoned_log_sessions_expire_after_the_grace_period():
    source = _Source()
    service = LogStreamService(source, session_grace=120)
    inventory = service.list_targets("resource:captureproxies:capture", "logs:captureproxies:p2")
    kept = service.start(inventory.targets[0].id, tail_lines=4, follow=False)
    abandoned = service.start(inventory.targets[0].id, tail_lines=4, follow=False)

    now = time.monotonic()
    with service._lock:
        service._sessions[abandoned.id].last_activity = now - 121
    # Reading a page is the client activity that keeps a session alive.
    service.page(kept.id)

    service.sweep_sessions(now)

    assert service.status(kept.id).state == "ended"
    with pytest.raises(LogUnavailable):
        service.status(abandoned.id)
