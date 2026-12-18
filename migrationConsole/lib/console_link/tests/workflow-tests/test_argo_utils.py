# Copyright (c) 2026 Atlassian US, Inc.
# SPDX-License-Identifier: Apache-2.0

import pytest
from kubernetes.client.rest import ApiException

from console_link.workflow.commands import argo_utils


WORKFLOW = dict(group='argoproj.io', version='v1alpha1', namespace='migration', plural='workflows', name='reindex')


@pytest.fixture
def api(mocker):
    return mocker.patch.object(argo_utils.client, 'CustomObjectsApi', autospec=True).return_value


def test_get_existing_workflow(api):
    workflow = {'metadata': {'name': 'reindex'}, 'status': {'phase': 'Running'}}
    api.get_namespaced_custom_object.return_value = workflow

    assert argo_utils.get_workflow('migration', 'reindex') == workflow
    api.get_namespaced_custom_object.assert_called_once_with(**WORKFLOW)


def test_workflow_exists(api):
    assert argo_utils.workflow_exists('migration', 'reindex') is True
    api.get_namespaced_custom_object.assert_called_once_with(**WORKFLOW)


@pytest.mark.parametrize('lookup, missing', [(argo_utils.get_workflow, None), (argo_utils.workflow_exists, False)])
def test_lookup_missing_workflow(api, lookup, missing):
    api.get_namespaced_custom_object.side_effect = ApiException(status=404)

    assert lookup('migration', 'reindex') is missing


@pytest.mark.parametrize('lookup', [argo_utils.get_workflow, argo_utils.workflow_exists])
def test_lookup_does_not_treat_forbidden_as_missing(api, lookup):
    api.get_namespaced_custom_object.side_effect = ApiException(status=403)

    with pytest.raises(ApiException) as error:
        lookup('migration', 'reindex')
    assert error.value.status == 403


def test_stop_workflow_requests_graceful_shutdown(api):
    assert argo_utils.stop_workflow('migration', 'reindex') is True
    api.patch_namespaced_custom_object.assert_called_once_with(**WORKFLOW, body={'spec': {'shutdown': 'Stop'}})


def test_stop_workflow_reports_patch_failure(api):
    api.patch_namespaced_custom_object.side_effect = ApiException(status=409)

    assert argo_utils.stop_workflow('migration', 'reindex') is False


def test_delete_workflow(api):
    assert argo_utils.delete_workflow('migration', 'reindex') is True
    api.delete_namespaced_custom_object.assert_called_once_with(**WORKFLOW)


@pytest.mark.parametrize('status, success', [(404, True), (403, False)])
def test_delete_only_treats_not_found_as_success(api, status, success):
    api.delete_namespaced_custom_object.side_effect = ApiException(status=status)

    assert argo_utils.delete_workflow('migration', 'reindex') is success


def test_wait_returns_as_soon_as_workflow_disappears(mocker):
    clock = mocker.patch.object(argo_utils, 'time')
    clock.monotonic.side_effect = [0, 0, 2]
    exists = mocker.patch.object(argo_utils, 'workflow_exists', side_effect=[True, False])

    assert argo_utils.wait_until_workflow_deleted('migration', 'reindex', interval_seconds=2) is True
    exists.assert_called_with('migration', 'reindex')
    clock.sleep.assert_called_once_with(2)


@pytest.mark.parametrize('still_exists, deleted', [(True, False), (False, True)])
def test_wait_checks_once_more_at_deadline(mocker, still_exists, deleted):
    clock = mocker.patch.object(argo_utils, 'time')
    clock.monotonic.side_effect = [10, 10, 11]
    exists = mocker.patch.object(argo_utils, 'workflow_exists', side_effect=[True, still_exists])

    assert argo_utils.wait_until_workflow_deleted('migration', 'reindex', timeout_seconds=1) is deleted
    exists.assert_called_with('migration', 'reindex')
    clock.sleep.assert_called_once_with(1)
