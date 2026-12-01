"""Script runner service for executing workflow scripts."""

import json
import logging
import os
import re
import shutil
import signal
import subprocess
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional, Dict, Any, Mapping, Sequence

from ..timeouts import (
    CONFIG_PROCESSOR_TIMEOUT_SECONDS,
    NODE_VERSION_TIMEOUT_SECONDS,
    WORKFLOW_SUBMISSION_TIMEOUT_SECONDS,
    CommandTimeout,
)

logger = logging.getLogger(__name__)
PROCESS_GROUP_TERMINATE_GRACE_SECONDS = 2
SAMPLE_CONFIG_PATH_ENV = "MIGRATION_SAMPLE_CONFIG_PATH"
WORKFLOW_SUBMIT_LABEL = "Workflow submit script"
MINIMUM_NODEJS_VERSION = (22, 14, 0)


def _format_subprocess_failure(label: str, error: subprocess.CalledProcessError) -> str:
    details = [f"{label} failed with exit code {error.returncode}"]
    stderr = (error.stderr or "").strip()
    stdout = (error.stdout or "").strip()
    if stderr:
        details.append(stderr)
    if stdout:
        details.append(f"stdout: {stdout}")
    return "\n".join(details)


def _run_process(
    command: Sequence[str],
    *,
    timeout_seconds: float,
    label: str,
    input: Optional[str] = None,
    check: bool = False,
    cwd: Optional[str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> subprocess.CompletedProcess:
    """Run a command like subprocess.run, stopping its whole process group on timeout.

    Submission scripts start node and kubectl children. subprocess.run only kills the
    direct child on timeout, which would leave those descendants running.
    """
    process = subprocess.Popen(
        list(command),
        stdin=subprocess.PIPE if input is not None else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        cwd=cwd,
        env=env,
        start_new_session=True,
    )
    try:
        stdout, stderr = process.communicate(input=input, timeout=timeout_seconds)
    except subprocess.TimeoutExpired:
        _stop_process_group(process)
        raise CommandTimeout(f"{label} timed out after {timeout_seconds:g} seconds") from None
    except BaseException:
        _stop_process_group(process)
        raise
    if check and process.returncode != 0:
        raise subprocess.CalledProcessError(process.returncode, process.args, stdout, stderr)
    return subprocess.CompletedProcess(process.args, process.returncode, stdout, stderr)


def _stop_process_group(process: subprocess.Popen) -> None:
    try:
        os.killpg(process.pid, signal.SIGTERM)
        process.wait(timeout=PROCESS_GROUP_TERMINATE_GRACE_SECONDS)
    except (ProcessLookupError, subprocess.TimeoutExpired):
        pass
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    process.wait()
    for stream in (process.stdin, process.stdout, process.stderr):
        if stream is not None:
            stream.close()


@dataclass
class PreparedWorkflowSubmission:
    """One generated and admission-checked submission bundle."""

    bundle_dir: Path
    config_path: Path
    report: Dict[str, Any]
    quiet: bool
    _cleanup: tempfile.TemporaryDirectory = field(repr=False)
    _closed: bool = field(default=False, init=False, repr=False)

    def cleanup(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self.config_path.unlink(missing_ok=True)
        finally:
            self._cleanup.cleanup()

    def __enter__(self) -> "PreparedWorkflowSubmission":
        return self

    def __exit__(self, *_exc_info) -> None:
        self.cleanup()


class ScriptRunner:
    """Runs workflow scripts with standard interface."""

    def __init__(
        self,
        script_dir: Optional[Path] = None,
        env: Optional[Mapping[str, str]] = None,
        config_processor_timeout_seconds: float = CONFIG_PROCESSOR_TIMEOUT_SECONDS,
        submission_timeout_seconds: float = WORKFLOW_SUBMISSION_TIMEOUT_SECONDS,
    ):
        """
        Initialize with script directory path.

        Args:
            script_dir: Optional path to scripts. If None, uses CONFIG_PROCESSOR_DIR environment variable.
                       Raises ValueError if neither is provided or if the directory doesn't exist.
        """
        self.env = dict(env) if env is not None else None
        self.config_processor_timeout_seconds = config_processor_timeout_seconds
        self.submission_timeout_seconds = submission_timeout_seconds

        if script_dir is None:
            config_processor_dir = os.environ.get('CONFIG_PROCESSOR_DIR')
            if not config_processor_dir:
                raise ValueError(
                    "CONFIG_PROCESSOR_DIR environment variable must be set when script_dir is not provided"
                )
            self.config_processor_dir = config_processor_dir  # Store the env var value
            self.script_dir = Path(config_processor_dir)
            logger.debug(f"Using CONFIG_PROCESSOR_DIR: {self.script_dir}")
        else:
            self.script_dir = Path(script_dir)
            self.config_processor_dir = str(self.script_dir)
            logger.debug(f"Using provided script_dir: {self.script_dir}")
        self._validated_nodejs: set[str] = set()

        if not self.script_dir.exists():
            raise ValueError(f"Script directory not found: {self.script_dir}")

        logger.debug(f"ScriptRunner initialized with script_dir: {self.script_dir}")

    def require_supported_nodejs(
        self,
        nodejs_location: Optional[str] = None,
    ) -> str:
        runtime_env = self.env if self.env is not None else os.environ
        location = (
            nodejs_location
            or runtime_env.get("NODEJS")
            or "node"
        )
        if location in self._validated_nodejs:
            return location
        try:
            result = _run_process(
                [location, "--version"],
                timeout_seconds=NODE_VERSION_TIMEOUT_SECONDS,
                label="Node.js version check",
                check=True,
                env=self.env,
            )
        except (OSError, subprocess.CalledProcessError) as error:
            raise RuntimeError(
                "The config processor requires Node.js 22.14.0 or newer, "
                f"but '{location} --version' failed. Set NODEJS to the "
                "Gradle-managed Node executable."
            ) from error
        raw_version = result.stdout.strip()
        match = re.fullmatch(r"v?(\d+)\.(\d+)\.(\d+)", raw_version)
        if not match:
            raise RuntimeError(
                "The config processor requires Node.js 22.14.0 or newer, "
                f"but {location} returned an unrecognized version "
                f"'{raw_version}'. Set NODEJS to the Gradle-managed Node "
                "executable."
            )
        version = tuple(int(part) for part in match.groups())
        if version < MINIMUM_NODEJS_VERSION:
            raise RuntimeError(
                "The config processor requires Node.js 22.14.0 or newer; "
                f"{location} resolved to {raw_version}. Set NODEJS to the "
                "Gradle-managed Node executable."
            )
        self._validated_nodejs.add(location)
        return location

    def run(
            self,
            program_name: str,
            input_data: Optional[str] = None,
            *args: str,
            direct_output: bool = False,
            label: Optional[str] = None,
    ) -> str:
        """
        Run a program with standard interface.

        Args:
            program_name: Name of command
            input_data: Optional data to pass via stdin
            *args: Additional command line arguments
            direct_output: If True, output errors directly to stderr instead of using logger

        Returns:
            stripped output (stdout) from running program_name

        Raises:
            FileNotFoundError: If script doesn't exist
            subprocess.CalledProcessError: If script fails
        """
        if not shutil.which(program_name):
            raise FileNotFoundError(f"Command not found: {program_name}")

        cmd = [str(program_name), *args]

        logger.debug(f"Running script: {' '.join(cmd)}")
        if input_data:
            logger.debug(f"Input data length: {len(input_data)} bytes")

        try:
            result = _run_process(
                cmd,
                timeout_seconds=self.config_processor_timeout_seconds,
                label=label or Path(str(program_name)).name,
                input=input_data,
                check=True,
                cwd=str(self.script_dir),
                env=self.env,
            )

            logger.debug("Script completed successfully")
            return result.stdout.strip()

        except subprocess.CalledProcessError as e:
            if direct_output:
                import sys
                print(f"Script failed with exit code {e.returncode}", file=sys.stderr)
                if e.stderr:
                    print(f"stderr: {e.stderr}", file=sys.stderr)
            else:
                logger.debug(f"Script failed with exit code {e.returncode}")
                if e.stderr:
                    logger.debug(f"stderr: {e.stderr}")
            raise subprocess.CalledProcessError(
                e.returncode, e.cmd, e.stdout, e.stderr
            ) from None

    def run_script(
            self,
            script_name: str,
            input_data: Optional[str] = None,
            *args: str,
            direct_output: bool = False
    ) -> str:
        """
        Run a script with standard interface.

        Args:
            script_name: Name of script (e.g., 'createMigrationWorkflowFromUserConfiguration.sh')
            input_data: Optional data to pass via stdin
            *args: Additional command line arguments
            direct_output: If True, output errors directly to stderr instead of using logger

        Returns:
            Script stdout output

        Raises:
            FileNotFoundError: If script doesn't exist
            subprocess.CalledProcessError: If script fails
        """
        return self.run(self.script_dir / script_name, input_data, *args, direct_output=direct_output)

    def run_config_processor_node_script(
            self,
            processor_name: str,
            *args: str,
            nodejs_location: Optional[str] = None,
            input_data: Optional[str] = None
    ) -> str:
        """
        Run a config processor command (aka script) through node
        """
        nodejs_location = self.require_supported_nodejs(nodejs_location)
        script_entrypoint = os.path.join(self.config_processor_dir, "index.js")
        return self.run(
            nodejs_location,
            input_data,
            script_entrypoint,
            processor_name,
            *args,
            label=f"Config processor command '{processor_name}'",
        )

    def _get_blank_starter_config(self) -> str:
        """Get a minimal blank starter configuration template.

        Returns an empty string to allow users to start from scratch.

        Returns:
            Empty string
        """
        return ""

    def get_sample_config(self) -> str:
        """Get sample workflow configuration.

        Reads the configured sample path when MIGRATION_SAMPLE_CONFIG_PATH is
        set. Otherwise reads sample.yaml from the configured script directory.
        If no sample file exists, returns a blank starter configuration
        template instead.

        Returns:
            YAML content as string (either from override, sample.yaml, or blank starter)

        Raises:
            IOError: If the sample file exists but cannot be read
        """
        logger.info("Getting sample configuration")
        sample_path_override = os.environ.get(SAMPLE_CONFIG_PATH_ENV)
        sample_path = Path(sample_path_override) if sample_path_override else self.script_dir / "sample.yaml"

        if not sample_path.exists():
            logger.info(f"Sample configuration not found at {sample_path}, using blank starter config")
            return self._get_blank_starter_config()

        try:
            with open(sample_path, 'r') as f:
                content = f.read()
            logger.debug(f"Loaded sample config from {sample_path} ({len(content)} bytes)")
            return content
        except IOError as e:
            logger.error(f"Failed to read sample configuration: {e}")
            raise

    def submit_workflow(
        self,
        config_data: str,
        args: list[str],
        quiet: bool = True,
    ) -> Dict[str, Any]:
        """Submit workflow using config processor submission script.

        Calls: {script_dir}/createMigrationWorkflowFromUserConfiguration.sh <temp_file> <ARGS>

        The script creates the workflow in Kubernetes and returns workflow information.

        Args:
            config_data: User configuration YAML as string
            args: Command line arguments to pass to the submission script
            quiet: Suppress routine resource creation output from the submit script
        Returns:
            Dict with workflow_name, workflow_uid, and namespace

        Raises:
            FileNotFoundError: If submission script doesn't exist
            subprocess.CalledProcessError: If script fails
            ValueError: If script output cannot be parsed
        """
        submit_args = list(args)
        if quiet and "--quiet" not in submit_args and "--verbose" not in submit_args:
            submit_args.append("--quiet")

        logger.info(f"Submitting workflow with args: {submit_args}")

        # Create temporary file with config data
        with tempfile.NamedTemporaryFile(mode='w', suffix='.yaml', delete=False) as temp_file:
            temp_file.write(config_data)
            temp_file_path = temp_file.name

        try:
            logger.debug(f"Config file: {temp_file_path}")
            script_path = self.script_dir / "createMigrationWorkflowFromUserConfiguration.sh"
            if not script_path.exists():
                raise FileNotFoundError(f"Script not found: {script_path}")

            result = _run_process(
                [str(script_path), temp_file_path] + submit_args,
                **self._submission_run_options(check=True, label=WORKFLOW_SUBMIT_LABEL),
            )
            return self._submission_result(result)
        except subprocess.CalledProcessError as e:
            raise RuntimeError(_format_subprocess_failure(WORKFLOW_SUBMIT_LABEL, e)) from e

        finally:
            # Clean up temporary file
            try:
                os.unlink(temp_file_path)
                logger.debug(f"Cleaned up temporary file: {temp_file_path}")
            except OSError as e:
                logger.warning(f"Failed to clean up temporary file {temp_file_path}: {e}")

    def prepare_workflow(
        self,
        config_data: str,
        args: list[str],
        quiet: bool = True,
    ) -> PreparedWorkflowSubmission:
        """Generate and preflight a bundle without mutating Kubernetes."""
        cleanup = tempfile.TemporaryDirectory(prefix="workflow-submission-")
        bundle_dir = Path(cleanup.name)
        config_file = tempfile.NamedTemporaryFile(
            mode="w",
            suffix=".yaml",
            delete=False,
        )
        config_path = Path(config_file.name)
        try:
            config_file.write(config_data)
            config_file.close()
            submit_args = list(args)
            if (
                quiet
                and "--quiet" not in submit_args
                and "--verbose" not in submit_args
            ):
                submit_args.append("--quiet")
            submit_args.extend(["--prepare-only", str(bundle_dir)])
            result = _run_process(
                [
                    str(self._submission_script()),
                    str(config_path),
                    *submit_args,
                ],
                **self._submission_run_options(
                    check=False,
                    label="Workflow submission preparation",
                ),
            )
            report_path = bundle_dir / "submissionPreflight.json"
            report = (
                json.loads(report_path.read_text())
                if report_path.exists()
                else None
            )
            if result.returncode not in (0, 2) or report is None:
                raise subprocess.CalledProcessError(
                    result.returncode,
                    result.args,
                    output=result.stdout,
                    stderr=result.stderr,
                )
            return PreparedWorkflowSubmission(
                bundle_dir=bundle_dir,
                config_path=config_path,
                report=report,
                quiet=quiet,
                _cleanup=cleanup,
            )
        except Exception as error:
            config_file.close()
            config_path.unlink(missing_ok=True)
            cleanup.cleanup()
            if isinstance(error, subprocess.CalledProcessError):
                raise RuntimeError(
                    _format_subprocess_failure(
                        "Workflow submission preparation",
                        error,
                    )
                ) from error
            raise

    def preflight_workflow(
        self,
        config_data: str,
        args: list[str],
    ) -> Dict[str, Any]:
        """Return the package-owned preflight report for a generated bundle."""
        with self.prepare_workflow(config_data, args) as prepared:
            return prepared.report

    def commit_prepared_workflow(
        self,
        prepared: PreparedWorkflowSubmission,
    ) -> Dict[str, Any]:
        """Apply a previously generated bundle without regenerating it."""
        if not prepared.report.get("allowed", False):
            raise ValueError(
                "Prepared workflow is blocked by admission preflight"
            )
        submit_args = [
            "--commit-prepared",
            str(prepared.bundle_dir),
        ]
        if prepared.quiet:
            submit_args.append("--quiet")
        try:
            result = _run_process(
                [
                    str(self._submission_script()),
                    str(prepared.config_path),
                    *submit_args,
                ],
                **self._submission_run_options(
                    check=True,
                    label=WORKFLOW_SUBMIT_LABEL,
                ),
            )
            return self._submission_result(result)
        except subprocess.CalledProcessError as error:
            raise RuntimeError(
                _format_subprocess_failure(
                    WORKFLOW_SUBMIT_LABEL,
                    error,
                )
            ) from error

    def _submission_script(self) -> Path:
        script_path = (
            self.script_dir
            / "createMigrationWorkflowFromUserConfiguration.sh"
        )
        if not script_path.exists():
            raise FileNotFoundError(f"Script not found: {script_path}")
        return script_path

    def _submission_run_options(self, *, check: bool, label: str) -> Dict[str, Any]:
        return {
            "timeout_seconds": self.submission_timeout_seconds,
            "label": label,
            "check": check,
            "cwd": str(self.script_dir),
            "env": self.env,
        }

    def _submission_result(
        self,
        result: subprocess.CompletedProcess,
    ) -> Dict[str, Any]:
        output = (result.stdout or "").strip()
        stderr_text = (
            result.stderr if isinstance(result.stderr, str) else ""
        )
        warnings = [
            line.removeprefix("INIT_WARNING: ")
            for line in stderr_text.splitlines()
            if line.startswith("INIT_WARNING: ")
        ]
        logger.debug(f"Submission script output: {output}")
        try:
            workflow_info = json.loads(output)
        except json.JSONDecodeError:
            workflow_info = {
                "workflow_name": self._parse_kubectl_output(output)
            }
        workflow_info["warnings"] = warnings
        logger.info(
            "Workflow submitted successfully: %s",
            workflow_info.get("workflow_name", "unknown"),
        )
        return workflow_info

    def _parse_kubectl_output(self, output: str) -> str:
        """Parse kubectl output to extract workflow name.

        Args:
            output: kubectl command output

        Returns:
            Workflow name extracted from output

        Raises:
            ValueError: If workflow name cannot be extracted
        """
        # Try to extract workflow name from kubectl output
        # Format: "workflow.argoproj.io/<workflow-name> created"
        lines = output.strip().split('\n')
        for line in lines:
            if 'workflow' in line.lower() and ('created' in line.lower() or 'submitted' in line.lower()):
                # Extract workflow name from "workflow.argoproj.io/<name> created"
                parts = line.split()
                if parts:
                    resource = parts[0]
                    if '/' in resource:
                        workflow_name = resource.split('/')[-1]
                        return workflow_name

        # If we can't parse it, raise an error
        raise ValueError(f"Could not extract workflow name from output: {output}")

    def _run_config_processor_with_temp_file(self, command: str, config_data: str):
        """Write config to a temp file, run a config-processor command, and return parsed JSON."""
        with tempfile.NamedTemporaryFile(mode='w', suffix='.yaml', delete=False) as temp_file:
            temp_file.write(config_data)
            temp_file_path = temp_file.name

        try:
            result_str = self.run_config_processor_node_script(
                command, temp_file_path)
            try:
                return json.loads(result_str)
            except json.JSONDecodeError:
                # Handle case where config processor outputs multiple JSON objects
                decoder = json.JSONDecoder()
                obj, _ = decoder.raw_decode(result_str)
                return obj
        finally:
            try:
                os.unlink(temp_file_path)
                logger.debug(f"Cleaned up temporary file: {temp_file_path}")
            except OSError as e:
                logger.warning(f"Failed to clean up temporary file {temp_file_path}: {e}")

    def get_basic_creds_secrets_in_config(self, config_data: str):
        """Validate config against Zod schema and scrape secrets. Returns combined result."""
        return self._run_config_processor_with_temp_file("findSecrets", config_data)

    def validate_config(self, config_data: str):
        """Validate config against Zod schema. Returns dict with 'valid' bool and optional 'errors'."""
        return self._run_config_processor_with_temp_file("validate", config_data)
