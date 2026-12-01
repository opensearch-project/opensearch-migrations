"""Compatibility of ordinary workflow commands with independently running rounds."""

import base64
import copy
import gzip
import json
from unittest.mock import Mock, patch

import pytest
from click.testing import CliRunner

from console_link.workflow.child_workflows import (
    PARENT_WORKFLOW_LABEL, SNAPSHOT_SEQUENCE_LABEL, has_snapshot_sequences, include_child_workflows, workflow_nodes,
)
from console_link.workflow.cli import workflow_cli
from console_link.workflow.commands import argo_utils, reset, submit
from console_link.workflow.commands.approve import waiting_gates
from console_link.workflow.commands.status import WorkflowDataFetcher
from console_link.workflow.services.workflow_service import WorkflowService
from console_link.workflow.tree_utils import get_step_status_output, build_nested_workflow_tree
from console_link.workflow.tui.manage_injections import make_argo_service


def workflows():
    root = {
        'metadata': {'name': 'migration', 'uid': 'root-uid'},
        'status': {'phase': 'Running', 'nodes': {
            'migration': {'id': 'migration', 'type': 'Steps', 'displayName': 'migration'},
            'supervisor': {
                'id': 'supervisor', 'type': 'Pod', 'displayName': 'backfill',
                'boundaryID': 'migration', 'templateName': 'runsnapshotsequence',
                'inputs': {'parameters': [{'name': 'sequencePlan', 'value': '{"name":"orders"}'}]},
            },
        }},
    }
    child = {
        'metadata': {
            'name': 'round-42',
            'labels': {PARENT_WORKFLOW_LABEL: 'migration', SNAPSHOT_SEQUENCE_LABEL: 'orders'},
            'ownerReferences': [{'kind': 'Workflow', 'name': 'migration', 'uid': 'root-uid'}],
        },
        'status': {'phase': 'Running', 'nodes': {
            'round-42': {'id': 'round-42', 'type': 'Steps', 'displayName': 'Round 42'},
            'approval': {
                'id': 'approval', 'type': 'Pod', 'phase': 'Running', 'boundaryID': 'round-42',
                'templateRef': {'template': 'waitforuserapproval'},
                'inputs': {'parameters': [{'name': 'resourceName', 'value': 'round-42-approval'}]},
            },
            'metadata-output': {
                'id': 'metadata-output', 'type': 'Pod', 'phase': 'Succeeded', 'boundaryID': 'round-42',
                'outputs': {'artifacts': [{'name': 'statusOutput'}]},
            },
        }},
    }
    previous = copy.deepcopy(child)
    previous['metadata']['name'] = 'old-round'
    previous['metadata']['ownerReferences'][0]['uid'] = 'previous-root-uid'
    return root, child, previous


def response(body, status=200):
    return Mock(status_code=status, json=lambda: body, headers={})


def test_ordinary_workflow_reads_keep_the_existing_response_and_make_no_child_requests():
    ordinary = {'metadata': {'name': 'one-round'}, 'status': {'nodes': {}}}
    with patch('console_link.workflow.child_workflows.requests.get') as get:
        assert include_child_workflows(ordinary, 'https://argo', 'ma', {}, False) is ordinary
        get.assert_not_called()
    compressed = base64.b64encode(gzip.compress(b'{"node":{"phase":"Running"}}')).decode()
    assert workflow_nodes({'status': {'compressedNodes': compressed}}) == {'node': {'phase': 'Running'}}
    assert has_snapshot_sequences({'spec': {'arguments': {'parameters': [{
        'name': 'config', 'value': 'snapshotSequences:\n- name: orders\n',
    }]}}})


def test_waiting_approval_and_artifacts_follow_only_children_of_the_current_parent():
    root, child, previous = workflows()
    with patch.object(argo_utils.client, 'CustomObjectsApi') as api:
        api.return_value.get_namespaced_custom_object.return_value = root
        api.return_value.list_namespaced_custom_object.return_value = {'items': [child, previous]}
        assert argo_utils.get_workflow('ma', 'migration') is root
        api.return_value.list_namespaced_custom_object.assert_not_called()
        assert waiting_gates('ma', 'migration') == [('round-42-approval', None, 'step')]
        combined = argo_utils.get_workflow_with_children('ma', 'migration')
        assert argo_utils.workflow_pod_selector('ma', 'migration') == \
            'workflows.argoproj.io/workflow in (migration,round-42)'
        root['spec'] = {'podMetadata': {'labels': {'migrations.opensearch.org/workflow': 'migration'}}}
        assert argo_utils.workflow_pod_selector('ma', 'migration') == 'migrations.opensearch.org/workflow=migration'
    assert 'approval' not in root['status']['nodes']
    tree = build_nested_workflow_tree(combined)
    assert tree[0]['children'][0]['children'][0]['display_name'] == 'Round 42'
    reference = get_step_status_output(combined, 'metadata-output')
    service = WorkflowService()
    with patch.object(service, 'get_artifact_content', return_value='output') as artifact:
        assert service.create_artifact_resolver('migration', 'ma', 'https://argo')(reference) == 'output'
        assert artifact.call_args.kwargs['workflow_name'] == 'round-42'


def test_status_and_manage_show_child_nodes_and_tolerate_a_pruned_round():
    root, child, previous = workflows()
    missing = copy.deepcopy(child)
    missing['metadata']['name'] = 'completed-round'
    with patch('requests.get', side_effect=[
        response(root), response({'items': [missing, child, previous]}),
        response({}, 404), response(child),
    ]):
        combined = WorkflowDataFetcher(WorkflowService()).get_workflow_data(
            'migration', 'https://argo', 'ma', False)
    assert combined['status']['nodes']['approval']['workflowName'] == 'round-42'

    with patch('requests.get', side_effect=[
        response(root), response({'items': [child]}), response(child),
    ]) as get:
        result, data = make_argo_service('https://argo', False, '').get_workflow('migration', 'ma')
    assert result['phase'] == 'Running'
    assert data['status']['nodes']['approval']['boundaryID'] == 'round-42'
    assert get.call_count == 3


def test_stop_command_stops_parent_before_children_and_delete_waits_for_cascading_cleanup():
    root, child, previous = workflows()
    with patch('console_link.workflow.commands.stop.load_k8s_config'), \
            patch.object(argo_utils.client, 'CustomObjectsApi') as api:
        api.return_value.patch_namespaced_custom_object.return_value = root
        api.return_value.list_namespaced_custom_object.return_value = {'items': [child, previous]}
        result = CliRunner().invoke(workflow_cli, ['stop', '--workflow-name', 'migration', '--namespace', 'ma'])
        assert result.exit_code == 0, result.output
        calls = api.return_value.patch_namespaced_custom_object.call_args_list
        assert [call.kwargs['name'] for call in calls] == ['migration', 'round-42']
        assert all(call.kwargs['body'] == {'spec': {'shutdown': 'Stop'}} for call in calls)
        assert argo_utils.delete_workflow('ma', 'ordinary')
        assert 'propagation_policy' not in api.return_value.delete_namespaced_custom_object.call_args.kwargs
        assert argo_utils.delete_workflow('ma', 'migration', foreground=True)
        assert api.return_value.delete_namespaced_custom_object.call_args.kwargs['propagation_policy'] == 'Foreground'


def test_resubmit_waits_for_sequence_children_before_starting_a_new_parent():
    root, _, _ = workflows()
    with patch.object(submit, 'get_workflow', return_value=root), \
            patch.object(submit, 'stop_workflow', return_value=True), \
            patch.object(submit, 'delete_workflow', return_value=True) as delete, \
            patch.object(submit, 'wait_until_workflow_deleted', return_value=True) as wait:
        assert submit._remove_existing_workflow('migration', 'ma')
    delete.assert_called_once_with('ma', 'migration', foreground=True)
    wait.assert_called_once_with('ma', 'migration', timeout_seconds=120)


@pytest.mark.parametrize('name,fields,stops_parent', [
    ('baseline', {}, True),
    ('round-42', {'spec': {'previousMigrationResourceName': 'round-41'}}, True),
    ('checkpoint', {'status': {'backfillSequence': {'run': 42}}}, True),
    ('independent', {}, False),
])
def test_reset_quiesces_only_sequence_resources_before_deleting_migration(name, fields, stops_parent):
    root, _, _ = workflows()
    root['spec'] = {'arguments': {'parameters': [{'name': 'config', 'value': json.dumps({
        'snapshotMigrations': [{'resourceName': 'baseline'}, {'resourceName': 'independent'}],
        'snapshotSequences': [{'name': 'orders', 'steps': [{'migrationIndex': 0}]}],
    })}]}}
    migration = {'metadata': {'labels': {'migrations.opensearch.org/workflow-name': 'migration'}}, **fields}
    events = []
    with patch.object(reset, '_resource_metadata', return_value=('uid', 'created')), \
            patch.object(reset, '_mark_deleting'), \
            patch.object(reset, '_cleanup_owned_resources', return_value=True), \
            patch.object(reset, '_cleanup_output_artifacts'), \
            patch.object(reset, '_wait_until_gone', return_value=True), \
            patch.object(reset.client, 'CustomObjectsApi') as api, \
            patch.object(reset, 'get_workflow', return_value=root), \
            patch.object(reset, 'stop_workflow', side_effect=lambda *_: events.append('stop') or True), \
            patch.object(reset, 'delete_workflow',
                         side_effect=lambda *_, **__: events.append('delete workflow') or True), \
            patch.object(reset, 'wait_until_workflow_deleted',
                         side_effect=lambda *_, **__: events.append('workflow gone') or True), \
            patch.object(reset, '_delete_crd', side_effect=lambda *_: events.append('delete CR') or True):
        api.return_value.get_namespaced_custom_object.return_value = migration
        assert reset._delete_and_wait('ma', 'snapshotmigrations', name) == (name, True)
    assert events == (['stop', 'delete workflow', 'workflow gone'] if stops_parent else []) + ['delete CR']
