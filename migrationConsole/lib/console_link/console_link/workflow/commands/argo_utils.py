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
    return get_workflow(namespace, name) is not None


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


REPLACE_WITH_ROUNDS_TIMEOUT_SECONDS = 120


def replace_workflow(namespace, name, report=None, proceed_if_delete_refused=False):
    """Stop and delete an existing workflow so a new one can take its name.

    A workflow that supervises snapshot rounds is deleted in the foreground and given longer to disappear, so none
    of its rounds is still terminating when the replacement starts. Returns False when there was nothing to replace
    and True when the workflow was removed. Raises TimeoutError when it does not disappear in time, which includes
    a delete the cluster refused; with `proceed_if_delete_refused` a refused delete returns True instead and the
    caller's own create reports the conflict. `report`, if given, receives one line per step.
    """
    say = report or (lambda _message: None)
    workflow = get_workflow(namespace, name)
    if workflow is None:
        return False

    has_rounds = has_snapshot_sequences(workflow)
    say(f"Existing workflow '{name}' found; replacing...")
    say("  Stopped" if stop_workflow(namespace, name) else "  Could not stop (may already be finished)")

    if delete_workflow(namespace, name, foreground=has_rounds):
        say("  Deleted")
    else:
        say("  Could not delete")
        if proceed_if_delete_refused:
            return True

    wait_options = {'timeout_seconds': REPLACE_WITH_ROUNDS_TIMEOUT_SECONDS} if has_rounds else {}
    if not wait_until_workflow_deleted(namespace, name, **wait_options):
        raise TimeoutError(f"Timed out waiting for workflow '{name}' to be deleted")
    return True


def list_child_workflows(namespace, workflow):
    """Only return children of this UID, excluding a previous use of the same name."""
    if not workflow.get('metadata', {}).get('uid'):
        return []
    children = client.CustomObjectsApi().list_namespaced_custom_object(
        group=ARGO_GROUP, version=ARGO_VERSION, namespace=namespace, plural='workflows',
        label_selector=f"{PARENT_WORKFLOW_LABEL}={workflow['metadata']['name']}",
    ).get('items') or []
    return owned_children(workflow, children)


def get_workflow(namespace, name):
    """Get a workflow object by name. Returns None if not found."""
    custom = client.CustomObjectsApi()
    try:
        return custom.get_namespaced_custom_object(
            group=ARGO_GROUP,
            version=ARGO_VERSION,
            namespace=namespace,
            plural='workflows',
            name=name,
        )
    except ApiException as e:
        if e.status == 404:
            return None
        raise


def get_workflow_with_children(namespace, name):
    """Expand round nodes only for callers that render the workflow or its approvals."""
    workflow = get_workflow(namespace, name)
    if workflow and has_snapshot_sequences(workflow):
        return merge_child_workflows(workflow, list_child_workflows(namespace, workflow))
    return workflow


WORKFLOW_POD_LABEL = 'migrations.opensearch.org/workflow'


def pod_selector_for_workflow(workflow, name):
    """Pods of a workflow and, when the parent declares the shared pod label, of every round it runs."""
    if (workflow or {}).get('spec', {}).get('podMetadata', {}).get('labels', {}).get(WORKFLOW_POD_LABEL) == name:
        return f"{WORKFLOW_POD_LABEL}={name}"
    return f"workflows.argoproj.io/workflow={name}"


def workflow_pod_selector(namespace, name, workflow=None):
    """Include future rounds when the parent declares the shared pod label.

    Pass an already loaded `workflow` to avoid fetching it again.
    """
    if workflow is None:
        workflow = get_workflow(namespace, name) or {}
    return pod_selector_for_workflow(workflow, name)
