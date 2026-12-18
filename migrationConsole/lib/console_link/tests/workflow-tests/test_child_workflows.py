"""Compatibility of ordinary workflow commands with independently running rounds."""

import base64
import copy
import gzip
import json
from unittest.mock import Mock, patch

import pytest
from click.testing import CliRunner

from console_link.workflow.child_workflows import (
    PARENT_WORKFLOW_LABEL, SNAPSHOT_SEQUENCE_LABEL, has_snapshot_sequences, include_child_workflows,
    merge_child_workflows, workflow_nodes,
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
                'inputs': {'parameters': [{'name': 'sequenceName', 'value': 'orders'}]},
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


def test_replace_workflow_waits_for_sequence_children_before_starting_a_new_parent():
    root, _, _ = workflows()
    say = Mock()
    with patch.object(argo_utils, 'get_workflow', return_value=root), \
            patch.object(argo_utils, 'stop_workflow', return_value=True), \
            patch.object(argo_utils, 'delete_workflow', return_value=True) as delete, \
            patch.object(argo_utils, 'wait_until_workflow_deleted', return_value=True) as wait:
        assert argo_utils.replace_workflow('ma', 'migration', report=say)
    delete.assert_called_once_with('ma', 'migration', foreground=True)
    wait.assert_called_once_with('ma', 'migration', timeout_seconds=120)
    assert [call.args[0] for call in say.call_args_list] == [
        "Existing workflow 'migration' found; replacing...", "  Stopped", "  Deleted"]


def test_replace_workflow_uses_a_plain_delete_and_default_wait_without_rounds():
    with patch.object(argo_utils, 'get_workflow', return_value={'metadata': {'name': 'migration'}}), \
            patch.object(argo_utils, 'stop_workflow', return_value=False), \
            patch.object(argo_utils, 'delete_workflow', return_value=True) as delete, \
            patch.object(argo_utils, 'wait_until_workflow_deleted', return_value=True) as wait:
        assert argo_utils.replace_workflow('ma', 'migration')
    delete.assert_called_once_with('ma', 'migration', foreground=False)
    wait.assert_called_once_with('ma', 'migration')


def test_replace_workflow_has_nothing_to_do_when_the_workflow_is_gone():
    with patch.object(argo_utils, 'get_workflow', return_value=None), \
            patch.object(argo_utils, 'stop_workflow') as stop:
        assert argo_utils.replace_workflow('ma', 'migration') is False
    stop.assert_not_called()


def test_replace_workflow_reports_a_refused_delete_and_a_timeout():
    root, _, _ = workflows()
    # The command line carries on after a refused delete, as it did before, and lets the create report the conflict.
    with patch.object(argo_utils, 'get_workflow', return_value=root), \
            patch.object(argo_utils, 'stop_workflow', return_value=True), \
            patch.object(argo_utils, 'delete_workflow', return_value=False), \
            patch.object(argo_utils, 'wait_until_workflow_deleted') as wait:
        assert argo_utils.replace_workflow('ma', 'migration', proceed_if_delete_refused=True)
    wait.assert_not_called()
    # Every other caller must not start a replacement while the old workflow is still there.
    with patch.object(argo_utils, 'get_workflow', return_value=root), \
            patch.object(argo_utils, 'stop_workflow', return_value=True), \
            patch.object(argo_utils, 'delete_workflow', return_value=False), \
            patch.object(argo_utils, 'wait_until_workflow_deleted', return_value=False):
        with pytest.raises(TimeoutError, match="Timed out waiting for workflow 'migration'"):
            argo_utils.replace_workflow('ma', 'migration')
    with patch.object(argo_utils, 'get_workflow', return_value=root), \
            patch.object(argo_utils, 'stop_workflow', return_value=True), \
            patch.object(argo_utils, 'delete_workflow', return_value=True), \
            patch.object(argo_utils, 'wait_until_workflow_deleted', return_value=False):
        with pytest.raises(TimeoutError, match="Timed out waiting for workflow 'migration'"):
            argo_utils.replace_workflow('ma', 'migration')


def test_submit_and_web_submit_share_replace_workflow():
    with patch.object(submit, 'replace_workflow', side_effect=TimeoutError('too slow')) as replace:
        with pytest.raises(Exception, match='too slow'):
            submit._remove_existing_workflow('migration', 'ma')
    assert replace.call_args.kwargs['proceed_if_delete_refused'] is True
    from console_link.workflow.services import config_edit_service
    assert config_edit_service.replace_workflow is argo_utils.replace_workflow
    assert submit.replace_workflow is argo_utils.replace_workflow


def test_rounds_nest_under_the_newest_supervisor_attempt_whatever_the_node_order():
    root, child, _ = workflows()
    supervisor = root['status']['nodes'].pop('supervisor')
    attempts = {
        'retry': dict(supervisor, id='retry', type='Retry', startedAt='2026-01-01T00:00:00Z',
                      children=['attempt-0', 'attempt-1']),
        'attempt-0': dict(supervisor, id='attempt-0', phase='Error', startedAt='2026-01-01T00:00:00Z'),
        'attempt-1': dict(supervisor, id='attempt-1', phase='Running', startedAt='2026-01-01T00:05:00Z'),
    }
    for order in (['retry', 'attempt-0', 'attempt-1'], ['attempt-1', 'attempt-0', 'retry'],
                  ['attempt-1', 'retry', 'attempt-0']):
        workflow = copy.deepcopy(root)
        workflow['status']['nodes'].update({node_id: attempts[node_id] for node_id in order})
        merged = merge_child_workflows(workflow, [child])['status']['nodes']
        assert merged['round-42']['boundaryID'] == 'attempt-1'
        assert merged['attempt-1']['children'] == ['round-42']
        assert merged['retry']['children'] == ['attempt-0', 'attempt-1']


def test_sequence_detection_reads_a_json_or_yaml_config_and_skips_node_scans_for_ordinary_workflows():
    def workflow(config):
        return {'spec': {'arguments': {'parameters': [{'name': 'config', 'value': config}]}}, 'status': {
            'nodes': {'x': {'templateName': 'runsnapshotsequence'}}}}
    assert has_snapshot_sequences(workflow(json.dumps({'snapshotSequences': [{'sequenceName': 'orders'}]})))
    assert has_snapshot_sequences(workflow("snapshotSequences:\n- sequenceName: orders\n"))
    assert not has_snapshot_sequences(workflow(json.dumps({'snapshotMigrations': []})))
    assert not has_snapshot_sequences(workflow(json.dumps({'snapshotMigrations': [], 'snapshotSequences': []})))
    # Without a readable config the supervisor node is the only evidence left.
    assert has_snapshot_sequences(workflow('{not: [valid'))
    assert has_snapshot_sequences({'status': {'nodes': {'x': {'templateName': 'runsnapshotsequence'}}}})
    assert not has_snapshot_sequences({'status': {'nodes': {'x': {'templateName': 'other'}}}})


def test_workflow_completions_do_not_offer_snapshot_rounds():
    from console_link.workflow.commands.autocomplete_workflows import get_workflow_completions
    root, child, _ = workflows()
    with patch('console_link.workflow.commands.autocomplete_workflows.load_k8s_config'), \
            patch('console_link.workflow.commands.autocomplete_workflows.client.CustomObjectsApi') as api:
        api.return_value.list_namespaced_custom_object.return_value = {'items': [root, child]}
        names = [item.value for item in get_workflow_completions(Mock(params={}), None, '')]
    assert names == ['migration']


def test_reset_plan_warns_that_a_sequence_reset_stops_and_deletes_the_workflow_and_its_rounds():
    with patch.object(reset, '_snapshot_sequence_root_workflow',
                      side_effect=lambda _ns, name: 'migration' if name == 'baseline' else None):
        warnings = reset._reset_plan_warnings(
            'ma', [('snapshotmigrations', 'baseline', 'Completed', []),
                   ('snapshotmigrations', 'independent', 'Completed', [])], False)
    sequence = [warning for warning in warnings if 'stops and deletes' in warning]
    assert len(sequence) == 1
    assert "workflow 'migration' and its snapshot rounds" in sequence[0]
    assert 'baseline' in sequence[0] and 'independent' not in sequence[0]


def test_reset_plan_warning_lookup_failure_does_not_block_the_plan():
    with patch.object(reset, '_snapshot_sequence_root_workflow', side_effect=RuntimeError('api down')):
        warnings = reset._reset_plan_warnings('ma', [('snapshotmigrations', 'baseline', 'Completed', [])], False)
    assert warnings == [reset.TARGET_INDEX_WARNING]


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
