import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import textwrap
import unittest


K8S_DIRECTORY = Path(__file__).resolve().parents[2]
CHART_DIRECTORY = K8S_DIRECTORY / "build/helm-staging/migrationAssistantWithArgo"
HELM = os.environ.get("HELM", "helm")

# Serves the OpenAPI documents of a cluster with or without the Strimzi CRDs, and logs each request.
KUBECTL = """\
#!/bin/sh
echo "$3" >> "$STUB_DIR/kubectl.log"
if [ "$3" = /openapi/v3 ] && [ -n "$OPENAPI_INDEX" ]; then
  echo "$OPENAPI_INDEX"
elif [ "$3" = /openapi/v3/apis/kafka.strimzi.io/v1 ] && [ "$STRIMZI_SERVED" = true ]; then
  echo strimzi-openapi
else
  echo "Error from server (NotFound): the server could not find the requested resource" >&2
  exit 1
fi
"""
NODE = """\
#!/bin/sh
echo "$*" >> "$STUB_DIR/node.log"
"""


@unittest.skipUnless(shutil.which(HELM), "requires Helm to render the init container")
class WorkflowSchemaGeneratorTest(unittest.TestCase):
    """Runs the rendered workflow-schema-generator script against stub kubectl and node commands."""

    def run_generator(self, install_strimzi, strimzi_served, index_available=True):
        rendered = subprocess.check_output([
            HELM, "template", "verify", str(CHART_DIRECTORY), "--kube-version", "1.35.0",
            "--set", f"conditionalPackageInstalls.strimzi-kafka-operator={str(install_strimzi).lower()}",
            "--show-only", "templates/resources/migrationConsole.yaml",
        ], text=True)
        script = textwrap.dedent(re.search(
            r"- name: workflow-schema-generator\n.*?- \|\n(.*?)\n +volumeMounts:", rendered, re.DOTALL).group(1))

        with tempfile.TemporaryDirectory() as directory:
            stubs = Path(directory)
            for name, body in {"kubectl": KUBECTL, "node": NODE, "sleep": "#!/bin/sh\n"}.items():
                (stubs / name).write_text(body)
                (stubs / name).chmod(0o755)
            script = script.replace("/tmp/", f"{directory}/").replace("/root/schema/", f"{directory}/")
            groups = ['"apis/apps/v1":{}'] + (['"apis/kafka.strimzi.io/v1":{}'] if strimzi_served else [])
            result = subprocess.run(["bash", "-c", script], capture_output=True, text=True, env={
                "PATH": f"{directory}:{os.environ['PATH']}", "NODEJS": "node", "STUB_DIR": directory,
                "STRIMZI_SERVED": str(strimzi_served).lower(),
                "OPENAPI_INDEX": f'{{"paths":{{{",".join(groups)}}}}}' if index_available else "",
            })
            node_log = stubs / "node.log"
            return (result, (stubs / "kubectl.log").read_text().splitlines(),
                    node_log.read_text().replace(f"{directory}/", "") if node_log.exists() else "")

    def test_starts_without_strimzi_when_it_is_disabled(self):
        result, requests, node = self.run_generator(install_strimzi=False, strimzi_served=False)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertEqual(["/openapi/v3"], requests)
        self.assertIn("buildUnifiedSchema --without-strimzi --output workflowMigration.schema.json", node)
        self.assertIn("makeSample", node)

    def test_uses_a_separately_installed_strimzi_when_it_is_disabled(self):
        result, _, node = self.run_generator(install_strimzi=False, strimzi_served=True)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertIn("buildUnifiedSchema --strimzi-openapi strimzi-openapi.json --output", node)

    def test_fails_when_the_served_apis_cannot_be_read(self):
        result, _, node = self.run_generator(install_strimzi=False, strimzi_served=False, index_available=False)
        self.assertNotEqual(0, result.returncode)
        self.assertEqual("", node)

    def test_waits_for_strimzi_when_it_is_enabled(self):
        result, _, node = self.run_generator(install_strimzi=True, strimzi_served=True)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertIn("buildUnifiedSchema --strimzi-openapi strimzi-openapi.json --output", node)

        result, requests, node = self.run_generator(install_strimzi=True, strimzi_served=False)
        self.assertEqual(1, result.returncode)
        self.assertEqual(180, len(requests))
        self.assertIn("Timed out waiting for Strimzi OpenAPI", result.stdout)
        self.assertEqual("", node)


if __name__ == "__main__":
    unittest.main()
