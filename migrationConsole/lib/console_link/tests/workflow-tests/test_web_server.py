from unittest.mock import Mock

import pytest
import requests

from console_link.workflow.web.server import (
    cloudwatch_log_group_url,
    deployment_identity,
    load_workflow_for_approvals,
)


@pytest.mark.parametrize("labels,display_name", [
    ({}, "kind-staging"),
    ({"workflowWebClusterName": "production"}, "production"),
])
def test_replacement_console_reads_the_same_installed_identity(monkeypatch, labels, display_name):
    monkeypatch.setenv("MANAGE_WEB_CLUSTER_NAME", "kind-staging")
    for _ in range(2):
        runtime = Mock(context_name="in-cluster")
        runtime.core_api.read_namespaced_config_map.return_value = Mock(
            metadata=Mock(uid="installation-uid"), data=labels,
        )
        identity = deployment_identity(runtime, "ma")
        runtime.core_api.read_namespaced_config_map.assert_called_once_with("provider-config", "ma")
        assert identity.model_dump() == {"id": "installation-uid", "namespace": "ma", "cluster": display_name}


def _http_error(status_code):
    return requests.HTTPError(
        f"Request failed with status {status_code}",
        response=Mock(status_code=status_code),
    )


def test_approval_workflow_loader_treats_argo_404_as_absent_workflow():
    argo_service = Mock()
    argo_service.get_workflow.side_effect = _http_error(404)

    assert load_workflow_for_approvals(
        argo_service,
        "migration-workflow",
        "ma",
    ) == {}


@pytest.mark.parametrize("status_code", [401, 500])
def test_approval_workflow_loader_preserves_argo_failures(status_code):
    argo_service = Mock()
    argo_service.get_workflow.side_effect = _http_error(status_code)

    with pytest.raises(requests.HTTPError) as raised:
        load_workflow_for_approvals(
            argo_service,
            "migration-workflow",
            "ma",
        )

    assert raised.value.response.status_code == status_code


def test_cloudwatch_log_group_url_builds_console_deep_link():
    assert cloudwatch_log_group_url(
        "us-east-2",
        "/migration-assistant-dev-us-east-2/logs",
    ) == (
        "https://console.aws.amazon.com/cloudwatch/home?region=us-east-2"
        "#logsV2:log-groups/log-group/"
        "$252Fmigration-assistant-dev-us-east-2$252Flogs"
    )


@pytest.mark.parametrize(
    ("region", "log_group"),
    [(None, "/logs"), ("us-east-2", None), ("", "/logs"), ("us-east-2", "")],
)
def test_cloudwatch_log_group_url_requires_explicit_configuration(
    region,
    log_group,
):
    assert cloudwatch_log_group_url(region, log_group) is None


@pytest.mark.parametrize("argv,insecure", [
    ([], True),
    (["--insecure"], True),
    (["--no-insecure"], False),
])
def test_argo_tls_verification_can_be_enabled(monkeypatch, argv, insecure):
    from console_link.workflow.web import server

    run_server = Mock()
    monkeypatch.setattr(server, "run_server", run_server)
    server.main(argv)
    assert run_server.call_args.kwargs["insecure"] is insecure
