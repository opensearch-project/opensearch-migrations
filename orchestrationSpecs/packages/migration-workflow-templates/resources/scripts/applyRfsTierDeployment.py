#!/usr/bin/env python3
"""Apply worker settings without claiming the replica count from the monitor or operator."""
import json
import os
from pathlib import Path
import subprocess

from kubernetes import client, config
from kubernetes.client.rest import ApiException
import yaml

LAST_APPLIED = "kubectl.kubernetes.io/last-applied-configuration"


def apply_deployment(api, namespace, manifest):
    # Only creation sets replicas. Record the other fields for kubectl's three-way merge so a
    # resubmission can remove obsolete settings without ever including replicas in its patch.
    initial_replicas = manifest["spec"].pop("replicas")
    desired = json.dumps(manifest)
    manifest["metadata"].setdefault("annotations", {})[LAST_APPLIED] = desired
    manifest["spec"]["replicas"] = initial_replicas
    try:
        api.create_namespaced_deployment(namespace, manifest)
    except ApiException as error:
        if error.status != 409:
            raise
        subprocess.run(["kubectl", "apply", "-n", namespace, "-f", "-"], input=desired, text=True, check=True)


if __name__ == "__main__":
    config.load_incluster_config()
    namespace = Path("/var/run/secrets/kubernetes.io/serviceaccount/namespace").read_text().strip()
    apply_deployment(client.AppsV1Api(), namespace, yaml.safe_load(os.environ["DEPLOYMENT_MANIFEST"]))
