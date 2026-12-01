"""Shared utilities for Argo workflow lifecycle operations via k8s API."""

import os
import time
from kubernetes import client
from kubernetes.client.rest import ApiException
from ..child_workflows import (
    PARENT_WORKFLOW_LABEL, has_snapshot_sequences, merge_child_workflows, owned_children,
)

DEFAULT_ARGO_SERVER_URL = (
    f"https://{os.environ.get('ARGO_SERVER_SERVICE_HOST', 'localhost')}"
    f":{os.environ.get('ARGO_SERVER_SERVICE_PORT', '2746')}"
)

ARGO_GROUP = 'argoproj.io'
ARGO_VERSION = 'v1alpha1'


def workflow_exists(namespace, name):
    """Check if an Argo workflow exists."""
    custom = client.CustomObjectsApi()
    try:
        custom.get_namespaced_custom_object(
            group=ARGO_GROUP,
            version=ARGO_VERSION,
            namespace=namespace,
            plural='workflows',
            name=name,
        )
        return True
    except ApiException as e:
        if e.status == 404:
            return False
        raise


def stop_workflow(namespace, name):
    """Stop the supervisor first, then every round owned by that workflow."""
    custom = client.CustomObjectsApi()
    try:
        workflow = custom.patch_namespaced_custom_object(
            group=ARGO_GROUP,
            version=ARGO_VERSION,
            namespace=namespace,
            plural='workflows',
            name=name,
            body={'spec': {'shutdown': 'Stop'}},
        )
        children = list_child_workflows(namespace, workflow) if has_snapshot_sequences(workflow) else []
        for child in children:
            try:
                custom.patch_namespaced_custom_object(
                    group=ARGO_GROUP, version=ARGO_VERSION, namespace=namespace,
                    plural='workflows', name=child['metadata']['name'],
                    body={'spec': {'shutdown': 'Stop'}},
                )
            except ApiException as error:
                if error.status != 404:
                    raise
        return True
    except ApiException:
        return False


def delete_workflow(namespace, name, foreground=False):
    """Delete an Argo workflow."""
    custom = client.CustomObjectsApi()
    try:
        custom.delete_namespaced_custom_object(
            group=ARGO_GROUP,
            version=ARGO_VERSION,
            namespace=namespace,
            plural='workflows',
            name=name,
            **({'propagation_policy': 'Foreground'} if foreground else {}),
        )
        return True
    except ApiException as e:
        return e.status == 404


def wait_until_workflow_deleted(namespace, name, timeout_seconds=30, interval_seconds=1):
    """Poll until a workflow is gone, or time out."""
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        if not workflow_exists(namespace, name):
            return True
        time.sleep(interval_seconds)
    return not workflow_exists(namespace, name)


def list_child_workflows(namespace, workflow):
    """Only return children of this UID, excluding a previous use of the same name."""
    if not workflow.get('metadata', {}).get('uid'):
        return []
    children = client.CustomObjectsApi().list_namespaced_custom_object(
        group=ARGO_GROUP, version=ARGO_VERSION, namespace=namespace, plural='workflows',
        label_selector=f"{PARENT_WORKFLOW_LABEL}={workflow['metadata']['name']}",
    ).get('items') or []
    return owned_children(workflow, children)


def get_workflow(namespace, name, include_children=True):
    """Get a workflow object by name. Returns None if not found."""
    custom = client.CustomObjectsApi()
    try:
        workflow = custom.get_namespaced_custom_object(
            group=ARGO_GROUP,
            version=ARGO_VERSION,
            namespace=namespace,
            plural='workflows',
            name=name,
        )
        if include_children and has_snapshot_sequences(workflow):
            return merge_child_workflows(workflow, list_child_workflows(namespace, workflow))
        return workflow
    except ApiException as e:
        if e.status == 404:
            return None
        raise


def workflow_pod_selector(namespace, name):
    """Include future rounds when the parent declares the shared pod label."""
    workflow = get_workflow(namespace, name, include_children=False)
    if workflow and has_snapshot_sequences(workflow):
        label = 'migrations.opensearch.org/workflow'
        if workflow.get('spec', {}).get('podMetadata', {}).get('labels', {}).get(label) == name:
            return f"{label}={name}"
        names = [name, *(child['metadata']['name'] for child in list_child_workflows(namespace, workflow))]
        if len(names) > 1:
            return f"workflows.argoproj.io/workflow in ({','.join(names)})"
    return f"workflows.argoproj.io/workflow={name}"
