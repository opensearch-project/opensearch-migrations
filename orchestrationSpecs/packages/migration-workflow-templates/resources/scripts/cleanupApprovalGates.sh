#!/usr/bin/env bash
set -euo pipefail

: "${WORKFLOW_NAME:?}"
: "${WORKFLOW_UID:?}"

# Stopping the parent also stops any round that was waiting on an approval.
children=$(kubectl get workflows -l "migrations.opensearch.org/parent-workflow=${WORKFLOW_NAME}" \
  -o json | jq -r --arg uid "$WORKFLOW_UID" '.items[]
    | select(any(.metadata.ownerReferences[]?; .kind == "Workflow" and .uid == $uid))
    | select(.status.phase != "Succeeded" and .status.phase != "Failed" and .status.phase != "Error")
    | .metadata.name')
for child in $children; do
  kubectl patch workflow "$child" --type merge -p '{"spec":{"shutdown":"Terminate"}}'
done

kubectl delete approvalgates.migrations.opensearch.org \
  -l "migrations.opensearch.org/workflow=${WORKFLOW_NAME}" \
  --ignore-not-found
