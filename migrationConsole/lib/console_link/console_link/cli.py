# pyright: ignore[reportCallIssue]
import signal
from contextlib import contextmanager
import json
from pprint import pprint
import sys
import time
from typing import Dict, Iterable, Sequence
import click

# Restore default SIGPIPE handling so piped commands (e.g. `| head`) exit cleanly.
try:
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
except (AttributeError, ValueError):
    pass

import console_link.middleware.clusters as clusters_
import console_link.middleware.metrics as metrics_
import console_link.middleware.backfill as backfill_
import console_link.middleware.failed_document_stream as failed_document_stream_
import console_link.middleware.snapshot as snapshot_
import console_link.middleware.metadata as metadata_
import console_link.middleware.replay as replay_
import console_link.middleware.kafka as kafka_
import console_link.middleware.tuples as tuples_

from console_link.models.container_utils import get_version_str
from console_link.models.backfill_base import BackfillOverallStatus, DeepStatusNotYetAvailable
from console_link.models.cluster import HttpMethod
from console_link.models.backfill_rfs import RfsWorkersInProgress, WorkingIndexDoesntExist
from console_link.models.step_state import StepStateWithPause
from console_link.models.utils import DEFAULT_SNAPSHOT_REPO_NAME, ExitCode
from console_link.environment import Environment
from console_link.k8s_resource_catalog import CLUSTER_RESOURCE_ROLES, ResourceRole, ResourceSelectionError
from console_link.models.metrics_source import Component, MetricStatistic
from console_link.workflow.models.workflow_config_store import WorkflowConfigStore
from console_link.workflow.models.utils import KubernetesConfigNotFoundError
from click.shell_completion import CompletionItem, get_completion_class
from click.core import ParameterSource

import logging
import os

logger = logging.getLogger(__name__)

DISABLE_LEGACY_COMMANDS = os.getenv("MIGRATIONS_CLI_CONSOLE_DISABLE_LEGACY_COMMANDS", "").lower() == "true"
ABORTING_COMMAND_MESSAGE = "Aborting command."

# ################### UNIVERSAL ####################


@contextmanager
def temporarily_disable_logging():
    """
    A context manager that temporarily disables logging.
    """
    logging.disable(logging.CRITICAL)
    try:
        yield
    finally:
        logging.disable(logging.NOTSET)


def can_use_k8s_config_store():
    # disable logging before making this call to prevent the `Invalid kube-config file.`
    # error message from confusing the user.
    with temporarily_disable_logging():
        try:
            WorkflowConfigStore()
            return True
        except KubernetesConfigNotFoundError:
            return False


class Context(object):
    def __init__(self, config_file: str, force_use_config_file: bool = False,
                 allow_empty_workflow_config: bool = False) -> None:
        # Expanding this to include handling `workflow` config objects, for a k8s deployment.
        # Even if we _can_ use the k8s config store, we don't if MIGRATION_USE_SERVICES_YAML_CONFIG is set
        # or if `--force-use-config-file` is passed in.
        if can_use_k8s_config_store() and not force_use_config_file:
            logger.info("Assuming k8s deployment, loading console resources from k8s state")
            self.env = Environment.from_k8s_resource_catalog(allow_empty=allow_empty_workflow_config)
            return
        self.config_file = config_file
        try:
            self.env = Environment(config_file=config_file, allow_empty=allow_empty_workflow_config)
        except Exception as e:
            raise click.ClickException(str(e))
        self.json = False


@click.group(invoke_without_command=True)
@click.option("--config-file", default="/config/migration_services.yaml", help="Path to config file")
@click.option("--force-use-config-file", is_flag=True,
              help="Force use of config file, even if k8s deployment is detected.")
@click.option("--json", is_flag=True)
@click.option('-v', '--verbose', count=True, help="Verbosity level. Default is warn, -v is info, -vv is debug.")
@click.option("--version", is_flag=True, is_eager=True, help="Show the Migration Assistant version.")
@click.pass_context
def cli(ctx, config_file: str, force_use_config_file: bool, json: bool, verbose: int, version: bool):
    if version:
        click.echo(get_version_str())
        ctx.exit(0)

    # Enforce command required unless --version was passed
    if ctx.invoked_subcommand is None:
        click.echo("Error: Missing command.", err=True)
        click.echo(cli.get_help(ctx))
        ctx.exit(2)

    logging.basicConfig(level=logging.WARN - (10 * verbose))
    logger.info(f"Logging set to {logging.getLevelName(logger.getEffectiveLevel())}")

    # Set the `force_use_config_file` based on the CLI flag OR the env var MIGRATION_USE_SERVICES_YAML_CONFIG
    #  OR if --config-file was passed on the command line
    force_use_config_file = (force_use_config_file or
                             (os.getenv("MIGRATION_USE_SERVICES_YAML_CONFIG", "false") not in ("false", 0)) or
                             (ctx.get_parameter_source("config_file") == ParameterSource.COMMANDLINE))
    logger.info(f"force_use_config_file set to {force_use_config_file}")
    # Disabling all logging for gathering the context for shell completion (run automatically)
    # on container startup
    if ctx.invoked_subcommand == 'completion':
        with temporarily_disable_logging():
            ctx.obj = Context(config_file, force_use_config_file, allow_empty_workflow_config=True)
    else:
        ctx.obj = Context(config_file, force_use_config_file)

    ctx.obj.json = json


# Create a wrapper to handle exceptions for the CLI
def main():
    try:
        cli()
    except Exception as e:
        # Check if verbose mode is enabled by looking at the root logger level
        # Verbose mode sets logging level to INFO (20) or DEBUG (10), default is WARN (30)
        root_logger = logging.getLogger()
        if root_logger.getEffectiveLevel() <= logging.INFO:
            # Verbose mode is enabled, show full traceback
            import traceback
            click.echo("Error occurred with verbose mode enabled, showing full traceback:", err=True)
            click.echo(traceback.format_exc(), err=True)
        else:
            # Normal mode, show clean error message
            click.echo(f"Error: {str(e)}", err=True)
        sys.exit(1)


# ##################### CLUSTERS ###################


def _resource_catalog(env):
    return getattr(env, "resources", None)


def _complete_catalog_resource(role: ResourceRole):
    def complete(ctx, _, incomplete):
        try:
            env = _get_completion_env(ctx)
            catalog = _resource_catalog(env)
            if catalog is None:
                return []
            return [
                CompletionItem(value)
                for value in catalog.selector_values(role)
                if value.startswith(incomplete)
            ]
        except Exception:
            return []
    return complete


def _complete_cluster_selector(*roles: ResourceRole):
    def complete(ctx, _, incomplete):
        try:
            env = _get_completion_env(ctx)
            catalog = _resource_catalog(env)
            if catalog is not None:
                values = catalog.cluster_selector_values(roles)
            else:
                values = _legacy_cluster_selector_values(env, roles)
            return [
                CompletionItem(value)
                for value in values
                if value.startswith(incomplete)
            ]
        except Exception:
            return []
    return complete


get_source_resource_completions = _complete_catalog_resource(ResourceRole.SOURCE)
get_target_resource_completions = _complete_catalog_resource(ResourceRole.TARGET)
get_proxy_resource_completions = _complete_catalog_resource(ResourceRole.PROXY)
get_kafka_resource_completions = _complete_catalog_resource(ResourceRole.KAFKA)
get_cluster_resource_completions = _complete_cluster_selector(*CLUSTER_RESOURCE_ROLES)
get_source_target_cluster_resource_completions = _complete_cluster_selector(ResourceRole.SOURCE, ResourceRole.TARGET)

ROLE_SELECTOR_FLAGS = {
    ResourceRole.SOURCE: "--source",
    ResourceRole.TARGET: "--target",
    ResourceRole.PROXY: "--proxy",
    ResourceRole.KAFKA: "--kafka",
}


def _cluster_selector_options(func):
    func = click.option('--proxy', 'proxy_selector', required=False,
                        shell_complete=get_proxy_resource_completions,
                        help='Proxy resource selector when --cluster proxy is used.')(func)
    func = click.option('--target', 'target_selector', required=False,
                        shell_complete=get_target_resource_completions,
                        help='Target cluster resource selector.')(func)
    func = click.option('--source', 'source_selector', required=False,
                        shell_complete=get_source_resource_completions,
                        help='Source cluster resource selector.')(func)
    return func


def _kafka_selector_option(func):
    return click.option('--kafka', 'kafka_selector', required=False,
                        shell_complete=get_kafka_resource_completions,
                        help='Kafka resource selector.')(func)


def _selector_for_role(role: ResourceRole, source_selector=None, target_selector=None, proxy_selector=None):
    if role == ResourceRole.SOURCE:
        return source_selector
    if role == ResourceRole.TARGET:
        return target_selector
    if role == ResourceRole.PROXY:
        return proxy_selector
    return None


def _role_selectors(source_selector=None, target_selector=None, proxy_selector=None):
    return {
        ResourceRole.SOURCE: source_selector,
        ResourceRole.TARGET: target_selector,
        ResourceRole.PROXY: proxy_selector,
    }


def _legacy_cluster_selector_values(env, roles: Iterable[ResourceRole]):
    values = []
    for role, attr in {
        ResourceRole.SOURCE: "source_cluster",
        ResourceRole.TARGET: "target_cluster",
        ResourceRole.PROXY: "proxy",
    }.items():
        if role in roles and getattr(env, attr, None) is not None:
            values.append(role.value)
    return values


def _primary_selector_values(catalog, role: ResourceRole):
    values = []
    seen = set()
    for entry in catalog.candidates(role):
        for value in (entry.ref_name, entry.k8s_name):
            if value and value not in seen:
                values.append(value)
                seen.add(value)
    return values


def _selector_flag_hint(catalog, role: ResourceRole):
    if len(catalog.candidates(role)) <= 1:
        return None
    values = _primary_selector_values(catalog, role)
    if not values:
        return None
    return f"{ROLE_SELECTOR_FLAGS[role]} <{'|'.join(values)}>"


def _selector_flag_hints(catalog, roles: Sequence[ResourceRole]):
    hints = [
        hint
        for role in roles
        for hint in [_selector_flag_hint(catalog, role)]
        if hint
    ]
    return " ".join(hints)


def _add_selector_flag_hints(message: str, catalog, roles: Sequence[ResourceRole]):
    hints = _selector_flag_hints(catalog, roles)
    if not hints:
        return message
    return f"{message}\nSpecify: {hints}."


def _role_for_cluster_name(cluster_name: str) -> ResourceRole:
    return {
        'source': ResourceRole.SOURCE,
        'target': ResourceRole.TARGET,
        'proxy': ResourceRole.PROXY,
    }[cluster_name.lower()]


def _hint_roles_for_cluster_selector(cluster_name: str, allowed_roles: Sequence[ResourceRole]):
    role_by_name = {role.value: role for role in allowed_roles}
    role = role_by_name.get(cluster_name.lower())
    if role:
        return (role,)
    return allowed_roles


def resolve_cluster_resource(ctx, role: ResourceRole, selector=None, hint_roles=None):
    catalog = _resource_catalog(ctx.env)
    if catalog is not None:
        try:
            return catalog.resolve_cluster(role, selector, client_options=ctx.env.client_options)
        except ResourceSelectionError as e:
            raise click.UsageError(_add_selector_flag_hints(str(e), catalog, hint_roles or (role,)))

    if selector:
        raise click.UsageError("Resource selectors are only supported for k8s resource catalogs.")
    cluster_map = {
        ResourceRole.SOURCE: ('source', ctx.env.source_cluster),
        ResourceRole.TARGET: ('target', ctx.env.target_cluster),
        ResourceRole.PROXY: ('proxy', ctx.env.proxy),
    }
    attr, cluster_obj = cluster_map[role]
    if cluster_obj is None:
        raise click.UsageError(f"No {attr} cluster is defined.")
    return cluster_obj


def resolve_named_cluster(
    ctx,
    cluster_name,
    source_selector=None,
    target_selector=None,
    proxy_selector=None,
    allowed_roles=CLUSTER_RESOURCE_ROLES,
):
    catalog = _resource_catalog(ctx.env)
    if catalog is not None:
        try:
            return catalog.resolve_cluster_selector(
                cluster_name,
                allowed_roles,
                role_selectors=_role_selectors(source_selector, target_selector, proxy_selector),
                client_options=ctx.env.client_options,
            )
        except ResourceSelectionError as e:
            hint_roles = _hint_roles_for_cluster_selector(cluster_name, allowed_roles)
            raise click.UsageError(_add_selector_flag_hints(str(e), catalog, hint_roles))

    try:
        role = _role_for_cluster_name(cluster_name)
    except KeyError:
        raise click.UsageError(
            f"No cluster resource matches '{cluster_name}'. Valid selectors: "
            f"{', '.join(_legacy_cluster_selector_values(ctx.env, allowed_roles)) or '<none>'}."
        )
    if role not in allowed_roles:
        raise click.UsageError(
            f"Cluster selector '{cluster_name}' is not valid for this command. Valid selectors: "
            f"{', '.join(_legacy_cluster_selector_values(ctx.env, allowed_roles)) or '<none>'}."
        )
    return resolve_cluster_resource(
        ctx,
        role,
        _selector_for_role(role, source_selector, target_selector, proxy_selector),
    )


@click.group(name="clusters", help="Commands to interact with source and target clusters")
@click.pass_obj
def cluster_group(ctx):
    catalog = _resource_catalog(ctx.env)
    if catalog is not None:
        if catalog.has_any(ResourceRole.SOURCE, ResourceRole.TARGET, ResourceRole.PROXY):
            return
        raise click.UsageError("No cluster resources are configured for this deployment.")
    if ctx.env.source_cluster is None and ctx.env.target_cluster is None:
        raise click.UsageError("Neither source nor target cluster is defined.")


def _cluster_label(name: str, cluster, detect_collection_type: bool = True) -> str:
    """Return a display label, e.g. 'TARGET CLUSTER (Amazon OpenSearch Serverless, Collection type: VECTOR)'."""
    if cluster and cluster.is_serverless:
        collection_type = cluster.detect_serverless_collection_type() if detect_collection_type else None
        if collection_type:
            return f"{name} ({cluster.display_name}, Collection type: {collection_type})"
        return f"{name} ({cluster.display_name})"
    return name


@cluster_group.command(name="cat-indices")
@click.option("--refresh", is_flag=True, default=False)
@click.option('--cluster',
              required=False,
              shell_complete=get_cluster_resource_completions,
              help='Optional cluster to query instead of the default source+target output')
@_cluster_selector_options
@click.pass_obj
def cat_indices_cmd(ctx, refresh, cluster, source_selector, target_selector, proxy_selector):
    """Simple program that calls `_cat/indices` on both a source and target cluster."""
    if cluster:
        selected_cluster = resolve_named_cluster(ctx, cluster, source_selector, target_selector, proxy_selector)
        click.echo(clusters_.cat_indices(selected_cluster, refresh=refresh, as_json=ctx.json))
        return
    required_roles = (ResourceRole.SOURCE, ResourceRole.TARGET)
    source_cluster = resolve_cluster_resource(ctx, ResourceRole.SOURCE, source_selector, hint_roles=required_roles)
    target_cluster = resolve_cluster_resource(ctx, ResourceRole.TARGET, target_selector, hint_roles=required_roles)
    if ctx.json:
        click.echo(
            json.dumps(
                {
                    "source_cluster": clusters_.cat_indices(
                        source_cluster, as_json=True, refresh=refresh
                    ),
                    "target_cluster": clusters_.cat_indices(
                        target_cluster, as_json=True, refresh=refresh
                    ),
                }
            )
        )
        return

    if not refresh:
        click.echo("\nWARNING: Cluster information may be stale. Use --refresh to update.\n")
    click.echo(_cluster_label("SOURCE CLUSTER", source_cluster))
    click.echo(clusters_.cat_indices(source_cluster, refresh=refresh))
    click.echo(_cluster_label("TARGET CLUSTER", target_cluster))
    click.echo(clusters_.cat_indices(target_cluster, refresh=refresh))


@cluster_group.command(name="connection-check")
@click.option('--cluster',
              required=False,
              shell_complete=get_cluster_resource_completions,
              help='Optional cluster to query instead of the default source+target output')
@_cluster_selector_options
@click.pass_obj
def connection_check_cmd(ctx, cluster, source_selector, target_selector, proxy_selector):
    """Checks if a connection can be established to source and target clusters"""
    if cluster:
        selected_cluster = resolve_named_cluster(ctx, cluster, source_selector, target_selector, proxy_selector)
        result = clusters_.connection_check(selected_cluster)
        click.echo(json.dumps(result.to_dict()) if ctx.json else result.connection_message)
        return
    required_roles = (ResourceRole.SOURCE, ResourceRole.TARGET)
    source_cluster = resolve_cluster_resource(ctx, ResourceRole.SOURCE, source_selector, hint_roles=required_roles)
    target_cluster = resolve_cluster_resource(ctx, ResourceRole.TARGET, target_selector, hint_roles=required_roles)
    source_result = clusters_.connection_check(source_cluster)
    target_result = clusters_.connection_check(target_cluster)
    if ctx.json:
        click.echo(json.dumps({
            "source_cluster": source_result.to_dict(),
            "target_cluster": target_result.to_dict(),
        }))
        return
    click.echo(_cluster_label("SOURCE CLUSTER", source_cluster, detect_collection_type=False))
    click.echo(source_result.connection_message)
    click.echo(_cluster_label("TARGET CLUSTER", target_cluster, detect_collection_type=False))
    click.echo(target_result.connection_message)


@cluster_group.command(name="run-test-benchmarks")
@click.option('--cluster',
              default='source',
              shell_complete=get_cluster_resource_completions,
              help="Cluster to run benchmarks against (default: source)")
@_cluster_selector_options
@click.pass_obj
def run_test_benchmarks_cmd(ctx, cluster, source_selector, target_selector, proxy_selector):
    """Run a series of OpenSearch Benchmark workloads against the specified cluster"""
    click.echo(clusters_.run_test_benchmarks(
        resolve_named_cluster(ctx, cluster, source_selector, target_selector, proxy_selector)
    ))


@cluster_group.command(name="run-aoss-test-benchmarks")
@click.option('--source', 'source_selector', required=False,
              shell_complete=get_source_resource_completions,
              help='Source cluster resource selector.')
@click.pass_obj
def run_aoss_test_benchmarks_cmd(ctx, source_selector):
    """Run all AOSS OpenSearch Benchmark workloads (search, timeseries, vector) against the source cluster."""
    source_cluster = resolve_cluster_resource(ctx, ResourceRole.SOURCE, source_selector)
    click.echo(clusters_.run_aoss_test_benchmarks(source_cluster))


@cluster_group.command(name="clear-indices")
@click.option("--acknowledge-risk", is_flag=True, show_default=True, default=False,
              help="Flag to acknowledge risk and skip confirmation")
@click.option('--cluster',
              help="Cluster to perform clear indices action on",
              shell_complete=get_source_target_cluster_resource_completions,
              required=True)
@click.option('--target', 'target_selector', required=False,
              shell_complete=get_target_resource_completions,
              help='Target cluster resource selector.')
@click.option('--source', 'source_selector', required=False,
              shell_complete=get_source_resource_completions,
              help='Source cluster resource selector.')
@click.pass_obj
def clear_indices_cmd(ctx, acknowledge_risk, cluster, target_selector, source_selector):
    """[Caution] Clear indices on a source or target cluster"""
    cluster_focus = resolve_named_cluster(
        ctx,
        cluster,
        source_selector=source_selector,
        target_selector=target_selector,
        allowed_roles=(ResourceRole.SOURCE, ResourceRole.TARGET),
    )
    if acknowledge_risk:
        click.echo("Performing clear indices operation...")
        click.echo(clusters_.clear_indices(cluster_focus))
    else:
        if click.confirm(f'Clearing indices WILL result in the loss of all data on the {cluster.lower()} cluster. '
                         f'Are you sure you want to continue?'):
            click.echo(f"Performing clear indices operation on {cluster.lower()} cluster...")
            click.echo(clusters_.clear_indices(cluster_focus))
        else:
            click.echo(ABORTING_COMMAND_MESSAGE)


def parse_headers(header: str) -> Dict:
    headers = {}
    for h in header:
        try:
            key, value = h.split(":", 1)
            headers[key.strip()] = value.strip()
        except ValueError:
            raise click.BadParameter(f"Invalid header format: {h}. Expected format: 'Header: Value'.")
    return headers


def _complete_from_command_result(result, incomplete):
    return [
        CompletionItem(value)
        for value in _command_result_values(result)
        if value.startswith(incomplete)
    ]


def _command_result_values(result) -> list[str]:
    if not result.success or not result.value:
        return []
    return [
        line.strip()
        for line in result.value.splitlines()
        if line.strip() and not _is_empty_command_success_message(line)
    ]


def _is_empty_command_success_message(line: str) -> bool:
    stripped = line.strip()
    return stripped.startswith("Command for ") and stripped.endswith(" completed successfully.")


def _ctx_param(ctx, name, default=None):
    params = getattr(ctx, "params", {}) or {}
    if isinstance(params, dict):
        return params.get(name, default)
    return default


def _get_completion_env(ctx):
    root = ctx.find_root()
    params = root.params or {}
    config_file = params.get('config_file', '/config/migration_services.yaml')
    force_use_config_file = params.get('force_use_config_file', False)

    if can_use_k8s_config_store() and not force_use_config_file:
        return Environment.from_k8s_resource_catalog(allow_empty=True)
    return Environment(config_file=config_file, allow_empty=True)


def _resolve_kafka_from_env(env, selector=None):
    catalog = _resource_catalog(env)
    if catalog is not None:
        return catalog.resolve_kafka(selector)
    if selector:
        raise ResourceSelectionError("Kafka selectors are only supported for k8s resource catalogs.")
    if env.kafka is None:
        raise ResourceSelectionError("No kafka resource is configured for this deployment.")
    return env.kafka


def resolve_kafka_resource(ctx, selector=None):
    try:
        return _resolve_kafka_from_env(ctx.env, selector)
    except ResourceSelectionError as e:
        catalog = _resource_catalog(ctx.env)
        if catalog is not None:
            raise click.UsageError(_add_selector_flag_hints(str(e), catalog, (ResourceRole.KAFKA,)))
        raise click.UsageError(str(e))
    except Exception as e:
        raise click.ClickException(f"Unable to resolve kafka resource: {e}")


def get_kafka_topic_completions(ctx, _, incomplete):
    try:
        env = _get_completion_env(ctx)
        kafka_resource = _resolve_kafka_from_env(env, _ctx_param(ctx, "kafka_selector"))
        return [
            CompletionItem(topic)
            for topic in _non_internal_topics(kafka_.list_topics(kafka_resource))
            if topic.startswith(incomplete)
        ]
    except Exception:
        return []


def get_kafka_consumer_group_completions(ctx, _, incomplete):
    try:
        env = _get_completion_env(ctx)
        kafka_resource = _resolve_kafka_from_env(env, _ctx_param(ctx, "kafka_selector"))
        return _complete_from_command_result(kafka_.list_consumer_groups(kafka_resource), incomplete)
    except Exception:
        return []


@cluster_group.command(name="curl")
@click.option('-X', '--request', default='GET', help="HTTP method to use",
              type=click.Choice([m.name for m in HttpMethod]))
@click.option('-H', '--header', multiple=True, help='Pass custom header(s) to the server.')
@click.option('-d', '--data', help='Send specified data in a POST request.')
@click.option('--json', 'json_data', help='Send data as JSON.')
@click.option('--timeout', type=int, default=15, show_default=True,
              help='Request timeout in seconds.')
@_cluster_selector_options
@click.argument('cluster', required=True, shell_complete=get_cluster_resource_completions)
@click.argument('path', required=True)
@click.pass_obj
def cluster_curl_cmd(ctx, cluster, path, request, header, data, json_data, timeout,
                     source_selector, target_selector, proxy_selector):
    """This implements a small subset of curl commands.

    It is formatted for use against configured source, target, or proxy clusters.
    By default the cluster definition is configured to use the `/config/migration_services.yaml` file that is
    pre-prepared on the migration console, but `--config-file` can point to any YAML file that defines a
    `source`, `target`, or `source.proxy` based on the schema of the `services.yaml` file.

    In specifying the path of the route, use the name of the YAML object as the domain, followed by a space and the
    path, e.g. `source /_cat/indices`."""

    headers = parse_headers(header)

    if json_data:
        try:
            data = json.dumps(json.loads(json_data))
            headers['Content-Type'] = 'application/json'
        except json.JSONDecodeError:
            raise click.BadParameter("Invalid JSON format.")

    cluster = resolve_named_cluster(ctx, cluster, source_selector, target_selector, proxy_selector)

    if path[0] != '/':
        path = '/' + path

    result: clusters_.CallAPIResult = clusters_.call_api(cluster, path, method=HttpMethod[request],
                                                         headers=headers, data=data, timeout=timeout)
    if result.error_message:
        click.echo(result.error_message)
    else:
        response = result.http_response
        if not response.ok:
            click.echo(f"Error: {response.status_code}")
        click.echo(response.text)


@cluster_group.command(name="generate-data")
@click.option('--cluster',
              required=True,
              shell_complete=get_cluster_resource_completions,
              help='Target cluster for data generation')
@_cluster_selector_options
@click.option('--index-name', required=True, help='Name of the index to populate')
@click.option('--doc-size-bytes', type=int, default=150, help='Approximate size of each document in bytes')
@click.option('--num-docs', type=int, help='Total number of documents to generate')
@click.option('--target-size-mb', type=float, help='Target total size in MB (alternative to num-docs)')
@click.option('--batch-size', type=int, default=100, help='Number of documents per batch request')
@click.option('--num-tenants', type=click.IntRange(min=1),
              help='Number of tenant_id values to distribute across generated documents')
@click.pass_obj
def generate_data_cmd(ctx, cluster, source_selector, target_selector, proxy_selector,
                      index_name, doc_size_bytes, num_docs, target_size_mb, batch_size,
                      num_tenants):
    """Generate bulk test data in the specified cluster and index"""
    
    # Validate arguments
    if not num_docs and not target_size_mb:
        raise click.UsageError("Either --num-docs or --target-size-mb must be specified")
    
    if num_docs and target_size_mb:
        raise click.UsageError("Cannot specify both --num-docs and --target-size-mb")
    
    # Calculate num_docs from target size if needed
    if target_size_mb:
        target_bytes = target_size_mb * 1024 * 1024
        num_docs = int(target_bytes / doc_size_bytes)
        click.echo(f"Target size: {target_size_mb}MB = ~{num_docs:,} documents")
    
    # Get the cluster object
    cluster_obj = resolve_named_cluster(ctx, cluster, source_selector, target_selector, proxy_selector)
    
    click.echo(f"Generating {num_docs:,} documents in index '{index_name}' on {cluster}")
    click.echo(f"Document size: ~{doc_size_bytes} bytes, Batch size: {batch_size}")
    if num_tenants:
        click.echo(f"Tenants: {num_tenants}")
    
    # Import bulk generation function
    try:
        # Try container path first, then dev path
        import os
        import importlib.util
        
        # Container path (copied during Docker build)
        container_path = "/root/testDocumentGenerator.py"
        # Dev path (relative to current file)
        dev_path = os.path.join(
            os.path.dirname(__file__),
            '../../../../TrafficCapture/dockerSolution/src/main/docker/'
            'elasticsearchTestConsole/testDocumentGenerator.py')
        
        script_path = container_path if os.path.exists(container_path) else dev_path
        
        spec = importlib.util.spec_from_file_location("testDocumentGenerator", script_path)
        test_module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(test_module)
        bulk_insert_data = test_module.bulk_insert_data
        
        # Execute bulk data generation
        result = bulk_insert_data(cluster_obj, index_name, num_docs, doc_size_bytes,
                                  batch_size, num_tenants)

        # Display results
        click.echo("\nData generation completed:")
        click.echo(f"  Documents inserted: {result['total_inserted']:,}")
        click.echo(f"  Errors: {result['total_errors']:,}")
        click.echo(f"  Time elapsed: {result['elapsed_time']:.1f}s")
        click.echo(f"  Rate: {result['docs_per_sec']:.1f} docs/sec")
        click.echo(f"  Estimated size: {result['estimated_size_mb']:.1f}MB")

        if result['total_errors'] > 0:
            click.echo(f"Warning: {result['total_errors']} documents failed to insert")

        # Exit non-zero when not all documents were inserted, so callers (integ tests)
        # can fail fast with the actual error message instead of waiting for an outer
        # subprocess timeout to fire.
        if result['total_inserted'] < num_docs:
            raise click.ClickException(
                f"Inserted {result['total_inserted']:,} of {num_docs:,} requested documents "
                f"({result['total_errors']:,} errors). See log output above for the failure cause."
            )
            
    except ImportError as e:
        raise click.ClickException(f"Failed to import bulk data generation module: {e}")
    except Exception as e:
        raise click.ClickException(f"Error during data generation: {e}")


# ##################### SNAPSHOT ###################


def _external_snapshots_check(snapshot):
    if snapshot.snapshot_repo_name != DEFAULT_SNAPSHOT_REPO_NAME:
        logger.warning(f"External snapshot detected, normally snapshot commands are not necessary for external "
                       f"snapshots. The snapshot repository: '{snapshot.snapshot_repo_name}' must belong to "
                       f"the source cluster as snapshot commands will perform requests to the source cluster")


@click.group(name="snapshot",
             help="Commands to create and check status of snapshots of the source cluster.")
@click.pass_obj
def snapshot_group(ctx):
    """All actions related to snapshot creation"""
    if ctx.env.snapshot is None:
        raise click.UsageError("Snapshot is not set")
    _external_snapshots_check(ctx.env.snapshot)


@snapshot_group.command(name="create", context_settings={'ignore_unknown_options': True})
@click.option('--wait', is_flag=True, default=False, help='Wait for snapshot completion')
@click.option('--max-snapshot-rate-mb-per-node', type=int, default=None,
              help='Maximum snapshot rate in MB/s per node')
@click.argument('extra_args', nargs=-1, type=click.UNPROCESSED)
@click.pass_obj
def create_snapshot_cmd(ctx, wait, max_snapshot_rate_mb_per_node, extra_args):
    """Create a snapshot of the source cluster"""
    snapshot = ctx.env.snapshot
    result = snapshot_.create(snapshot, wait=wait,
                              max_snapshot_rate_mb_per_node=max_snapshot_rate_mb_per_node,
                              extra_args=extra_args)
    click.echo(result.value)


@snapshot_group.command(name="status")
@click.option('--deep-check', is_flag=True, default=False, help='Perform a deep status check of the snapshot')
@click.pass_obj
def status_snapshot_cmd(ctx, deep_check):
    """Check the status of the snapshot"""
    result = snapshot_.status(ctx.env.snapshot, deep_check=deep_check)
    click.echo(result.value)


@snapshot_group.command(name="delete")
@click.option("--acknowledge-risk", is_flag=True, show_default=True, default=False,
              help="Flag to acknowledge risk and skip confirmation")
@click.pass_obj
def delete_snapshot_cmd(ctx, acknowledge_risk: bool):
    """Delete the snapshot"""
    if not acknowledge_risk:
        confirmed = click.confirm('If you proceed with deleting the snapshot, the cluster will delete underlying local '
                                  'and remote files associated with the snapshot. Are you sure you want to continue?')
        if not confirmed:
            click.echo("Aborting the command to delete snapshot.")
            return
    logger.info("Deleting snapshot")
    result = snapshot_.delete(ctx.env.snapshot)
    click.echo(result.value)


@snapshot_group.command(name="unregister-repo")
@click.option("--acknowledge-risk", is_flag=True, show_default=True, default=False,
              help="Flag to acknowledge risk and skip confirmation")
@click.pass_obj
def unregister_snapshot_repo_cmd(ctx, acknowledge_risk: bool):
    """Remove the snapshot repository"""
    if not acknowledge_risk:
        confirmed = click.confirm('If you proceed with unregistering the snapshot repository, the cluster will '
                                  'deregister the existing snapshot repository but will not perform cleanup of '
                                  'existing snapshot files that may exist. To remove the existing snapshot files '
                                  '"console snapshot delete" must be used while this repository still exists. '
                                  'Are you sure you want to continue?')
        if not confirmed:
            click.echo("Aborting the command to remove snapshot repository.")
            return
    logger.info("Removing snapshot repository")
    result = snapshot_.delete_snapshot_repo(ctx.env.snapshot)
    click.echo(result.value)

# ##################### BACKFILL ###################

# As we add other forms of backfill migrations, we should incorporate a way to dynamically allow different sets of
# arguments depending on the type of backfill migration


@click.group(name="backfill", help="Commands related to controlling the configured backfill mechanism.")
@click.pass_obj
def backfill_group(ctx):
    """All actions related to historical/backfill data migrations"""
    if ctx.env.backfill is None:
        raise click.UsageError("Backfill migration is not set")


@backfill_group.command(name="describe")
@click.pass_obj
def describe_backfill_cmd(ctx):
    click.echo(backfill_.describe(ctx.env.backfill, as_json=ctx.json))


@backfill_group.command(name="start")
@click.option('--pipeline-name', default=None, help='Optionally specify a pipeline name')
@click.pass_obj
def start_backfill_cmd(ctx, pipeline_name):
    exitcode, message = backfill_.start(ctx.env.backfill, pipeline_name=pipeline_name)
    if exitcode != ExitCode.SUCCESS:
        raise click.ClickException(message)
    click.echo(message)


@backfill_group.command(name="pause")
@click.option('--pipeline-name', default=None, help='Optionally specify a pipeline name')
@click.pass_obj
def pause_backfill_cmd(ctx, pipeline_name):
    exitcode, message = backfill_.pause(ctx.env.backfill, pipeline_name=pipeline_name)
    if exitcode != ExitCode.SUCCESS:
        raise click.ClickException(message)
    click.echo(message)


@backfill_group.command(name="stop")
@click.option('--pipeline-name', default=None, help='Optionally specify a pipeline name')
@click.pass_obj
def stop_backfill_cmd(ctx, pipeline_name):
    exitcode, message = backfill_.stop(ctx.env.backfill, pipeline_name=pipeline_name)
    if exitcode != ExitCode.SUCCESS:
        raise click.ClickException(message)
    click.echo(message)

    click.echo("Archiving the working state of the backfill operation...")
    exitcode, message = backfill_.archive(ctx.env.backfill)

    if isinstance(message, WorkingIndexDoesntExist):
        click.echo("Working state index doesn't exist, skipping archive operation.")
        return

    while isinstance(message, RfsWorkersInProgress):
        click.echo("RFS Workers are still running, waiting for them to complete...")
        time.sleep(5)
        exitcode, message = backfill_.archive(ctx.env.backfill)

    if exitcode != ExitCode.SUCCESS:
        raise click.ClickException(message)
    click.echo(f"Backfill working state archived to: {message}")


@backfill_group.command(name="scale")
@click.argument("units", type=int, required=True)
@click.pass_obj
def scale_backfill_cmd(ctx, units: int):
    exitcode, message = backfill_.scale(ctx.env.backfill, units)
    if exitcode != ExitCode.SUCCESS:
        raise click.ClickException(message)
    click.echo(message)


_PRESENCE = {True: "yes", False: "no"}


@backfill_group.command(name="status")
@click.option('--deep-check', is_flag=True, help='Perform a deep status check of the backfill')
@click.pass_obj
def status_backfill_cmd(ctx, deep_check):
    logger.info(f"Called `console backfill status`, with {deep_check=}")
    # Resolve once; threaded into both output formats.
    cfg, has_failures = _load_failed_document_stream()
    if ctx.json and deep_check:
        try:
            payload = ctx.env.backfill.build_backfill_status(
                has_failed_documents=has_failures).model_dump(mode="json")
        except DeepStatusNotYetAvailable:
            payload = BackfillOverallStatus(
                status=StepStateWithPause.PENDING,
                percentage_completed=0.0,
            ).model_dump(mode="json")
        if cfg is not None:
            payload["failed_document_stream_location"] = cfg.location_uri
            payload["failed_documents_present"] = has_failures
        click.echo(json.dumps(payload))
        return
    exitcode, message = backfill_.status(ctx.env.backfill, deep_check=deep_check, has_failed_documents=has_failures)
    if exitcode != ExitCode.SUCCESS:
        raise click.ClickException(message)
    click.echo(message)
    # Presence only; counting reads every record. `failed-document-stream count` gives the number.
    if cfg is not None:
        click.echo(f"failed document stream location: {cfg.location_uri}")
        click.echo(f"Failed documents present: {_PRESENCE[has_failures]}")


def _load_failed_document_stream():
    """Return (config, has_records), or (None, None) when not configured — then it is not
    consulted. S3 errors propagate: an unreadable stream must not read as "no failures"."""
    try:
        cfg = failed_document_stream_.load_config()
    except failed_document_stream_.FailedDocumentStreamNotConfigured:
        return None, None
    return cfg, failed_document_stream_.has_records(cfg)


# ##################### failed document stream (Reindex-from-Snapshot Failed Document Stream) ###################


@click.group(name="failed-document-stream",
             help="Inspect or manage RFS terminal-failure failed document stream records.")
def failed_document_stream_group():
    """All actions related to the durable RFS failed document stream for the current session."""


@failed_document_stream_group.command(name="location",
                                      help="Print the S3 URI of the failed document stream for the current session.")
@click.option('--migration', default=None, help='SnapshotMigration to inspect (required when several exist).')
def backfill_failed_document_stream_location_cmd(migration):
    try:
        cfg = failed_document_stream_.load_config(migration_override=migration)
    except failed_document_stream_.FailedDocumentStreamNotConfigured as e:
        raise click.ClickException(str(e))
    click.echo(cfg.location_uri)


@failed_document_stream_group.command(
    name="count",
    help="Count distinct failed documents in the current session's failed document stream "
         "(de-duplicated by index + document id, since the failed document stream is at-least-once).")
@click.option('--migration', default=None, help='SnapshotMigration to inspect (required when several exist).')
def backfill_failed_document_stream_count_cmd(migration):
    try:
        cfg = failed_document_stream_.load_config(migration_override=migration)
    except failed_document_stream_.FailedDocumentStreamNotConfigured as e:
        raise click.ClickException(str(e))
    click.echo(str(failed_document_stream_.count(cfg)))


@failed_document_stream_group.command(name="list", help="List failed document records in stable order.")
@click.option('--migration', default=None, help='SnapshotMigration to inspect (required when several exist).')
@click.option('--limit', default=100, show_default=True, type=int, help='Maximum records to print.')
@click.pass_obj
def backfill_failed_document_stream_list_cmd(ctx, migration, limit):
    try:
        cfg = failed_document_stream_.load_config(migration_override=migration)
    except failed_document_stream_.FailedDocumentStreamNotConfigured as e:
        raise click.ClickException(str(e))
    records = failed_document_stream_.list_records(cfg, limit=limit)
    if ctx.json:
        click.echo(json.dumps(records))
        return
    if not records:
        click.echo("(no failed document stream records for this session)")
        return
    for r in records:
        click.echo(f"{r.get('timestamp', '-')}\t{r.get('targetIndex', '-')}\t"
                   f"{r.get('documentId', '-')}\t{r.get('failureClass', '-')}\t"
                   f"{r.get('failureType', '-')}")


@backfill_group.command(
    name="reset",
    help="Delete backfill metadata for this session. By default failed document stream records are kept.")
@click.option('--include-failed-document-stream', is_flag=True, default=False,
              help='Also delete the durable failed document stream for this session. Irreversible.')
@click.option('--yes', is_flag=True, default=False, help='Skip the confirmation prompt.')
@click.pass_obj
def reset_backfill_cmd(ctx, include_failed_document_stream, yes):
    # The existing 'stop' command already archives backfill working state; 'reset' wraps
    # that and (optionally) also deletes the failed document stream records for this run.
    click.echo("Archiving the working state of the backfill operation...")
    exitcode, message = backfill_.archive(ctx.env.backfill)
    if isinstance(message, WorkingIndexDoesntExist):
        click.echo("Working state index doesn't exist, skipping archive operation.")
    else:
        while isinstance(message, RfsWorkersInProgress):
            click.echo("RFS Workers are still running, waiting for them to complete...")
            time.sleep(5)
            exitcode, message = backfill_.archive(ctx.env.backfill)
        if exitcode != ExitCode.SUCCESS:
            raise click.ClickException(message)
        click.echo(f"Backfill working state archived to: {message}")

    if not include_failed_document_stream:
        click.echo("failed document stream records preserved. "
                   "Re-run with --include-failed-document-stream to delete them.")
        return

    try:
        cfg = failed_document_stream_.load_config()
    except failed_document_stream_.FailedDocumentStreamNotConfigured as e:
        click.echo(f"failed document stream not configured; nothing to delete ({e})")
        return
    if not yes:
        click.confirm(f"About to delete ALL failed document stream objects under {cfg.location_uri}. Proceed?",
                      abort=True)
    deleted = failed_document_stream_.delete_session(cfg)
    click.echo(f"Deleted {deleted} failed document stream object(s) under {cfg.location_uri}")


# ##################### REPLAY ###################

@click.group(name="replay", help="Commands related to controlling the replayer.")
@click.pass_obj
def replay_group(ctx):
    """All actions related to replaying data"""
    if ctx.env.replay is None:
        raise click.UsageError("Replay is not set")


@replay_group.command(name="describe")
@click.pass_obj
def describe_replay_cmd(ctx):
    click.echo(replay_.describe(ctx.env.replay, as_json=ctx.json))


@replay_group.command(name="start")
@click.pass_obj
def start_replay_cmd(ctx):
    exitcode, message = replay_.start(ctx.env.replay)
    if exitcode != ExitCode.SUCCESS:
        raise click.ClickException(message)
    click.echo(message)


@replay_group.command(name="stop")
@click.pass_obj
def stop_replay_cmd(ctx):
    exitcode, message = replay_.stop(ctx.env.replay)
    if exitcode != ExitCode.SUCCESS:
        raise click.ClickException(message)
    click.echo(message)


@replay_group.command(name="scale")
@click.argument("units", type=int, required=True)
@click.pass_obj
def scale_replay_cmd(ctx, units: int):
    exitcode, message = replay_.scale(ctx.env.replay, units)
    if exitcode != ExitCode.SUCCESS:
        raise click.ClickException(message)
    click.echo(message)


@replay_group.command(name="status")
@click.pass_obj
def status_replay_cmd(ctx):
    exitcode, message = replay_.status(ctx.env.replay)
    if exitcode != ExitCode.SUCCESS:
        raise click.ClickException(message)
    click.echo(message)


# ##################### METADATA ###################


@click.group(name="metadata", help="Commands related to migrating metadata to the target cluster.")
@click.pass_obj
def metadata_group(ctx):
    """All actions related to metadata migration"""
    if ctx.env.metadata is None:
        raise click.UsageError("Metadata is not set")


@metadata_group.command(name="migrate", context_settings={
    'ignore_unknown_options': True,
    'help_option_names': []
})
@click.argument('extra_args', nargs=-1, type=click.UNPROCESSED)
@click.pass_obj
def migrate_metadata_cmd(ctx, extra_args):
    exitcode, message = metadata_.migrate(ctx.env.metadata, extra_args)
    if exitcode != ExitCode.SUCCESS:
        raise click.ClickException(message)
    click.echo(message)


@metadata_group.command(name="evaluate", context_settings={
    'ignore_unknown_options': True,
    'help_option_names': []
})
@click.argument('extra_args', nargs=-1, type=click.UNPROCESSED)
@click.pass_obj
def evaluate_metadata_cmd(ctx, extra_args):
    exitcode, message = metadata_.evaluate(ctx.env.metadata, extra_args)
    if exitcode != ExitCode.SUCCESS:
        raise click.ClickException(message)
    click.echo(message)

# ##################### METRICS ###################


@click.group(name="metrics", help="Commands related to checking metrics emitted by the capture proxy and replayer.")
@click.pass_obj
def metrics_group(ctx):
    if ctx.env.metrics_source is None:
        raise click.UsageError("Metrics source is not set")


@metrics_group.command(name="list")
@click.pass_obj
def list_metrics_cmd(ctx):
    if ctx.json:
        click.echo(json.dumps(ctx.env.metrics_source.get_metrics()))
        return
    pprint(ctx.env.metrics_source.get_metrics())


@metrics_group.command(name="get-data")
@click.argument("component", type=click.Choice([c.value for c in Component]))
@click.argument("metric_name")
@click.option(
    "--statistic",
    type=click.Choice([s.name for s in MetricStatistic]),
    default="Average",
)
@click.option("--lookback", type=int, default=60, help="Lookback in minutes")
@click.pass_obj
def get_metrics_data_cmd(ctx, component, metric_name, statistic, lookback):
    metric_data = metrics_.get_metric_data(
        ctx.env.metrics_source,
        component,
        metric_name,
        statistic,
        lookback
    )
    if ctx.json:
        click.echo(json.dumps(metric_data))
        return

    click.echo(f"Component: {component}")
    click.echo(f"Metric Name: {metric_name}")
    click.echo(f"Statistic: {statistic}")
    click.echo(f"Lookback: {lookback} minutes")
    click.echo(f"Metrics Source Type: {type(ctx.env.metrics_source)}")
    pprint(
        metric_data
    )

# ##################### KAFKA ###################


@click.group(name="kafka")
@click.pass_obj
def kafka_group(ctx):
    """All actions related to Kafka operations"""
    catalog = _resource_catalog(ctx.env)
    if catalog is not None:
        if catalog.has_any(ResourceRole.KAFKA):
            return
        raise click.UsageError("No kafka resource is configured for this deployment.")
    if ctx.env.kafka is None:
        raise click.UsageError("Kafka is not set")


@kafka_group.command(name="create-topic")
@_kafka_selector_option
@click.argument('topic_name', required=False, default="logging-traffic-topic",
                shell_complete=get_kafka_topic_completions)
@click.pass_obj
def create_topic_cmd(ctx, kafka_selector, topic_name):
    result = kafka_.create_topic(resolve_kafka_resource(ctx, kafka_selector), topic_name=topic_name)
    click.echo(result.value)


@kafka_group.command(name="list-topics")
@_kafka_selector_option
@click.pass_obj
def list_topics_cmd(ctx, kafka_selector):
    result = kafka_.list_topics(resolve_kafka_resource(ctx, kafka_selector))
    click.echo(result.value)


@kafka_group.command(name="delete-topic")
@_kafka_selector_option
@click.option("--acknowledge-risk", is_flag=True, show_default=True, default=False,
              help="Flag to acknowledge risk and skip confirmation")
@click.argument('topic_name', required=False, default="logging-traffic-topic",
                shell_complete=get_kafka_topic_completions)
@click.pass_obj
def delete_topic_cmd(ctx, kafka_selector, acknowledge_risk, topic_name):
    kafka_resource = resolve_kafka_resource(ctx, kafka_selector)
    if acknowledge_risk:
        result = kafka_.delete_topic(kafka_resource, topic_name=topic_name)
        click.echo(result.value)
    else:
        if click.confirm('Deleting a topic will irreversibly delete all captured traffic records stored in that '
                         'topic. Are you sure you want to continue?'):
            click.echo(f"Performing delete topic operation on {topic_name} topic...")
            result = kafka_.delete_topic(kafka_resource, topic_name=topic_name)
            click.echo(result.value)
        else:
            click.echo(ABORTING_COMMAND_MESSAGE)


DEFAULT_LEGACY_CONSUMER_GROUP = "logging-group-default"
DEFAULT_LEGACY_TOPIC = "logging-traffic-topic"


def _consumer_group_hint(groups: Sequence[str]) -> str:
    return f"Specify: GROUP_NAME <{'|'.join(groups)}>."


def _resolve_default_consumer_group(env, kafka_selector=None) -> str:
    """Pick the consumer group `describe-consumer-group` uses when the caller
    omits the argument.

    Workflow-driven deployments (k8s/EKS) set group IDs of the form
    `replayer-<targetLabel>` per fullMigration.ts; the legacy CDK/docker
    deployments and the local dev environment use `logging-group-default`.
    Infer a workflow group only when the selected kafka has exactly one
    configured group.
    """
    catalog = _resource_catalog(env)
    if catalog is not None and not hasattr(catalog, "_legacy_env"):
        kafka_name = catalog.resolve(ResourceRole.KAFKA, kafka_selector).ref_name
        groups = catalog.consumer_group_names(kafka_selector)
        if len(groups) == 1:
            return groups[0]
        if not groups:
            kafka_arg = f" --kafka {kafka_name}" if kafka_name else ""
            raise click.UsageError(
                f"No consumer groups are configured for kafka resource '{kafka_name}'. "
                "Specify GROUP_NAME explicitly, or run "
                f"`console kafka list-consumer-groups{kafka_arg}` to inspect Kafka directly."
            )
        raise click.UsageError(
            f"Multiple consumer groups are configured for kafka resource '{kafka_name}': "
            f"{', '.join(groups)}.\n{_consumer_group_hint(groups)}"
        )

    groups = list(getattr(env, "kafka_consumer_groups", None) or [])
    if len(groups) == 1:
        return groups[0]
    if len(groups) > 1:
        raise click.UsageError(
            f"Multiple consumer groups are configured: {', '.join(groups)}.\n{_consumer_group_hint(groups)}"
        )
    return DEFAULT_LEGACY_CONSUMER_GROUP


def _configured_consumer_group_names(
    env,
    kafka_selector=None,
) -> list[str]:
    catalog = _resource_catalog(env)
    if catalog is not None and not hasattr(catalog, "_legacy_env"):
        return catalog.consumer_group_names(kafka_selector)
    return list(getattr(env, "kafka_consumer_groups", None) or [])


def _topic_hint(topics: Sequence[str]) -> str:
    return f"Specify: TOPIC_NAME <{'|'.join(topics)}>."


def _non_internal_topics(result) -> list[str]:
    return [
        topic
        for topic in _command_result_values(result)
        if not topic.startswith("__")
    ]


def _resolve_default_topic_name(env, kafka_selector, kafka_resource) -> str:
    catalog = _resource_catalog(env)
    if catalog is None or hasattr(catalog, "_legacy_env"):
        return DEFAULT_LEGACY_TOPIC

    kafka_name = catalog.resolve(ResourceRole.KAFKA, kafka_selector).ref_name
    topics_result = kafka_.list_topics(kafka_resource)
    if not topics_result.success:
        raise click.UsageError(f"Unable to list topics for kafka resource '{kafka_name}'. Specify TOPIC_NAME.")

    topics = _non_internal_topics(topics_result)
    if len(topics) == 1:
        return topics[0]
    if not topics:
        raise click.UsageError(
            f"No non-internal topics are available for kafka resource '{kafka_name}'. "
            "Specify TOPIC_NAME explicitly, or run "
            f"`console kafka list-topics --kafka {kafka_name}` to inspect Kafka directly."
        )
    raise click.UsageError(
        f"Multiple topics are available for kafka resource '{kafka_name}': {', '.join(topics)}.\n"
        f"{_topic_hint(topics)}"
    )


@kafka_group.command(name="describe-consumer-group")
@_kafka_selector_option
@click.option(
    "--skip-time-lag",
    is_flag=True,
    help="Skip per-partition timestamp probes and return offsets faster.",
)
@click.argument('group_name', required=False, default=None,
                shell_complete=get_kafka_consumer_group_completions)
@click.pass_obj
def describe_group_command(ctx, kafka_selector, skip_time_lag, group_name):
    kafka_resource = resolve_kafka_resource(ctx, kafka_selector)
    if group_name is None:
        group_name = _resolve_default_consumer_group(ctx.env, kafka_selector)
    if skip_time_lag:
        result = kafka_.describe_consumer_group(
            kafka_resource,
            group_name=group_name,
            include_time_lag=False,
        )
    else:
        result = kafka_.describe_consumer_group(
            kafka_resource,
            group_name=group_name,
        )
    click.echo(result.value)


SKIP_RECORD_CONFIRMATION = (
    "This moves the consumer group past one Kafka record, so the replayer will never replay it. A record can "
    "hold only part of an HTTP request; the replayer drops any request whose data it does not fully see. The "
    "record itself stays in Kafka. Continue?"
)


@kafka_group.command(name="skip-record")
@_kafka_selector_option
@click.option("--topic", "topic_name", required=True, help="Topic that holds the record to skip.",
              shell_complete=get_kafka_topic_completions)
@click.option("--partition", type=click.IntRange(min=0), required=True,
              help="Partition that holds the record to skip.")
@click.option("--expected-offset", type=click.IntRange(min=0), required=True,
              help="Offset of the record to skip. The group's committed offset must equal it.")
@click.option("--acknowledge-risk", is_flag=True, show_default=True, default=False,
              help="Skip the confirmation prompt.")
@click.argument('group_name', required=True, shell_complete=get_kafka_consumer_group_completions)
@click.pass_obj
def skip_record_cmd(ctx, kafka_selector, topic_name, partition, expected_offset, acknowledge_risk, group_name):
    """Advance a stopped replayer's consumer group past one Kafka record.

    The group must have no active members (stop the replayer first) and its committed offset on the
    partition must equal --expected-offset; otherwise nothing changes. Other partitions are not touched.
    Running the same command again after it succeeds changes nothing.
    """
    kafka_resource = resolve_kafka_resource(ctx, kafka_selector)
    if not acknowledge_risk and not click.confirm(SKIP_RECORD_CONFIRMATION):
        click.echo(ABORTING_COMMAND_MESSAGE)
        return
    result = kafka_.skip_consumer_group_record(
        kafka_resource,
        group_name=group_name,
        topic_name=topic_name,
        partition=partition,
        expected_offset=expected_offset,
    )
    click.echo(result.value, nl=False, err=not result.success)
    if not result.success:
        sys.exit(1)


@kafka_group.command(name="list-consumer-groups")
@_kafka_selector_option
@click.option(
    "--configured-only",
    is_flag=True,
    help="List consumer groups referenced by the migration configuration.",
)
@click.pass_obj
def list_consumer_groups_cmd(ctx, kafka_selector, configured_only):
    if configured_only:
        click.echo("\n".join(
            _configured_consumer_group_names(ctx.env, kafka_selector)
        ))
        return
    result = kafka_.list_consumer_groups(resolve_kafka_resource(ctx, kafka_selector))
    click.echo(result.value)


@kafka_group.command(name="describe-topic-records")
@_kafka_selector_option
@click.argument('topic_name', required=False, default=None,
                shell_complete=get_kafka_topic_completions)
@click.pass_obj
def describe_topic_records_cmd(ctx, kafka_selector, topic_name):
    kafka_resource = resolve_kafka_resource(ctx, kafka_selector)
    if topic_name is None:
        topic_name = _resolve_default_topic_name(ctx.env, kafka_selector, kafka_resource)
    result = kafka_.describe_topic_records(kafka_resource, topic_name=topic_name)
    click.echo(result.value)


@kafka_group.command(name="dump-topic-records")
@click.argument('topic_name', required=False, default="capture-proxy",
                shell_complete=get_kafka_topic_completions)
@click.option('--mode', type=click.Choice(['dump-both', 'dump-http', 'dump-raw']),
              default='dump-both', show_default=True,
              help="dump-raw: TrafficStream records as captured; dump-http: reconstructed "
                   "HTTP transactions; dump-both: both.")
@click.option('--start-offset', type=int, default=None,
              help="Start reading at this offset on every partition (default: beginning).")
@click.option('--end-offset', type=int, default=None,
              help="Stop after passing this offset on every partition.")
@click.option('--start-time', type=int, default=None,
              help="Start at the earliest record at/after this epoch-seconds timestamp.")
@click.option('--end-time', type=int, default=None,
              help="Stop after the first record whose timestamp exceeds this epoch-seconds value.")
@click.option('--namespace', default=None,
              help="Kubernetes namespace to launch the dump pod in (default: current/ma).")
@click.option('--pod-timeout', type=int, default=600, show_default=True,
              help="Max seconds to wait for the dump pod to finish streaming.")
@click.pass_obj
def dump_topic_records_cmd(ctx, topic_name, mode, start_offset, end_offset,
                           start_time, end_time, namespace, pod_timeout):
    """Launch a one-shot traffic-replayer pod to print a topic's captured
    records, then stop. Reads with NO consumer group, so it never disturbs
    the replayer's offsets. Requires a k8s/EKS deployment."""
    if namespace is None:
        from console_link.workflow.models.utils import get_current_namespace
        namespace = get_current_namespace()
    result = kafka_.dump_topic_records(
        ctx.env.kafka, namespace=namespace, topic=topic_name, mode=mode,
        start_offset=start_offset, end_offset=end_offset,
        start_time=start_time, end_time=end_time,
        pod_timeout_seconds=pod_timeout, echo=click.echo,
    )
    if not result.success:
        raise click.ClickException(result.value)
    click.echo(result.value)

# ##################### UTILITIES ###################


@click.command()
@click.option(
    "--config-file", default="/config/migration_services.yaml", help="Path to config file"
)
@click.option("--json", is_flag=True)
@click.argument('shell', type=click.Choice(['bash', 'zsh', 'fish']))
@click.pass_obj
def completion(ctx, config_file, json, shell):
    """Generate shell completion script and instructions for setup.

    Supported shells: bash, zsh, fish

    To enable completion:

    Bash:
      console completion bash > /etc/bash_completion.d/console
      # Then restart your shell

    Zsh:
      # If shell completion is not already enabled in your environment,
      # you will need to enable it. You can execute the following once:
      echo "autoload -U compinit; compinit" >> ~/.zshrc

      console completion zsh > "${fpath[1]}/_console"
      # Then restart your shell

    Fish:
      console completion fish > ~/.config/fish/completions/console.fish
      # Then restart your shell
    """
    completion_class = get_completion_class(shell)
    if completion_class is None:
        click.echo(f"Error: {shell} shell is currently not supported", err=True)
        ctx.exit(1)

    try:
        completion_script = completion_class(lambda: cli(ctx, config_file, json),
                                             {},
                                             "console",
                                             "_CONSOLE_COMPLETE").source()
        click.echo(completion_script)
    except RuntimeError as exc:
        click.echo(f"Error: {exc}", err=True)
        ctx.exit(1)


@click.group(name="tuples")
@click.pass_obj
def tuples_group(ctx):
    """Read the traffic replayer's result tuples (source vs. target request and response)."""
    pass


@tuples_group.command(name="show")
@click.option('--replayer', help='TrafficReplay name; not needed when only one replayer is deployed.')
@click.option('--source', 'source_label', help='Choose the replayer by its source cluster label.')
@click.option('--target', 'target_label', help='Choose the replayer by its target cluster label.')
@click.option('--limit', type=click.IntRange(min=1), default=20, show_default=True,
              help='Show at most this many of the newest tuples.')
@click.option('--since', help='Only tuple files written in this window, e.g. 15m, 2h, 1d.')
@click.option('--pretty', is_flag=True, default=False, help='Indent each tuple.')
@click.option('--in', 'inputfile', type=click.File('rb'),
              help='Read a tuple file (gzipped or plain JSON lines) instead of a replayer\'s tuples.')
@click.option('--out', 'outputfile', type=click.File('a'), default=sys.stdout,
              help='Append to this file instead of printing.')
def show_tuples_cmd(replayer, source_label, target_label, limit, since, pretty, inputfile, outputfile):
    """Show result tuples, newest last.

    Reads the selected replayer's tuples from the console's /artifacts mount when they're in the
    deployment's default bucket, and from S3 otherwise. Bodies are shown as the replayer decoded them;
    binary bodies that turn out to be text are decoded too."""
    if inputfile is not None:
        n = tuples_.write_tuples(tuples_.read_tuples(inputfile), outputfile, pretty)
    else:
        try:
            since_time = tuples_.parse_since(since)
            replay = tuples_.select_traffic_replay(
                tuples_.list_traffic_replays(), replayer, source_label, target_label)
            location = tuples_.tuple_location(replay)
        except (ValueError, tuples_.TupleSelectionError) as e:
            raise click.ClickException(str(e))
        tuples, oldest_modified = tuples_.newest_tuples_with_metadata(
            tuples_.tuple_source(location), limit=limit, since=since_time)
        if not tuples:
            click.echo(f"No tuples found under {location.describe()}.", err=True)
        n = tuples_.write_tuples(tuples, outputfile, pretty)
        created = tuples_.replay_creation_time(replay)
        if oldest_modified is not None and created is not None and oldest_modified < created:
            click.echo("Warning: Some displayed tuple files predate the current TrafficReplay "
                       "and may belong to a previous run. Use --since to restrict results.", err=True)
    if outputfile != sys.stdout:
        click.echo(f"Wrote {n} tuples to {outputfile.name}")


#################################################

cli.add_command(cluster_group)
cli.add_command(completion)
cli.add_command(kafka_group)
cli.add_command(failed_document_stream_group)
cli.add_command(tuples_group)

if not DISABLE_LEGACY_COMMANDS:
    cli.add_command(snapshot_group)
    cli.add_command(backfill_group)
    cli.add_command(replay_group)
    cli.add_command(metadata_group)
    cli.add_command(metrics_group)

if __name__ == "__main__":
    main()
