# Kafka observability

Migration Assistant monitors only the Strimzi Kafka clusters that it creates
and manages. External Kafka clusters and Amazon MSK are outside this feature's
scope.

## Storage metrics and dashboards

The Prometheus/Grafana capture/replay dashboard shows:

- minimum, unweighted average, and maximum disk utilization across Kafka PVCs;
- disk utilization per PVC;
- available and provisioned bytes per PVC;
- **Estimated time until full** from the available-space trend over the
  configured lookback (six hours by default);
- inode utilization; and
- the kubelet/CSI abnormal-volume-health signal.

Utilization is defined consistently as:

```text
100 * (1 - available_bytes / capacity_bytes)
```

Maximum utilization is the primary cluster-level capacity-risk signal.
The CloudWatch capture/replay dashboard shows:

- capacity-weighted fleet disk utilization;
- free space for every Kafka PVC in GiB;
- fleet free, used, and capacity totals in GiB;
- capacity-weighted fleet inode utilization; and
- each PVC's kubelet/CSI abnormal-volume-health signal.

No Kafka PVC selection is required. The panels cover the complete
Migration Assistant-managed Kafka cluster. Per-volume legends are retained
only where they expose free-space imbalance or identify an abnormal volume.

CloudWatch `SEARCH` expressions return arrays of time series and cannot divide
the available array by the capacity array element-by-element. Fleet
utilization therefore reduces both arrays to totals before applying
`100 * (1 - available / capacity)`. The storage panels use conservative
five-minute windows and repeat-fill short per-volume scrape gaps before fleet
reduction, so an incomplete current minute does not look like capacity
disappeared.

The current dashboard represents the one managed Kafka cluster associated
with the Migration Assistant installation. If a future installation needs to
switch among multiple managed clusters, the selector should use a stable
migration, proxy, or Kafka-cluster identity carried by the metrics—not an
individual PVC.

Missing inode or health series mean the kubelet or CSI driver did not publish
those metrics. The dashboards do not convert missing series to zero usage or a
healthy value.

Prometheus and the Grafana dashboard are available whenever the standard
Migration Assistant metrics pipeline is enabled. They do not require
Alertmanager.

On EKS, the same metrics are also exported automatically to the
`OpenSearchMigrations` CloudWatch namespace whenever the standard metrics
pipeline is enabled. The CloudWatch metric identity is exactly:

```text
EKSClusterName, qualifier, namespace, persistentvolumeclaim
```

`pod`, `node`, and `device` are intentionally not CloudWatch dimensions for
PVC capacity metrics.

## How Kafka PVCs are identified

Prometheus does not classify a claim as Kafka merely because its name starts
with `data-`. Kubelet volume metrics are joined on `namespace` and
`persistentvolumeclaim` with `kube_persistentvolumeclaim_labels`. The matching
PVC must carry both allowlisted Strimzi labels:

- `strimzi.io/cluster`
- `strimzi.io/pool-name`

The Grafana Kafka PVC variable uses the same Strimzi-label source.

Migration Assistant currently creates one node pool named `dual-role`, whose
roles are both `controller` and `broker`. A separate controller-only storage
case is therefore inapplicable to the current managed topology. If separate
controller-only pools are added later, the selector must also consume broker
role information before this assumption can be removed.

CloudWatch cannot perform the Kubernetes label join. Its collector therefore
filters the Migration Assistant namespace using the current Strimzi
`dual-role` PVC naming forms:

```text
data-<cluster>-dual-role-<broker>
data-<volume>-<cluster>-dual-role-<broker>
```

This naming assumption applies only to Migration Assistant-managed Kafka and
must be revisited if the managed node-pool topology changes.

## Global storage policy

The global policy is configured with Helm percentages of capacity remaining
free:

```yaml
kafkaObservability:
  storage:
    warningFreePercent: 20
    criticalFreePercent: 10
    inodeFreePercent: 10
    forecastLookback: 6h
    projectedFillWarningHorizonHours: 24
    abnormalVolumeHealthAlerting: true
```

The critical free-space percentage must be lower than the warning percentage,
and all percentages must be between 0 and 100. Grafana and CloudWatch convert
the free-space thresholds to utilization colors; Prometheus and CloudWatch
alarms compare remaining free percentage directly.

## Prometheus storage alerts

Alertmanager and Kafka storage alerts are both disabled by default. Rules are
rendered only when both switches are enabled:

```yaml
kafkaObservability:
  prometheusAlerts:
    enabled: true

charts:
  kube-prometheus-stack:
    values:
      alertmanager:
        enabled: true
```

The rules cover warning and critical low free space, projected fill within the
configured horizon, low free inodes, and abnormal volume health. Dashboard
metrics continue to work when Alertmanager is disabled.

Migration Assistant does not create notification receivers or receiver
credentials. Configure the underlying `kube-prometheus-stack` Alertmanager
route and receivers for the customer's email, Slack, PagerDuty, or other
destination, and keep credentials in a customer-managed Kubernetes Secret.

## Disabling CloudWatch metrics and dashboards

CloudWatch export and the ACK-managed dashboards are enabled by default on
EKS. Customers who cannot use CloudWatch or do not want to publish custom
metrics can disable both while retaining Prometheus and Grafana:

```yaml
metrics:
  cloudWatch:
    enabled: false
```

This setting suppresses all CloudWatch metric exporters and removes the
Capture Replay and Reindex From Snapshot dashboard resources on upgrade. It
does not disable the ACK CloudWatch controller itself; customers can disable
the `ack-cloudwatch-controller` conditional package independently when they do
not need it for other resources.

## Broker JMX health

Broker JMX metrics are enabled by default for Migration Assistant-managed
Kafka. Prometheus scrapes the broker `PodMonitor`; on EKS, the standard metrics
collector also scrapes each local broker once per minute and exports the same
bounded metric set to CloudWatch. Grafana and CloudWatch panels cover:

- under-replicated and offline partitions;
- ISR expansion and shrink events;
- active-controller and KRaft quorum health;
- produce/fetch request errors and throttling;
- combined broker/controller request-handler utilization; and
- JVM heap, garbage collection, CPU, and process uptime.

The managed Kafka 4.2 deployment uses G1 garbage collection. The CloudWatch GC
panel names the three G1 collectors explicitly; a customer-supplied JVM
collector override requires corresponding dashboard changes.

Since Kafka 4.2 (KIP-1207), `RequestHandlerAvgIdlePercent` on combined-role
brokers is already a 0–1 fraction across the broker and controller pools. The
Grafana and CloudWatch utilization panels and the
`MigrationAssistantKafkaRequestHandlersSaturated` alert convert it to busy
percent directly.

Collection can be disabled explicitly:

```yaml
kafkaObservability:
  brokerMetrics:
    enabled: false
```

Managed Kafka resources reference the shipped JMX exporter ConfigMap through
`spec.kafka.metricsConfig`. When collection is disabled, the ConfigMap has no
rules and the broker `PodMonitor` is removed.

When collection is enabled, the exporter restricts its JMX query to the Kafka
and JVM object names used by the published metric rules. This avoids
enumerating unrelated broker MBeans on both the Prometheus and CloudWatch
scrape paths.

Broker alerts remain disabled independently. They render only when
Alertmanager, Kafka Prometheus alerts, and broker alerts are all enabled:

```yaml
kafkaObservability:
  prometheusAlerts:
    enabled: true
  brokerMetrics:
    alertsEnabled: true
charts:
  kube-prometheus-stack:
    values:
      alertmanager:
        enabled: true
```

The JMX rules restrict request metrics to produce and consumer/follower fetch
traffic and do not export topic or partition labels. CloudWatch uses
`EKSClusterName`, `qualifier`, `namespace`, `kafka_cluster`, and `pod`, adding
`request`, `error`, or `collector` only to the metrics that require them.
Migration Assistant does not expose Strimzi `kafkaExporter` through the
workflow schema initially; broker health is supplied by JMX while default
cardinality remains bounded.

## Broker node clock monitor

The replayer's broker-time heartbeat expiration is safe only while the clocks
of the Kafka brokers stay within the replayer's `maximumBackwardSkewSeconds`
(`S`) of each other; see
[Managed Fleet Capture Recovery §2.1](../../../docs/captureAndReplay/managedFleetCaptureRecovery.md#21-kafka-broker-clock-skew-requirement).
The replayer detects a violated bound only after the fact, and only when broker
timestamps on one partition move backward by more than `S`. A clock that is
wrong but corrected gradually is invisible to it.

The `kafka-clock-monitor` DaemonSet runs one pod on every node that can host a
Kafka broker: the Kafka workload pool, the shared pool in `shared` mode, or every
node when the custom EKS NodePools are disabled. Two brokers can be wrong in
opposite directions, so each pod flags its node once the node's clock is `S`/4
or more from true time, which leaves time to act before the brokers drift `S`
apart.

```yaml
kafkaObservability:
  clockMonitor:
    enabled: true
    maximumBackwardSkewSeconds: 5  # S; must match the replayer's setting
    timeServer: ""                 # valuesEks.yaml: "169.254.169.123"
    checkIntervalSeconds: 10
    consecutiveSkewedChecks: 3
```

Every `checkIntervalSeconds`, each pod checks its node's clock:

- With a `timeServer`, it measures the node's offset from that NTP server
  directly, keeping the shortest of three round trips, and adds half the round
  trip as uncertainty. On EKS the server is the Amazon Time Sync Service. The
  measurement decides the condition, because the kernel reports only the node
  time daemon's belief: after a clock jump, chrony can report the clock as
  synchronized for several minutes, until it polls its source again.
- Without a `timeServer`, the kernel's clock-synchronization state decides:
  an unsynchronized clock, or a maximum error of `S`/4 or more.

The result is the node's `ClockSkew` condition. It becomes `True` only after
`consecutiveSkewedChecks` checks in a row (3 by default, about 30 seconds) found
the clock `S`/4 or more off, so one bad measurement can't get a node replaced. A
check within `S`/4, or one without an answer from the time server, starts the
count again. It returns to `False` at the first check within `S`/4.

| Status | Reason | Meaning |
|---|---|---|
| `True` | `ClockOffsetExceeded` | The measured offset plus its uncertainty reached `S`/4. |
| `True` | `ClockUnsynchronized` | No time server: the kernel reports the clock unsynchronized, for example after it was set by hand. |
| `True` | `ClockErrorBoundExceeded` | No time server: the clock's maximum error reached `S`/4. |
| `False` | `ClockWithinBound` | The clock is within `S`/4. |
| `Unknown` | `TimeServerUnreachable` | The time server didn't answer three checks in a row. |
| `Unknown` | `ClockStateUnavailable` or `MonitorStopped` | The kernel state couldn't be read, or the monitor pod stopped (also briefly during a rollout). |

kube-state-metrics exports the condition as
`kube_node_status_condition{condition="ClockSkew"}`. When `metrics.enabled` is
true, each pod also sends these gauges, labeled with `node`, to the
OpenTelemetry collector on its own node over OTLP/HTTP (`otel-collector-local`). The collector forwards them to
Prometheus and, on EKS, to CloudWatch in the `OpenSearchMigrations` namespace.

| Metric | Unit | Meaning |
|---|---|---|
| `kafkaNodeClockOffset` | seconds | The node's clock minus the time server's. |
| `kafkaNodeClockOffsetUncertainty` | seconds | Half the measurement's round trip. |
| `kafkaNodeClockKernelMaxError` | seconds | The kernel's maximum clock error, kept by the node's time daemon. |
| `kafkaNodeClockKernelUnsynchronized` | 0 or 1 | 1 while the kernel reports the clock unsynchronized. |
| `kafkaNodeClockSkew` | 0 or 1 | 1 while the `ClockSkew` condition is `True`. |
| `kafkaNodeClockCheckUnknown` | 0 or 1 | 1 while the clock can't be checked. |

Prometheus appends the unit, for example `kafkaNodeClockOffset_seconds`.

The monitor runs without privileges: as a non-root user, with every Linux
capability dropped and a read-only root filesystem, because measuring and
reading the clock need none. Its service account may read nodes and patch node
status, and a `ValidatingAdmissionPolicy` limits those patches to the
`ClockSkew` condition of the node that the calling pod runs on. The API server
records that node in the pod's service-account token, so a pod can't claim
another node.

## Replacing nodes with a skewed clock

Restarting a broker whose node clock is wrong isn't enough, because the broker
can start again on the same node. When the chart creates the Karpenter
NodePools (`cluster.useCustomKarpenterNodePool`, set in `valuesEks.yaml`), a
single `kafka-clock-remediator` pod replaces a node whose `ClockSkew` condition
is `True` by deleting the node's Karpenter NodeClaim. Karpenter launches a
replacement node, drains the old one, and terminates it. The drain respects the
Kafka PodDisruptionBudget, so one broker moves at a time, and the broker
restarts on the new node with its own data volume.

Without Karpenter nothing would bring a removed node back, so the remediator
isn't installed and `ClockSkew` only raises an alert.

In `shared` mode (`workloadsNodePool.mode`), Kafka brokers share
`general-work-pool` with RFS workers, capture proxies and replayers, so the
remediator replaces only a node that runs a Kafka broker pod. In `isolated` mode
every node of the Kafka pool can be replaced.

```yaml
kafkaObservability:
  clockMonitor:
    remediation:
      enabled: true
      dryRun: false                # true or false; anything else fails the install
      checkIntervalSeconds: 10
      replacementCooldownMinutes: 10
      replacementBudget: 3
      replacementBudgetWindowHours: 24
```

`Unknown` never causes a replacement. The remediator also holds back, and logs
the reason, in these cases:

| Reason | When |
|---|---|
| `NotKarpenterManaged` | The flagged node has no NodeClaim in the Kafka NodePool. |
| `MonitorNotRunning` | The flagged node's `kafka-clock-monitor` pod isn't running and ready, so nothing keeps checking that node's clock and its condition could be out of date. |
| `NoKafkaBroker` | `shared` mode only: no Kafka broker pod runs on the flagged node. |
| `ReplacementInProgress` | A NodeClaim of the pool is being deleted. |
| `MostNodesFlagged` | More than half of the monitored nodes, and more than one, are flagged at once. The time source or `S` is the likelier cause. |
| `ReplacementBudgetExhausted` | `replacementBudget` replacements happened within the last `replacementBudgetWindowHours`. Replacing every broker's node didn't fix the clocks, so the cause is likely `S` or the time source. Set the budget to the broker count when that is larger than 3. |
| `Cooldown` | Less than `replacementCooldownMinutes` passed since the last replacement or since a node of the pool was created. |

The remediator records each replacement in the `kafka-clock-remediator-state`
ConfigMap before deleting the NodeClaim, so a restart doesn't reset the budget.
If the record can't be read or written, it deletes nothing. With `dryRun`, it
logs the replacements it would make, sends the deletions as server-side dry
runs, and keeps its budget in memory instead of the ConfigMap.

Its service account may list nodes, list and delete NodeClaims, list pods in
the release namespace (to find the monitor and broker pods), and read and patch
its state ConfigMap. A `ValidatingAdmissionPolicy` limits deletions to
NodeClaims of the Kafka NodePool.

## Clock alerts

The chart adds these Prometheus alerts when the clock monitor, `metrics.enabled`,
and the bundled kube-prometheus-stack (Prometheus and kube-state-metrics) are
enabled. Unlike the Kafka storage and broker alerts, they don't need
Alertmanager: Prometheus evaluates them and lists firing alerts on its Alerts
page. Enable and configure the kube-prometheus-stack Alertmanager to route
notifications, or set `kafkaObservability.clockMonitor.prometheusAlerts.enabled`
to `false` to omit them.

| Alert | Severity | Fires when |
|---|---|---|
| `MigrationAssistantKafkaNodeClockSkew` | warning | A node's `ClockSkew` condition is `True`. On Karpenter nodes the remediator replaces the node. |
| `MigrationAssistantKafkaNodeClockSkewPersisting` | critical | `ClockSkew` has stayed `True` for 15 minutes: the node wasn't replaced (no Karpenter, or the remediator held back) or the replacement didn't help. |
| `MigrationAssistantKafkaBrokerClocksApart` | critical | The measured offsets of the broker nodes are `S` or more apart. The replayer may have expired connection state too early, so treat the run's capture as compromised and start a fresh workflow with a new topic. |
| `MigrationAssistantKafkaNodeClockUnchecked` | warning | `ClockSkew` has been `Unknown` for 10 minutes, for example because the time server stopped answering. |
| `MigrationAssistantKafkaClockMonitorUnavailable` | warning | Monitor pods have been unavailable for 10 minutes. |

`MigrationAssistantKafkaBrokerClocksApart` uses the collector's last value for
each node, which the collector keeps for up to 5 minutes, so it can keep firing
for a few minutes after a skewed node was replaced.

### Testing the clock monitor on kind

`deployment/k8s/tests/kafkaClockMonitorTest.sh` runs in CI (the
`kafka-clock-monitor-k8s-test` job) and can run against any kind cluster created
with `deployment/k8s/tests/kafkaClockMonitor/kindConfig.yaml`:

```bash
kind create cluster --name clock-monitor --config deployment/k8s/tests/kafkaClockMonitor/kindConfig.yaml
deployment/k8s/tests/kafkaClockMonitorTest.sh
```

kind nodes share the host's clock, so the monitor measures against a fake NTP
server whose reported time the test shifts. Karpenter doesn't run on kind, so
the remediator acts on Node objects that no machine backs, owned by NodeClaims
of a minimal stand-in CRD. No kubelet runs the pods bound to those nodes, so the
test sets the status of their monitor and broker pods itself. The test refuses to run against a cluster that isn't
kind. It doesn't cover real node replacement, the Amazon Time Sync Service, or
metrics export.
