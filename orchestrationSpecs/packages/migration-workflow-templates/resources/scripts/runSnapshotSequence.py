"""Run each approved snapshot round in its own Argo workflow, in plan order."""
import hashlib
import json
import os
from pathlib import Path
import sys
import subprocess
import time


def kubectl(*args, input_data=None):
    return subprocess.check_output(["kubectl", *args], text=True, input=input_data).strip()


def parameters(values):
    return [{"name": name, "value": value if isinstance(value, str) else json.dumps(value)}
            for name, value in values.items()]


def step(name, template, args):
    return [{"name": name, "templateRef": {"name": "full-migration", "template": template},
             "arguments": {"parameters": parameters(args)}}]


def round_manifest(parent, config, round_step, migration, run, common, global_args):
    metadata = parent["metadata"]
    owner = {"apiVersion": parent["apiVersion"], "kind": "Workflow",
             "name": metadata["name"], "uid": metadata["uid"]}
    # UIDs distinguish resubmissions. A replacement supervisor pod reattaches to the same child.
    identity = f'{owner["uid"]}/{migration["resourceName"]}'
    name = f'snapshot-round-{hashlib.sha256(identity.encode()).hexdigest()[:24]}-{run}'
    steps = []
    if "snapshotCreation" in round_step:
        reference = round_step["snapshotCreation"]
        source = config["snapshots"][reference["sourceIndex"]]
        snapshot = source["createSnapshotConfig"][reference["snapshotIndex"]]
        steps.append(step("createSnapshot", "createsinglesnapshot", dict(
            common, sourceConfig=source["sourceConfig"], snapshotItemConfig=snapshot,
            resourceName=f'{source["sourceConfig"]["label"]}-{snapshot["label"]}',
            configChecksum=snapshot["configChecksum"], groupName_view=snapshot["label"])))
    steps.append(step("backfill", "runsinglesnapshotmigration", dict(
        common, snapshotMigrationConfig=migration, resourceName=migration["resourceName"],
        resourceUid=migration["resourceUid"], configChecksum=migration["configChecksum"],
        groupName_view=migration["label"])))
    parent_spec = {**parent.get("status", {}).get("storedWorkflowSpec", {}), **parent["spec"]}
    settings = {key: parent_spec[key] for key in (
        "serviceAccountName", "podMetadata", "imagePullSecrets", "podSpecPatch", "affinity",
        "nodeSelector", "tolerations", "volumes", "securityContext", "artifactRepositoryRef",
    ) if key in parent_spec}
    settings.setdefault("serviceAccountName", "argo-workflow-executor")
    labels = {"migrations.opensearch.org/parent-workflow": owner["name"]}
    instance_label = "workflows.argoproj.io/controller-instanceid"
    if instance_label in metadata.get("labels", {}):
        labels[instance_label] = metadata["labels"][instance_label]
    return {"apiVersion": owner["apiVersion"], "kind": "Workflow",
            "metadata": {"name": name, "ownerReferences": [owner],
                         "labels": labels},
            "spec": {**settings, "entrypoint": "round",
                     "arguments": {"parameters": parameters(dict(global_args, migrationParentWorkflowName=owner["name"]))},
                     "templates": [{"name": "round", "steps": steps}]}}


def wait_for_round(manifest):
    name = manifest["metadata"]["name"]
    owner = manifest["metadata"]["ownerReferences"][0]
    field = 'jsonpath={.metadata.ownerReferences[0].uid} {.status.phase}'
    state = kubectl("get", "workflow", name, "--ignore-not-found", "-o", field)
    if not state:
        # GET again after CREATE even when the response was lost or another attempt won the race.
        try:
            kubectl("create", "-f", "-", input_data=json.dumps(manifest))
        except subprocess.CalledProcessError:
            if not kubectl("get", "workflow", name, "--ignore-not-found", "-o", "name"):
                raise
    print(f'Waiting for {name}', flush=True)
    while True:
        state = kubectl("get", "workflow", name, "-o", field).split()
        if not state or state[0] != owner["uid"]:
            raise RuntimeError(f'Workflow {name} belongs to a different migration')
        phase = state[1] if len(state) > 1 else "Pending"
        if phase == "Succeeded":
            return
        if phase in {"Error", "Failed"}:
            raise RuntimeError(f'Snapshot round {name} ended with phase {phase}')
        time.sleep(5)


def main():
    parent = json.loads(kubectl("get", "workflow", os.environ["WORKFLOW_NAME"], "-o", "json"))
    if parent["metadata"]["uid"] != os.environ["WORKFLOW_UID"]:
        raise RuntimeError("The parent workflow has been replaced")
    args = {p["name"]: p.get("value") for p in parent["spec"]["arguments"]["parameters"]}
    config = json.loads(args["config"])
    plan = next(p for p in config["snapshotSequences"] if p["name"] == os.environ["SEQUENCE_NAME"])
    common = json.loads(os.environ["ROUND_PARAMETERS"])
    global_args = json.loads(os.environ["WORKFLOW_PARAMETERS"])
    for run, round_step in enumerate(plan["steps"], start=1):
        migration = config["snapshotMigrations"][round_step["migrationIndex"]]
        child = round_manifest(parent, config, round_step, migration, run, common, global_args)
        wait_for_round(child)
        if "repeat" in plan:
            env = dict(os.environ, RESOURCE_NAME=migration["resourceName"], RESOURCE_UID=migration["resourceUid"],
                       CONFIG_CHECKSUM=migration["configChecksum"], REPEAT_POLICY=json.dumps(plan["repeat"]),
                       SNAPSHOT_RESOURCE_NAME=migration["snapshotNameResolution"]["dataSnapshotResourceName"],
                       RUN_NUMBER=str(run))
            decision = subprocess.run(["bash", Path(env["WORKFLOW_SCRIPTS_ROOT"]) / "evaluateBackfillRepeat.sh"], env=env)
            if decision.returncode:
                raise SystemExit(decision.returncode)
            if Path("/tmp/backfill-repeat-action").read_text().strip() == "stop":
                return


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        print(f"Kubernetes API request failed: {error}", file=sys.stderr)
        sys.exit(75)
