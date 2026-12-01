"""Integration tests for workflow CLI commands."""

import base64
import gzip
import json
import sys
from pathlib import Path

import pytest
from click.testing import CliRunner
from unittest.mock import Mock, patch
from kubernetes.client.rest import ApiException

from console_link.workflow.cli import workflow_cli
from console_link.workflow.application.logs import MIGRATION_RESOURCE_UID_LABEL
from console_link.workflow.models.config import WorkflowConfig
from console_link.workflow.tree_utils import APPROVAL_TEMPLATE_NAME


def _successful_submission_process(
    workflow_name="test-workflow-abc",
    report=None,
):
    preflight = report or {
        "formatVersion": 1,
        "allowed": True,
        "checkedResources": 0,
        "issues": [],
    }

    def run(command, **_kwargs):
        if command[-1:] == ["--version"]:
            return Mock(
                returncode=0,
                stdout="v22.14.0\n",
                stderr="",
                args=command,
            )
        if "editConfig" in command:
            return Mock(
                returncode=0,
                stdout=json.dumps({
                    "validation": {"valid": True, "errors": []},
                }),
                stderr="",
            )
        if "--prepare-only" in command:
            bundle_dir = Path(
                command[command.index("--prepare-only") + 1]
            )
            (bundle_dir / "submissionPreflight.json").write_text(
                json.dumps(preflight)
            )
            return Mock(returncode=0, stdout="", stderr="", args=command)
        return Mock(
            returncode=0,
            stdout=(
                f"workflow.argoproj.io/{workflow_name} created"
            ),
            stderr="",
            args=command,
        )

    return run


def _submission_commands(mock_subprocess):
    return [
        call.args[0]
        for call in mock_subprocess.call_args_list
        if call.args[0][-1:] != ["--version"]
    ]


class TestWorkflowCLICommands:
    """Test suite for workflow CLI command integration."""

    def test_short_help_alias_works_for_workflow_commands(self):
        runner = CliRunner()

        for args in (
            ['-h'],
            ['configure', '-h'],
            ['configure', 'credentials', 'create', '-h'],
            ['approve', 'step', '-h'],
            ['log', 'filter', '-h'],
            ['show', '-h'],
            ['status', '-h'],
            ['submit', '-h'],
            ['reset', '-h'],
        ):
            result = runner.invoke(workflow_cli, args)
            assert result.exit_code == 0
            assert 'Usage:' in result.output

    def test_workflow_selection_options_are_hidden_from_help(self):
        runner = CliRunner()

        for args in (
            ['status', '--help'],
            ['submit', '--help'],
            ['manage', '--help'],
            ['approve', 'step', '--help'],
            ['log', 'filter', '--help'],
            ['show', '--help'],
        ):
            result = runner.invoke(workflow_cli, args)
            assert result.exit_code == 0
            assert '--workflow-name' not in result.output
            assert '--all-workflows' not in result.output

    @patch('console_link.workflow.commands.manage.WorkflowTreeApp')
    @patch('console_link.workflow.commands.manage.WaiterInterface.default')
    @patch('console_link.workflow.commands.manage.make_k8s_pod_scraper')
    @patch('console_link.workflow.commands.manage.make_argo_service')
    @patch('console_link.workflow.commands.manage._initialize_k8s_client')
    @patch('console_link.workflow.commands.manage.reset_terminal_mouse_reporting')
    def test_manage_defaults_to_resource_view(
        self,
        mock_reset_mouse,
        mock_init_k8s,
        mock_make_argo,
        mock_make_scraper,
        mock_waiter,
        mock_app_class,
    ):
        runner = CliRunner()
        app = Mock()
        mock_app_class.return_value = app

        result = runner.invoke(workflow_cli, ['manage', '--namespace', 'default'])

        assert result.exit_code == 0
        assert mock_app_class.call_args.kwargs["resource_view"] is True
        app.run.assert_called_once()
        mock_reset_mouse.assert_called_once()
        mock_reset_mouse.reset_mock()

        result = runner.invoke(workflow_cli, ['manage', '--namespace', 'default', '--step-view'])

        assert result.exit_code == 0
        assert mock_app_class.call_args.kwargs["resource_view"] is False
        assert app.run.call_count == 2
        mock_reset_mouse.assert_called_once()

    @patch('console_link.workflow.commands.manage.Server')
    @patch('console_link.workflow.commands.manage.WorkflowTreeApp')
    @patch('console_link.workflow.commands.manage._initialize_k8s_client')
    @patch('console_link.workflow.commands.manage.reset_terminal_mouse_reporting')
    def test_manage_serve_starts_textual_web_server(
        self,
        mock_reset_mouse,
        mock_init_k8s,
        mock_app_class,
        mock_server_class,
    ):
        runner = CliRunner()
        server = Mock()
        mock_server_class.return_value = server

        result = runner.invoke(workflow_cli, [
            'manage',
            '--namespace', 'ma',
            '--workflow-name', 'migration-workflow',
            '--argo-server', 'https://argo.example:2746',
            '--token', 'tok en',
            '--step-view',
            '--serve',
            '--serve-host', '0.0.0.0',
            '--serve-port', '8123',
            '--serve-public-url', 'http://localhost:8123',
        ])

        assert result.exit_code == 0
        mock_app_class.assert_not_called()
        mock_init_k8s.assert_not_called()
        mock_reset_mouse.assert_not_called()
        server.serve.assert_called_once_with(debug=False)
        assert mock_server_class.call_args.kwargs == {
            "host": "0.0.0.0",
            "port": 8123,
            "title": "Workflow Manage: migration-workflow",
            "public_url": "http://localhost:8123",
        }
        app_command = mock_server_class.call_args.args[0]
        assert app_command.startswith(f"{sys.executable} -m console_link.workflow.cli manage")
        assert "--serve" not in app_command
        assert "--step-view" in app_command
        assert "--resource-view" not in app_command
        assert "--namespace ma" in app_command
        assert "--workflow-name migration-workflow" in app_command
        assert "--argo-server https://argo.example:2746" in app_command
        assert "--token 'tok en'" in app_command
        assert "Serving workflow manage on http://localhost:8123" in result.output

    @patch('console_link.workflow.commands.manage.Server')
    def test_manage_serve_defaults_to_loopback_and_localhost_public_url(self, mock_server_class):
        runner = CliRunner()
        server = Mock()
        mock_server_class.return_value = server

        result = runner.invoke(workflow_cli, ['manage', '--namespace', 'ma', '--serve', '--serve-port', '9000'])

        assert result.exit_code == 0
        assert mock_server_class.call_args.kwargs["host"] == "127.0.0.1"
        assert mock_server_class.call_args.kwargs["port"] == 9000
        assert mock_server_class.call_args.kwargs["public_url"] == "http://localhost:9000"

    @patch('console_link.workflow.commands.manage.reset_terminal_mouse_reporting')
    @patch('console_link.workflow.commands.manage._configure_file_logging')
    @patch('console_link.workflow.commands.manage._serve_native_manage_app')
    def test_manage_web_starts_native_server_without_tui_side_effects(
        self,
        mock_serve_web,
        mock_configure_logging,
        mock_reset_mouse,
    ):
        result = CliRunner().invoke(workflow_cli, [
            'manage',
            '--namespace', 'ma',
            '--workflow-name', 'migration-workflow',
            '--argo-server', 'https://argo.example:2746',
            '--token', 'token',
            '--web',
            '--web-host', '0.0.0.0',
            '--web-port', '8124',
            '--web-static-dir', '/tmp/manage-web',
            '--web-refresh-interval', '1.5',
        ])

        assert result.exit_code == 0
        mock_serve_web.assert_called_once_with(
            'migration-workflow',
            'https://argo.example:2746',
            'ma',
            True,
            'token',
            '0.0.0.0',
            8124,
            '/tmp/manage-web',
            1.5,
        )
        mock_configure_logging.assert_not_called()
        mock_reset_mouse.assert_not_called()

    @patch('console_link.workflow.commands.manage._serve_native_manage_app')
    @patch('console_link.workflow.commands.manage._serve_manage_app')
    def test_manage_rejects_native_web_and_textual_serve_together(
        self,
        mock_serve_textual,
        mock_serve_web,
    ):
        result = CliRunner().invoke(
            workflow_cli,
            ['manage', '--serve', '--web'],
        )

        assert result.exit_code == 2
        assert "--serve and --web cannot be used together" in result.output
        mock_serve_textual.assert_not_called()
        mock_serve_web.assert_not_called()

    @patch('console_link.workflow.commands.submit.verify_configured_secrets_exist')
    @patch('console_link.workflow.commands.submit.get_credentials_secret_store_for_namespace')
    @patch('console_link.workflow.commands.submit.delete_workflow')
    @patch('console_link.workflow.commands.submit.stop_workflow')
    @patch('console_link.workflow.commands.submit.workflow_exists')
    @patch('console_link.workflow.commands.submit.load_k8s_config')
    @patch('console_link.workflow.services.script_runner._run_process')
    @patch('console_link.workflow.commands.submit.WorkflowConfigStore')
    def test_submit_command_basic(
        self,
        mock_store_class,
        mock_subprocess,
        _mock_k8s,
        mock_exists,
        mock_stop,
        mock_delete,
        _mock_get_secret_store,
        _mock_verify_secrets,
    ):
        """Test basic submit command execution."""
        # Mock subprocess to avoid actual Kubernetes submission
        mock_subprocess.side_effect = _successful_submission_process()
        mock_exists.return_value = False

        runner = CliRunner()

        # Mock the store with a valid config
        mock_store = Mock()
        mock_store_class.return_value = mock_store
        mock_config = WorkflowConfig({
            'parameters': {
                'message': 'test',
                'requiresApproval': False,
                'approver': ''
            }
        })
        mock_store.load_config.return_value = mock_config

        result = runner.invoke(workflow_cli, ['submit'])

        assert result.exit_code == 0
        assert 'submitted successfully' in result.output
        # The stale "NOT checking" warning should no longer appear.
        assert 'NOT checking' not in result.output
        # Check for workflow name pattern from test scripts (test-workflow-<timestamp>)
        assert 'test-workflow-' in result.output
        commands = _submission_commands(mock_subprocess)
        prepare_command = commands[1]
        assert "--workflow-name" in prepare_command
        assert "migration-workflow" in prepare_command
        assert "--quiet" in prepare_command
        assert len(commands) == 3
        assert "editConfig" in commands[0]
        assert "--prepare-only" in commands[1]
        assert "--commit-prepared" in commands[2]
        mock_stop.assert_not_called()
        mock_delete.assert_not_called()
        # The secret-existence check must be invoked before workflow submission.
        _mock_verify_secrets.assert_called_once()

    @patch("console_link.workflow.commands.submit.verify_configured_secrets_exist")
    @patch(
        "console_link.workflow.commands.submit.get_credentials_secret_store_for_namespace"
    )
    @patch("console_link.workflow.commands.submit.workflow_exists")
    @patch("console_link.workflow.commands.submit.load_k8s_config")
    @patch("console_link.workflow.services.script_runner._run_process")
    @patch("console_link.workflow.commands.submit.WorkflowConfigStore")
    def test_submit_command_stops_before_replacing_workflow_when_preflight_blocks(
        self,
        mock_store_class,
        mock_subprocess,
        _mock_k8s,
        mock_exists,
        _mock_get_secret_store,
        _mock_verify_secrets,
    ):
        mock_store = Mock()
        mock_store_class.return_value = mock_store
        mock_store.load_config.return_value = WorkflowConfig({
            "sourceClusters": {},
        })
        mock_subprocess.side_effect = _successful_submission_process(
            report={
                "formatVersion": 1,
                "allowed": False,
                "checkedResources": 1,
                "issues": [{
                    "kind": "CapturedTraffic",
                    "name": "p2-topic",
                    "plural": "capturedtraffics",
                    "classification": "recreate-required",
                    "message": "sourceLabel cannot be changed",
                    "source": "kubernetes",
                }],
            },
        )

        result = CliRunner().invoke(workflow_cli, ["submit"])

        assert result.exit_code == 1
        assert "blocked by admission preflight" in result.output
        assert "sourceLabel cannot be changed" in result.output
        mock_exists.assert_not_called()
        commands = _submission_commands(mock_subprocess)
        assert len(commands) == 2
        assert "--prepare-only" in commands[1]

    @patch("console_link.workflow.commands.submit.verify_configured_secrets_exist")
    @patch(
        "console_link.workflow.commands.submit."
        "get_credentials_secret_store_for_namespace"
    )
    @patch("console_link.workflow.commands.submit.workflow_exists")
    @patch("console_link.workflow.commands.submit.load_k8s_config")
    @patch("console_link.workflow.services.script_runner._run_process")
    @patch("console_link.workflow.commands.submit.WorkflowConfigStore")
    def test_submit_dry_run_outputs_package_report_without_mutation(
        self,
        mock_store_class,
        mock_subprocess,
        _mock_k8s,
        mock_exists,
        _mock_get_secret_store,
        _mock_verify_secrets,
    ):
        mock_store_class.return_value.load_config.return_value = WorkflowConfig({
            "sourceClusters": {},
        })
        mock_subprocess.side_effect = _successful_submission_process(
            report={
                "formatVersion": 1,
                "allowed": True,
                "checkedResources": 3,
                "issues": [],
            }
        )

        result = CliRunner().invoke(
            workflow_cli,
            ["submit", "--dry-run", "--output", "json"],
        )

        assert result.exit_code == 0
        assert json.loads(result.output)["checkedResources"] == 3
        mock_exists.assert_not_called()
        commands = _submission_commands(mock_subprocess)
        assert len(commands) == 2
        assert "--commit-prepared" not in str(commands)

    @patch("console_link.workflow.commands.submit.verify_configured_secrets_exist")
    @patch(
        "console_link.workflow.commands.submit."
        "get_credentials_secret_store_for_namespace"
    )
    @patch("console_link.workflow.commands.submit.workflow_exists")
    @patch("console_link.workflow.commands.submit.load_k8s_config")
    @patch("console_link.workflow.services.script_runner._run_process")
    @patch("console_link.workflow.commands.submit.WorkflowConfigStore")
    def test_submit_blocked_dry_run_returns_only_the_json_report(
        self,
        mock_store_class,
        mock_subprocess,
        _mock_k8s,
        mock_exists,
        _mock_get_secret_store,
        _mock_verify_secrets,
    ):
        mock_store_class.return_value.load_config.return_value = WorkflowConfig({
            "sourceClusters": {},
        })
        report = {
            "formatVersion": 1,
            "allowed": False,
            "checkedResources": 1,
            "issues": [{
                "kind": "CapturedTraffic",
                "name": "p2-topic",
                "plural": "capturedtraffics",
                "classification": "recreate-required",
                "blocking": True,
                "message": "sourceLabel cannot be changed",
                "source": "kubernetes",
            }],
        }
        mock_subprocess.side_effect = _successful_submission_process(
            report=report
        )

        result = CliRunner().invoke(
            workflow_cli,
            ["submit", "--dry-run", "--output", "json"],
        )

        assert result.exit_code == 1
        assert json.loads(result.output) == report
        mock_exists.assert_not_called()
        assert "--commit-prepared" not in str(mock_subprocess.call_args_list)

    @patch('console_link.workflow.commands.submit.verify_configured_secrets_exist')
    @patch('console_link.workflow.commands.submit.get_credentials_secret_store_for_namespace')
    @patch('console_link.workflow.commands.submit.delete_workflow')
    @patch('console_link.workflow.commands.submit.stop_workflow')
    @patch('console_link.workflow.commands.submit.workflow_exists')
    @patch('console_link.workflow.commands.submit.load_k8s_config')
    @patch('console_link.workflow.services.script_runner._run_process')
    @patch('console_link.workflow.commands.submit.WorkflowConfigStore')
    def test_submit_command_can_show_verbose_submit_output(
        self,
        mock_store_class,
        mock_subprocess,
        _mock_k8s,
        mock_exists,
        _mock_stop,
        _mock_delete,
        _mock_get_secret_store,
        _mock_verify_secrets,
    ):
        mock_subprocess.side_effect = _successful_submission_process()
        mock_exists.return_value = False

        mock_store = Mock()
        mock_store_class.return_value = mock_store
        mock_store.load_config.return_value = WorkflowConfig({'parameters': {'message': 'test'}})

        result = CliRunner().invoke(workflow_cli, ['submit', '--verbose-submit-output'])

        assert result.exit_code == 0
        assert "--quiet" not in mock_subprocess.call_args[0][0]

    @patch('console_link.workflow.commands.submit.verify_configured_secrets_exist')
    @patch('console_link.workflow.commands.submit.get_credentials_secret_store_for_namespace')
    @patch('console_link.workflow.commands.submit.load_k8s_config')
    @patch('console_link.workflow.services.script_runner._run_process')
    @patch('console_link.workflow.commands.submit.WorkflowConfigStore')
    def test_submit_command_fails_fast_when_secrets_missing(
        self,
        mock_store_class,
        mock_subprocess,
        _mock_k8s,
        _mock_get_secret_store,
        mock_verify_secrets,
    ):
        """Submit must abort before calling the workflow-submit script when a
        referenced HTTP-Basic secret is missing from the cluster."""
        import click

        # The secret check raises a click exception describing which secret is missing.
        mock_verify_secrets.side_effect = click.ClickException(
            "Found 1 missing HTTP-Basic credential Secret referenced by the workflow config:\n"
            "  source-cluster-secret\n\nCreate the referenced Secret from manage, or run "
            "`workflow configure credentials create <secret-name>` before `workflow submit`."
        )

        runner = CliRunner()

        mock_store = Mock()
        mock_store_class.return_value = mock_store
        mock_config = WorkflowConfig({
            'parameters': {
                'message': 'test',
                'requiresApproval': False,
                'approver': ''
            }
        })
        mock_store.load_config.return_value = mock_config

        result = runner.invoke(workflow_cli, ['submit'])

        assert result.exit_code != 0
        assert 'source-cluster-secret' in result.output
        assert 'HTTP-Basic credential Secret' in result.output
        assert 'workflow configure credentials create <secret-name>' in result.output
        assert 'submitted successfully' not in result.output
        # The script_runner subprocess (which actually submits the workflow) must NOT
        # have been invoked — the check has to short-circuit before that.
        mock_subprocess.assert_not_called()

    def test_secret_processing_missing_message_names_secrets_not_clusters(self):
        import click
        from console_link.workflow.commands.secret_utils import process_secrets

        secret_store = Mock()
        secret_store.secret_resource_exists.return_value = False

        try:
            process_secrets(secret_store, {"validSecrets": ["a"]}, interactive=False)
        except click.ClickException as error:
            message = str(error)
        else:
            raise AssertionError("process_secrets should reject missing referenced Secrets")

        assert "missing HTTP-Basic credential Secret" in message
        assert "referenced by the workflow config" in message
        assert "\n  a" in message
        assert "requests to clusters" not in message

    def test_secret_processing_accepts_unmanaged_existing_kubernetes_secret(self):
        from console_link.workflow.commands.secret_utils import process_secrets

        secret_store = Mock()
        secret_store.secret_resource_exists.return_value = True

        process_secrets(secret_store, {"validSecrets": ["a"]}, interactive=False)

        secret_store.secret_resource_exists.assert_called_once_with("a")
        secret_store.secret_exists.assert_not_called()

    @patch('console_link.workflow.commands.submit.verify_configured_secrets_exist')
    @patch('console_link.workflow.commands.submit.get_credentials_secret_store_for_namespace')
    @patch('console_link.workflow.commands.submit.delete_workflow')
    @patch('console_link.workflow.commands.submit.stop_workflow')
    @patch('console_link.workflow.commands.submit.workflow_exists')
    @patch('console_link.workflow.commands.submit.load_k8s_config')
    @patch('console_link.workflow.services.script_runner._run_process')
    @patch('console_link.workflow.commands.submit.WorkflowService')
    @patch('console_link.workflow.commands.submit.WorkflowConfigStore')
    def test_submit_command_with_wait(
        self,
        mock_store_class,
        mock_service_class,
        mock_subprocess,
        _mock_k8s,
        mock_exists,
        mock_stop,
        mock_delete,
        _mock_get_secret_store,
        _mock_verify_secrets,
    ):
        """Test submit command with --wait flag."""
        # Mock subprocess to avoid actual Kubernetes submission
        mock_subprocess.side_effect = _successful_submission_process()
        mock_exists.return_value = False

        runner = CliRunner()

        # Mock the service
        mock_service = Mock()
        mock_service_class.return_value = mock_service

        mock_service.submit_workflow_to_argo.return_value = {
            'success': True,
            'workflow_name': 'test-workflow-abc',
            'workflow_uid': 'uid-123',
            'namespace': 'ma',
            'phase': None,
            'output_message': None,
            'error': None
        }

        mock_service.wait_for_workflow_completion.return_value = ('Succeeded', 'Hello World')

        # Mock the store with a valid config
        mock_store = Mock()
        mock_store_class.return_value = mock_store
        mock_config = WorkflowConfig({
            'parameters': {
                'message': 'test',
                'requiresApproval': False,
                'approver': ''
            }
        })
        mock_store.load_config.return_value = mock_config

        result = runner.invoke(workflow_cli, ['submit', '--wait', '--timeout', '60'])

        assert result.exit_code == 0
        assert 'submitted successfully' in result.output
        assert 'Waiting for workflow to complete' in result.output
        assert 'Succeeded' in result.output
        assert len(_submission_commands(mock_subprocess)) == 3
        mock_stop.assert_not_called()
        mock_delete.assert_not_called()

    @patch('console_link.workflow.commands.submit.verify_configured_secrets_exist')
    @patch('console_link.workflow.commands.submit.get_credentials_secret_store_for_namespace')
    @patch('console_link.workflow.commands.submit.delete_workflow')
    @patch('console_link.workflow.commands.submit.wait_until_workflow_deleted')
    @patch('console_link.workflow.commands.submit.stop_workflow')
    @patch('console_link.workflow.commands.submit.workflow_exists')
    @patch('console_link.workflow.commands.submit.load_k8s_config')
    @patch('console_link.workflow.services.script_runner._run_process')
    @patch('console_link.workflow.commands.submit.WorkflowConfigStore')
    def test_submit_command_replaces_existing_workflow(
        self,
        mock_store_class,
        mock_subprocess,
        _mock_k8s,
        mock_exists,
        mock_stop,
        mock_wait_until_deleted,
        mock_delete,
        _mock_get_secret_store,
        _mock_verify_secrets,
    ):
        """Test submit replaces an existing workflow before resubmitting."""
        mock_subprocess.side_effect = _successful_submission_process()
        mock_exists.return_value = True
        mock_stop.return_value = True
        mock_delete.return_value = True
        mock_wait_until_deleted.return_value = True

        runner = CliRunner()

        mock_store = Mock()
        mock_store_class.return_value = mock_store
        mock_config = WorkflowConfig({
            'parameters': {
                'message': 'test',
                'requiresApproval': False,
                'approver': ''
            }
        })
        mock_store.load_config.return_value = mock_config

        result = runner.invoke(workflow_cli, ['submit', '--workflow-name', 'migration-workflow'])

        assert result.exit_code == 0
        assert "Existing workflow 'migration-workflow' found; replacing..." in result.output
        assert 'Stopped' in result.output
        assert 'Deleted' in result.output
        mock_exists.assert_called_once_with('ma', 'migration-workflow')
        mock_stop.assert_called_once_with('ma', 'migration-workflow')
        mock_delete.assert_called_once_with('ma', 'migration-workflow')
        mock_wait_until_deleted.assert_called_once_with('ma', 'migration-workflow')
        assert len(_submission_commands(mock_subprocess)) == 3

    @patch('console_link.workflow.commands.status.requests.get')
    @patch('console_link.workflow.commands.status.WorkflowService')
    def test_status_command_single_workflow(self, mock_service_class, mock_requests_get):
        """Test status command for a specific workflow."""
        runner = CliRunner()

        # Mock the service
        mock_service = Mock()
        mock_service_class.return_value = mock_service

        # Mock the Argo API response with full workflow data
        mock_response = Mock()
        mock_response.status_code = 200
        mock_response.json.return_value = {
            'metadata': {
                'name': 'test-workflow',
                'namespace': 'ma'
            },
            'status': {
                'phase': 'Running',
                'startedAt': '2024-01-01T10:00:00Z',
                'finishedAt': None,
                'nodes': {
                    'test-workflow': {
                        'id': 'test-workflow',
                        'displayName': 'test-workflow',
                        'type': 'Steps',
                        'phase': 'Running'
                    },
                    'test-workflow-step1': {
                        'id': 'test-workflow-step1',
                        'displayName': 'step1',
                        'type': 'Pod',
                        'phase': 'Succeeded',
                        'boundaryID': 'test-workflow',
                        'startedAt': '2024-01-01T10:00:00Z'
                    },
                    'test-workflow-step2': {
                        'id': 'test-workflow-step2',
                        'displayName': 'step2',
                        'type': 'Pod',
                        'phase': 'Running',
                        'boundaryID': 'test-workflow',
                        'startedAt': '2024-01-01T10:01:00Z'
                    }
                }
            }
        }
        mock_requests_get.return_value = mock_response

        result = runner.invoke(workflow_cli, ['status', '--step-view', '--workflow-name', 'test-workflow'])

        assert result.exit_code == 0
        assert 'test-workflow' in result.output
        assert 'Running' in result.output
        assert 'step1' in result.output
        assert 'step2' in result.output
        assert 'workflow log all' in result.output
        assert '--workflow-name' not in result.output

    @patch('console_link.workflow.commands.status.requests.get')
    @patch('console_link.workflow.commands.status.WorkflowService')
    def test_status_command_list_all(self, mock_service_class, mock_requests_get):
        """Test status command listing all workflows."""
        runner = CliRunner()

        # Mock the service
        mock_service = Mock()
        mock_service_class.return_value = mock_service

        mock_service.list_workflows.return_value = {
            'success': True,
            'workflows': ['workflow-1', 'workflow-2'],
            'count': 2,
            'error': None
        }

        # Mock requests.get to return workflow data for each workflow
        def mock_get_response(*args, **kwargs):
            url = args[0]
            mock_response = Mock()
            mock_response.status_code = 200
            
            if 'workflow-1' in url:
                mock_response.json.return_value = {
                    'metadata': {'name': 'workflow-1', 'namespace': 'ma'},
                    'status': {
                        'phase': 'Running',
                        'startedAt': '2024-01-01T10:00:00Z',
                        'finishedAt': None,
                        'nodes': {
                            'workflow-1': {
                                'id': 'workflow-1',
                                'displayName': 'workflow-1',
                                'type': 'Steps',
                                'phase': 'Running'
                            }
                        }
                    }
                }
            elif 'workflow-2' in url:
                mock_response.json.return_value = {
                    'metadata': {'name': 'workflow-2', 'namespace': 'ma'},
                    'status': {
                        'phase': 'Succeeded',
                        'startedAt': '2024-01-01T09:00:00Z',
                        'finishedAt': '2024-01-01T09:05:00Z',
                        'nodes': {
                            'workflow-2': {
                                'id': 'workflow-2',
                                'displayName': 'workflow-2',
                                'type': 'Steps',
                                'phase': 'Succeeded'
                            }
                        }
                    }
                }
            return mock_response
        
        mock_requests_get.side_effect = mock_get_response

        result = runner.invoke(workflow_cli, ['status', '--step-view', '--all-workflows'])

        assert result.exit_code == 0
        assert 'Found 2 workflow(s)' in result.output
        assert 'workflow-1' in result.output
        assert 'workflow-2' in result.output

    # ─────────────────────────────────────────────
    # approve subcommand tests
    # ─────────────────────────────────────────────

    def _make_gate(self, name, category='step', status='waiting', **labels):
        from console_link.workflow.commands.approve import GateInfo
        return GateInfo(name=name, category=category, status=status, labels=labels)

    def test_approve_without_subcommand_errors(self):
        runner = CliRunner()
        result = runner.invoke(workflow_cli, ['approve'])
        assert result.exit_code != 0

    @patch('console_link.workflow.commands.approve._list_all_categories')
    @patch('console_link.workflow.commands.approve.load_k8s_config')
    def test_approve_list_shows_all_categories(self, mock_k8s, mock_list_all):
        runner = CliRunner()

        result = runner.invoke(workflow_cli, ['approve', '--list'])

        assert result.exit_code == 0
        mock_list_all.assert_called_once_with('ma', 'migration-workflow')

    @patch('console_link.workflow.commands.approve.approve_gate')
    @patch('console_link.workflow.commands.approve._gather_gates')
    @patch('console_link.workflow.commands.approve.load_k8s_config')
    def test_approve_step_with_exact_name(self, mock_k8s, mock_gather, mock_approve):
        runner = CliRunner()
        mock_gather.return_value = [
            self._make_gate('evaluatemetadata.source-target'),
            self._make_gate('migratemetadata.source-target'),
        ]
        mock_approve.return_value = True

        result = runner.invoke(
            workflow_cli,
            ['approve', 'step', 'evaluatemetadata.source-target']
        )

        assert result.exit_code == 0
        assert 'Approved 1 gate' in result.output
        mock_approve.assert_called_once_with('ma', 'evaluatemetadata.source-target')

    @patch('console_link.workflow.commands.approve.approve_gate')
    @patch('console_link.workflow.commands.approve._gather_gates')
    @patch('console_link.workflow.commands.approve.load_k8s_config')
    def test_approve_step_with_glob(self, mock_k8s, mock_gather, mock_approve):
        runner = CliRunner()
        mock_gather.return_value = [
            self._make_gate('metadatamigrate.a-b'),
            self._make_gate('metadatamigrate.x-y'),
            self._make_gate('backfill.a-b'),
        ]
        mock_approve.return_value = True

        result = runner.invoke(workflow_cli, ['approve', 'step', 'metadatamigrate.*'])

        assert result.exit_code == 0
        assert 'Approved 2 gate' in result.output
        assert mock_approve.call_count == 2

    @patch('console_link.workflow.commands.approve.approve_gate')
    @patch('console_link.workflow.commands.approve._gather_gates')
    @patch('console_link.workflow.commands.approve.load_k8s_config')
    def test_approve_step_all(self, mock_k8s, mock_gather, mock_approve):
        runner = CliRunner()
        mock_gather.return_value = [
            self._make_gate('a'), self._make_gate('b'), self._make_gate('c'),
        ]
        mock_approve.return_value = True

        result = runner.invoke(workflow_cli, ['approve', 'step', '--all'])

        assert result.exit_code == 0
        assert 'Approved 3 gate' in result.output
        assert mock_approve.call_count == 3

    @patch('console_link.workflow.commands.approve._gather_gates')
    @patch('console_link.workflow.commands.approve.load_k8s_config')
    def test_approve_step_list(self, mock_k8s, mock_gather):
        runner = CliRunner()
        mock_gather.return_value = [self._make_gate('gate-one')]

        result = runner.invoke(workflow_cli, ['approve', 'step', '--list'])

        assert result.exit_code == 0
        assert 'gate-one' in result.output
        args, kwargs = mock_gather.call_args
        assert args[:3] == ('ma', 'migration-workflow', 'step')
        assert kwargs == {'pre_approve': True, 'include_completed': True}

    @patch('console_link.workflow.commands.approve._gather_gates')
    @patch('console_link.workflow.commands.approve.load_k8s_config')
    def test_approve_step_list_json(self, mock_k8s, mock_gather):
        runner = CliRunner()
        mock_gather.return_value = [
            self._make_gate('gate-one', status='waiting', k='v')
        ]

        result = runner.invoke(workflow_cli, ['approve', 'step', '--list', '--output', 'json'])

        assert result.exit_code == 0
        payload = json.loads(result.output)
        assert payload == [{
            'category': 'step',
            'displayName': 'gate-one',
            'labels': {'k': 'v'},
            'name': 'gate-one',
            'prerequisite': None,
            'reason': None,
            'resourceKind': None,
            'resourceName': None,
            'status': 'waiting',
        }]

    @patch('console_link.workflow.commands.approve._gather_gates')
    @patch('console_link.workflow.commands.approve.load_k8s_config')
    def test_approve_retry_list_json_includes_prerequisite(self, mock_k8s, mock_gather):
        runner = CliRunner()
        labels = {
            'migrations.opensearch.org/resource-kind': 'CaptureProxy',
            'migrations.opensearch.org/resource-name': 'capture-proxy',
        }
        mock_gather.return_value = [
            self._make_gate(
                'captureproxy.capture-proxy.vapretry',
                category='retry',
                **labels,
            )
        ]

        result = runner.invoke(workflow_cli, ['approve', 'retry', '--list', '--output', 'json'])

        assert result.exit_code == 0
        payload = json.loads(result.output)
        assert payload == [{
            'category': 'retry',
            'displayName': 'captureproxy.capture-proxy',
            'labels': labels,
            'name': 'captureproxy.capture-proxy.vapretry',
            'prerequisite': {
                'command': (
                    'workflow reset captureproxy.capture-proxy --resubmit'
                ),
                'description': (
                    'Reset the CaptureProxy and submit a replacement workflow'
                ),
            },
            'reason': None,
            'resourceKind': 'CaptureProxy',
            'resourceName': 'capture-proxy',
            'status': 'waiting',
        }]

    @patch('console_link.workflow.commands.approve._waiting_gates_from_workflow')
    @patch('console_link.workflow.commands.approve._list_all_gates')
    def test_gather_gates_excludes_completed_by_default(
        self, mock_list_gates, mock_waiting_gates
    ):
        from console_link.workflow.commands.approve import _gather_gates

        mock_list_gates.return_value = [
            ('done-step', 'Approved', {}),
            ('future-step', 'Pending', {}),
        ]
        mock_waiting_gates.return_value = []

        gates = _gather_gates('ma', 'migration-workflow', 'step', pre_approve=True)

        assert [(gate.name, gate.status) for gate in gates] == [
            ('future-step', 'pending')
        ]

    @patch('console_link.workflow.commands.approve.get_workflow')
    @patch('console_link.workflow.commands.approve._list_all_gates')
    def test_gather_gates_reads_waiting_step_from_compressed_nodes(
        self, mock_list_gates, mock_get_workflow
    ):
        from console_link.workflow.commands.approve import _gather_gates

        gate_name = 'migratemetadata.source-target-migration-snapshot-migration-0'
        nodes = {
            'approval-node': {
                'id': 'approval-node',
                'displayName': 'waitForUserApproval',
                'phase': 'Running',
                'type': 'Pod',
                'boundaryID': 'approve-boundary',
                'templateRef': {
                    'name': 'resource-management',
                    'template': APPROVAL_TEMPLATE_NAME,
                },
                'inputs': {
                    'parameters': [
                        {'name': 'resourceName', 'value': gate_name},
                    ]
                },
            }
        }
        mock_get_workflow.return_value = {
            'metadata': {'name': 'migration-workflow'},
            'status': {
                'compressedNodes': base64.b64encode(
                    gzip.compress(json.dumps(nodes).encode('utf-8'))
                ).decode('utf-8')
            }
        }
        mock_list_gates.return_value = [
            (gate_name, 'Pending', {}),
        ]

        gates = _gather_gates('ma', 'migration-workflow', 'step', pre_approve=True)

        assert [(gate.name, gate.status) for gate in gates] == [
            (gate_name, 'waiting')
        ]

    @patch('console_link.workflow.commands.approve._waiting_gates_from_workflow')
    @patch('console_link.workflow.commands.approve._list_all_gates')
    def test_gather_gates_can_include_completed(
        self, mock_list_gates, mock_waiting_gates
    ):
        from console_link.workflow.commands.approve import _gather_gates

        mock_list_gates.return_value = [
            ('done-step', 'Approved', {}),
            ('future-step', 'Pending', {}),
        ]
        mock_waiting_gates.return_value = []

        gates = _gather_gates(
            'ma', 'migration-workflow', 'step',
            pre_approve=True, include_completed=True,
        )

        assert [(gate.name, gate.status) for gate in gates] == [
            ('done-step', 'approved'),
            ('future-step', 'pending'),
        ]

    @patch('console_link.workflow.commands.approve._waiting_gates_from_workflow')
    @patch('console_link.workflow.commands.approve._list_all_gates')
    def test_gather_gates_uses_approved_phase_for_stale_waiting_node(
        self, mock_list_gates, mock_waiting_gates
    ):
        from console_link.workflow.commands.approve import _gather_gates

        mock_list_gates.return_value = [
            ('done-step', 'Approved', {}),
        ]
        mock_waiting_gates.return_value = [('done-step', None)]

        list_gates = _gather_gates(
            'ma', 'migration-workflow', 'step',
            pre_approve=True, include_completed=True,
        )
        completion_gates = _gather_gates(
            'ma', 'migration-workflow', 'step',
            pre_approve=True, include_completed=False,
        )

        assert [(gate.name, gate.status) for gate in list_gates] == [
            ('done-step', 'approved')
        ]
        assert completion_gates == []

    @patch('console_link.workflow.commands.approve._waiting_gates_from_workflow')
    def test_waiting_gates_categorizes_step_and_runtime(self, mock_waiting_gates):
        """Both kinds block until approved, so both are reported, tagged by kind."""
        from console_link.workflow.commands.approve import waiting_gates

        mock_waiting_gates.return_value = [
            ('migratemetadata.snapshot-migration-0', None),
            ('captureproxy.capture-proxy.vapretry', 'Gated field change on captureproxy: spec.replicas'),
            ('datasnapshot.source1-snapshot.vapretry', 'Impossible field change on datasnapshot: spec.snapshotName'),
        ]

        assert [(name, category) for name, _, category in waiting_gates('ma', 'migration-workflow')] == [
            ('migratemetadata.snapshot-migration-0', 'step'),
            ('captureproxy.capture-proxy.vapretry', 'change'),
            ('datasnapshot.source1-snapshot.vapretry', 'retry'),
        ]

    @patch('console_link.workflow.commands.approve._list_all_gates')
    def test_find_already_approved_is_workflow_scoped(self, mock_list_gates):
        from console_link.workflow.commands.approve import _find_already_approved

        mock_list_gates.return_value = [
            ('done-step', 'Approved', {}),
        ]

        approved = _find_already_approved(
            'ma', 'migration-workflow',
            ['done-step'], 'step',
        )

        assert approved == ['done-step']
        mock_list_gates.assert_called_once_with('ma', 'migration-workflow')

    @patch('console_link.workflow.commands.approve._list_all_gates')
    def test_find_already_approved_accepts_runtime_categories(self, mock_list_gates):
        from console_link.workflow.commands.approve import _find_already_approved

        mock_list_gates.return_value = [
            ('captureproxy.capture-proxy.vapretry', 'Approved', {
                'migrations.opensearch.org/resource-kind': 'CaptureProxy',
                'migrations.opensearch.org/resource-name': 'capture-proxy',
            }),
        ]

        approved = _find_already_approved(
            'ma', 'migration-workflow',
            ['captureproxy.capture-proxy'], 'change',
        )

        assert approved == ['captureproxy.capture-proxy']

    @patch('console_link.workflow.commands.approve._gather_gates')
    @patch('console_link.workflow.commands.approve.load_k8s_config')
    def test_approve_completion_keeps_completed_filtered(self, mock_k8s, mock_gather):
        from console_link.workflow.commands.approve import _complete_names

        ctx = Mock()
        ctx.params = {
            'namespace': 'ma',
            'workflow_name': 'migration-workflow',
            'pre_approve': True,
        }
        mock_gather.return_value = [self._make_gate('future-step')]

        completions = _complete_names('step')(ctx, None, 'future')

        assert [item.value for item in completions] == ['future-step']
        mock_gather.assert_called_once_with('ma', 'migration-workflow', 'step', True)

    @patch('console_link.workflow.commands.approve._gather_gates')
    @patch('console_link.workflow.commands.approve.load_k8s_config')
    def test_approve_completion_omits_already_selected_names(self, mock_k8s, mock_gather):
        from console_link.workflow.commands.approve import _complete_names

        ctx = Mock()
        ctx.params = {
            'namespace': 'ma',
            'workflow_name': 'migration-workflow',
            'pre_approve': True,
            'names': ('migratemetadata.source-target-snap1-migration-0',),
        }
        mock_gather.return_value = [
            self._make_gate('migratemetadata.source-target-snap1-migration-0'),
            self._make_gate('migratemetadata.source-target-snap1-migration-0'),
            self._make_gate('evaluatemetadata.source-target-snap1-migration-0'),
        ]

        completions = _complete_names('step')(ctx, None, '')

        assert [item.value for item in completions] == [
            'evaluatemetadata.source-target-snap1-migration-0'
        ]

    @patch('console_link.workflow.commands.approve._gather_gates')
    @patch('console_link.workflow.commands.approve.load_k8s_config')
    def test_approve_step_list_empty(self, mock_k8s, mock_gather):
        runner = CliRunner()
        mock_gather.return_value = []

        result = runner.invoke(workflow_cli, ['approve', 'step', '--list'])

        assert result.exit_code == 0
        assert 'No gates available' in result.output

    @patch('console_link.workflow.commands.approve._gather_gates')
    @patch('console_link.workflow.commands.approve.load_k8s_config')
    def test_approve_step_no_matches(self, mock_k8s, mock_gather):
        runner = CliRunner()
        mock_gather.return_value = [self._make_gate('a-b-c')]

        result = runner.invoke(workflow_cli, ['approve', 'step', 'nonexistent'])

        assert result.exit_code != 0
        assert 'No gates match' in result.output
        assert 'a-b-c' in result.output

    @patch('console_link.workflow.commands.approve._gather_gates')
    @patch('console_link.workflow.commands.approve.load_k8s_config')
    def test_approve_step_missing_action_errors(self, mock_k8s, mock_gather):
        runner = CliRunner()
        mock_gather.return_value = [self._make_gate('a')]
        result = runner.invoke(workflow_cli, ['approve', 'step'])

        assert result.exit_code != 0
        assert '--list' in result.output or 'specify one of' in result.output

    def test_approve_retry_rejects_pre_approve(self):
        runner = CliRunner()
        result = runner.invoke(workflow_cli, ['approve', 'retry', '--pre-approve', '--list'])
        # Click treats unknown options as a usage error (exit 2).
        assert result.exit_code != 0
        assert '--pre-approve' in result.output.lower() or 'no such option' in result.output.lower()

    @patch('console_link.workflow.commands.approve.approve_gate')
    @patch('console_link.workflow.commands.approve._gather_gates')
    @patch('console_link.workflow.commands.approve.load_k8s_config')
    def test_approve_retry_requires_resubmit_when_resource_exists(
        self, mock_k8s, mock_gather, mock_approve
    ):
        runner = CliRunner()
        mock_gather.return_value = [
            self._make_gate(
                'captureproxy.capture-proxy.vapretry',
                category='retry',
                **{
                    'migrations.opensearch.org/resource-kind': 'CaptureProxy',
                    'migrations.opensearch.org/resource-name': 'capture-proxy',
                }
            )
        ]
        result = runner.invoke(
            workflow_cli,
            ['approve', 'retry', 'captureproxy.capture-proxy.vapretry']
        )

        assert result.exit_code != 0
        assert 'cannot be approved safely' in result.output
        assert 'workflow reset captureproxy.capture-proxy --resubmit' in result.output
        assert mock_approve.call_count == 0

    @patch('console_link.workflow.commands.approve.approve_gate')
    @patch('console_link.workflow.commands.approve._gather_gates')
    @patch('console_link.workflow.commands.approve.load_k8s_config')
    def test_approve_retry_requires_resubmit_when_resource_is_absent(
        self, mock_k8s, mock_gather, mock_approve
    ):
        runner = CliRunner()
        mock_gather.return_value = [
            self._make_gate(
                'captureproxy.capture-proxy.vapretry',
                category='retry',
                **{
                    'migrations.opensearch.org/resource-kind': 'CaptureProxy',
                    'migrations.opensearch.org/resource-name': 'capture-proxy',
                }
            )
        ]
        mock_approve.return_value = True

        result = runner.invoke(
            workflow_cli,
            ['approve', 'retry', 'captureproxy.capture-proxy.vapretry']
        )

        assert result.exit_code != 0
        assert 'cannot be approved safely' in result.output
        assert 'replacement workflow' in result.output
        mock_approve.assert_not_called()

    @patch('console_link.workflow.commands.approve.approve_gate')
    @patch('console_link.workflow.commands.approve._gather_gates')
    @patch('console_link.workflow.commands.approve.load_k8s_config')
    def test_approve_change_uses_change_category(self, mock_k8s, mock_gather, mock_approve):
        runner = CliRunner()
        mock_gather.return_value = [self._make_gate('cp.captureproxy.vapretry', category='change')]
        mock_approve.return_value = True

        result = runner.invoke(workflow_cli, ['approve', 'change', '--all'])

        assert result.exit_code == 0
        args, kwargs = mock_gather.call_args
        assert args[2] == 'change'
        assert kwargs == {'pre_approve': False, 'include_completed': False}

    @patch('console_link.workflow.commands.log._run_history_mode')
    def test_output_all_uses_workflow_selector(self, mock_history):
        runner = CliRunner()

        result = runner.invoke(workflow_cli, ['log', 'all'])

        assert result.exit_code == 0
        args, _ = mock_history.call_args
        assert args[2] == 'workflows.argoproj.io/workflow=migration-workflow'
        assert args[4] == []

    @patch('console_link.workflow.commands.log._run_history_mode')
    def test_output_show_pods_attributes_historical_logs_to_pods(self, mock_history):
        runner = CliRunner()

        result = runner.invoke(workflow_cli, ['log', 'all', '--show-pods'])

        assert result.exit_code == 0
        args, _ = mock_history.call_args
        assert args[5] is True

    def test_stream_merged_logs_prefixes_lines_with_pod_name(self, capsys):
        from console_link.workflow.commands.log import _stream_merged_logs

        merged_logs = [
            ('2026-08-23T12:00:00.000000000Z snapshot started\n', 'snapshot-pod'),
            ('2026-08-23T12:00:01.000000000Z migration started\n', 'migration-pod'),
        ]

        _stream_merged_logs(merged_logs, show_ts=False, show_pods=True)

        assert capsys.readouterr().out.splitlines() == [
            '[pod/snapshot-pod] snapshot started',
            '[pod/migration-pod] migration started',
        ]

    @patch('console_link.workflow.commands.log._run_history_mode')
    def test_output_filter_combines_filter_options(self, mock_history):
        runner = CliRunner()

        result = runner.invoke(
            workflow_cli,
            ['log', 'filter', '--snapshot', 'snap1', '--target', 'target1', '--', '--since=1h']
        )

        assert result.exit_code == 0
        args, _ = mock_history.call_args
        assert args[2] == (
            'migrations.opensearch.org/target=target1,'
            'migrations.opensearch.org/snapshot=snap1,'
            'workflows.argoproj.io/workflow=migration-workflow'
        )
        assert args[4] == ['--since=1h']

    @patch('console_link.workflow.commands.log.load_k8s_config')
    @patch('console_link.workflow.commands.log.client')
    @patch('console_link.workflow.commands.log._run_history_mode')
    def test_output_resource_uses_resource_uid(self, mock_history, mock_client, _mock_k8s):
        runner = CliRunner()
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom
        mock_custom.get_namespaced_custom_object.return_value = {
            'metadata': {
                'uid': 'a9cc8399-1286-4d47-8bd0-d72c24acc1d3',
                'labels': {
                    'migrations.opensearch.org/source': 'source1',
                    'migrations.opensearch.org/target': 'target1',
                    'strimzi.io/cluster': 'default',
                    'app.kubernetes.io/name': 'ignored',
                }
            }
        }

        result = runner.invoke(workflow_cli, ['log', 'resource', 'captureproxy.my-proxy'])

        assert result.exit_code == 0
        mock_custom.get_namespaced_custom_object.assert_called_once_with(
            group='migrations.opensearch.org',
            version='v1alpha1',
            namespace='ma',
            plural='captureproxies',
            name='my-proxy',
        )
        args, _ = mock_history.call_args
        assert args[2] == (
            f'{MIGRATION_RESOURCE_UID_LABEL}='
            'a9cc8399-1286-4d47-8bd0-d72c24acc1d3'
        )

    @patch('console_link.workflow.commands.log.load_k8s_config')
    @patch('console_link.workflow.commands.log.client')
    @patch('console_link.workflow.commands.log._run_history_mode')
    def test_output_resource_requires_uid(self, mock_history, mock_client, _mock_k8s):
        runner = CliRunner()
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom
        mock_custom.get_namespaced_custom_object.return_value = {
            'metadata': {
                'labels': {
                    'migrations.opensearch.org/source': 'source',
                    'migrations.opensearch.org/snapshot': 'backfill-snapshot',
                    'migrations.opensearch.org/run-number': '1779987650969',
                    'migrations.opensearch.org/workflow-name': 'migration-workflow',
                }
            }
        }

        result = runner.invoke(workflow_cli, ['log', 'resource', 'datasnapshot.source-backfill-snapshot'])

        assert result.exit_code == 1
        assert 'has no Kubernetes UID' in result.output
        mock_history.assert_not_called()

    @patch('console_link.workflow.commands.log.load_k8s_config')
    @patch('console_link.workflow.commands.log.client')
    @patch('console_link.workflow.commands.log._run_history_mode')
    def test_output_resource_does_not_add_workflow_selector(
        self, mock_history, mock_client, _mock_k8s
    ):
        runner = CliRunner()
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom
        mock_custom.get_namespaced_custom_object.return_value = {
            'metadata': {
                'uid': 'e4834eed-2f91-477c-a0dd-9e10479c1370',
                'labels': {
                    'migrations.opensearch.org/source': 'source1',
                    'migrations.opensearch.org/task': 'captureProxy',
                }
            }
        }

        result = runner.invoke(workflow_cli, ['log', 'resource', 'captureproxy.my-proxy'])

        assert result.exit_code == 0
        args, _ = mock_history.call_args
        assert args[2] == (
            f'{MIGRATION_RESOURCE_UID_LABEL}='
            'e4834eed-2f91-477c-a0dd-9e10479c1370'
        )

    @patch('console_link.workflow.commands.log._run_history_mode')
    def test_output_filter_accepts_raw_label_option(self, mock_history):
        runner = CliRunner()

        result = runner.invoke(
            workflow_cli,
            ['log', 'filter', '--label', 'custom.example/key=value']
        )

        assert result.exit_code == 0
        args, _ = mock_history.call_args
        assert args[2] == (
            'custom.example/key=value,'
            'workflows.argoproj.io/workflow=migration-workflow'
        )

    @patch('console_link.workflow.commands.autocomplete_k8s_labels.fetch_component_values',
           return_value={'rfs-worker'})
    @patch('console_link.workflow.commands.autocomplete_k8s_labels._fetch_workflow_labels',
           return_value=({'task': {'reindexFromSnapshot'}}, []))
    def test_output_filter_list_prints_labels_and_components(self, _mock_labels, _mock_components):
        runner = CliRunner()

        result = runner.invoke(workflow_cli, ['log', 'filter', '--list'])

        assert result.exit_code == 0, result.output
        assert result.output.splitlines() == ['component=rfs-worker', 'task=reindexFromSnapshot']

    @patch('console_link.workflow.commands.log._run_history_mode')
    def test_output_filter_selects_by_component(self, mock_history):
        runner = CliRunner()

        result = runner.invoke(
            workflow_cli,
            ['log', 'filter', '--from-snapshot-migration', 'm1', '--component', 'rfs-coordinator']
        )

        assert result.exit_code == 0
        args, _ = mock_history.call_args
        assert args[2] == (
            'migrations.opensearch.org/component=rfs-coordinator,'
            'migrations.opensearch.org/from-snapshot-migration=m1,'
            'workflows.argoproj.io/workflow=migration-workflow'
        )

    @patch('console_link.workflow.commands.log._run_history_mode')
    def test_output_filter_raw_label_supports_negation(self, mock_history):
        runner = CliRunner()

        result = runner.invoke(
            workflow_cli,
            ['log', 'filter', '--from-snapshot-migration', 'm1', '--label', 'component!=rfs-coordinator']
        )

        assert result.exit_code == 0
        args, _ = mock_history.call_args
        assert args[2] == (
            'migrations.opensearch.org/from-snapshot-migration=m1,'
            'migrations.opensearch.org/component!=rfs-coordinator,'
            'workflows.argoproj.io/workflow=migration-workflow'
        )

    def test_output_filter_rejects_unexpected_argument(self):
        runner = CliRunner()

        result = runner.invoke(workflow_cli, ['log', 'filter', 'oops'])

        assert result.exit_code != 0
        assert 'Use filter options such as --task or --label' in result.output

    def test_output_top_level_requires_subcommand(self):
        runner = CliRunner()

        result = runner.invoke(workflow_cli, ['log'])

        assert result.exit_code != 0
        assert 'Missing command' in result.output or 'Usage:' in result.output

    @patch('console_link.workflow.commands.log.load_k8s_config')
    @patch('console_link.workflow.commands.log.list_migration_resources')
    def test_output_resource_completion_uses_migration_resource_names(self, mock_list, _mock_k8s):
        from console_link.workflow.commands.log import _get_resource_completions

        ctx = Mock()
        ctx.params = {'namespace': 'ma'}
        mock_list.return_value = [
            ('captureproxies', 'my-proxy', 'Ready', []),
            ('snapshotmigrations', 'migration-0', 'Ready', []),
        ]

        completions = _get_resource_completions(ctx, None, 'capture')

        assert completions == ['captureproxy.my-proxy']

    @patch('console_link.workflow.commands.show.load_k8s_config')
    @patch('console_link.workflow.commands.show.client')
    @patch('console_link.workflow.commands.show.read_artifact_text')
    def test_workflow_show_task_prints_all_current_outputs(
        self, mock_read_artifact, mock_client, _mock_k8s
    ):
        runner = CliRunner()
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom
        mock_custom.list_namespaced_custom_object.return_value = {
            'items': [
                {
                    'metadata': {'name': 'migration-0'},
                    'status': {
                        'outputs': {
                            'metadataEvaluate': {
                                's3Key': (
                                    'migration-outputs/snapshotmigration/migration-0/uid-0/'
                                    'metadataEvaluate/wf-0.log'
                                ),
                                'workflowCreationTimestamp': '2026-05-03T13:00:00Z',
                            },
                        },
                    },
                },
                {
                    'metadata': {'name': 'migration-1'},
                    'status': {
                        'outputs': {
                            'metadataEvaluate': {
                                's3Key': (
                                    'migration-outputs/snapshotmigration/migration-1/uid-1/'
                                    'metadataEvaluate/wf-1.log'
                                ),
                                'workflowCreationTimestamp': '2026-05-03T14:00:00Z',
                            },
                        },
                    },
                },
            ],
        }
        mock_read_artifact.side_effect = ["evaluate 0\n", "evaluate 1\n"]

        result = runner.invoke(workflow_cli, ['show', 'evaluatemetadata'])

        assert result.exit_code == 0
        assert 'snapshotmigration.migration-0 / metadataEvaluate / 2026-05-03T13:00:00Z' in result.output
        assert 'snapshotmigration.migration-1 / metadataEvaluate / 2026-05-03T14:00:00Z' in result.output
        assert 'evaluate 0' in result.output
        assert 'evaluate 1' in result.output

    @patch('console_link.workflow.commands.show.load_k8s_config')
    @patch('console_link.workflow.commands.show.client')
    @patch('console_link.workflow.commands.show.read_artifact_text')
    def test_workflow_show_task_can_filter_by_resource(
        self, mock_read_artifact, mock_client, _mock_k8s
    ):
        runner = CliRunner()
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom
        mock_custom.list_namespaced_custom_object.return_value = {
            'items': [
                {
                    'metadata': {'name': 'migration-0'},
                    'status': {
                        'outputs': {
                            'metadataMigrate': {
                                's3Key': 'migration-outputs/snapshotmigration/migration-0/uid-0/metadataMigrate/wf.log',
                            },
                        },
                    },
                },
                {
                    'metadata': {'name': 'migration-1'},
                    'status': {
                        'outputs': {
                            'metadataMigrate': {
                                's3Key': 'migration-outputs/snapshotmigration/migration-1/uid-1/metadataMigrate/wf.log',
                            },
                        },
                    },
                },
            ],
        }
        mock_read_artifact.return_value = "migrate 1\n"

        result = runner.invoke(workflow_cli, ['show', 'migratemetadata', 'migration-1'])

        assert result.exit_code == 0
        assert 'snapshotmigration.migration-1' in result.output
        assert 'snapshotmigration.migration-0' not in result.output
        assert 'migrate 1' in result.output
        mock_read_artifact.assert_called_once_with(
            'migration-outputs/snapshotmigration/migration-1/uid-1/metadataMigrate/wf.log'
        )

    @patch('console_link.workflow.commands.show.load_k8s_config')
    @patch('console_link.workflow.commands.show.client')
    def test_workflow_show_resource_name_completion_includes_tasks_and_resources_with_outputs(
        self, mock_client, _mock_k8s
    ):
        from console_link.workflow.commands.show import _get_resource_or_task_completions

        ctx = Mock()
        ctx.params = {'namespace': 'ma'}
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom

        def list_resources(**_kwargs):
            return {
                'items': [
                    {
                        'metadata': {'name': 'migration-0'},
                        'status': {
                            'outputs': {
                                'metadataEvaluate': {
                                    's3Key': (
                                        'migration-outputs/snapshotmigration/migration-0/uid/'
                                        'metadataEvaluate/wf.log'
                                    ),
                                },
                            },
                        },
                    },
                ],
            }

        mock_custom.list_namespaced_custom_object.side_effect = list_resources

        completions = _get_resource_or_task_completions(ctx, None, '')

        assert completions == ['evaluatemetadata', 'snapshotmigration.migration-0']

    @patch('console_link.workflow.commands.show.load_k8s_config')
    @patch('console_link.workflow.commands.show.client')
    def test_workflow_show_resource_completion_matches_task_list(
        self, mock_client, _mock_k8s
    ):
        from console_link.workflow.commands.show import _get_resource_filter_completions

        ctx = Mock()
        ctx.params = {'namespace': 'ma', 'resource_name': 'migratemetadata'}
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom
        mock_custom.list_namespaced_custom_object.return_value = {
            'items': [
                {
                    'metadata': {'name': 'migration-0'},
                    'status': {
                        'outputs': {
                            'metadataMigrate': {
                                's3Key': 'migration-outputs/snapshotmigration/migration-0/uid/metadataMigrate/wf.log',
                            },
                        },
                    },
                },
                {
                    'metadata': {'name': 'migration-1'},
                    'status': {'outputs': {}},
                },
            ],
        }

        completions = _get_resource_filter_completions(ctx, None, '')

        assert completions == ['snapshotmigration.migration-0']

    @patch('console_link.workflow.commands.show.load_k8s_config')
    @patch('console_link.workflow.commands.show.client')
    def test_workflow_show_task_completion_matches_resource_outputs(
        self, mock_client, _mock_k8s
    ):
        from console_link.workflow.commands.show import _get_resource_filter_completions

        ctx = Mock()
        ctx.params = {'namespace': 'ma', 'resource_name': 'snapshotmigration.migration-0'}
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom
        mock_custom.get_namespaced_custom_object.return_value = {
            'status': {
                'outputs': {
                    'metadataEvaluate': {
                        's3Key': 'migration-outputs/snapshotmigration/migration-0/uid/metadataEvaluate/wf.log',
                    },
                    'metadataMigrate': {
                        's3Key': 'migration-outputs/snapshotmigration/migration-0/uid/metadataMigrate/wf.log',
                    },
                },
            },
        }

        completions = _get_resource_filter_completions(ctx, None, 'migrate')

        assert completions == ['migratemetadata']

    @patch('console_link.workflow.commands.show.load_k8s_config')
    @patch('console_link.workflow.commands.show.client')
    @patch('console_link.workflow.commands.show.read_artifact_text')
    def test_workflow_show_clean_suppresses_task_headers(
        self, mock_read_artifact, mock_client, _mock_k8s
    ):
        runner = CliRunner()
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom
        mock_custom.list_namespaced_custom_object.return_value = {
            'items': [
                {
                    'metadata': {'name': 'migration-0'},
                    'status': {
                        'outputs': {
                            'metadataEvaluate': {
                                's3Key': 'migration-outputs/snapshotmigration/migration-0/uid/metadataEvaluate/wf.log',
                                'workflowCreationTimestamp': '2026-05-03T13:00:00Z',
                            },
                        },
                    },
                },
            ],
        }
        mock_read_artifact.return_value = "evaluate clean\n"

        result = runner.invoke(workflow_cli, ['show', 'evaluatemetadata', '--clean'])

        assert result.exit_code == 0
        assert result.output == "evaluate clean\n"

    def test_workflow_show_no_args_prints_help(self):
        runner = CliRunner()

        result = runner.invoke(workflow_cli, ['show'])

        assert result.exit_code == 0
        assert 'Usage:' in result.output
        assert 'RESOURCE_NAME' in result.output
        assert 'TASK' in result.output
        assert '--list' in result.output
        assert '--all' in result.output
        assert 'TARGET' not in result.output
        assert 'SELECTOR' not in result.output

    @patch('console_link.workflow.commands.show.load_k8s_config')
    @patch('console_link.workflow.commands.show.client')
    @patch('console_link.workflow.commands.show.read_artifact_text')
    def test_workflow_show_all_prints_latest_outputs_for_all_resources(
        self, mock_read_artifact, mock_client, _mock_k8s
    ):
        runner = CliRunner()
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom
        mock_custom.list_namespaced_custom_object.return_value = {
            'items': [
                {
                    'metadata': {'name': 'migration-0'},
                    'status': {
                        'outputs': {
                            'metadataEvaluate': {
                                's3Key': (
                                    'migration-outputs/snapshotmigration/migration-0/uid-0/'
                                    'metadataEvaluate/wf.log'
                                ),
                                'workflowCreationTimestamp': '2026-05-03T13:00:00Z',
                            },
                            'metadataMigrate': {
                                's3Key': (
                                    'migration-outputs/snapshotmigration/migration-0/uid-0/'
                                    'metadataMigrate/wf.log'
                                ),
                                'workflowCreationTimestamp': '2026-05-03T14:00:00Z',
                            },
                        },
                    },
                },
            ],
        }
        mock_read_artifact.side_effect = ["evaluate all\n", "migrate all\n"]

        result = runner.invoke(workflow_cli, ['show', '--all'])

        assert result.exit_code == 0
        assert 'snapshotmigration.migration-0 / metadataEvaluate / 2026-05-03T13:00:00Z' in result.output
        assert 'snapshotmigration.migration-0 / metadataMigrate / 2026-05-03T14:00:00Z' in result.output
        assert 'evaluate all' in result.output
        assert 'migrate all' in result.output

    @patch('console_link.workflow.commands.show.load_k8s_config')
    @patch('console_link.workflow.commands.show.client')
    @patch('console_link.workflow.commands.show.read_artifact_text')
    def test_workflow_show_prints_stdout_for_resource(
        self, mock_read_artifact, mock_client, _mock_k8s
    ):
        runner = CliRunner()
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom
        mock_custom.get_namespaced_custom_object.return_value = {
            'status': {
                'outputs': {
                    'metadataEvaluate': {
                        'artifactName': 'metadataOutput',
                        's3Key': 'migration-outputs/snapshotmigration/mig/uid-1/metadataEvaluate/wf-uid.log',
                        'workflowName': 'migration-workflow',
                    }
                }
            },
        }
        mock_read_artifact.return_value = "archived stdout\n"

        result = runner.invoke(
            workflow_cli,
            ['show', 'snapshotmigration.mig', 'metadataEvaluate']
        )

        assert result.exit_code == 0
        assert "archived stdout" in result.output
        mock_read_artifact.assert_called_once_with(
            'migration-outputs/snapshotmigration/mig/uid-1/metadataEvaluate/wf-uid.log'
        )

    @patch('console_link.workflow.commands.show.load_k8s_config')
    @patch('console_link.workflow.commands.show.client')
    @patch('console_link.workflow.commands.show.read_artifact_text')
    def test_workflow_show_filters_to_named_output(
        self, mock_read_artifact, mock_client, _mock_k8s
    ):
        runner = CliRunner()
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom
        mock_custom.get_namespaced_custom_object.return_value = {
            'status': {
                'outputs': {
                    'metadataEvaluate': {
                        's3Key': 'migration-outputs/snapshotmigration/mig/uid-1/metadataEvaluate/wf-uid.log',
                    },
                    'metadataMigrate': {
                        's3Key': 'migration-outputs/snapshotmigration/mig/uid-1/metadataMigrate/wf-uid.log',
                    },
                }
            },
        }
        mock_read_artifact.return_value = "migrate output\n"

        result = runner.invoke(
            workflow_cli,
            ['show', 'snapshotmigration.mig', 'metadataMigrate']
        )

        assert result.exit_code == 0
        assert "migrate output" in result.output
        mock_read_artifact.assert_called_once_with(
            'migration-outputs/snapshotmigration/mig/uid-1/metadataMigrate/wf-uid.log'
        )

    @patch('console_link.workflow.commands.show.load_k8s_config')
    @patch('console_link.workflow.commands.show.client')
    @patch('console_link.workflow.commands.show.read_artifact_text')
    def test_workflow_show_accepts_task_name_for_resource(
        self, mock_read_artifact, mock_client, _mock_k8s
    ):
        runner = CliRunner()
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom
        mock_custom.get_namespaced_custom_object.return_value = {
            'status': {
                'outputs': {
                    'metadataMigrate': {
                        's3Key': 'migration-outputs/snapshotmigration/mig/uid-1/metadataMigrate/wf-uid.log',
                    },
                }
            },
        }
        mock_read_artifact.return_value = "migrate output\n"

        result = runner.invoke(
            workflow_cli,
            ['show', 'snapshotmigration.mig', 'migratemetadata']
        )

        assert result.exit_code == 0
        assert "migrate output" in result.output
        mock_read_artifact.assert_called_once_with(
            'migration-outputs/snapshotmigration/mig/uid-1/metadataMigrate/wf-uid.log'
        )

    @patch('console_link.workflow.commands.show.load_k8s_config')
    @patch('console_link.workflow.commands.show.client')
    @patch('console_link.workflow.commands.show.read_artifact_text')
    def test_workflow_show_accepts_metadata_approval_gate_names(
        self, mock_read_artifact, mock_client, _mock_k8s
    ):
        runner = CliRunner()
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom
        mock_custom.get_namespaced_custom_object.return_value = {
            'status': {
                'outputs': {
                    'metadataEvaluate': {
                        's3Key': 'migration-outputs/snapshotmigration/mig/uid-1/metadataEvaluate/wf-uid.log',
                    },
                }
            },
        }
        mock_read_artifact.return_value = "evaluate output\n"

        result = runner.invoke(
            workflow_cli,
            ['show', 'evaluatemetadata.mig']
        )

        assert result.exit_code == 0
        mock_custom.get_namespaced_custom_object.assert_called_once_with(
            group='migrations.opensearch.org',
            version='v1alpha1',
            namespace='ma',
            plural='snapshotmigrations',
            name='mig',
        )
        assert "evaluate output" in result.output

    @patch('console_link.workflow.commands.show.load_k8s_config')
    @patch('console_link.workflow.commands.show.client')
    def test_workflow_show_list_shows_tasks_with_resource_names(self, mock_client, _mock_k8s):
        runner = CliRunner()
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom

        def list_resources(**kwargs):
            return {
                'items': [
                    {
                        'metadata': {'name': 'migration-0'},
                        'status': {
                            'outputs': {
                                'metadataEvaluate': {
                                    's3Key': (
                                        'migration-outputs/snapshotmigration/migration-0/uid/'
                                        'metadataEvaluate/wf.log'
                                    ),
                                },
                                'metadataMigrate': {
                                    's3Key': (
                                        'migration-outputs/snapshotmigration/migration-0/uid/'
                                        'metadataMigrate/wf.log'
                                    ),
                                },
                            },
                        },
                    },
                    {
                        'metadata': {'name': 'migration-no-output'},
                        'status': {'outputs': {}},
                    },
                ],
            }

        mock_custom.list_namespaced_custom_object.side_effect = list_resources

        result = runner.invoke(workflow_cli, ['show', '--list'])

        assert result.exit_code == 0
        assert 'evaluatemetadata:' in result.output
        assert 'migratemetadata:' in result.output
        assert 'snapshotmigration.migration-0' in result.output
        assert 'migration-no-output' not in result.output

    @patch('console_link.workflow.commands.show.load_k8s_config')
    @patch('console_link.workflow.commands.show.client')
    def test_workflow_show_task_list_shows_only_that_task_resources(self, mock_client, _mock_k8s):
        runner = CliRunner()
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom
        mock_custom.list_namespaced_custom_object.return_value = {
            'items': [
                {
                    'metadata': {'name': 'migration-0'},
                    'status': {
                        'outputs': {
                            'metadataEvaluate': {
                                's3Key': 'migration-outputs/snapshotmigration/migration-0/uid/metadataEvaluate/wf.log',
                            },
                            'metadataMigrate': {
                                's3Key': 'migration-outputs/snapshotmigration/migration-0/uid/metadataMigrate/wf.log',
                            },
                        },
                    },
                },
                {
                    'metadata': {'name': 'migration-1'},
                    'status': {
                        'outputs': {
                            'metadataEvaluate': {
                                's3Key': 'migration-outputs/snapshotmigration/migration-1/uid/metadataEvaluate/wf.log',
                            },
                        },
                    },
                },
            ],
        }

        result = runner.invoke(workflow_cli, ['show', 'migratemetadata', '--list'])

        assert result.exit_code == 0
        assert 'migratemetadata:' not in result.output
        assert 'snapshotmigration.migration-0' in result.output
        assert 'snapshotmigration.migration-1' not in result.output

    @patch('console_link.workflow.commands.show.load_k8s_config')
    @patch('console_link.workflow.commands.show.client')
    @patch('console_link.workflow.commands.show.artifact_uri', side_effect=lambda key: f"s3://bucket/{key}")
    @patch('console_link.workflow.commands.show.list_artifacts')
    def test_workflow_show_history_lists_current_resource_uid_outputs(
        self, mock_list_artifacts, _mock_uri, mock_client, _mock_k8s
    ):
        runner = CliRunner()
        mock_custom = Mock()
        mock_client.CustomObjectsApi.return_value = mock_custom
        mock_custom.get_namespaced_custom_object.return_value = {
            'metadata': {'uid': 'uid-1', 'creationTimestamp': '2020-01-01T00:00:00Z'},
            'status': {'outputs': {}},
        }
        mock_list_artifacts.return_value = [
            {
                'key': 'migration-outputs/snapshotmigration/mig/2020-01-01T00:00:00Z_uid-1/metadataMigrate/wf-1.log',
                'last_modified': 1710000000.0,
                'size': 12,
            },
            {
                'key': (
                    'migration-outputs/snapshotmigration/mig/'
                    '2020-01-01T00:00:00Z_uid-1/metadataMigrate/wf-1.log.metadata'
                ),
                'last_modified': 1710000001.0,
                'size': 2,
            },
        ]

        result = runner.invoke(
            workflow_cli,
            ['show', 'snapshotmigration.mig', 'metadataMigrate', '--history']
        )

        assert result.exit_code == 0
        mock_list_artifacts.assert_called_once_with(
            'migration-outputs/snapshotmigration/mig/2020-01-01T00:00:00Z_uid-1/metadataMigrate/'
        )
        assert 'metadataMigrate' in result.output
        expected_uri = ('s3://bucket/migration-outputs/snapshotmigration/mig/'
                        '2020-01-01T00:00:00Z_uid-1/metadataMigrate/wf-1.log')
        assert expected_uri in result.output
        assert '.metadata' not in result.output

    def test_history_prefix_includes_creation_timestamp(self):
        from console_link.workflow.commands.show import _history_prefix

        resource = {
            'metadata': {
                'uid': 'accd2c5a-0e7c-4890-a083-96b3b201e1c9',
                'creationTimestamp': '2026-05-11T21:23:08Z',
            },
        }

        prefix = _history_prefix('snapshotmigration.my-migration-0', resource, 'metadataEvaluate')

        assert prefix == (
            'migration-outputs/snapshotmigration/my-migration-0/'
            '2026-05-11T21:23:08Z_accd2c5a-0e7c-4890-a083-96b3b201e1c9/metadataEvaluate/'
        )
        # Verify the prefix matches the format used by reset.py's _artifact_output_prefix
        from console_link.workflow.commands.reset import _artifact_output_prefix
        reset_prefix = _artifact_output_prefix(
            'snapshotmigrations', 'my-migration-0',
            uid='accd2c5a-0e7c-4890-a083-96b3b201e1c9',
            created_at='2026-05-11T21:23:08Z',
        )
        assert prefix.startswith(reset_prefix)

    @patch('console_link.workflow.commands.submit.verify_configured_secrets_exist')
    @patch('console_link.workflow.commands.submit.get_credentials_secret_store_for_namespace')
    @patch('console_link.workflow.commands.submit.delete_workflow')
    @patch('console_link.workflow.commands.submit.stop_workflow')
    @patch('console_link.workflow.commands.submit.workflow_exists')
    @patch('console_link.workflow.commands.submit.load_k8s_config')
    @patch('console_link.workflow.services.script_runner._run_process')
    @patch('console_link.workflow.commands.submit.WorkflowConfigStore')
    def test_submit_command_with_config_injection(
        self,
        mock_store_class,
        mock_subprocess,
        _mock_k8s,
        mock_exists,
        mock_stop,
        mock_delete,
        _mock_get_secret_store,
        _mock_verify_secrets,
    ):
        """Test submit command with parameter injection from config."""
        # Mock subprocess to avoid actual Kubernetes submission
        mock_subprocess.side_effect = _successful_submission_process(
            "test-workflow-def"
        )
        mock_exists.return_value = False

        runner = CliRunner()

        # Mock the store with config
        mock_store = Mock()
        mock_store_class.return_value = mock_store
        mock_config = WorkflowConfig({
            'parameters': {
                'message': 'test message',
                'requiresApproval': False,
                'approver': ''
            }
        })
        mock_store.load_config.return_value = mock_config

        result = runner.invoke(workflow_cli, ['submit'])

        assert result.exit_code == 0
        assert 'submitted successfully' in result.output
        # Check for workflow name pattern from test scripts
        assert 'test-workflow-' in result.output
        assert len(_submission_commands(mock_subprocess)) == 3
        mock_stop.assert_not_called()
        mock_delete.assert_not_called()


class TestConfigureCommands:
    """Test suite for configure CLI commands."""

    @patch('console_link.workflow.commands.configure.get_workflow_config_store')
    def test_configure_sample_load(self, mock_get_workflow_config):
        """Test configure sample --load command."""
        runner = CliRunner()

        # Mock the store
        mock_store = Mock()
        mock_get_workflow_config.return_value = mock_store
        mock_store.save_config.return_value = "Configuration saved"

        result = runner.invoke(workflow_cli, ['configure', 'sample', '--load'])

        assert result.exit_code == 0
        assert 'Sample configuration loaded successfully' in result.output
        # Verify save_config was called
        assert mock_store.save_config.called

    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store',
           return_value=Mock(list_secrets=Mock(return_value=[])))
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_list_shows_managed_credentials(
        self, mock_get_secret_store, _mock_get_azure_store,
    ):
        runner = CliRunner()
        mock_secret_store = Mock()
        mock_get_secret_store.return_value = mock_secret_store
        mock_secret_store.list_secrets.return_value = ['source-secret', 'target-secret']

        result = runner.invoke(workflow_cli, ['configure', 'credentials', 'list'])

        assert result.exit_code == 0
        assert 'source-secret' in result.output
        assert 'target-secret' in result.output

    @patch('console_link.workflow.commands.configure.validate_and_find_secrets')
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    @patch('console_link.workflow.commands.configure.get_workflow_config_store')
    def test_configure_credentials_create_show_missing(
        self,
        mock_get_config_store,
        mock_get_secret_store,
        mock_validate,
    ):
        runner = CliRunner()
        mock_config_store = Mock()
        mock_get_config_store.return_value = mock_config_store
        mock_config_store.load_config.return_value = WorkflowConfig(raw_yaml='sourceClusters: {}')
        mock_validate.return_value = {
            'valid': True,
            'validSecrets': ['source-secret', 'target-secret'],
        }
        mock_secret_store = Mock()
        mock_get_secret_store.return_value = mock_secret_store
        mock_secret_store.secret_resource_exists.side_effect = lambda name: name == 'target-secret'

        result = runner.invoke(workflow_cli, ['configure', 'credentials', 'create', '--show-missing'])

        assert result.exit_code == 0
        assert 'source-secret' in result.output
        assert 'target-secret' not in result.output

    @patch('console_link.workflow.commands.configure.validate_and_find_secrets')
    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store')
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    @patch('console_link.workflow.commands.configure.get_workflow_config_store')
    def test_configure_credentials_create_show_missing_lists_azure_secrets(
        self,
        mock_get_config_store,
        mock_get_secret_store,
        mock_get_azure_store,
        mock_validate,
    ):
        runner = CliRunner()
        mock_config_store = Mock()
        mock_get_config_store.return_value = mock_config_store
        mock_config_store.load_config.return_value = WorkflowConfig(raw_yaml='sourceClusters: {}')
        mock_validate.return_value = {
            'valid': True,
            'validSecrets': [],
            'azureSecrets': ['azure-missing', 'azure-ready', 'azure-no-key'],
        }
        mock_get_secret_store.return_value.secrets_exist.return_value = {}
        keys = {'azure-ready': ['accountKey'], 'azure-no-key': ['username']}
        mock_get_azure_store.return_value.get_secret_keys.side_effect = lambda name: keys.get(name)

        result = runner.invoke(workflow_cli, ['configure', 'credentials', 'create', '--show-missing'])

        assert result.exit_code == 0
        assert mock_validate.call_count == 1
        assert 'Missing Azure storage credentials:' in result.output
        assert 'azure-missing' in result.output
        assert 'azure-no-key' in result.output
        assert 'azure-ready' not in result.output

    @patch('console_link.workflow.commands.configure.validate_and_find_secrets')
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    @patch('console_link.workflow.commands.configure.get_workflow_config_store')
    def test_configure_credentials_create_list_alias(self, mock_get_config_store, mock_get_secret_store, mock_validate):
        runner = CliRunner()
        mock_config_store = Mock()
        mock_get_config_store.return_value = mock_config_store
        mock_config_store.load_config.return_value = WorkflowConfig(raw_yaml='sourceClusters: {}')
        mock_validate.return_value = {
            'valid': True,
            'validSecrets': ['source-secret'],
        }
        mock_secret_store = Mock()
        mock_get_secret_store.return_value = mock_secret_store
        mock_secret_store.secret_resource_exists.return_value = False

        result = runner.invoke(workflow_cli, ['configure', 'credentials', 'create', '--list'])

        assert result.exit_code == 0
        assert 'source-secret' in result.output

    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store',
           return_value=Mock(list_secrets=Mock(return_value=[])))
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_update_list_shows_managed_credentials(
        self, mock_get_secret_store, _mock_get_azure_store,
    ):
        runner = CliRunner()
        mock_secret_store = Mock()
        mock_get_secret_store.return_value = mock_secret_store
        mock_secret_store.list_secrets.return_value = ['source-secret']

        result = runner.invoke(workflow_cli, ['configure', 'credentials', 'update', '--list'])

        assert result.exit_code == 0
        assert 'source-secret' in result.output

    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store',
           return_value=Mock(list_secrets=Mock(return_value=[])))
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_delete_list_shows_managed_credentials(
        self, mock_get_secret_store, _mock_get_azure_store,
    ):
        runner = CliRunner()
        mock_secret_store = Mock()
        mock_get_secret_store.return_value = mock_secret_store
        mock_secret_store.list_secrets.return_value = ['target-secret']

        result = runner.invoke(workflow_cli, ['configure', 'credentials', 'delete', '--list'])

        assert result.exit_code == 0
        assert 'target-secret' in result.output

    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_delete_prompts_for_confirmation(self, mock_get_secret_store):
        runner = CliRunner()
        mock_secret_store = Mock()
        mock_get_secret_store.return_value = mock_secret_store
        mock_secret_store.secret_exists.return_value = True

        result = runner.invoke(
            workflow_cli,
            ['configure', 'credentials', 'delete', 'target-secret'],
            input='n\n',
        )

        assert result.exit_code == 0
        assert "Delete managed HTTP Basic credentials 'target-secret'?" in result.output
        assert 'Cancelled' in result.output
        mock_secret_store.delete_secret.assert_not_called()

    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_delete_yes_skips_confirmation(self, mock_get_secret_store):
        runner = CliRunner()
        mock_secret_store = Mock()
        mock_get_secret_store.return_value = mock_secret_store
        mock_secret_store.secret_exists.return_value = True
        mock_secret_store.delete_secret.return_value = 'Secret deleted: target-secret'

        result = runner.invoke(workflow_cli, ['configure', 'credentials', 'delete', '--yes', 'target-secret'])

        assert result.exit_code == 0
        assert 'Delete managed HTTP Basic credentials' not in result.output
        assert 'Credentials deleted: target-secret' in result.output
        mock_secret_store.delete_secret.assert_called_once_with('target-secret')

    def test_configure_credentials_delete_help_documents_interactive_confirmation(self):
        runner = CliRunner()

        result = runner.invoke(workflow_cli, ['configure', 'credentials', 'delete', '--help'])

        assert result.exit_code == 0
        assert 'Interactively prompts for confirmation' in result.output
        assert 'by default' in result.output
        assert '-y, --yes' in result.output
        assert '--confirm' not in result.output
        assert 'Do not prompt for confirmation' in result.output

    @patch('console_link.workflow.commands.configure.validate_and_find_secrets')
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_create_prompts_for_credentials(
        self,
        mock_get_secret_store,
        mock_validate,
    ):
        runner = CliRunner()
        mock_secret_store = Mock()
        mock_get_secret_store.return_value = mock_secret_store
        mock_secret_store.namespace = 'ma'
        mock_secret_store.default_labels = {'use-case': 'http-basic-credentials'}
        mock_secret_store.v1.read_namespaced_secret.side_effect = ApiException(status=404)
        mock_secret_store.save_secret.return_value = 'Credentials created: source-secret'

        result = runner.invoke(
            workflow_cli,
            ['configure', 'credentials', 'create', 'source-secret'],
            input='admin\nsecret-pass\nsecret-pass\n',
        )

        assert result.exit_code == 0
        mock_secret_store.save_secret.assert_called_once_with(
            'source-secret',
            {'username': 'admin', 'password': 'secret-pass'},
        )
        mock_validate.assert_not_called()
        assert 'Credentials created: source-secret' in result.output

    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_create_stdin_parses_credentials_quietly(self, mock_get_secret_store):
        runner = CliRunner()
        mock_secret_store = Mock()
        mock_get_secret_store.return_value = mock_secret_store
        mock_secret_store.namespace = 'ma'
        mock_secret_store.default_labels = {'use-case': 'http-basic-credentials'}
        mock_secret_store.v1.read_namespaced_secret.side_effect = ApiException(status=404)
        mock_secret_store.save_secret.return_value = 'Credentials created: source-secret'

        result = runner.invoke(
            workflow_cli,
            ['configure', 'credentials', 'create', '--stdin', 'source-secret'],
            input='admin:secret:with:colons\n\n',
        )

        assert result.exit_code == 0
        assert result.output == ''
        mock_secret_store.save_secret.assert_called_once_with(
            'source-secret',
            {'username': 'admin', 'password': 'secret:with:colons'},
        )

    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_update_stdin_parses_credentials_quietly(self, mock_get_secret_store):
        runner = CliRunner()
        mock_secret_store = Mock()
        mock_get_secret_store.return_value = mock_secret_store
        mock_secret_store.secret_exists.return_value = True
        mock_secret_store.save_secret.return_value = 'Credentials updated: source-secret'

        result = runner.invoke(
            workflow_cli,
            ['configure', 'credentials', 'update', '--stdin', 'source-secret'],
            input='admin:secret-pass\r\n',
        )

        assert result.exit_code == 0
        assert result.output == ''
        mock_secret_store.save_secret.assert_called_once_with(
            'source-secret',
            {'username': 'admin', 'password': 'secret-pass'},
        )

    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_create_silent_requires_stdin(self, mock_get_secret_store):
        runner = CliRunner()
        mock_secret_store = Mock()
        mock_get_secret_store.return_value = mock_secret_store
        mock_secret_store.namespace = 'ma'
        mock_secret_store.default_labels = {'use-case': 'http-basic-credentials'}
        mock_secret_store.v1.read_namespaced_secret.side_effect = ApiException(status=404)

        result = runner.invoke(
            workflow_cli,
            ['configure', 'credentials', 'create', '--silent', 'source-secret'],
        )

        assert result.exit_code != 0
        assert '--silent can only be used with --stdin' in result.output
        mock_secret_store.save_secret.assert_not_called()

    def test_configure_credentials_stdin_silent_disables_terminal_echo(self):
        from console_link.workflow.commands import configure as configure_module

        stdin_stream = Mock()
        stdin_stream.isatty.return_value = True
        stdin_stream.fileno.return_value = 11
        stdin_stream.read.return_value = 'admin:secret-pass\n'
        original_attrs = [0, 0, 0, configure_module.termios.ECHO]

        with patch.object(configure_module.click, 'get_text_stream', return_value=stdin_stream), \
                patch.object(configure_module.termios, 'tcgetattr', return_value=original_attrs), \
                patch.object(configure_module.termios, 'tcsetattr') as mock_setattr:
            credentials = configure_module._parse_basic_auth_credentials_from_stdin(silent=True)

        assert credentials == {'username': 'admin', 'password': 'secret-pass'}
        assert mock_setattr.call_count == 2
        silent_attrs = mock_setattr.call_args_list[0].args[2]
        restored_attrs = mock_setattr.call_args_list[1].args[2]
        assert silent_attrs[3] & configure_module.termios.ECHO == 0
        assert restored_attrs == original_attrs

    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_create_stdin_rejects_malformed_credentials(self, mock_get_secret_store):
        runner = CliRunner()
        mock_secret_store = Mock()
        mock_get_secret_store.return_value = mock_secret_store
        mock_secret_store.namespace = 'ma'
        mock_secret_store.default_labels = {'use-case': 'http-basic-credentials'}
        mock_secret_store.v1.read_namespaced_secret.side_effect = ApiException(status=404)

        result = runner.invoke(
            workflow_cli,
            ['configure', 'credentials', 'create', '--stdin', 'source-secret'],
            input='not-well-formed\n',
        )

        assert result.exit_code != 0
        assert 'not well-formed' in result.output
        assert 'USERNAME:PASSWORD' in result.output
        mock_secret_store.save_secret.assert_not_called()

    @staticmethod
    def _managed_azure_store(keys):
        store = Mock()
        store.secret_exists.return_value = True
        store.get_secret_keys.return_value = keys
        store.save_secret.return_value = 'Secret updated: azure-creds'
        store.delete_secret.return_value = 'Secret deleted: azure-creds'
        return store

    @staticmethod
    def _basic_store_without(name):
        store = Mock()
        store.secret_exists.side_effect = lambda n: n != name
        return store

    @pytest.mark.parametrize('command', [['list'], ['update', '--list'], ['delete', '--list']])
    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store')
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_list_includes_azure_credentials(
        self, mock_get_secret_store, mock_get_azure_store, command,
    ):
        runner = CliRunner()
        mock_get_secret_store.return_value = Mock(list_secrets=Mock(return_value=['source-secret']))
        mock_get_azure_store.return_value = Mock(list_secrets=Mock(return_value=['azure-creds']))

        result = runner.invoke(workflow_cli, ['configure', 'credentials', *command])

        assert result.exit_code == 0
        assert result.output == 'source-secret\nAzure storage credentials:\nazure-creds\n'

    @pytest.mark.parametrize('key', ['accountKey', 'sasToken'])
    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store')
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_update_azure_stdin_replaces_the_existing_key(
        self, mock_get_secret_store, mock_get_azure_store, key,
    ):
        runner = CliRunner()
        mock_get_secret_store.return_value = self._basic_store_without('azure-creds')
        azure_store = self._managed_azure_store([key])
        mock_get_azure_store.return_value = azure_store

        result = runner.invoke(
            workflow_cli,
            ['configure', 'credentials', 'update', '--stdin', 'azure-creds'],
            input='new-value\n',
        )

        assert result.exit_code == 0
        assert result.output == ''
        azure_store.save_secret.assert_called_once_with('azure-creds', {key: 'new-value'})

    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store')
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_update_azure_prompts_for_sas_token(
        self, mock_get_secret_store, mock_get_azure_store,
    ):
        runner = CliRunner()
        mock_get_secret_store.return_value = self._basic_store_without('azure-creds')
        azure_store = self._managed_azure_store(['sasToken'])
        mock_get_azure_store.return_value = azure_store

        result = runner.invoke(
            workflow_cli,
            ['configure', 'credentials', 'update', 'azure-creds'],
            input='?sv=new&sig=xyz\n?sv=new&sig=xyz\n',
        )

        assert result.exit_code == 0
        assert 'SAS token:' in result.output
        assert 'sv=new' not in result.output
        assert 'Credentials updated: azure-creds' in result.output
        azure_store.save_secret.assert_called_once_with('azure-creds', {'sasToken': 'sv=new&sig=xyz'})

    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store')
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_update_azure_rejects_secret_with_both_keys(
        self, mock_get_secret_store, mock_get_azure_store,
    ):
        runner = CliRunner()
        mock_get_secret_store.return_value = self._basic_store_without('azure-creds')
        azure_store = self._managed_azure_store(['accountKey', 'sasToken'])
        mock_get_azure_store.return_value = azure_store

        result = runner.invoke(
            workflow_cli,
            ['configure', 'credentials', 'update', '--stdin', 'azure-creds'],
            input='new-value\n',
        )

        assert result.exit_code != 0
        assert 'must hold exactly one of accountKey or sasToken' in result.output
        azure_store.save_secret.assert_not_called()

    @pytest.mark.parametrize('command', [['update', '--stdin'], ['delete', '--yes']])
    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store')
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_update_and_delete_reject_unknown_names(
        self, mock_get_secret_store, mock_get_azure_store, command,
    ):
        runner = CliRunner()
        mock_get_secret_store.return_value = Mock(secret_exists=Mock(return_value=False))
        azure_store = Mock(secret_exists=Mock(return_value=False))
        mock_get_azure_store.return_value = azure_store

        result = runner.invoke(workflow_cli, ['configure', 'credentials', *command, 'missing-creds'],
                               input='new-value\n')

        assert result.exit_code != 0
        assert 'No managed credentials found: missing-creds' in result.output
        azure_store.save_secret.assert_not_called()
        azure_store.delete_secret.assert_not_called()

    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store')
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_delete_azure_names_the_kind_in_the_prompt(
        self, mock_get_secret_store, mock_get_azure_store,
    ):
        runner = CliRunner()
        basic_store = self._basic_store_without('azure-creds')
        mock_get_secret_store.return_value = basic_store
        azure_store = self._managed_azure_store(['sasToken'])
        mock_get_azure_store.return_value = azure_store

        result = runner.invoke(workflow_cli, ['configure', 'credentials', 'delete', 'azure-creds'], input='y\n')

        assert result.exit_code == 0
        assert "Delete managed Azure storage credentials 'azure-creds'?" in result.output
        assert 'Credentials deleted: azure-creds' in result.output
        azure_store.delete_secret.assert_called_once_with('azure-creds')
        basic_store.delete_secret.assert_not_called()

    @staticmethod
    def _azure_secret_store(existing=None):
        store = Mock()
        store.namespace = 'ma'
        store.default_labels = {'use-case': 'azure-storage-credentials'}
        if existing is None:
            store.v1.read_namespaced_secret.side_effect = ApiException(status=404)
        else:
            store.v1.read_namespaced_secret.return_value = existing
        store.save_secret.return_value = 'Secret created: azure-creds'
        return store

    @pytest.mark.parametrize('selector, key, prompt, stored', [
        ('--account-key', 'accountKey', 'Account key', '?sv=abc&sig=xyz'),
        ('--sas-token', 'sasToken', 'SAS token', 'sv=abc&sig=xyz'),
    ])
    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store')
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_create_azure_prompts_for_value(
        self, mock_get_secret_store, mock_get_azure_store, selector, key, prompt, stored,
    ):
        runner = CliRunner()
        azure_store = self._azure_secret_store()
        mock_get_azure_store.return_value = azure_store

        result = runner.invoke(
            workflow_cli,
            ['configure', 'credentials', 'create', '--azure', selector, 'azure-creds'],
            input='?sv=abc&sig=xyz\n?sv=abc&sig=xyz\n',
        )

        assert result.exit_code == 0
        assert f'{prompt}:' in result.output
        assert 'Repeat for confirmation' in result.output
        assert '?sv=abc&sig=xyz' not in result.output
        assert 'Credentials created: azure-creds' in result.output
        azure_store.save_secret.assert_called_once_with('azure-creds', {key: stored})
        mock_get_secret_store.assert_not_called()

    @pytest.mark.parametrize('selector, key', [
        ('--account-key', 'accountKey'),
        ('--sas-token', 'sasToken'),
    ])
    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store')
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_create_azure_stdin_stores_one_key_quietly(
        self, mock_get_secret_store, mock_get_azure_store, selector, key,
    ):
        runner = CliRunner()
        azure_store = self._azure_secret_store()
        mock_get_azure_store.return_value = azure_store

        result = runner.invoke(
            workflow_cli,
            ['configure', 'credentials', 'create', '--azure', selector, '--stdin', 'azure-creds'],
            input='c2VjcmV0LWtleQ==\r\n',
        )

        assert result.exit_code == 0
        assert result.output == ''
        azure_store.save_secret.assert_called_once_with('azure-creds', {key: 'c2VjcmV0LWtleQ=='})
        mock_get_secret_store.assert_not_called()

    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store')
    def test_configure_credentials_create_azure_stdin_strips_leading_question_mark_from_sas(
        self, mock_get_azure_store,
    ):
        runner = CliRunner()
        azure_store = self._azure_secret_store()
        mock_get_azure_store.return_value = azure_store

        result = runner.invoke(
            workflow_cli,
            ['configure', 'credentials', 'create', '--azure', '--sas-token', '--stdin', 'azure-creds'],
            input='?sv=abc&sig=xyz\n',
        )

        assert result.exit_code == 0
        azure_store.save_secret.assert_called_once_with('azure-creds', {'sasToken': 'sv=abc&sig=xyz'})

    @pytest.mark.parametrize('stdin_input', ['', '\n', '?\n', 'line-one\nline-two\n', 'line-one\rline-two'])
    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store')
    def test_configure_credentials_create_azure_stdin_rejects_empty_or_multiline(
        self, mock_get_azure_store, stdin_input,
    ):
        runner = CliRunner()
        azure_store = self._azure_secret_store()
        mock_get_azure_store.return_value = azure_store

        result = runner.invoke(
            workflow_cli,
            ['configure', 'credentials', 'create', '--azure', '--sas-token', '--stdin', 'azure-creds'],
            input=stdin_input,
        )

        assert result.exit_code != 0
        assert 'Expected a single non-empty line' in result.output
        assert 'line-one' not in result.output
        assert 'line-two' not in result.output
        azure_store.save_secret.assert_not_called()

    @pytest.mark.parametrize('args, message', [
        (['--azure'], '--azure requires exactly one of --account-key or --sas-token'),
        (['--azure', '--account-key', '--sas-token'], '--azure requires exactly one of --account-key or --sas-token'),
        (['--account-key'], '--account-key and --sas-token can only be used with --azure'),
        (['--sas-token'], '--account-key and --sas-token can only be used with --azure'),
    ])
    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store')
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_create_azure_selector_validation(
        self, mock_get_secret_store, mock_get_azure_store, args, message,
    ):
        runner = CliRunner()

        result = runner.invoke(
            workflow_cli,
            ['configure', 'credentials', 'create', *args, 'azure-creds'],
            input='value\nvalue\n',
        )

        assert result.exit_code != 0
        assert message in result.output
        mock_get_secret_store.assert_not_called()
        mock_get_azure_store.assert_not_called()

    @pytest.mark.parametrize('labels, message', [
        ({'use-case': 'azure-storage-credentials'}, 'Managed Azure storage credentials already exist: azure-creds'),
        (None, 'Kubernetes Secret azure-creds already exists but is not managed by workflow configure.'),
    ])
    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store')
    def test_configure_credentials_create_azure_refuses_existing_secret(
        self, mock_get_azure_store, labels, message,
    ):
        runner = CliRunner()
        existing = Mock()
        existing.metadata.labels = labels
        azure_store = self._azure_secret_store(existing=existing)
        mock_get_azure_store.return_value = azure_store

        result = runner.invoke(
            workflow_cli,
            ['configure', 'credentials', 'create', '--azure', '--account-key', '--stdin', 'azure-creds'],
            input='c2VjcmV0LWtleQ==\n',
        )

        assert result.exit_code != 0
        assert message in result.output
        azure_store.save_secret.assert_not_called()

    def test_configure_credentials_create_help_documents_interactive_and_stdin_format(self):
        runner = CliRunner()

        result = runner.invoke(workflow_cli, ['configure', 'credentials', 'create', '--help'])

        assert result.exit_code == 0
        assert 'Interactively prompts for username and password' in result.output
        assert 'by default' in result.output
        assert 'USERNAME:PASSWORD' in result.output

    @patch('console_link.workflow.commands.configure.validate_and_find_secrets')
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    @patch('console_link.workflow.commands.configure.get_workflow_config_store')
    def test_configure_credentials_create_completion_shows_missing_credentials(
        self,
        mock_get_config_store,
        mock_get_secret_store,
        mock_validate,
    ):
        runner = CliRunner()
        mock_config_store = Mock()
        mock_get_config_store.return_value = mock_config_store
        mock_config_store.load_config.return_value = WorkflowConfig(raw_yaml='sourceClusters: {}')
        mock_validate.return_value = {
            'valid': True,
            'validSecrets': ['cluster-creds', 'existing-creds'],
        }
        mock_secret_store = Mock()
        mock_get_secret_store.return_value = mock_secret_store
        mock_secret_store.secret_resource_exists.side_effect = lambda name: name == 'existing-creds'

        result = runner.invoke(
            workflow_cli,
            [],
            prog_name='workflow',
            env={
                '_WORKFLOW_COMPLETE': 'zsh_complete',
                'COMP_WORDS': 'workflow configure credentials create ',
                'COMP_CWORD': '4',
            },
        )

        assert result.exit_code == 0
        assert 'cluster-creds' in result.output
        assert 'existing-creds' not in result.output

    @patch('console_link.workflow.commands.configure.get_azure_credentials_secret_store',
           return_value=Mock(list_secrets=Mock(return_value=[])))
    @patch('console_link.workflow.commands.configure.get_current_namespace', return_value='ma')
    @patch('console_link.workflow.commands.configure.get_credentials_secret_store')
    def test_configure_credentials_update_completion_initializes_context(
        self,
        mock_get_secret_store,
        _mock_get_namespace,
        _mock_get_azure_store,
    ):
        runner = CliRunner()
        mock_secret_store = Mock()
        mock_secret_store.list_secrets.return_value = ['cluster-creds']

        def get_secret_store(ctx):
            assert ctx.obj['namespace'] == 'ma'
            return mock_secret_store

        mock_get_secret_store.side_effect = get_secret_store

        result = runner.invoke(
            workflow_cli,
            [],
            prog_name='workflow',
            env={
                '_WORKFLOW_COMPLETE': 'bash_complete',
                'COMP_WORDS': 'workflow configure credentials update ',
                'COMP_CWORD': '4',
            },
        )

        assert result.exit_code == 0
        assert 'cluster-creds' in result.output
