"""Stop a migration and its current snapshot rounds."""

import click

from .argo_utils import stop_workflow
from .autocomplete_workflows import DEFAULT_WORKFLOW_NAME, get_workflow_completions
from ..models.utils import get_current_namespace, load_k8s_config


@click.command('stop')
@click.option('--workflow-name', default=DEFAULT_WORKFLOW_NAME, shell_complete=get_workflow_completions)
@click.option('--namespace', default=get_current_namespace, envvar='WORKFLOW_NAMESPACE')
def stop_command(workflow_name, namespace):
    """Stop the workflow and its running rounds, preserving migration resources for submit."""
    load_k8s_config()
    if not stop_workflow(namespace, workflow_name):
        raise click.ClickException(f"Could not stop workflow '{workflow_name}' and its rounds")
    click.echo(f"Stopping workflow '{workflow_name}' and its running rounds")
