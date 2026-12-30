# Copyright (c) 2026 Atlassian US, Inc.
# SPDX-License-Identifier: Apache-2.0

from unittest.mock import Mock

import pytest
from click.shell_completion import CompletionItem
from kubernetes.client.rest import ApiException

from console_link.workflow.commands import autocomplete_workflows
from console_link.workflow.models.utils import KubernetesConfigNotFoundError


@pytest.fixture
def api(mocker):
    mocker.patch.object(autocomplete_workflows, 'load_k8s_config')
    return mocker.patch.object(autocomplete_workflows.client, 'CustomObjectsApi', autospec=True).return_value


def test_complete_only_workflows_starting_with_prefix(api):
    api.list_namespaced_custom_object.return_value = {
        'items': [{'metadata': {'name': name}} for name in ('load-a', 'reload', 'load-b')]
    }

    results = autocomplete_workflows.get_workflow_completions(Mock(params={'namespace': 'data'}), None, 'load')

    api.list_namespaced_custom_object.assert_called_once_with(
        group='argoproj.io', version='v1alpha1', namespace='data', plural='workflows'
    )
    assert all(isinstance(item, CompletionItem) for item in results)
    assert [item.value for item in results] == ['load-a', 'load-b']


@pytest.mark.parametrize('params', [{}, {'namespace': None}, {'namespace': ''}])
def test_empty_prefix_lists_all_workflows_in_default_namespace(api, params):
    api.list_namespaced_custom_object.return_value = {
        'items': [{'metadata': {'name': 'load'}}, {'metadata': {'name': 'verify'}}]
    }

    results = autocomplete_workflows.get_workflow_completions(Mock(params=params), None, '')

    assert api.list_namespaced_custom_object.call_args.kwargs['namespace'] == 'ma'
    assert [item.value for item in results] == ['load', 'verify']


def test_no_completions_when_kubernetes_config_is_unavailable(mocker):
    mocker.patch.object(autocomplete_workflows, 'load_k8s_config', side_effect=KubernetesConfigNotFoundError)
    client = mocker.patch.object(autocomplete_workflows.client, 'CustomObjectsApi')

    assert autocomplete_workflows.get_workflow_completions(Mock(params={}), None, '') == []
    client.assert_not_called()


def test_no_completions_when_listing_workflows_is_forbidden(api):
    api.list_namespaced_custom_object.side_effect = ApiException(status=403)

    assert autocomplete_workflows.get_workflow_completions(Mock(params={}), None, '') == []
    api.list_namespaced_custom_object.assert_called_once()
