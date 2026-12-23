"""Expose a snapshot round's nodes without growing its parent Workflow status."""

import base64
import gzip
import json
import logging

import requests
import yaml

from .tree_utils import get_node_input_parameter

logger = logging.getLogger(__name__)
PARENT_WORKFLOW_LABEL = 'migrations.opensearch.org/parent-workflow'
SNAPSHOT_SEQUENCE_LABEL = 'migrations.opensearch.org/snapshot-sequence'


def workflow_nodes(workflow):
    status = workflow.get('status', {})
    nodes = status.get('nodes')
    if isinstance(nodes, dict):
        return nodes
    try:
        compressed = status.get('compressedNodes')
        decoded = json.loads(gzip.decompress(base64.b64decode(compressed))) if compressed else {}
        return decoded if isinstance(decoded, dict) else {}
    except (ValueError, TypeError, OSError, EOFError) as error:
        logger.debug("Could not decode workflow nodes: %s", error)
        return {}


def _workflow_config(workflow):
    for parameter in workflow.get('spec', {}).get('arguments', {}).get('parameters', []):
        if parameter.get('name') == 'config':
            text = parameter.get('value', '{}')
            try:
                # Submission writes JSON. Status and manage views read it on every poll, and a
                # YAML parser is about a hundred times slower on a large configuration.
                value = json.loads(text)
            except (ValueError, TypeError):
                try:
                    value = yaml.safe_load(text)
                except (yaml.YAMLError, TypeError, AttributeError):
                    return {}
            return value if isinstance(value, dict) else {}
    return {}


def has_snapshot_sequences(workflow):
    config = _workflow_config(workflow)
    if config:
        # A readable configuration is authoritative, so an ordinary workflow's nodes are never scanned.
        return bool(config.get('snapshotSequences'))
    return any(
        ((node.get('templateRef') or {}).get('template') or node.get('templateName') or '').lower() ==
        'runsnapshotsequence'
        for node in workflow_nodes(workflow).values()
    )


def snapshot_sequence_migration_names(workflow):
    """Resolve the initial sequence resources, including a baseline with no checkpoint yet."""
    config = _workflow_config(workflow)
    indices = {
        step['migrationIndex']
        for plan in config.get('snapshotSequences', [])
        for step in plan.get('steps', [])
    }
    return {
        migration.get('resourceName')
        for index, migration in enumerate(config.get('snapshotMigrations', []))
        if index in indices
    }


def owned_children(workflow, children):
    metadata = workflow.get('metadata', {})
    return [
        child for child in children
        if metadata.get('uid') and any(
            owner.get('kind') == 'Workflow' and
            owner.get('uid') == metadata['uid'] and
            owner.get('name') == metadata.get('name')
            for owner in child.get('metadata', {}).get('ownerReferences', [])
        )
    ]


def _sequence_supervisor_name(node):
    template = (node.get('templateRef') or {}).get('template') or node.get('templateName') or ''
    if template.lower() != 'runsnapshotsequence':
        return None
    name = get_node_input_parameter(node, 'sequenceName')
    return name if isinstance(name, str) else None


def _sequence_supervisors(nodes):
    """Map each sequence name to the node its rounds belong under.

    The supervisor step retries, so Argo records a Retry node and one Pod per attempt, all with the same template
    and sequence name. Rounds belong under the newest attempt, whatever order the nodes arrive in.
    """
    newest = {}
    for node_id, node in nodes.items():
        sequence_name = _sequence_supervisor_name(node)
        if sequence_name is None:
            continue
        rank = (node.get('type') != 'Retry', node.get('startedAt') or '', node_id)
        if sequence_name not in newest or rank > newest[sequence_name]:
            newest[sequence_name] = rank
    return {name: rank[-1] for name, rank in newest.items()}


def merge_child_workflows(workflow, children):
    """Nest current rounds under their supervisor for CLI and TUI rendering only."""
    nodes = {key: dict(node) for key, node in workflow_nodes(workflow).items()}
    supervisors = _sequence_supervisors(nodes)
    for child in owned_children(workflow, children):
        metadata = child['metadata']
        parent_id = supervisors.get(
            metadata.get('labels', {}).get(SNAPSHOT_SEQUENCE_LABEL), workflow['metadata']['name'])
        for node_id, node in workflow_nodes(child).items():
            node = dict(node, workflowName=metadata['name'])
            if not node.get('boundaryID'):
                node['boundaryID'] = parent_id
                if parent_id in nodes:
                    nodes[parent_id]['children'] = [*nodes[parent_id].get('children', []), node_id]
            nodes[node_id] = node
    return {**workflow, 'status': {**workflow.get('status', {}), 'nodes': nodes}}


def include_child_workflows(workflow, argo_server, namespace, headers, insecure):
    """Fetch the bounded live round set using the same Argo connection as the parent."""
    if not has_snapshot_sequences(workflow):
        return workflow
    url = f'{argo_server}/api/v1/workflows/{namespace}'
    response = requests.get(
        url, headers=headers, verify=not insecure, timeout=5,
        params={'listOptions.labelSelector': f"{PARENT_WORKFLOW_LABEL}={workflow['metadata']['name']}"})
    response.raise_for_status()
    children = []
    for child in owned_children(workflow, response.json().get('items') or []):
        response = requests.get(f"{url}/{child['metadata']['name']}", headers=headers, verify=not insecure, timeout=5)
        # A completed round can be pruned between LIST and GET.
        if response.status_code == 404:
            continue
        response.raise_for_status()
        children.append(response.json())
    return merge_child_workflows(workflow, children)
