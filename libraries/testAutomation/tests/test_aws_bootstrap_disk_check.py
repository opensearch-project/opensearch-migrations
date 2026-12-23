"""Exercise the --build disk space check without depending on the real free space."""

import re
import subprocess
from pathlib import Path


BOOTSTRAP = (
    Path(__file__).parents[3] / "deployment/k8s/aws/aws-bootstrap.sh"
)
GB_KB = 1024 * 1024


def check_function():
    source = BOOTSTRAP.read_text()
    match = re.search(r"^min_build_free_gb=.*?^check_build_disk_space\(\) \{\n.*?^\}", source,
                      re.MULTILINE | re.DOTALL)
    assert match, "check_build_disk_space not found in aws-bootstrap.sh"
    return match.group()


def run_check(tmp_path, free_kb_by_dir, gradle_home):
    """Run the check with df reporting free_kb_by_dir[dir] for each directory it is asked about."""
    repo = tmp_path / "repo"
    repo.mkdir(exist_ok=True)
    cases = "\n".join(f'    "{d}") kb={kb} ;;' for d, kb in free_kb_by_dir.items())
    harness = f"""
set -uo pipefail
base_dir="{repo}"
export GRADLE_USER_HOME="{gradle_home}"
df() {{
  local kb
  case "${{@: -1}}" in
{cases}
    *) echo "unexpected df path ${{@: -1}}" >&2; exit 99 ;;
  esac
  echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
  echo "/dev/x 100000000 0 $kb 0% /"
}}
{check_function()}
check_build_disk_space
"""
    return subprocess.run(["bash", "-c", harness], capture_output=True, text=True, timeout=30)


def test_passes_with_enough_space(tmp_path):
    gradle = tmp_path / "gradle"
    gradle.mkdir()
    result = run_check(tmp_path, {gradle: 20 * GB_KB, tmp_path / "repo": 20 * GB_KB}, gradle)
    assert result.returncode == 0, result.stderr
    assert result.stderr == ""


def test_fails_when_the_repo_is_short(tmp_path):
    gradle = tmp_path / "gradle"
    gradle.mkdir()
    result = run_check(tmp_path, {gradle: 20 * GB_KB, tmp_path / "repo": GB_KB // 2}, gradle)
    assert result.returncode == 1
    assert f"{tmp_path / 'repo'} has 0.5 GB" in result.stderr
    assert str(gradle) not in result.stderr
    assert "CloudShell" in result.stderr
    assert "--ignore-checks" in result.stderr


def test_checks_the_nearest_existing_parent_of_a_missing_gradle_home(tmp_path):
    # A fresh machine has no ~/.gradle yet, so the check measures the folder it will be created in.
    result = run_check(tmp_path, {tmp_path: GB_KB, tmp_path / "repo": 20 * GB_KB},
                       tmp_path / "missing" / ".gradle")
    assert result.returncode == 1
    assert f"{tmp_path} has 1.0 GB" in result.stderr
