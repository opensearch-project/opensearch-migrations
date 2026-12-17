"""Materialize and run one snapshot round at a time, checkpointing before pruning its workflow."""
import copy
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time


class ParentStopped(RuntimeError):
    pass


class SupervisorInterrupted(RuntimeError):
    pass


def kubectl(*args, input_data=None):
    # Recover brief outages here instead of spending a workflow retry for every polling error.
    for attempt in range(5):
        result = subprocess.run(["kubectl", *args], text=True, input=input_data, capture_output=True)
        if result.returncode == 0:
            return result.stdout.strip()
        transient = any(message in result.stderr.lower() for message in (
            "timeout", "timed out", "too many requests", "toomanyrequests", "serviceunavailable",
            "internalerror", "unable to connect", "connection refused", "connection reset",
            "unexpected eof", "server is currently unable", "no such host",
        ))
        if not transient or attempt == 4:
            raise subprocess.CalledProcessError(
                result.returncode, result.args, output=result.stdout, stderr=result.stderr)
        print(f"Kubernetes request interrupted; retrying: {result.stderr.strip()}", file=sys.stderr)
        time.sleep(2 ** attempt)


def get_resource(kind, name, ignore_missing=True):
    options = ["--ignore-not-found"] if ignore_missing else []
    result = kubectl("get", kind, name, *options, "-o", "json")
    return json.loads(result) if result else None


def parameters(values):
    return [{"name": name, "value": value if isinstance(value, str) else json.dumps(value)}
            for name, value in values.items()]


def check_parent(parent):
    fields = kubectl("get", "workflow", parent["metadata"]["name"], "--ignore-not-found", "-o",
                     'jsonpath={.metadata.uid}{"\\n"}{.metadata.deletionTimestamp}{"\\n"}{.spec.shutdown}').split("\n")
    if fields[0] != parent["metadata"]["uid"] or any(fields[1:]):
        raise ParentStopped("The parent workflow has stopped or been replaced")


def round_manifest(parent, plan, config, round_step, migration, run, common, global_args):
    metadata = parent["metadata"]
    owner = {"apiVersion": parent["apiVersion"], "kind": "Workflow",
             "name": metadata["name"], "uid": metadata["uid"], "blockOwnerDeletion": True}
    identity = f'{owner["uid"]}/{migration["resourceUid"]}'
    name = f'snapshot-round-{hashlib.sha256(identity.encode()).hexdigest()[:24]}-{run}'
    snapshots = []
    if "snapshotCreation" in round_step:
        reference = round_step["snapshotCreation"]
        source = config["snapshots"][reference["sourceIndex"]]
        snapshots.append({"sourceConfig": source["sourceConfig"],
                          "snapshotItemConfig": source["createSnapshotConfig"][reference["snapshotIndex"]]})
    parent_spec = {**parent.get("status", {}).get("storedWorkflowSpec", {}), **parent["spec"]}
    settings = copy.deepcopy({key: parent_spec[key] for key in (
        "serviceAccountName", "podMetadata", "imagePullSecrets", "podSpecPatch", "affinity",
        "nodeSelector", "tolerations", "volumes", "securityContext", "artifactRepositoryRef",
    ) if key in parent_spec})
    settings.setdefault("serviceAccountName", "argo-workflow-executor")
    pod_labels = settings.setdefault("podMetadata", {}).setdefault("labels", {})
    pod_labels["migrations.opensearch.org/workflow"] = owner["name"]
    labels = {"migrations.opensearch.org/parent-workflow": owner["name"],
              "migrations.opensearch.org/snapshot-sequence": plan["name"],
              "migrations.opensearch.org/snapshot-migration": migration["resourceName"]}
    instance_label = "workflows.argoproj.io/controller-instanceid"
    if instance_label in metadata.get("labels", {}):
        labels[instance_label] = metadata["labels"][instance_label]
    template_name, template = os.environ.get("ROUND_TEMPLATE", "full-migration/runsnapshotround").split("/", 1)
    arguments = dict(common, snapshotMigrationConfig=migration, snapshotCreationConfig=snapshots)
    return {"apiVersion": owner["apiVersion"], "kind": "Workflow",
            "metadata": {"name": name, "ownerReferences": [owner], "labels": labels},
            "spec": {**settings, "entrypoint": "round",
                     "arguments": {"parameters": parameters(dict(
                         global_args, migrationParentWorkflowName=owner["name"]))},
                     "templates": [{"name": "round", "steps": [[{
                         "name": "migrate", "templateRef": {"name": template_name, "template": template},
                         "arguments": {"parameters": parameters(arguments)},
                     }]]}]}}


def owned_child(manifest):
    child = get_resource("workflow", manifest["metadata"]["name"])
    owner_uid = manifest["metadata"]["ownerReferences"][0]["uid"]
    if child and not any(owner.get("uid") == owner_uid and owner.get("kind") == "Workflow"
                         for owner in child["metadata"].get("ownerReferences", [])):
        raise RuntimeError("The round workflow belongs to a different migration")
    return child


def stop_child(manifest):
    if owned_child(manifest):
        kubectl("patch", "workflow", manifest["metadata"]["name"], "--type=merge",
                "-p", '{"spec":{"shutdown":"Terminate"}}')


def wait_for_round(parent, manifest):
    name = manifest["metadata"]["name"]
    try:
        check_parent(parent)
        if not owned_child(manifest):
            # Re-read after a lost response or a simultaneous supervisor retry.
            try:
                kubectl("create", "-f", "-", input_data=json.dumps(manifest))
            except subprocess.CalledProcessError:
                if not owned_child(manifest):
                    raise
        print(f"Waiting for {name}", flush=True)
        while True:
            check_parent(parent)
            child = owned_child(manifest)
            if not child:
                raise RuntimeError(f"Snapshot round {name} was deleted")
            phase = child.get("status", {}).get("phase", "Pending")
            if phase == "Succeeded":
                return
            if phase in {"Error", "Failed"}:
                raise RuntimeError(f"Snapshot round {name} ended with phase {phase}")
            time.sleep(5)
    except ParentStopped:
        stop_child(manifest)
        raise


def checkpoint(baseline, state=None):
    for attempt in range(5):
        resource = get_resource("snapshotmigration", baseline["resourceName"])
        if not resource or resource["metadata"]["uid"] != baseline["resourceUid"]:
            raise RuntimeError("The sequence baseline was reset")
        if state is None:
            return resource.get("status", {}).get("backfillSequence", {"run": 1})
        patch = [{"op": "test", "path": "/metadata/resourceVersion", "value": resource["metadata"]["resourceVersion"]},
                 {"op": "add", "path": "/status/backfillSequence", "value": state}]
        try:
            kubectl("patch", "snapshotmigration", baseline["resourceName"], "--subresource=status", "--type=json",
                    "-p", json.dumps(patch))
            return
        except subprocess.CalledProcessError:
            if attempt == 4:
                raise


def config_processor(*arguments):
    # The console image names its Node binary in NODEJS (node-22); `node` is not guaranteed to be on PATH.
    return [os.environ.get("NODEJS") or "node",
            str(Path(os.environ.get("CONFIG_PROCESSOR_DIR", "/root/configProcessor")) / "index.js"), *arguments]


def materialize(plan, run, parent, global_args):
    with tempfile.TemporaryDirectory(prefix="backfill-round-") as output:
        request = {"sequencePlan": plan, "round": run, "workflowName": parent["metadata"]["name"],
                   "runNumber": int(global_args.get("migrationRunNumber", 0))}
        result = subprocess.run(config_processor("materializeBackfillRound", "--output-dir", output),
                                text=True, input=json.dumps(request))
        if result.returncode:
            raise SystemExit(75 if result.returncode < 0 else result.returncode)
        check_parent(parent)
        subprocess.run(["sh", f"{output}/handleK8sResources.sh"], check=True)
        config_path = f"{output}/workflowMigration.config.yaml"
        subprocess.run(["sh", f"{output}/enrichWorkflowConfigWithUids.sh", config_path], check=True)
        step = json.loads(Path(output, "round.json").read_text())["step"]
        return json.loads(Path(config_path).read_text()), step


def evaluate_repeat(plan, migration, run):
    for attempt in range(5):
        request = {
            "migration": get_resource("snapshotmigration", migration["resourceName"], ignore_missing=False),
            "snapshot": get_resource("datasnapshot",
                                     migration["snapshotNameResolution"]["dataSnapshotResourceName"],
                                     ignore_missing=False),
            "policy": plan["repeat"], "run": run,
            "resourceUid": migration["resourceUid"], "configChecksum": migration["configChecksum"],
        }
        result = subprocess.run(config_processor("evaluateBackfillRepeat"),
                                input=json.dumps(request), text=True, stdout=subprocess.PIPE)
        if result.returncode:
            raise SystemExit(75 if result.returncode < 0 else result.returncode)
        evaluation = json.loads(result.stdout)
        try:
            kubectl("patch", "snapshotmigration", migration["resourceName"], "--subresource=status",
                    "--type=json", "-p", json.dumps(evaluation["patch"]))
            break
        except subprocess.CalledProcessError:
            if attempt == 4:
                raise
            # Re-evaluate against fresh UID/checksum/resourceVersion after a concurrent update.
            time.sleep(1)
    print(json.dumps(evaluation["decision"]), flush=True)
    action = evaluation["decision"]["action"]
    if action == "fail":
        raise SystemExit("Backfill run limit reached before the snapshot lag target was met.")
    return action


def main():
    parent_identity = {"metadata": {"name": os.environ["WORKFLOW_NAME"], "uid": os.environ["WORKFLOW_UID"]}}

    def interrupted(signum, frame):
        # Evicting this pod does not stop its parent or its independently owned child.
        # Argo Terminate skips onExit, so stop owned rounds when shutdown is confirmed.
        try:
            check_parent(parent_identity)
        except ParentStopped:
            children = json.loads(kubectl(
                "get", "workflows", "-l",
                f'migrations.opensearch.org/parent-workflow={parent_identity["metadata"]["name"]}',
                "-o", "json"))["items"]
            for child in children:
                if any(owner.get("uid") == parent_identity["metadata"]["uid"] and owner.get("kind") == "Workflow"
                       for owner in child["metadata"].get("ownerReferences", [])):
                    stop_child(child)
        except subprocess.CalledProcessError as error:
            print(f"Could not confirm parent shutdown: {error.stderr or error}", file=sys.stderr)
        raise SupervisorInterrupted("The supervisor was interrupted; a retry will reattach to the round")

    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    parent = get_resource("workflow", os.environ["WORKFLOW_NAME"])
    if not parent or parent["metadata"]["uid"] != os.environ["WORKFLOW_UID"]:
        raise ParentStopped("The parent workflow has been replaced")
    args = {p["name"]: p.get("value") for p in parent["spec"]["arguments"]["parameters"]}
    config = json.loads(args["config"])
    plan = next(p for p in config["snapshotSequences"] if p["name"] == os.environ["SEQUENCE_NAME"])
    common = json.loads(os.environ["ROUND_PARAMETERS"])
    global_args = json.loads(os.environ["WORKFLOW_PARAMETERS"])
    baseline = config["snapshotMigrations"][plan["steps"][0]["migrationIndex"]]
    run = checkpoint(baseline)["run"]
    while True:
        check_parent(parent)
        if "materializationConfig" in plan:
            round_config, round_step = materialize(plan, run, parent, global_args)
        else:
            round_config, round_step = config, plan["steps"][run - 1]
        migration = round_config["snapshotMigrations"][round_step["migrationIndex"]]
        predecessor = migration.get("delta", {}).get("previousSnapshotNameResolution", {}).get(
            "dataSnapshotResourceName")
        if predecessor and not get_resource("datasnapshot", predecessor):
            raise RuntimeError(f"Previous snapshot resource {predecessor} is missing; reset from the sequence baseline")
        current = get_resource("snapshotmigration", migration["resourceName"])
        completed = (current and current["metadata"]["uid"] == migration["resourceUid"] and
                     current.get("status", {}).get("configChecksum") == migration["configChecksum"] and
                     current.get("status", {}).get("sequenceCompletionChecksum") == migration["configChecksum"])
        checkpoint(baseline, {"run": run})
        child = round_manifest(parent, plan, round_config, round_step, migration, run, common, global_args)
        # A child can persist completion before its workflow terminates. Do not skip its final outcome.
        if owned_child(child) or not completed:
            wait_for_round(parent, child)
        action = evaluate_repeat(plan, migration, run) if "repeat" in plan else (
            "continue" if run < len(plan["steps"]) else "stop")
        # Only completed workflows are pruned. Failed rounds remain available for diagnosis.
        if owned_child(child):
            kubectl("delete", "workflow", child["metadata"]["name"],
                    "--cascade=foreground", "--wait=true", "--ignore-not-found")
        if action == "stop":
            return
        run += 1


if __name__ == "__main__":
    try:
        main()
    except SupervisorInterrupted as error:
        print(error, file=sys.stderr)
        sys.exit(75)
    except subprocess.CalledProcessError as error:
        print(f"Kubernetes API request failed: {error.stderr or error}", file=sys.stderr)
        sys.exit(75)
