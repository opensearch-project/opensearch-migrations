import json
import tempfile
from pathlib import Path
from unittest.mock import Mock, patch

import pytest
from click.shell_completion import CompletionItem

from console_link.workflow.commands.autocomplete_k8s_labels import _fetch_workflow_labels, complete_label_value


@pytest.mark.parametrize('sequence', [False, True])
def test_fetch_workflow_labels_includes_current_round_with_the_same_argo_connection(sequence):
    root = {
        'metadata': {'name': 'wf1', 'uid': 'root-uid'},
        'status': {'nodes': {'wf1': {'inputs': {'parameters': [
            {'name': 'taskK8sLabel', 'value': 'captureProxy'},
        ]}}}},
    }
    if sequence:
        root['spec'] = {'arguments': {'parameters': [
            {'name': 'config', 'value': 'snapshotSequences: [{name: orders}]'},
        ]}}
    child_labels = {'source': 'source1', 'target': 'target1', 'snapshot': 'round42'}
    child = {
        'metadata': {'name': 'round-42', 'ownerReferences': [
            {'kind': 'Workflow', 'name': 'wf1', 'uid': 'root-uid'},
        ]},
        'status': {'nodes': {'round-42': {'inputs': {'parameters': [
            {'name': f'{key}K8sLabel', 'value': value} for key, value in child_labels.items()
        ]}}}},
    }
    bodies = [root, {'items': [child]}, child] if sequence else [root]
    responses = [Mock(status_code=200, json=Mock(return_value=body)) for body in bodies]
    with patch('console_link.workflow.commands.autocomplete_k8s_labels.requests.get',
               side_effect=responses) as get:
        labels, combos = _fetch_workflow_labels('wf1', 'ma', 'https://custom-argo', 'token', False)

    expected = {'task': {'captureProxy'}}
    if sequence:
        expected.update({key: {value} for key, value in child_labels.items()})
        assert frozenset(child_labels.items()) in combos
    assert labels == expected
    assert get.call_count == len(bodies)
    for call in get.call_args_list:
        assert call.args[0].startswith('https://custom-argo/api/v1/workflows/ma')
        assert call.kwargs['headers'] == {'Authorization': 'Bearer token'}
        assert call.kwargs['verify'] is True
        assert call.kwargs['timeout'] == 5


def test_complete_label_value_returns_matching_values():
    ctx = Mock()
    ctx.params = {'workflow_name': 'test-workflow'}

    with patch(
        'console_link.workflow.commands.autocomplete_k8s_labels._get_cached_label_data',
        return_value=({'task': {'captureProxy', 'trafficReplayer'}}, [])
    ):
        results = complete_label_value('task')(ctx, None, 'tra')

    assert all(isinstance(result, CompletionItem) for result in results)
    assert [result.value for result in results] == ['trafficReplayer']


def test_complete_label_value_filters_overconstrained_combos():
    ctx = Mock()
    ctx.params = {
        'source': 'source1',
        'target': None,
        'snapshot': None,
        'task': None,
        'from_snapshot_migration': None,
        'labels': (),
    }
    label_map = {
        'source': {'source1', 'source2'},
        'task': {'captureProxy', 'trafficReplayer'},
    }
    valid_combos = [
        frozenset({('source', 'source1'), ('task', 'captureProxy')}),
        frozenset({('source', 'source2'), ('task', 'trafficReplayer')}),
    ]

    with patch(
        'console_link.workflow.commands.autocomplete_k8s_labels._get_cached_label_data',
        return_value=(label_map, valid_combos)
    ):
        results = complete_label_value('task')(ctx, None, '')

    assert [result.value for result in results] == ['captureProxy']


def test_complete_label_value_considers_raw_label_filters():
    ctx = Mock()
    ctx.params = {
        'source': None,
        'target': None,
        'snapshot': None,
        'task': None,
        'from_snapshot_migration': None,
        'labels': ('source=source1',),
    }
    label_map = {
        'source': {'source1'},
        'task': {'captureProxy', 'trafficReplayer'},
    }
    valid_combos = [
        frozenset({('source', 'source1'), ('task', 'trafficReplayer')}),
    ]

    with patch(
        'console_link.workflow.commands.autocomplete_k8s_labels._get_cached_label_data',
        return_value=(label_map, valid_combos)
    ):
        results = complete_label_value('task')(ctx, None, '')

    assert [result.value for result in results] == ['trafficReplayer']


def test_complete_label_value_with_cache():
    ctx = Mock()
    ctx.params = {'workflow_name': 'cached-workflow'}
    cache_dir = Path(tempfile.gettempdir()) / "workflow_completions"
    cache_dir.mkdir(exist_ok=True)
    cache_file = cache_dir / "labels_cached-workflow.json"
    cache_file.write_text(json.dumps({
        'labels': {'task': ['captureProxy']},
        'combos': [[('task', 'captureProxy')]]
    }))

    try:
        with patch('console_link.workflow.commands.autocomplete_k8s_labels._fetch_workflow_labels') as mock_fetch:
            results = complete_label_value('task')(ctx, None, '')
            mock_fetch.assert_not_called()

        assert [result.value for result in results] == ['captureProxy']
    finally:
        cache_file.unlink(missing_ok=True)


def test_complete_label_value_empty_data():
    ctx = Mock()
    ctx.params = {'workflow_name': 'test-workflow'}

    with patch(
        'console_link.workflow.commands.autocomplete_k8s_labels._get_cached_label_data',
        return_value=({}, [])
    ):
        results = complete_label_value('task')(ctx, None, '')

    assert results == []


def _pod(component):
    return Mock(metadata=Mock(labels={'migrations.opensearch.org/component': component}))


@pytest.mark.parametrize('workflow_labels, expected_selector', [
    ({}, 'workflows.argoproj.io/workflow=wf1'),
    ({'migrations.opensearch.org/workflow': 'wf1'}, 'migrations.opensearch.org/workflow=wf1'),
])
def test_complete_component_value_reads_pods_in_the_workflow(workflow_labels, expected_selector):
    from console_link.workflow.commands.autocomplete_k8s_labels import complete_component_value
    ctx = Mock()
    ctx.params = {'workflow_name': 'wf1', 'namespace': 'ma'}
    core = Mock()
    core.list_namespaced_pod.return_value = Mock(items=[_pod('rfs-worker'), _pod('rfs-coordinator'),
                                                        _pod('rfs-worker')])

    with patch('console_link.workflow.commands.autocomplete_k8s_labels.load_k8s_config'), \
            patch('console_link.workflow.commands.autocomplete_k8s_labels.client.CoreV1Api', return_value=core), \
            patch('console_link.workflow.commands.argo_utils.get_workflow',
                  return_value={'spec': {'podMetadata': {'labels': workflow_labels}}}):
        results = complete_component_value(ctx, None, 'rfs-')

    assert [result.value for result in results] == ['rfs-coordinator', 'rfs-worker']
    core.list_namespaced_pod.assert_called_once_with(
        'ma', label_selector=f'migrations.opensearch.org/component,{expected_selector}')


def test_complete_component_value_spans_workflows_with_all_workflows():
    from console_link.workflow.commands.autocomplete_k8s_labels import complete_component_value
    ctx = Mock()
    ctx.params = {'workflow_name': 'wf1', 'all_workflows': True, 'namespace': 'ma'}
    core = Mock()
    core.list_namespaced_pod.return_value = Mock(items=[_pod('capture-proxy')])

    with patch('console_link.workflow.commands.autocomplete_k8s_labels.load_k8s_config'), \
            patch('console_link.workflow.commands.autocomplete_k8s_labels.client.CoreV1Api', return_value=core):
        results = complete_component_value(ctx, None, '')

    assert [result.value for result in results] == ['capture-proxy']
    core.list_namespaced_pod.assert_called_once_with('ma', label_selector='migrations.opensearch.org/component')


def test_complete_component_value_without_cluster_access_offers_nothing():
    from console_link.workflow.commands.autocomplete_k8s_labels import complete_component_value
    ctx = Mock()
    ctx.params = {'workflow_name': 'wf1'}

    with patch('console_link.workflow.commands.autocomplete_k8s_labels.load_k8s_config',
               side_effect=Exception("no kubeconfig")):
        assert complete_component_value(ctx, None, '') == []
