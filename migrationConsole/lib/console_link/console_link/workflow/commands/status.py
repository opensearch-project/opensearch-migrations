"""Status command for workflow CLI - shows detailed status of workflows."""

import logging
import os
import sys
import subprocess
import yaml
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Dict, List, Any, Optional

import click
import requests

# Add console_link to path for direct function calls
sys.path.insert(0, str(Path(__file__).parent.parent.parent))

from ..models.utils import ExitCode
from ..models.utils import get_current_namespace
from ..services.workflow_service import WorkflowService
from ..tree_utils import (
    build_nested_workflow_tree,
    filter_tree_nodes,
    display_workflow_tree,
    get_node_input_parameter,
    overlay_approval_gate_status,
    overlay_data_snapshot_creation_status,
    overlay_snapshot_migration_backfill_status,
    WorkflowDisplayer
)
from .autocomplete_workflows import DEFAULT_WORKFLOW_NAME, get_workflow_completions
from .argo_utils import DEFAULT_ARGO_SERVER_URL
from ..child_workflows import include_child_workflows
from .hints import hint_after_status
from console_link.environment import Environment
from console_link.middleware import snapshot as snapshot_middleware
from console_link.middleware import backfill as backfill_middleware

logger = logging.getLogger(__name__)


class StatusCommandHandler:
    """Main orchestrator for status command operations."""

    def __init__(self, service: WorkflowService, token: Optional[str] = None):
        self.service = service
        self.data_fetcher = WorkflowDataFetcher(service, token)
        self.sorter = WorkflowSorter()
        self.displayer = StatusWorkflowDisplayer()
        self.live_check_processor = LiveCheckProcessor(ConfigConverter())

    def handle_status_command(self, workflow_name: Optional[str], argo_server: str,
                              namespace: str, insecure: bool,
                              show_all: bool, live_check: bool) -> Optional[str]:
        """Handle the main status command logic and return the displayed phase, if singular."""
        try:
            if workflow_name:
                return self._handle_single_workflow(workflow_name, argo_server, namespace,
                                                    insecure, live_check)
            else:
                return self._handle_workflow_list(show_all, argo_server, namespace,
                                                  insecure, live_check)
        except click.Abort:
            raise
        except Exception as e:
            click.echo(f"Error: {str(e)}", err=True)
            raise click.Abort()

    def _handle_single_workflow(self, workflow_name: str, argo_server: str,
                                namespace: str, insecure: bool, live_check: bool) -> Optional[str]:
        """Handle status display for a specific workflow."""
        workflow_data = self.data_fetcher.get_workflow_data(
            workflow_name, argo_server, namespace, insecure)

        if not workflow_data:
            click.echo(
                f"No workflow named '{workflow_name}' found in namespace "
                f"{namespace}. Run `workflow --help` for more help.",
                err=True,
            )
            raise click.Abort()

        return self._display_workflow_with_tree(workflow_data, live_check, argo_server, namespace, insecure)

    def _handle_workflow_list(self, show_all: bool, argo_server: str, namespace: str,
                              insecure: bool, live_check: bool) -> Optional[str]:
        """Handle status display for workflow list."""
        workflow_list = self.data_fetcher.list_workflows(
            argo_server, namespace, insecure, exclude_completed=not show_all)

        if not workflow_list:
            return self._handle_no_workflows(show_all, argo_server, namespace, insecure, live_check)

        click.echo(f"Found {len(workflow_list)} workflow(s) in namespace {namespace}:")
        click.echo("")

        sorted_workflows = self.sorter.sort_workflows_chronologically(workflow_list)
        logger.info(f"Processing {len(sorted_workflows)} sorted workflows")
        for i, workflow_data in enumerate(sorted_workflows):
            workflow_name = self._get_workflow_name(workflow_data)
            logger.info(
                f"Processing workflow {i + 1}/{len(sorted_workflows)}: "
                f"{workflow_name}"
            )
            self._display_workflow_with_tree(workflow_data, live_check, argo_server, namespace, insecure)
        return None

    def _handle_no_workflows(self, show_all: bool, argo_server: str, namespace: str,
                             insecure: bool, live_check: bool) -> Optional[str]:
        """Handle case when no active workflows are found."""
        if show_all:
            click.echo(f"No workflows found in namespace {namespace}")
            return None

        click.echo(f"No running workflows found in namespace {namespace}")

        # Try to show most recent completed workflow
        all_workflows = self.data_fetcher.list_workflows(
            argo_server, namespace, insecure, exclude_completed=False)

        if all_workflows:
            most_recent = self.sorter.find_most_recent_completed(all_workflows)
            phase = None
            if most_recent:
                click.echo("\nShowing last completed workflow:\n")
                phase = self._display_workflow_with_tree(most_recent, live_check, argo_server, namespace, insecure)

            click.echo("\nUse --all to see all completed workflows")
            return phase if most_recent else None
        else:
            click.echo("Use --all to see completed workflows")
            return None

    def _get_workflow_name(self, workflow_data: Dict[str, Any]) -> str:
        """Extract workflow name from workflow data."""
        return workflow_data.get('metadata', {}).get('name', 'unknown')

    def _display_workflow_with_tree(self, workflow_data: Dict[str, Any], live_check: bool,
                                    argo_server: str = "", namespace: str = "",
                                    insecure: bool = False) -> str:
        """Display workflow using tree structure with optional live status checks."""
        tree_nodes = build_nested_workflow_tree(workflow_data)
        if live_check:
            self.live_check_processor.enrich_tree_with_live_checks(tree_nodes)
        filtered_tree = filter_tree_nodes(tree_nodes)
        overlay_approval_gate_status(filtered_tree, namespace)
        overlay_data_snapshot_creation_status(filtered_tree, namespace)
        overlay_snapshot_migration_backfill_status(filtered_tree, namespace)

        # Create a lazy resolver — artifacts are only fetched when a node is
        # actually rendered and has an artifact output (not eagerly for all nodes).
        workflow_name = workflow_data.get('metadata', {}).get('name', '')
        artifact_resolver = self.service.create_artifact_resolver(
            workflow_name, namespace, argo_server,
            token=self.data_fetcher.token, insecure=insecure
        )

        # Extract status info from workflow data
        status = workflow_data.get('status', {})
        metadata = workflow_data.get('metadata', {})
        phase = status.get('phase', 'Unknown')

        self.displayer.display_workflow_status(
            metadata.get('name', 'unknown'),
            phase,
            status.get('startedAt'),
            status.get('finishedAt'),
            filtered_tree,
            workflow_data,
            artifact_resolver=artifact_resolver)
        return phase


class WorkflowDataFetcher:
    """Handles all workflow data retrieval operations."""

    def __init__(self, service: WorkflowService, token: Optional[str] = None):
        self.service = service
        self.token = token

    def get_workflow_data(self, workflow_name: str, argo_server: str, namespace: str,
                          insecure: bool) -> Dict[str, Any]:
        """Get workflow data from Argo API (single network call)."""
        headers = {"Authorization": f"Bearer {self.token}"} if self.token else {}
        url = f"{argo_server}/api/v1/workflows/{namespace}/{workflow_name}"

        logger.info(
            "Fetching workflow data from Argo API: workflow=%s namespace=%s url=%s insecure=%s",
            workflow_name, namespace, url, insecure
        )
        response = requests.get(url, headers=headers, verify=not insecure)
        if response.status_code != 200:
            logger.info(
                "Argo API workflow fetch failed: status=%s content_type=%s body=%s",
                response.status_code,
                response.headers.get("content-type"),
                response.text[:1000],
            )
            return {}

        logger.info(
            "Argo API workflow fetch succeeded: status=%s content_type=%s",
            response.status_code,
            response.headers.get("content-type"),
        )
        return include_child_workflows(response.json(), argo_server, namespace, headers, insecure)

    def list_workflows(self, argo_server: str, namespace: str,
                       insecure: bool, exclude_completed: bool) -> List[Dict[str, Any]]:
        """List workflows and get their full data (one call per workflow)."""
        list_result = self.service.list_workflows(
            namespace=namespace, argo_server=argo_server, token=self.token,
            insecure=insecure, exclude_completed=exclude_completed)

        if not list_result['success'] or list_result['count'] == 0:
            return []

        workflows = []
        for wf_name in list_result['workflows']:
            workflow_data = self.get_workflow_data(wf_name, argo_server, namespace, insecure)
            if workflow_data:
                workflows.append(workflow_data)

        return workflows


class WorkflowSorter:
    """Sort a group of workflow (not the tasks within them)."""

    @staticmethod
    def sort_workflows_chronologically(workflows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """Sort workflows by start time (newest first)."""
        return sorted(workflows, key=lambda x: x.get('status', {}).get('startedAt', ''), reverse=True)

    @staticmethod
    def find_most_recent_completed(workflows: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        """Find the most recently completed workflow."""
        completed_workflows = [wf for wf in workflows if wf.get('status', {}).get('finishedAt')]
        if not completed_workflows:
            return workflows[0] if workflows else None

        return max(completed_workflows, key=lambda x: x.get('status', {}).get('finishedAt', ''))


class StatusCheckRunner:
    """Dynamic status check runner based on node type."""

    @staticmethod
    def run_status_check(env: Environment, node: Dict[str, Any]) -> Dict[str, Any]:
        """Run appropriate status check based on check_type."""
        check_type = node.get('check_type', '')
        logger.info(f"Running {check_type} status check for node: {node.get('display_name')}")

        if check_type == 'snapshot':
            logger.info("Calling snapshot status middleware")
            return StatusCheckRunner._check_snapshot_status(env)
        elif check_type == 'backfill':
            logger.info("Calling backfill status middleware")
            return StatusCheckRunner._check_backfill_status(env)
        else:
            logger.warning(f"Unknown check type: {check_type}")
            return {"error": f"Unknown check type: {check_type}"}

    @staticmethod
    def _check_snapshot_status(env: Environment) -> Dict[str, Any]:
        """Check snapshot status for environment."""
        logger.info("Starting snapshot status check")
        if not env.snapshot:
            logger.warning("No snapshot configured in environment")
            return {"error": "No snapshot configured"}

        try:
            logger.info("Calling snapshot_middleware.status() with deep_check=True")
            result = snapshot_middleware.status(env.snapshot, deep_check=True)
            logger.info(f"Snapshot status result type: {type(result)}")

            # Handle both CommandResult and tuple returns
            if hasattr(result, 'success'):
                # CommandResult object
                logger.info(f"Snapshot status result: success={result.success}")
                return {"success": result.success, "value": result.value}
            else:
                # Tuple from @handle_errors decorator
                exit_code, message = result
                success = exit_code.value == 0
                logger.info(f"Snapshot status result: success={success}")
                return {"success": success, "value": message}
        except Exception as e:
            logger.error(f"Exception in snapshot status check: {e}")
            return {"error": str(e)}

    @staticmethod
    def _check_backfill_status(env: Environment) -> Dict[str, Any]:
        """Check backfill status for environment."""
        logger.info("Starting backfill status check")
        if not env.backfill:
            logger.warning("No backfill configured in environment")
            return {"error": "No backfill configured"}

        try:
            logger.info("Calling backfill_middleware.status() with deep_check=True")
            result = backfill_middleware.status(env.backfill, deep_check=True)
            logger.info(f"Backfill status result type: {type(result)}")

            # Handle both CommandResult and tuple returns
            if hasattr(result, 'success'):
                # CommandResult object
                logger.info(f"Backfill status result: success={result.success}")
                if result.success:
                    status_enum, message = result.value
                    return {"success": True, "status": str(status_enum), "message": message}
                return {"success": False, "error": str(result.value)}
            else:
                # Tuple from @handle_errors decorator
                exit_code, message = result
                success = exit_code.value == 0
                logger.info(f"Backfill status result: success={success}")
                return {"success": success, "value": message}
        except Exception as e:
            logger.error(f"Exception in backfill status check: {e}")
            return {"error": str(e)}


class ConfigConverter:
    """Handles configuration conversion using jq."""

    @staticmethod
    def convert_with_jq(config_contents: str) -> Optional[str]:
        """Convert workflow config to services config using jq."""
        jq_script_path = os.environ.get('WORKFLOW_CONFIG_JQ_SCRIPT', 'workflowConfigToServicesConfig.jq')

        try:
            result = subprocess.run([
                'jq', '-f', jq_script_path
            ], input=config_contents, text=True, capture_output=True)

            return result.stdout if result.returncode == 0 else None
        except Exception as e:
            logger.error(f"Error running jq: {e}")
            return None


class StatusWorkflowDisplayer(WorkflowDisplayer):
    """Status-specific workflow display implementation."""

    def display_workflow_status(self, workflow_name: str, phase: str, started_at: str,
                                finished_at: str, tree_nodes: List[Dict[str, Any]],
                                workflow_data: Dict[str, Any] = None,
                                artifact_resolver=None) -> None:
        """Display complete workflow status with tree."""
        self.display_workflow_header(workflow_name, phase, started_at, finished_at)
        click.echo("")
        display_workflow_tree(tree_nodes, workflow_data or {}, artifact_resolver=artifact_resolver)

        if phase in ('Running', 'Pending'):
            click.echo("")
            click.echo("To view step outputs, run: workflow log all")

    def display_workflow_header(self, name: str, phase: str, started_at: str, finished_at: str) -> None:
        """Display workflow header information."""
        phase_symbol = self.get_phase_symbol(phase)
        click.echo(f"[{phase_symbol}] Workflow: {name}")
        click.echo(f"  Phase: {phase}")
        if started_at:
            click.echo(f"  Started: {started_at}")
        if finished_at:
            click.echo(f"  Finished: {finished_at}")

    def get_phase_symbol(self, phase: str) -> str:
        """Get symbol for workflow phase."""
        symbols = {
            'Running': '*', 'Succeeded': '+', 'Failed': '-', 'Error': '-',
            'Pending': '>', 'Stopped': 'X'
        }
        return symbols.get(phase, '?')


class LiveCheckProcessor:
    """Processes live status checks for workflow nodes using injected status runner."""

    def __init__(self, config_converter: ConfigConverter, status_runner: StatusCheckRunner = None):
        self.config_converter = config_converter
        self.status_runner = status_runner or StatusCheckRunner()

    def enrich_tree_with_live_checks(self, tree_nodes: List[Dict[str, Any]]) -> Dict[str, Any]:
        """Add live check results to tree nodes."""
        logger.info("Starting live check enrichment process")

        pending_groups = self._find_pending_nodes(tree_nodes)
        logger.info(f"Found {len(pending_groups)} pending groups")

        return self._run_live_checks_parallel(pending_groups)

    def _find_pending_nodes(self, tree_nodes: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """Find groups with no successful status checks yet, return last node per group."""

        def find_intermediate_nodes(nodes):
            """Find createSnapshot/bulkLoadDocuments nodes, don't descend into them."""
            for node in nodes:
                display_name = node.get('display_name', '')
                node_name = display_name.split('(')[0] if '(' in display_name else display_name

                if node_name in ('createSnapshot', 'bulkLoadDocuments', 'checkBackfillStatus'):
                    yield node
                else:
                    yield from find_intermediate_nodes(node.get('children', []))

        def find_most_recent_with_status(node):
            def walk(n):
                if self._has_status_output(n):
                    yield n
                for child in n.get('children', []):
                    yield from walk(child)

            return max(walk(node), key=lambda n: n.get('started_at', ''), default=None)

        def annotate_node(intermediate_node, node):
            """Add group metadata to status node."""
            display_name = intermediate_node.get('display_name', '')
            node_name = display_name.split('(')[0] if '(' in display_name else display_name

            node['check_type'] = 'snapshot' if node_name == 'createSnapshot' else 'backfill'
            node['check_group'] = get_node_input_parameter(intermediate_node, 'groupName_view') or 'default'
            return node

        # Pipeline: find intermediate -> map to most recent status -> filter/annotate
        return [
            annotate_node(intermediate, status)
            for intermediate in find_intermediate_nodes(tree_nodes)
            if (status := find_most_recent_with_status(intermediate)) is not None and status.get('phase') != 'Succeeded'
        ]

    def _has_status_output(self, node: Dict[str, Any]) -> bool:
        """Check if node has statusOutput parameter and configContents."""
        has_config = get_node_input_parameter(node, 'configContents') is not None
        outputs_params = node.get('outputs', {}).get('parameters', [])
        outputs_artifacts = node.get('outputs', {}).get('artifacts', [])
        has_status_output = (
            any(p.get('name') == 'statusOutput' for p in outputs_params) or
            any(a.get('name') == 'statusOutput' for a in outputs_artifacts)
        )
        return has_config and has_status_output and node.get('type') == 'Pod'

    def _run_live_checks_parallel(self, in_progress_nodes: List[Dict[str, Any]]) -> Dict[str, Any]:
        """Run live checks in parallel for failed nodes."""
        if not in_progress_nodes:
            logger.info("No failed nodes to process for live checks")
            return {}

        logger.info(f"Starting parallel live checks for {len(in_progress_nodes)} nodes")

        with ThreadPoolExecutor(max_workers=len(in_progress_nodes) * 2) as executor:
            futures = []
            for node in in_progress_nodes:
                config_contents = get_node_input_parameter(node, 'configContents')
                if not config_contents:
                    logger.warning(f"No configContents found for node {node['id']}")
                    continue

                logger.info(f"Converting config for node {node['id']} ({node.get('display_name')})")
                services_config = self.config_converter.convert_with_jq(config_contents)

                if services_config:
                    env = Environment(config=yaml.safe_load(services_config))
                    logger.info(f"Submitting live check task for node {node['id']}")
                    future = executor.submit(self.status_runner.run_status_check, env, node)
                    futures.append((node, future))
                else:
                    logger.error(f"Failed to convert config for node {node['id']}")

            # All tasks are submitted, now collect results as they complete
            for node, future in futures:
                try:
                    node['live_check'] = future.result()  # Blocks until this specific task completes
                except Exception as e:
                    logger.error(f"Live check failed for node {node['id']}: {e}")


@click.command(name="status")
@click.option('--workflow-name', default=DEFAULT_WORKFLOW_NAME, shell_complete=get_workflow_completions, hidden=True)
@click.option('--all-workflows', is_flag=True, default=False, hidden=True, help='Show status for all workflows')
@click.option(
    '--argo-server',
    default=DEFAULT_ARGO_SERVER_URL, hidden=True, envvar='ARGO_SERVER',
    help='Argo Server URL (default: ARGO_SERVER env var, or ARGO_SERVER_SERVICE_HOST:ARGO_SERVER_SERVICE_PORT)'
)
@click.option('--namespace', default=get_current_namespace, hidden=True, envvar='WORKFLOW_NAMESPACE',
              help='Kubernetes namespace for the workflow')
@click.option('--insecure', is_flag=True, default=True, hidden=True, envvar='WORKFLOW_INSECURE',
              help='Skip TLS certificate verification (default: True)')
@click.option('--token', hidden=True, envvar='ARGO_TOKEN', help='Bearer token for authentication')
@click.option('--all', 'show_all', is_flag=True, default=False,
              help='Show all workflows including completed ones (default: only running)')
@click.option('--live-status/--no-live-status', default=True,
              help='Run a current status check for each snapshot and backfill still running')
@click.option('--resource-view/--step-view', default=False, show_default='step-view',
              help='Show the resource-centric view (--resource-view) or the current Argo '
                   "Workflow's step tree (--step-view). The step tree does not show "
                   'historical actions from prior runs.')
@click.pass_context
def status_command(ctx, workflow_name, all_workflows, argo_server, namespace, insecure, token, show_all, live_status,
                   resource_view):
    """Show detailed status of workflows.

    Displays workflow progress, completed steps, and approval status.
    By default, only shows running workflows. Use --all to see completed workflows too.

    \b
    Example:
        workflow status
        workflow status --all
        workflow status --resource-view
    """
    if resource_view:
        _run_resource_view(ctx, workflow_name, argo_server, namespace, insecure, token, live_status)
    else:
        _run_step_view(ctx, workflow_name, all_workflows, argo_server, namespace, insecure, token,
                       show_all, live_status)


def _run_resource_view(ctx, workflow_name, argo_server, namespace, insecure, token, live_status):
    """Display the resource-centric status view."""
    try:
        from ..resource_tree import (
            build_resource_tree, display_resource_tree,
            extract_workflow_steps_by_resource, mark_not_configured_groups,
        )
        from ..models.utils import load_k8s_config
        from ..tree_utils import build_nested_workflow_tree, filter_tree_nodes
        load_k8s_config()
        sections = build_resource_tree(namespace)

        workflow_unavailable = False
        try:
            service = WorkflowService()
            fetcher = WorkflowDataFetcher(service, token)
            workflow_data = fetcher.get_workflow_data(
                workflow_name, argo_server, namespace, insecure)
            if workflow_data and workflow_data.get('status', {}).get('nodes'):
                tree_nodes = build_nested_workflow_tree(workflow_data)
                filtered_tree = filter_tree_nodes(tree_nodes)
                steps = extract_workflow_steps_by_resource(filtered_tree)
                _assign_workflow_progress(sections, steps)
                mark_not_configured_groups(sections, filtered_tree)
            elif not workflow_data:
                workflow_unavailable = True
        except Exception:
            workflow_unavailable = True

        display_resource_tree(sections, workflow_unavailable=workflow_unavailable,
                              show_live_status=live_status)
    except Exception as e:
        click.echo(f"Error: {str(e)}", err=True)
        ctx.exit(ExitCode.FAILURE.value)


def _assign_workflow_progress(sections, steps):
    """Attach workflow step subtrees (list of Argo step dicts) to matching resource nodes."""
    for section in sections:
        for group in section.groups:
            for resource in group.resources:
                if resource.name in steps:
                    resource.workflow_progress = steps[resource.name]
                for child in resource.children:
                    if child.name in steps:
                        child.workflow_progress = steps[child.name]


def _run_step_view(ctx, workflow_name, all_workflows, argo_server, namespace, insecure, token, show_all, live_status):
    """Display the Argo workflow step tree view."""
    if all_workflows and ctx.get_parameter_source('workflow_name') != click.core.ParameterSource.DEFAULT:
        click.echo("Error: --workflow-name and --all-workflows are mutually exclusive", err=True)
        ctx.exit(ExitCode.FAILURE.value)

    try:
        service = WorkflowService()
        handler = StatusCommandHandler(service, token)

        if all_workflows:
            handler.handle_status_command(None, argo_server, namespace, insecure, show_all, live_status)
        else:
            phase = handler.handle_status_command(
                workflow_name, argo_server, namespace, insecure, show_all, live_status
            )
            hint_after_status(phase or '')

    except click.Abort:
        ctx.exit(ExitCode.FAILURE.value)
    except Exception as e:
        click.echo(f"Error: {str(e)}", err=True)
        ctx.exit(ExitCode.FAILURE.value)
