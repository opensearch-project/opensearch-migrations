#!/usr/bin/env bash
# Publish the effective tier numbers only after every worker Deployment is ready to scale.
set -eu

: "${SESSION_NAME:?}"
: "${SNAPSHOT_MIGRATION_NAME:?}"
: "${SM_UID:?}"
: "${CONFIG_CHECKSUM:?}"
: "${TIER_POLICY_JSON:?}"
: "${TIER_POLICY_CONFIGMAP:?}"
data="$(jq -nc \
    --arg checksum "$CONFIG_CHECKSUM" \
    --arg sessionName "$SESSION_NAME" \
    --arg tierLabel "$RFS_MEMORY_TIER_LABEL" \
    --argjson policy "$TIER_POLICY_JSON" \
    '{"policy.json": ({
        configChecksum: $checksum,
        sessionName: $sessionName,
        maxTotalPods: $policy.max_total_pods,
        tierTable: $policy.tiers,
        tierLabel: $tierLabel
     } | tostring)}')"

jq -n \
    --arg name "$TIER_POLICY_CONFIGMAP" \
    --arg smName "$SNAPSHOT_MIGRATION_NAME" \
    --arg smUid "$SM_UID" \
    --argjson data "$data" \
    '{
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: {
            name: $name,
            ownerReferences: [{
                apiVersion: "migrations.opensearch.org/v1alpha1",
                kind: "SnapshotMigration",
                name: $smName,
                uid: $smUid,
                controller: false,
                blockOwnerDeletion: true
            }]
        },
        data: $data
    }' | kubectl apply -f -

echo "rendered tier policy ConfigMap $TIER_POLICY_CONFIGMAP for session $SESSION_NAME"
