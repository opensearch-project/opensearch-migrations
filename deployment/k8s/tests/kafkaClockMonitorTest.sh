#!/usr/bin/env bash
# End-to-end test of the Kafka clock monitor and clock remediator on a kind cluster
# (docs/captureAndReplay/managedFleetCaptureRecovery.md section 2.1).
#
# kind nodes share the host's kernel clock, so the monitor measures against a fake NTP server whose
# reported time the test shifts. Karpenter doesn't run on kind, so the remediator acts on Node objects
# that no machine backs, owned by NodeClaims of a minimal stand-in CRD; deleting such a NodeClaim
# makes Kubernetes garbage-collect its Node, as Karpenter would remove the instance. No kubelet runs
# the pods bound to those Nodes either, so the test sets the status of their clock monitor and Kafka
# broker pods itself.
#
# Create the cluster with deployment/k8s/tests/kafkaClockMonitor/kindConfig.yaml. The script refuses
# to run against anything but a kind cluster, because it creates and deletes Nodes and a NodeClaim CRD.
#
# Environment: KUBE_CONTEXT (default kind-clock-monitor), TEST_NAMESPACE, HELM, CHART_DIR (default:
# stage the chart with deployment/k8s/stageHelmChart.sh), TEST_PYTHON_IMAGE.
set -euo pipefail

MIGRATIONS_REPO_ROOT_DIR="$(git rev-parse --show-toplevel)"
cd "${MIGRATIONS_REPO_ROOT_DIR}"

KUBE_CONTEXT="${KUBE_CONTEXT:-kind-clock-monitor}"
NAMESPACE="${TEST_NAMESPACE:-clock-monitor-test}"
HELM="${HELM:-helm}"
TEST_PYTHON_IMAGE="${TEST_PYTHON_IMAGE:-mirror.gcr.io/library/python:3.12-slim}"
TEST_DIR="deployment/k8s/tests/kafkaClockMonitor"
FAKE_LABEL="migrations.opensearch.org/clock-test"
FAKE_POOL="kafka-work-pool"
TIME_SERVER="fake-ntp.${NAMESPACE}.svc.cluster.local"
WORK_DIR="$(mktemp -d)"

k() { kubectl --context "${KUBE_CONTEXT}" "$@"; }

for command in kubectl jq "${HELM}"; do
  command -v "${command}" >/dev/null 2>&1 || { echo "Required command not found: ${command}" >&2; exit 1; }
done

# ---------------------------------------------------------------------------------------- safety
providers="$(k get nodes -o jsonpath='{range .items[*]}{.spec.providerID}{"\n"}{end}')"
if [[ -z "${providers}" ]] || grep -qv '^kind://' <<< "${providers}"; then
  echo "Refusing to run: context '${KUBE_CONTEXT}' isn't a kind cluster (every node needs a kind:// providerID)." >&2
  exit 1
fi
if k get crd nodeclaims.karpenter.sh >/dev/null 2>&1 \
    && [[ "$(k get crd nodeclaims.karpenter.sh -o jsonpath="{.metadata.labels.migrations\.opensearch\.org/clock-test}")" != "fake" ]]; then
  echo "Refusing to run: a NodeClaim CRD that this test didn't create already exists." >&2
  exit 1
fi

# ------------------------------------------------------------------------------------- helpers
cleanup() {
  # No kubelet runs the fake nodes' pods, so they could never finish a graceful deletion.
  k -n "${NAMESPACE}" delete pods -l "${FAKE_LABEL}=fake" --force --grace-period=0 --ignore-not-found \
    >/dev/null 2>&1 || true
  k delete namespace "${NAMESPACE}" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  for name in "${NAMESPACE}-kafka-clock-monitor" "${NAMESPACE}-kafka-clock-remediator"; do
    k delete validatingadmissionpolicybinding,validatingadmissionpolicy,clusterrolebinding,clusterrole "${name}" \
      --ignore-not-found >/dev/null 2>&1 || true
  done
  k delete nodes -l "${FAKE_LABEL}=fake" --ignore-not-found >/dev/null 2>&1 || true
  if k get crd nodeclaims.karpenter.sh >/dev/null 2>&1; then
    k delete nodeclaims -l "${FAKE_LABEL}=fake" --ignore-not-found >/dev/null 2>&1 || true
    k delete crd -l "${FAKE_LABEL}=fake" --ignore-not-found >/dev/null 2>&1 || true
  fi
  rm -rf "${WORK_DIR}"
}

diagnostics() {
  echo "=== Diagnostics" >&2
  k get nodes -o custom-columns='NODE:.metadata.name,CLOCKSKEW:.status.conditions[?(@.type=="ClockSkew")].status,REASON:.status.conditions[?(@.type=="ClockSkew")].reason' >&2 || true
  k get nodeclaims -l "${FAKE_LABEL}=fake" -o custom-columns='NAME:.metadata.name,NODE:.status.nodeName,DELETING:.metadata.deletionTimestamp' >&2 || true
  k -n "${NAMESPACE}" get pods -o wide >&2 || true
  for selector in app=fake-ntp app.kubernetes.io/name=kafka-clock-monitor app.kubernetes.io/name=kafka-clock-remediator; do
    echo "--- logs ${selector}" >&2
    k -n "${NAMESPACE}" logs -l "${selector}" --tail=40 --prefix >&2 || true
  done
  k -n "${NAMESPACE}" get configmap kafka-clock-remediator-state -o jsonpath='{.data}' >&2 2>/dev/null || true
  echo >&2
}

on_exit() {
  local status=$?
  if (( status != 0 )); then
    diagnostics
    echo "FAILED: Kafka clock monitor test" >&2
  fi
  cleanup
  exit "${status}"
}

wait_until() {
  local timeout="$1" description="$2"
  shift 2
  local deadline=$((SECONDS + timeout))
  until "$@"; do
    if (( SECONDS >= deadline )); then
      echo "Timed out after ${timeout}s waiting until ${description}" >&2
      return 1
    fi
    sleep 2
  done
  echo "ok: ${description}"
}

# Holds for the whole duration, failing as soon as the check stops passing.
holds_for() {
  local duration="$1" description="$2"
  shift 2
  local deadline=$((SECONDS + duration))
  while (( SECONDS < deadline )); do
    "$@" || { echo "Stopped holding: ${description}" >&2; return 1; }
    sleep 2
  done
  echo "ok: ${description} for ${duration}s"
}

clock_skew() {
  k get node "$1" -o jsonpath='{.status.conditions[?(@.type=="ClockSkew")].status}/{.status.conditions[?(@.type=="ClockSkew")].reason}'
}

workers_report() {
  local node
  for node in ${WORKERS}; do
    [[ "$(clock_skew "${node}")" == "$1" ]] || return 1
  done
}

set_ntp_mode() {
  k -n "${NAMESPACE}" exec deploy/fake-ntp -- sh -c "printf '%s' '$1' > /run/fake-ntp/mode"
  echo "fake NTP server mode: $1"
}

# Apply admission policies before the workloads they govern.
apply_rendered() {
  local file="$1"
  awk -v out="${file}" 'BEGIN { n = 0 } /^---$/ { n++; next } { print > (out "." n) }' "${file}"
  local part
  for part in "${file}".*; do
    if grep -q '^kind: ValidatingAdmissionPolicy' "${part}"; then k apply -f "${part}" >/dev/null; fi
  done
  sleep 2
  for part in "${file}".*; do
    if grep -q '^kind:' "${part}" && ! grep -q '^kind: ValidatingAdmissionPolicy' "${part}"; then
      k apply -f "${part}" >/dev/null
    fi
  done
}

render() {
  "${HELM}" template ma "${CHART_DIR}" --namespace "${NAMESPACE}" --kube-version 1.35.0 \
    --set metrics.enabled=false \
    --set-string "images.installer.repository=${TEST_PYTHON_IMAGE%:*}" \
    --set-string "images.installer.tag=${TEST_PYTHON_IMAGE##*:}" \
    --set-string "kafkaObservability.clockMonitor.timeServer=${TIME_SERVER}" \
    --set kafkaObservability.clockMonitor.checkIntervalSeconds=2 \
    "$@"
}

probe() {
  local pod="$1"
  shift
  k -n "${NAMESPACE}" exec -i "${pod}" -- python3 - "$@" < "${TEST_DIR}/policy_probe.py"
}

exists() { k get "$@" >/dev/null 2>&1; }
missing() { ! exists "$@"; }
log_has() { grep -q -- "$1" < <(k -n "${NAMESPACE}" logs deploy/kafka-clock-remediator); }

set_fake_clock_skew() {
  local now
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  k patch node "$1" --subresource=status --type=strategic -p "{\"status\":{\"conditions\":[{\"type\":\"ClockSkew\",\"status\":\"$2\",\"reason\":\"SetByTest\",\"message\":\"set by kafkaClockMonitorTest.sh\",\"lastHeartbeatTime\":\"${now}\",\"lastTransitionTime\":\"${now}\"}]}}" >/dev/null
}

# A pod bound to a fake node, reported Running and Ready.
create_fake_pod() {
  local name="$1" node="$2" labels="$3"
  jq -n --arg name "${name}" --arg node "${node}" --arg image "${TEST_PYTHON_IMAGE}" --argjson labels "${labels}" \
    '{apiVersion: "v1", kind: "Pod", metadata: {name: $name, labels: $labels},
      spec: {nodeName: $node, tolerations: [{operator: "Exists"}], containers: [{name: "fake", image: $image}]}}' \
    | k -n "${NAMESPACE}" create -f - >/dev/null
  set_fake_pod_ready "${name}" True
}

set_fake_pod_ready() {
  k -n "${NAMESPACE}" patch pod "$1" --subresource=status --type=merge \
    -p "{\"status\":{\"phase\":\"Running\",\"conditions\":[{\"type\":\"Ready\",\"status\":\"$2\"}]}}" >/dev/null
}

replacements_recorded() {
  k -n "${NAMESPACE}" get configmap kafka-clock-remediator-state -o jsonpath='{.data.replacements}' \
    | jq -r '[.[].node] | join(",")'
}

# ----------------------------------------------------------------------------------------- setup
cleanup
k wait --for=delete "namespace/${NAMESPACE}" --timeout=300s >/dev/null 2>&1 || true
WORK_DIR="$(mktemp -d)"
trap on_exit EXIT

CHART_DIR="${CHART_DIR:-$(deployment/k8s/stageHelmChart.sh)}"
WORKERS="$(k get nodes -l '!node-role.kubernetes.io/control-plane' -o jsonpath='{.items[*].metadata.name}')"
read -r -a WORKER_LIST <<< "${WORKERS}"
if (( ${#WORKER_LIST[@]} < 2 )); then
  echo "The test needs at least two worker nodes; found: ${WORKERS:-none}" >&2
  exit 1
fi

k create namespace "${NAMESPACE}" >/dev/null
k -n "${NAMESPACE}" create configmap fake-ntp-server --from-file="${TEST_DIR}/fake_ntp_server.py" >/dev/null
sed "s|\${TEST_PYTHON_IMAGE}|${TEST_PYTHON_IMAGE}|" "${TEST_DIR}/fakeNtpServer.yaml" | k -n "${NAMESPACE}" apply -f - >/dev/null
k -n "${NAMESPACE}" rollout status deploy/fake-ntp --timeout=300s >/dev/null
echo "ok: fake NTP server running"

# ----------------------------------------------------------------------------------- the monitor
echo "=== Clock monitor"
render --show-only templates/resources/kafkaClockMonitor.yaml > "${WORK_DIR}/monitor.yaml"
apply_rendered "${WORK_DIR}/monitor.yaml"
k -n "${NAMESPACE}" rollout status ds/kafka-clock-monitor --timeout=300s >/dev/null
scheduled="$(k -n "${NAMESPACE}" get ds kafka-clock-monitor -o jsonpath='{.status.desiredNumberScheduled}')"
[[ "${scheduled}" == "${#WORKER_LIST[@]}" ]] || { echo "Expected one monitor pod per worker, got ${scheduled}" >&2; exit 1; }
echo "ok: one monitor pod on each of ${scheduled} workers"

wait_until 60 "every worker reports ClockSkew=False with the time server in sync" workers_report False/ClockWithinBound

set_ntp_mode -2
wait_until 60 "every worker reports ClockSkew=True when its clock is 2s ahead of the time server" \
  workers_report True/ClockOffsetExceeded
message="$(k get node "${WORKER_LIST[0]}" -o jsonpath='{.status.conditions[?(@.type=="ClockSkew")].message}')"
offset="$(sed -nE 's/.*offset ([+-][0-9.]+)s.*/\1/p' <<< "${message}")"
awk -v o="${offset}" 'BEGIN { exit !(o > 1.9 && o < 2.1) }' \
  || { echo "Expected a measured offset of about +2s: ${message}" >&2; exit 1; }
echo "ok: the condition reports the measured offset (${offset}s)"
[[ "${message}" == *"; 3 checks in a row" ]] \
  || { echo "Expected ClockSkew=True only after 3 skewed checks in a row: ${message}" >&2; exit 1; }
echo "ok: ClockSkew became True after 3 skewed checks in a row"

set_ntp_mode 0
wait_until 60 "every worker returns to ClockSkew=False" workers_report False/ClockWithinBound

set_ntp_mode 2
wait_until 60 "every worker reports ClockSkew=True when its clock is 2s behind the time server" \
  workers_report True/ClockOffsetExceeded

set_ntp_mode 1
wait_until 60 "a 1s offset, within S/4 = 1.25s, reports ClockSkew=False" workers_report False/ClockWithinBound
holds_for 10 "a 1s offset keeps reporting ClockSkew=False" workers_report False/ClockWithinBound

set_ntp_mode silent
wait_until 90 "every worker reports ClockSkew=Unknown while the time server doesn't answer" \
  workers_report Unknown/TimeServerUnreachable

set_ntp_mode 0
wait_until 60 "every worker returns to ClockSkew=False once the time server answers again" \
  workers_report False/ClockWithinBound

monitor_pod="$(k -n "${NAMESPACE}" get pods -l app.kubernetes.io/name=kafka-clock-monitor \
  --field-selector "spec.nodeName=${WORKER_LIST[0]}" -o jsonpath='{.items[0].metadata.name}')"
probe "${monitor_pod}" monitor "${WORKER_LIST[0]}" "${WORKER_LIST[1]}"
echo "ok: a monitor pod may patch only its own node's ClockSkew condition"

# -------------------------------------------------------------------------------- the remediator
echo "=== Clock remediator"
k apply -f "${TEST_DIR}/nodeClaimCrd.yaml" >/dev/null
k label crd nodeclaims.karpenter.sh "${FAKE_LABEL}=fake" --overwrite >/dev/null
k wait --for=condition=Established crd/nodeclaims.karpenter.sh --timeout=60s >/dev/null

# Nodes a, b and c are in the Kafka pool; node x is in another pool and must never be touched.
for spec in a:${FAKE_POOL} b:${FAKE_POOL} c:${FAKE_POOL} x:general-work-pool; do
  id="${spec%%:*}"
  pool="${spec#*:}"
  cat <<EOF | k create -f - >/dev/null
apiVersion: karpenter.sh/v1
kind: NodeClaim
metadata:
  name: clock-test-claim-${id}
  labels:
    karpenter.sh/nodepool: ${pool}
    ${FAKE_LABEL}: fake
status:
  nodeName: clock-test-node-${id}
EOF
  uid="$(k get nodeclaim "clock-test-claim-${id}" -o jsonpath='{.metadata.uid}')"
  cat <<EOF | k create -f - >/dev/null
apiVersion: v1
kind: Node
metadata:
  name: clock-test-node-${id}
  labels:
    migrations.opensearch.org/workload-pool: ${pool}
    ${FAKE_LABEL}: fake
  ownerReferences:
    - apiVersion: karpenter.sh/v1
      kind: NodeClaim
      name: clock-test-claim-${id}
      uid: ${uid}
spec:
  taints:
    - key: ${FAKE_LABEL}
      value: fake
      effect: NoSchedule
EOF
  set_fake_clock_skew "clock-test-node-${id}" False
done
echo "ok: fake Kafka-pool nodes a, b, c and another pool's node x"

# Each fake node gets a clock monitor pod. The pods carry the real monitor pods' labels, revision
# hash included, so the DaemonSet adopts them as up to date instead of replacing them.
monitor_labels="$(k -n "${NAMESPACE}" get pod "${monitor_pod}" -o json \
  | jq -c --arg key "${FAKE_LABEL}" '.metadata.labels + {($key): "fake"}')"
for id in a b c x; do
  create_fake_pod "clock-test-monitor-${id}" "clock-test-node-${id}" "${monitor_labels}"
done
echo "ok: a running clock monitor pod on each fake node"

# Arguments: dryRun, and the workloadsNodePool.mode (default isolated).
deploy_remediator() {
  local dry_run="$1" mode="${2:-isolated}" require_broker=false
  [[ "${mode}" == shared ]] && require_broker=true
  render --set cluster.useCustomKarpenterNodePool=true \
    --set "workloadsNodePool.mode=${mode}" \
    --set kafkaObservability.clockMonitor.remediation.checkIntervalSeconds=2 \
    --set kafkaObservability.clockMonitor.remediation.replacementCooldownMinutes=0.05 \
    --set kafkaObservability.clockMonitor.remediation.replacementBudget=2 \
    --set "kafkaObservability.clockMonitor.remediation.dryRun=${dry_run}" \
    --show-only templates/resources/kafkaClockRemediator.yaml > "${WORK_DIR}/remediator.yaml"
  grep -q "value: \"${dry_run}\"" <(grep -A1 'name: DRY_RUN' "${WORK_DIR}/remediator.yaml") \
    || { echo "The rendered remediator doesn't have dryRun=${dry_run}" >&2; exit 1; }
  apply_rendered "${WORK_DIR}/remediator.yaml"
  k -n "${NAMESPACE}" rollout status deploy/kafka-clock-remediator --timeout=300s >/dev/null
  wait_until 60 "the remediator (dryRun=${dry_run}, ${mode} pool) started" \
    log_has "event=clock_remediator_started.*dryRun=${dry_run} requireKafkaBroker=${require_broker}"
}

# Before the chart checked dryRun's type, --set dryRun=yes rendered a remediator that deleted for real.
if render --set cluster.useCustomKarpenterNodePool=true --set kafkaObservability.clockMonitor.remediation.dryRun=yes \
    --show-only templates/resources/kafkaClockRemediator.yaml >/dev/null 2>&1; then
  echo "The chart rendered a remediator with dryRun=yes" >&2
  exit 1
fi
echo "ok: the chart refuses dryRun=yes"

# A dry run must decide to replace a flagged node and delete nothing.
deploy_remediator true
set_fake_clock_skew clock-test-node-a True
wait_until 60 "a dry run decides to replace the flagged node" \
  log_has "event=clock_remediator_replacing node=clock-test-node-a .*dryRun=true"
holds_for 10 "the dry run leaves the NodeClaim in place" exists nodeclaim clock-test-claim-a
[[ -z "$(replacements_recorded 2>/dev/null)" ]] || { echo "A dry run recorded a replacement" >&2; exit 1; }
echo "ok: the dry run recorded nothing"

set_fake_clock_skew clock-test-node-a Unknown
deploy_remediator false
holds_for 10 "an Unknown clock doesn't replace the node" exists nodeclaim clock-test-claim-a

set_fake_pod_ready clock-test-monitor-a False
set_fake_clock_skew clock-test-node-a True
holds_for 10 "a flagged node whose clock monitor pod isn't ready isn't replaced" exists nodeclaim clock-test-claim-a
wait_until 30 "the remediator reports MonitorNotRunning" log_has "reason=MonitorNotRunning"

set_fake_pod_ready clock-test-monitor-a True
wait_until 60 "once its monitor pod is ready, the flagged node's NodeClaim is deleted" missing nodeclaim clock-test-claim-a
wait_until 60 "the flagged node is removed with its NodeClaim" missing node clock-test-node-a
[[ "$(replacements_recorded)" == "clock-test-node-a" ]] || { echo "Unexpected record: $(replacements_recorded)" >&2; exit 1; }
echo "ok: the replacement is recorded in kafka-clock-remediator-state"

set_fake_clock_skew clock-test-node-b True
set_fake_clock_skew clock-test-node-c True
holds_for 10 "with both remaining nodes flagged, neither is replaced" \
  exists nodeclaim clock-test-claim-b clock-test-claim-c
wait_until 30 "the remediator reports MostNodesFlagged" log_has "reason=MostNodesFlagged"

set_fake_clock_skew clock-test-node-c False
wait_until 60 "once only one node is flagged, it is replaced" missing nodeclaim clock-test-claim-b
[[ "$(replacements_recorded)" == "clock-test-node-a,clock-test-node-b" ]] \
  || { echo "Unexpected record: $(replacements_recorded)" >&2; exit 1; }

set_fake_clock_skew clock-test-node-c True
wait_until 30 "the remediator stops at its replacement budget of 2" log_has "reason=ReplacementBudgetExhausted"
holds_for 10 "a flagged node isn't replaced after the budget is used" exists nodeclaim clock-test-claim-c

if ! exists nodeclaim clock-test-claim-x || ! exists node clock-test-node-x; then
  echo "Another pool's NodeClaim or node was removed" >&2
  exit 1
fi
echo "ok: another pool's NodeClaim and node are untouched"

remediator_pod="$(k -n "${NAMESPACE}" get pods -l app.kubernetes.io/name=kafka-clock-remediator -o jsonpath='{.items[0].metadata.name}')"
probe "${remediator_pod}" remediator clock-test-claim-c clock-test-claim-x clock-test-node-x
exists nodeclaim clock-test-claim-c || { echo "A dry-run deletion removed a NodeClaim" >&2; exit 1; }
echo "ok: the remediator may delete only Kafka-pool NodeClaims, and its dry runs delete nothing"

# ---------------------------------------------------------------- the remediator, shared pool
# With workloadsNodePool.mode=shared, Kafka brokers share general-work-pool (node x's pool) with RFS
# workers, capture proxies and replayers, so only a node that runs a Kafka broker is replaced.
echo "=== Clock remediator in the shared pool"
k -n "${NAMESPACE}" patch configmap kafka-clock-remediator-state --type=merge -p '{"data":{"replacements":"[]"}}' \
  >/dev/null
deploy_remediator false shared
set_fake_clock_skew clock-test-node-x True
holds_for 10 "a flagged node without a Kafka broker isn't replaced" exists nodeclaim clock-test-claim-x
wait_until 30 "the remediator reports NoKafkaBroker" log_has "reason=NoKafkaBroker"

create_fake_pod clock-test-broker-x clock-test-node-x \
  "$(jq -nc --arg key "${FAKE_LABEL}" '{"strimzi.io/kind": "Kafka", "strimzi.io/broker-role": "true", ($key): "fake"}')"
wait_until 60 "once a Kafka broker runs on the flagged node, it is replaced" missing nodeclaim clock-test-claim-x
exists nodeclaim clock-test-claim-c || { echo "The shared-pool remediator removed a kafka-work-pool NodeClaim" >&2; exit 1; }
echo "ok: the shared-pool remediator leaves other pools' NodeClaims alone"

echo "PASSED: Kafka clock monitor test"
