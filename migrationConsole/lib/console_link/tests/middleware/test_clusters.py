import console_link.middleware.clusters as clusters_

import pytest
import requests
import subprocess
import unittest.mock as mock

from console_link.models.cluster import AuthMethod, Cluster, HttpMethod
from tests.utils import create_valid_cluster


def test_run_test_benchmarks_runs_all_workloads_on_success(mocker):
    cluster = create_valid_cluster(auth_type=AuthMethod.NO_AUTH)
    run_mock = mocker.patch("subprocess.run", autospec=True,
                            return_value=subprocess.CompletedProcess(args=[], returncode=0))

    assert clusters_.run_test_benchmarks(cluster) is None

    assert run_mock.call_count == 4
    for call, workload in zip(run_mock.call_args_list, ["geonames", "http_logs", "nested", "nyc_taxis"]):
        assert f"--workload={workload} " in call.args[0]


@pytest.mark.parametrize("failure_index", [0, 1, 2, 3])
def test_run_test_benchmarks_stops_at_failed_workload(mocker, failure_index):
    cluster = create_valid_cluster(auth_type=AuthMethod.NO_AUTH)
    workloads = ["geonames", "http_logs", "nested", "nyc_taxis"]
    run_mock = mocker.patch("subprocess.run", autospec=True, side_effect=[
        subprocess.CompletedProcess(args=[], returncode=1 if index == failure_index else 0)
        for index in range(len(workloads))
    ])

    with pytest.raises(RuntimeError, match=workloads[failure_index]):
        clusters_.run_test_benchmarks(cluster)

    assert run_mock.call_count == failure_index + 1
    for call, workload in zip(run_mock.call_args_list, workloads[:failure_index + 1]):
        assert f"--workload={workload} " in call.args[0]


@pytest.mark.parametrize("failure_index", [0, 5])
def test_run_aoss_test_benchmarks_stops_at_failed_workload(mocker, failure_index):
    cluster = create_valid_cluster(auth_type=AuthMethod.NO_AUTH)
    workloads = ["geonames", "pmc", "so", "http_logs", "eventdata", "vectorsearch", "vectorsearch"]
    ensure_workload = mocker.patch("console_link.middleware.clusters._ensure_vectorsearch_workload")
    run_mock = mocker.patch("subprocess.run", autospec=True, side_effect=[
        subprocess.CompletedProcess(args=[], returncode=1 if index == failure_index else 0)
        for index in range(len(workloads))
    ])

    with pytest.raises(RuntimeError, match=workloads[failure_index]):
        clusters_.run_aoss_test_benchmarks(cluster)

    assert run_mock.call_count == failure_index + 1
    if failure_index < 5:
        ensure_workload.assert_not_called()
    else:
        ensure_workload.assert_called_once_with()


def test_connection_check_with_exception(mocker):
    cluster = create_valid_cluster()
    api_mock = mocker.patch.object(Cluster, 'call_api', side_effect=Exception('Attempt to connect to cluster failed'))

    result = clusters_.connection_check(cluster)
    api_mock.assert_called()
    assert 'Attempt to connect to cluster failed' in result.connection_message
    assert not result.connection_established
    assert result.status == clusters_.ConnectionCheckStatus.FAILED
    assert result.stages == (
        clusters_.ConnectionCheckStage(
            name="cluster-api",
            status=clusters_.ConnectionCheckStageStatus.FAILED,
            message="Attempt to connect to cluster failed",
            code="unexpected-error",
        ),
    )


def test_connection_check_succesful(requests_mock):
    cluster = create_valid_cluster()
    requests_mock.get(f"{cluster.endpoint}/", json={'version': {'number': '2.15'}})

    result = clusters_.connection_check(cluster)
    assert result.connection_established
    assert result.connection_message == 'Successfully connected!'
    assert result.cluster_version == '2.15'
    assert result.status == clusters_.ConnectionCheckStatus.VALID
    assert result.to_dict() == {
        "status": "valid",
        "connection_established": True,
        "connection_message": "Successfully connected!",
        "cluster_version": "2.15",
        "stages": [{
            "name": "cluster-api",
            "status": "passed",
            "message": "Connected and authenticated.",
            "http_status": 200,
        }],
    }


def test_connection_check_classifies_authentication_failure(mocker):
    cluster = create_valid_cluster()
    response = requests.Response()
    response.status_code = 401
    response.reason = "Unauthorized"
    response.url = f"{cluster.endpoint}/"
    response._content = b'{"message":"The configured credentials were rejected."}'
    api_mock = mocker.patch.object(Cluster, 'call_api', return_value=response)

    result = clusters_.connection_check(cluster)

    api_mock.assert_called_once()
    assert result.status == clusters_.ConnectionCheckStatus.FAILED
    assert result.stages[0].code == "authentication-failed"
    assert result.stages[0].http_status == 401
    assert "authentication" in result.connection_message.lower()
    assert result.diagnostic_log == (
        "HTTP 401 Unauthorized\n\n"
        '{"message":"The configured credentials were rejected."}'
    )


def test_connection_check_classifies_tls_failure(mocker):
    cluster = create_valid_cluster()
    api_mock = mocker.patch.object(
        Cluster,
        'call_api',
        side_effect=requests.exceptions.SSLError("certificate verify failed"),
    )

    result = clusters_.connection_check(cluster)

    api_mock.assert_called_once()
    assert result.status == clusters_.ConnectionCheckStatus.FAILED
    assert result.stages[0].code == "tls-failed"
    assert "certificate verify failed" in result.stages[0].message


def test_cat_indices_with_refresh(requests_mock):
    cluster = create_valid_cluster(auth_type=AuthMethod.NO_AUTH)
    refresh_mock = requests_mock.get(f"{cluster.endpoint}/_refresh")
    indices_mock = requests_mock.get(f"{cluster.endpoint}/_cat/indices/_all")

    clusters_.cat_indices(cluster, refresh=True)
    assert refresh_mock.call_count == 1
    assert indices_mock.call_count == 1


def test_cat_indices_with_error_prints_cleanly():
    cluster = mock.Mock(spec=Cluster)
    error_message = "Secret has improper JSON structure"
    cluster.call_api.side_effect = ValueError(error_message)

    response_str = clusters_.cat_indices(cluster, refresh=False)
    cluster.call_api.assert_called_once()
    assert response_str == f"Error: Unable to perform cat-indices command with message: {error_message}"


def test_cat_indices_always_returns_str(requests_mock):
    """cat_indices must return str in both success and error paths so callers never need .decode()."""
    # Success path
    cluster = create_valid_cluster(auth_type=AuthMethod.NO_AUTH)
    requests_mock.get(f"{cluster.endpoint}/_cat/indices/_all", text="green open my-index 1 0 5 0 10kb 10kb\n")
    result = clusters_.cat_indices(cluster, refresh=False)
    assert isinstance(result, str)
    assert "my-index" in result

    # Error path
    err_cluster = mock.Mock(spec=Cluster)
    err_cluster.call_api.side_effect = ConnectionError("cluster unreachable")
    result = clusters_.cat_indices(err_cluster, refresh=False)
    assert isinstance(result, str)
    assert "Error" in result


def test_clear_indices(requests_mock):
    cluster = create_valid_cluster(auth_type=AuthMethod.NO_AUTH)
    mock = requests_mock.delete(f"{cluster.endpoint}/*,-.*,-searchguard*,-sg7*,.migrations_working_state*")
    clusters_.clear_indices(cluster)
    assert mock.call_count == 1


DESTRUCTIVE_GUARD_RESPONSE = {
    "error": {
        "root_cause": [{
            "type": "illegal_argument_exception",
            "reason": "Wildcard expressions or all indices are not allowed"
        }],
        "type": "illegal_argument_exception",
        "reason": "Wildcard expressions or all indices are not allowed"
    },
    "status": 400
}


def test_clear_indices_wildcard_rejected_by_destructive_guard(requests_mock):
    # A target with action.destructive_requires_name=true rejects the wildcard delete form.
    cluster = create_valid_cluster(auth_type=AuthMethod.NO_AUTH)
    requests_mock.delete(
        f"{cluster.endpoint}/*,-.*,-searchguard*,-sg7*,.migrations_working_state*",
        status_code=400,
        json=DESTRUCTIVE_GUARD_RESPONSE
    )

    result = clusters_.clear_indices(cluster)

    assert "action.destructive_requires_name" in result
    assert "by name" in result
    # The raw requests error alone is not actionable.
    assert result != "Error encountered when clearing indices: 400 Client Error: Bad Request"


def test_clear_indices_unrelated_400_is_not_blamed_on_the_guard(requests_mock):
    # Only the destructive-guard rejection should get the specialised message.
    cluster = create_valid_cluster(auth_type=AuthMethod.NO_AUTH)
    requests_mock.delete(
        f"{cluster.endpoint}/*,-.*,-searchguard*,-sg7*,.migrations_working_state*",
        status_code=400,
        json={"error": {"type": "parse_exception", "reason": "something else entirely"}, "status": 400}
    )

    result = clusters_.clear_indices(cluster)

    assert "action.destructive_requires_name" not in result
    assert "Error encountered when clearing indices" in result


def test_call_api_via_middleware(requests_mock):
    cluster = create_valid_cluster(auth_type=AuthMethod.NO_AUTH)
    requests_mock.get(f"{cluster.endpoint}/test_api", json={'test': True})

    result = clusters_.call_api(cluster, '/test_api')
    response = result.http_response
    assert response.status_code == 200
    assert response.json() == {'test': True}


def test_call_api_with_head_method(requests_mock):
    cluster = create_valid_cluster(auth_type=AuthMethod.NO_AUTH)
    requests_mock.head(f"{cluster.endpoint}/test_api")

    result = clusters_.call_api(cluster, '/test_api', HttpMethod.HEAD)
    response = result.http_response
    assert response.status_code == 200


def test_call_api_with_error_prints_cleanly():
    cluster = mock.Mock(spec=Cluster)
    error_message = "Secret has improper JSON structure"
    cluster.call_api.side_effect = ValueError(error_message)

    result = clusters_.call_api(cluster, "/test_api")
    cluster.call_api.assert_called_once()
    assert result.error_message == f"Error: Unable to perform cluster command with message: {error_message}"


def test_call_api_timeout_returns_friendly_message():
    import requests.exceptions
    cluster = mock.Mock(spec=Cluster)
    cluster.call_api.side_effect = requests.exceptions.ConnectTimeout(
        "HTTPSConnectionPool(host='example.com', port=443): Connect timed out. (connect timeout=15)")

    result = clusters_.call_api(cluster, "/test_api", timeout=15)
    assert result.http_response is None
    assert "timed out" in result.error_message
    assert "15s" in result.error_message
    assert "--timeout" in result.error_message
    assert "HTTPSConnectionPool" not in result.error_message


def test_connection_check_serverless_uses_read_only_probe(requests_mock):
    cluster = create_valid_cluster(
        endpoint="https://abc123.us-east-1.aoss.amazonaws.com",
        auth_type=AuthMethod.NO_AUTH,
    )
    requests_mock.get(f"{cluster.endpoint}/", status_code=404)
    requests_mock.get(f"{cluster.endpoint}/_cat/indices", text="")

    result = clusters_.connection_check(cluster)

    assert result.connection_established
    assert result.status == clusters_.ConnectionCheckStatus.VALID
    assert "Successfully connected" in result.connection_message
    assert result.stages[0].http_status == 200
    assert all(request.method == "GET" for request in requests_mock.request_history)


def test_connection_check_serverless_read_probe_failure_is_structured(requests_mock):
    cluster = create_valid_cluster(
        endpoint="https://abc123.us-east-1.aoss.amazonaws.com",
        auth_type=AuthMethod.NO_AUTH,
    )
    requests_mock.get(f"{cluster.endpoint}/", status_code=404)
    requests_mock.get(
        f"{cluster.endpoint}/_cat/indices",
        status_code=403,
        json={"error": {"reason": "User does not have permissions"}},
    )

    result = clusters_.connection_check(cluster)

    assert not result.connection_established
    assert result.status == clusters_.ConnectionCheckStatus.FAILED
    assert result.stages[0].code == "authorization-failed"
    assert result.stages[0].http_status == 403
