#!/usr/bin/env bash
# Publish the effective tier numbers only after every worker Deployment is ready to scale.
set -eu

: "${SESSION_NAME:?}"
: "${SNAPSHOT_MIGRATION_NAME:?}"
: "${SM_UID:?}"
: "${CONFIG_CHECKSUM:?}"
: "${TIER_TABLE_JSON:?}"
: "${MAX_TOTAL_PODS:?}"
: "${TIER_POLICY_CONFIGMAP:?}"
data="$(jq -nc \
    --arg checksum "$CONFIG_CHECKSUM" \
    --arg sessionName "$SESSION_NAME" \
    --arg maxTotalPods "$MAX_TOTAL_PODS" \
    --arg tierLabel "$RFS_MEMORY_TIER_LABEL" \
    --argjson enabled "$MEMORY_SCALING_ENABLED" \
    --argjson tierTable "$TIER_TABLE_JSON" \
    '{"policy.json": ({
        configChecksum: $checksum,
        sessionName: $sessionName,
        maxTotalPods: ($maxTotalPods | tonumber),
        tierTable: $tierTable,
        tierLabel: $tierLabel,
        memoryScalingEnabled: $enabled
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
