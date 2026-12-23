import io
import json
from unittest.mock import Mock

import pytest
import requests

from console_link.workflow.services.argo_observation_service import (
    load_slim_workflow,
)


def test_slim_workflow_preserves_retry_group_context():
    workflow = {
        "status": {
            "nodes": {
                "retry-group": {
                    "displayName": "reconcileCapturedTrafficResource",
                    "type": "Steps",
                    "phase": "Running",
                    "inputs": {
                        "parameters": [
                            {
                                "name": "retryGroupName_view",
                                "value": "CapturedTraffic: p2-topic",
                            },
                            {
                                "name": "irrelevant",
                                "value": "discard me",
                            },
                        ],
                    },
                },
            },
        },
    }
    response = Mock(
        status_code=200,
        raw=io.BytesIO(json.dumps(workflow).encode()),
    )
    service = Mock()
    service.get_workflow_status.return_value = {
        "success": True,
        "workflow": {"metadata": {"resourceVersion": "12"}},
        "phase": "Running",
        "started_at": "2026-08-15T10:00:00Z",
        "finished_at": None,
    }

    _, result = load_slim_workflow(
        service,
        "migration-workflow",
        "ma",
        argo_url="https://argo",
        token=None,
        insecure=True,
        request_get=lambda *_args, **_kwargs: response,
    )

    assert result["status"]["nodes"]["retry-group"]["inputs"] == {
        "parameters": [{
            "name": "retryGroupName_view",
            "value": "CapturedTraffic: p2-topic",
        }],
    }
    response.close.assert_called_once()


def test_slim_workflow_http_error_preserves_response_status():
    response = Mock(status_code=404)
    service = Mock()
    service.get_workflow_status.return_value = {
        "success": False,
        "error": "not found",
    }

    with pytest.raises(requests.HTTPError) as raised:
        load_slim_workflow(
            service,
            "migration-workflow",
            "ma",
            argo_url="https://argo",
            token=None,
            insecure=True,
            request_get=lambda *_args, **_kwargs: response,
        )

    assert raised.value.response is response
    assert raised.value.response.status_code == 404
    response.close.assert_called_once()


def test_slim_workflow_bounds_the_streaming_argo_request():
    from console_link.workflow.timeouts import ARGO_REQUEST_TIMEOUT

    requests_made = []
    response = Mock(
        status_code=200,
        raw=io.BytesIO(json.dumps({"status": {"nodes": {}}}).encode()),
    )
    service = Mock()
    service.get_workflow_status.return_value = {"success": True, "workflow": {}}

    load_slim_workflow(
        service,
        "migration-workflow",
        "ma",
        argo_url="https://argo",
        token=None,
        insecure=True,
        request_get=lambda *_args, **kwargs: requests_made.append(kwargs) or response,
    )

    assert requests_made[0]["timeout"] == ARGO_REQUEST_TIMEOUT
    assert requests_made[0]["stream"] is True


def test_workflow_service_bounds_argo_status_requests(monkeypatch):
    from console_link.workflow.services import workflow_service
    from console_link.workflow.timeouts import ARGO_REQUEST_TIMEOUT

    requests_made = []

    def timed_out(*_args, **kwargs):
        requests_made.append(kwargs)
        raise requests.exceptions.ReadTimeout("Read timed out.")

    monkeypatch.setattr(workflow_service.requests, "get", timed_out)

    result = workflow_service.WorkflowService().get_workflow_status(
        "migration-workflow",
        "ma",
        "https://argo",
        None,
        True,
    )

    assert requests_made[0]["timeout"] == ARGO_REQUEST_TIMEOUT
    assert result["success"] is False


def _round_workflow():
    """A parent whose snapshot sequence has one round merged in from a child Workflow."""
    return {
        "metadata": {"name": "migration-workflow", "resourceVersion": "7"},
        "status": {"nodes": {
            "supervisor": {
                "id": "supervisor", "displayName": "sequence", "type": "Pod", "phase": "Running",
                "templateRef": {"name": "full-migration", "template": "runSnapshotSequence"},
                "children": ["round-node"], "unrelated": "dropped",
            },
            "round-node": {
                "id": "round-node", "displayName": "backfill", "type": "Pod", "phase": "Running",
                "boundaryID": "supervisor", "workflowName": "migration-workflow-round-1",
                "inputs": {"parameters": [
                    {"name": "resourceName", "value": "source-target-orders-1-main"},
                    {"name": "irrelevant", "value": "discard me"},
                ]},
                "outputs": {"artifacts": [{"name": "statusOutput"}, {"name": "other"}]},
            },
        }},
    }


def test_slim_workflow_with_rounds_uses_the_merged_workflow_and_keeps_round_nodes():
    service = Mock()
    service.get_workflow_status.return_value = {
        "success": True, "workflow": _round_workflow(), "phase": "Running",
        "started_at": "2026-08-15T10:00:00Z", "finished_at": None,
    }
    request_get = Mock(side_effect=AssertionError("the parent must not be streamed a second time"))

    result, slim = load_slim_workflow(
        service, "migration-workflow", "ma",
        argo_url="https://argo", token=None, insecure=True, request_get=request_get)

    assert result["success"]
    nodes = slim["status"]["nodes"]
    assert set(nodes) == {"supervisor", "round-node"}
    assert nodes["round-node"]["workflowName"] == "migration-workflow-round-1"
    assert nodes["round-node"]["boundaryID"] == "supervisor"
    assert nodes["round-node"]["inputs"]["parameters"] == [
        {"name": "resourceName", "value": "source-target-orders-1-main"}]
    assert nodes["round-node"]["outputs"]["artifacts"] == [{"name": "statusOutput"}]
    assert "unrelated" not in nodes["supervisor"]
    assert slim["metadata"] == {"name": "migration-workflow", "resourceVersion": "7"}
    assert slim["status"]["phase"] == "Running"


def test_slim_workflow_without_rounds_still_streams_the_parent():
    workflow = {"status": {"nodes": {"a": {"displayName": "a"}}}}
    response = Mock(status_code=200, raw=io.BytesIO(json.dumps(workflow).encode()))
    service = Mock()
    service.get_workflow_status.return_value = {
        "success": True, "workflow": {"metadata": {"resourceVersion": "1"}}, "phase": "Running",
        "started_at": None, "finished_at": None,
    }
    request_get = Mock(return_value=response)

    _, slim = load_slim_workflow(
        service, "wf", "ma", argo_url="https://argo", token=None, insecure=True, request_get=request_get)

    request_get.assert_called_once()
    assert request_get.call_args.kwargs["stream"] is True
    assert set(slim["status"]["nodes"]["a"]) >= {"id", "displayName", "inputs", "outputs"}
    response.close.assert_called_once()
