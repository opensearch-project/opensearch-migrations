"""Unit tests for Argo workflow completion polling."""

from unittest.mock import Mock

import pytest
import requests

from console_link.workflow.commands import suspend_steps


@pytest.mark.parametrize("phase", ["Succeeded", "Failed", "Error", "Stopped"])
def test_returns_terminal_phase(monkeypatch, phase):
    response = Mock(status_code=200)
    response.json.return_value = {"status": {"phase": phase}}
    get = Mock(return_value=response)
    monkeypatch.setattr(suspend_steps.requests, "get", get)

    result = suspend_steps.wait_for_workflow_completion(
        "workflow-1", "namespace-1", "https://argo.example", "token", False
    )

    assert result == phase
    get.assert_called_once_with(
        "https://argo.example/api/v1/workflows/namespace-1/workflow-1",
        headers={"Authorization": "Bearer token"},
        verify=True,
        timeout=10,
    )


def test_omits_authorization_header_without_token(monkeypatch):
    response = Mock(status_code=200)
    response.json.return_value = {"status": {"phase": "Succeeded"}}
    get = Mock(return_value=response)
    monkeypatch.setattr(suspend_steps.requests, "get", get)

    suspend_steps.wait_for_workflow_completion(
        "workflow-1", "namespace-1", "https://argo.example", None, True
    )

    assert get.call_args.kwargs["headers"] == {}
    assert get.call_args.kwargs["verify"] is False


def test_retries_request_exception(monkeypatch):
    response = Mock(status_code=200)
    response.json.return_value = {"status": {"phase": "Failed"}}
    get = Mock(side_effect=[requests.RequestException("temporary failure"), response])
    sleep = Mock()
    monkeypatch.setattr(suspend_steps.requests, "get", get)
    monkeypatch.setattr(suspend_steps.time, "sleep", sleep)

    result = suspend_steps.wait_for_workflow_completion(
        "workflow-1", "namespace-1", "https://argo.example", None, False
    )

    assert result == "Failed"
    assert get.call_count == 2
    sleep.assert_called_once_with(5)


def test_retries_non_success_status(monkeypatch):
    response = Mock(status_code=200)
    response.json.return_value = {"status": {"phase": "Succeeded"}}
    get = Mock(side_effect=[Mock(status_code=503), response])
    sleep = Mock()
    monkeypatch.setattr(suspend_steps.requests, "get", get)
    monkeypatch.setattr(suspend_steps.time, "sleep", sleep)

    result = suspend_steps.wait_for_workflow_completion(
        "workflow-1", "namespace-1", "https://argo.example", None, False
    )

    assert result == "Succeeded"
    assert get.call_count == 2
    sleep.assert_called_once_with(5)


def test_polls_until_workflow_reaches_terminal_phase(monkeypatch):
    running = Mock(status_code=200)
    running.json.return_value = {"status": {"phase": "Running"}}
    completed = Mock(status_code=200)
    completed.json.return_value = {"status": {"phase": "Succeeded"}}
    get = Mock(side_effect=[running, completed])
    sleep = Mock()
    monkeypatch.setattr(suspend_steps.requests, "get", get)
    monkeypatch.setattr(suspend_steps.time, "sleep", sleep)

    result = suspend_steps.wait_for_workflow_completion(
        "workflow-1", "namespace-1", "https://argo.example", None, False
    )

    assert result == "Succeeded"
    assert get.call_count == 2
    sleep.assert_called_once_with(5)


def test_returns_none_after_timeout(monkeypatch):
    response = Mock(status_code=200)
    response.json.return_value = {"status": {"phase": "Running"}}
    get = Mock(return_value=response)
    sleep = Mock()
    times = iter([0, 0, 6])
    monkeypatch.setattr(suspend_steps.requests, "get", get)
    monkeypatch.setattr(suspend_steps.time, "time", lambda: next(times))
    monkeypatch.setattr(suspend_steps.time, "sleep", sleep)

    result = suspend_steps.wait_for_workflow_completion(
        "workflow-1",
        "namespace-1",
        "https://argo.example",
        None,
        False,
        timeout_seconds=5,
    )

    assert result is None
    get.assert_called_once()
    sleep.assert_called_once_with(5)
