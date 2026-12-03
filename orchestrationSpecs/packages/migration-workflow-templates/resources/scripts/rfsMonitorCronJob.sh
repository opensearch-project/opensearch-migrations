#!/usr/bin/env bash
set -eu
RFS_SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=rfsBackfillStatusLib.sh
. "$RFS_SCRIPT_DIR/rfsBackfillStatusLib.sh"

: "${RFS_MONITOR_WORKFLOW_UID_LABEL?}"
K8S_API_SERVER="https://${KUBERNETES_SERVICE_HOST}:${KUBERNETES_SERVICE_PORT_HTTPS:-443}"
K8S_SA_TOKEN_FILE="/var/run/secrets/kubernetes.io/serviceaccount/token"
K8S_SA_CA_FILE="/var/run/secrets/kubernetes.io/serviceaccount/ca.crt"
K8S_SA_TOKEN="$(cat "$K8S_SA_TOKEN_FILE")"

# Materialize the console services config produced by the workflow's
# getConsoleConfig step so phase 3 can run "console backfill status".
mkdir -p /config
echo "$CONSOLE_CONFIG_BASE64" | base64 -d > /config/migration_services.yaml_
jq -f workflowConfigToServicesConfig.jq < /config/migration_services.yaml_ > /config/migration_services.yaml
export MIGRATION_USE_SERVICES_YAML_CONFIG=true

k8s_api() {
    method="$1"
    path="$2"
    content_type="$3"
    body="${4:-}"
    if [ -n "$body" ]; then
        curl -fsS \
            --cacert "$K8S_SA_CA_FILE" \
            -H "Authorization: Bearer $K8S_SA_TOKEN" \
            -H "Content-Type: $content_type" \
            -X "$method" \
            "$K8S_API_SERVER$path" \
            --data "$body"
    else
        curl -fsS \
            --cacert "$K8S_SA_CA_FILE" \
            -H "Authorization: Bearer $K8S_SA_TOKEN" \
            -H "Content-Type: $content_type" \
            -X "$method" \
            "$K8S_API_SERVER$path"
    fi
}

# 0. SUPERSESSION CHECK (INV-4) ----------------------------------------------
cronjob_json="$(kubectl get cronjob "$RFS_CRONJOB_NAME" -o json 2>/dev/null || true)"
if [ -z "$cronjob_json" ]; then
    echo "cronjob $RFS_CRONJOB_NAME not found; nothing to do"
    exit 0
fi
cj_workflow_uid="$(echo "$cronjob_json" | jq -r --arg k "$RFS_MONITOR_WORKFLOW_UID_LABEL" '.metadata.labels[$k] // ""')"
if [ "$cj_workflow_uid" != "$WORKFLOW_UID" ]; then
    echo "superseded: cronjob workflow-uid=$cj_workflow_uid env.WORKFLOW_UID=$WORKFLOW_UID"
    exit 0
fi
cj_uid="$(echo "$cronjob_json" | jq -r '.metadata.uid')"
cj_rv="$(echo "$cronjob_json" | jq -r '.metadata.resourceVersion')"
cj_namespace="$(echo "$cronjob_json" | jq -r '.metadata.namespace')"

sm_json="$(kubectl get snapshotmigration "$SNAPSHOT_MIGRATION_NAME" -o json 2>/dev/null || true)"
sm_uid="$(echo "$sm_json" | jq -r '.metadata.uid // ""' 2>/dev/null || echo "")"

# RFS runtime objects are selected by LABEL, not fixed name: with memory-tier scaling each tier
# runs its own Deployment (<session>-rfs-t<n>), and component + migration-resource-uid selects
# the whole set in both modes. The label keys are stable constants (docs/kubernetesLabels.md).
RFS_WORKER_SELECTOR="migrations.opensearch.org/component=rfs-worker,migrations.opensearch.org/migration-resource-uid=${sm_uid}"

# delete_cronjob_with_preconditions: INV-5 atomic self-delete. kubectl
# delete does not expose --uid / --resource-version; use the raw API.
delete_cronjob_with_preconditions() {
    body="$(jq -nc --arg uid "$cj_uid" --arg rv "$cj_rv" \
        '{apiVersion:"v1",kind:"DeleteOptions",preconditions:{uid:$uid,resourceVersion:$rv}}')"
    if k8s_api DELETE "/apis/batch/v1/namespaces/$cj_namespace/cronjobs/$RFS_CRONJOB_NAME" \
        "application/json" "$body" >/dev/null 2>&1; then
        return 0
    fi
    echo "preconditioned cronjob delete returned non-zero (likely 409: superseded or RV advanced)"
    return 1
}

delete_runtime_resources() {
    if [ -n "$sm_uid" ]; then
        kubectl delete deployment -l "$RFS_WORKER_SELECTOR" --ignore-not-found
    else
        kubectl delete deployment "$RFS_DEPLOYMENT_NAME" --ignore-not-found
    fi
    kubectl delete poddisruptionbudget -l "$RFS_WORKER_SELECTOR" --ignore-not-found
    kubectl delete configmap "$TIER_POLICY_CONFIGMAP" --ignore-not-found
    if [ "$USES_DEDICATED_COORDINATOR" = "true" ]; then
        kubectl delete statefulset "$RFS_COORDINATOR_NAME" --ignore-not-found
        kubectl delete service     "$RFS_COORDINATOR_NAME" --ignore-not-found
        kubectl delete secret      "$RFS_COORDINATOR_NAME-creds" --ignore-not-found
    fi
}

# The status being replaced; its failed-document count is kept when a refresh can't count.
previous_backfill="$(printf '%s' "$sm_json" | jq -c '.status.documentBackfill // null' 2>/dev/null || true)"
previous_backfill="${previous_backfill:-null}"

patch_backfill_status() {
    local phase_ops='[]'
    if [ -n "${4:-}" ]; then
        phase_ops="$(jq -nc --arg phase "$4" '[{op:"add", path:"/status/phase", value:$phase}]')"
    fi
    replace_document_backfill "$(document_backfill "$1" "$2" "$3" "$previous_backfill")" "$phase_ops"
}

parent_workflow_running() {
    phase="$(kubectl get workflow "$PARENT_WORKFLOW_NAME" -o jsonpath='{.status.phase}' 2>/dev/null || true)"
    [ "$phase" = "Running" ] || [ "$phase" = "Pending" ]
}

worker_replicas=""
runtime_resource_exists() {
    # Label-selected: matches both the plain <session>-rfs Deployment and any per-tier
    # <session>-rfs-t<n> Deployments. Only consulted when the SnapshotMigration exists,
    # so sm_uid is available.
    if [ -n "$sm_uid" ]; then
        worker_replicas="$(kubectl get deployment -l "$RFS_WORKER_SELECTOR" \
            -o jsonpath='{.items[*].spec.replicas}' 2>/dev/null)" && [ -n "$worker_replicas" ]
    else
        kubectl get deployment "$RFS_DEPLOYMENT_NAME" >/dev/null 2>&1
    fi
}

# 1. RECOVERY CLEANUP (INV-6 b) ----------------------------------------------
sm_phase="$(echo "$sm_json" | jq -r '.status.phase // ""' 2>/dev/null || echo "")"
sm_status_cc="$(echo "$sm_json" | jq -r '.status.configChecksum // ""' 2>/dev/null || echo "")"
if [ -n "$sm_json" ] && { [ "$sm_phase" = "Completed" ] || [ "$sm_phase" = "Failed" ]; } && [ "$sm_status_cc" = "$CONFIG_CHECKSUM" ]; then
    echo "phase 1: recovery cleanup (status already reflects env.CONFIG_CHECKSUM)"
    delete_runtime_resources
    delete_cronjob_with_preconditions || true
    exit 0
fi

# 2. ORPHAN / STARTUP-WINDOW (INV-6 c) ---------------------------------------
if [ -z "$sm_json" ] || ! runtime_resource_exists; then
    if parent_workflow_running; then
        echo "phase 2: parent workflow still running; waiting"
        exit 0
    fi
    elapsed=$(( $(date -u +%s) - CLAIMED_AT ))
    if [ "$elapsed" -le "$STARTUP_GRACE_SECONDS" ]; then
        echo "phase 2: within startup grace ($elapsed of $STARTUP_GRACE_SECONDS s)"
        exit 0
    fi
    echo "phase 2: orphaned (sm or runtime missing, parent gone, grace expired); self-deleting"
    delete_cronjob_with_preconditions || true
    exit 0
fi

# 2.5 MEMORY-TIER FLEET SWEEP (scheduler role) --------------------------------
# A replacement monitor waits for the workflow to apply every tier's worker settings.
tier_policy="$(kubectl get configmap "$TIER_POLICY_CONFIGMAP" --ignore-not-found -o jsonpath='{.data.policy\.json}')"
if [ "$(jq -r .configChecksum <<<"$tier_policy")" != "$CONFIG_CHECKSUM" ]; then
    echo "Waiting for the tier policy for this configuration"
    exit 0
fi
MIGRATION_SERVICES_CONFIG=/config/migration_services.yaml \
    python3 "$WORKFLOW_SCRIPTS_ROOT/rfsTierSweep.py" <<<"$tier_policy" || echo "tier sweep failed; continuing status update"

# 3. STATUS POLL + COMMIT (+ CLEANUP) (INV-6 a+b) ----------------------------
status_error_file="/tmp/rfs-backfill-status-error.txt"
status_json="$(console --config-file=/config/migration_services.yaml --json backfill status --deep-check 2>"$status_error_file" || true)"
status_error="$(cat "$status_error_file" 2>/dev/null || true)"
status="$(printf '%s' "$status_json" | jq -r '.status // ""' 2>/dev/null || echo "")"

if [ -z "$status_json" ] || [ -z "$status" ]; then
    status_message="$(printf '%s' "${status_error:-${status_json:-Status check is not available yet}}" | head -c 1024)"
    record_check_error "$status_message" "$previous_backfill"
    exit 0
fi

# Every shard done but no failed-document count yet: the console reports Running, so this run doesn't commit
# Completed, and the next run tries again.
status_message="$(printf '%s' "$status_json" | jq -r '
    if .message then .message
    elif .status == "Pending" then
        "Shards are initializing"
    elif .failed_documents_count_error and (.percentage_completed // 0) >= 100 then
        "Every shard is migrated; waiting to count failed documents before finishing"
    else
        "Document backfill is " + (.status | tostring)
    end
')"
if [ "$(jq -r '.shards_blocked_by_max_memory // 0' <<<"$status_json")" -gt 0 ]; then
    # Enforce the pause even if this sweep failed to trim a deployment. Keep zero-replica
    # deployments so the same monitor can resume them when a replacement workflow claims it.
    if [ "$sm_phase" != "Paused" ] || [ "$(jq '.workers.desired' <<<"$status_json")" -gt 0 ]; then
        kubectl scale deployment -l "$RFS_WORKER_SELECTOR" --replicas=0
    fi
    patch_backfill_status "$status" "$status_message" "$status_json" "Paused"
    exit 0
fi

# CompletedWithErrors is terminal too — treating it as in-progress would loop forever.
if [ "$status" != "Completed" ] && [ "$status" != "CompletedWithErrors" ] && [ "$status" != "Failed" ]; then
    parent_phase=""
    if [ "$sm_phase" = "Paused" ]; then
        jq -e '.status == "Running" and .shard_total != null' <<<"$status_json" >/dev/null || exit 0
        parent_phase="Pending"
    fi
    patch_backfill_status "$status" "$status_message" "$status_json" "$parent_phase"
    progress="$(printf '%s' "$status_json" | jq -r '"complete: \(.percentage_completed // 0)%, shards: \(.shard_complete // 0)/\(.shard_total // 0)"')"
    echo "phase 3: still working ($progress)"
    exit 0
fi

terminal_phase="Completed"
if [ "$status" = "Failed" ]; then
    terminal_phase="Failed"
fi

# Backfill is done. Lock-on-Complete VAP freezes spec the instant this
# PATCH returns, so there is no spec-change window between commit and the
# cleanup below. If the status PATCH fails, this execution exits non-zero and
# leaves the runtime + CronJob in place so a future run can retry safely.
echo "phase 3: backfill terminal ($terminal_phase); committing and cleaning up"
commit_ops="$(jq -nc --arg phase "$terminal_phase" --arg cc "$CONFIG_CHECKSUM" --arg cr "$CHECKSUM_FOR_REPLAYER" \
    '[{op: "add", path: "/status/phase", value: $phase},
      {op: "add", path: "/status/configChecksum", value: $cc},
      {op: "add", path: "/status/checksumForReplayer", value: $cr}]')"
replace_document_backfill "$(document_backfill "$status" "$status_message" "$status_json" "$previous_backfill")" \
    "$commit_ops"

delete_runtime_resources
delete_cronjob_with_preconditions || true
exit 0
