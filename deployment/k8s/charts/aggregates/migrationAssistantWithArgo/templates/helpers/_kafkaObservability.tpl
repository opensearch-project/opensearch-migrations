{{/*
Validate the global Kafka storage policy once from a template rendered in every
configuration. Helm values are intentionally percentages of capacity remaining
free; dashboards convert them to utilization only at presentation time.
*/}}
{{- define "migration.validateKafkaObservability" -}}
{{- $storage := .Values.kafkaObservability.storage -}}
{{- $warning := int $storage.warningFreePercent -}}
{{- $critical := int $storage.criticalFreePercent -}}
{{- $inode := int $storage.inodeFreePercent -}}
{{- if or (lt $warning 0) (gt $warning 100) -}}
  {{- fail "kafkaObservability.storage.warningFreePercent must be between 0 and 100" -}}
{{- end -}}
{{- if or (lt $critical 0) (gt $critical 100) -}}
  {{- fail "kafkaObservability.storage.criticalFreePercent must be between 0 and 100" -}}
{{- end -}}
{{- if ge $critical $warning -}}
  {{- fail "kafkaObservability.storage.criticalFreePercent must be lower than warningFreePercent" -}}
{{- end -}}
{{- if or (lt $inode 0) (gt $inode 100) -}}
  {{- fail "kafkaObservability.storage.inodeFreePercent must be between 0 and 100" -}}
{{- end -}}
{{- $forecastLookback := toString $storage.forecastLookback -}}
{{- if or (eq $forecastLookback "") (not (regexMatch "^([0-9]+y)?([0-9]+w)?([0-9]+d)?([0-9]+h)?([0-9]+m)?([0-9]+s)?([0-9]+ms)?$" $forecastLookback)) -}}
  {{- fail "kafkaObservability.storage.forecastLookback must be a Prometheus duration such as 6h" -}}
{{- end -}}
{{- if lt (int $storage.projectedFillWarningHorizonHours) 1 -}}
  {{- fail "kafkaObservability.storage.projectedFillWarningHorizonHours must be at least 1" -}}
{{- end -}}
{{- $clockMonitor := .Values.kafkaObservability.clockMonitor -}}
{{- if le (float64 $clockMonitor.maximumBackwardSkewSeconds) 0.0 -}}
  {{- fail "kafkaObservability.clockMonitor.maximumBackwardSkewSeconds must be positive" -}}
{{- end -}}
{{- if not (regexMatch "^[A-Za-z0-9.:_-]*$" (toString $clockMonitor.timeServer)) -}}
  {{- fail "kafkaObservability.clockMonitor.timeServer must be a host name or IP address" -}}
{{- end -}}
{{- if le (float64 $clockMonitor.checkIntervalSeconds) 0.0 -}}
  {{- fail "kafkaObservability.clockMonitor.checkIntervalSeconds must be positive" -}}
{{- end -}}
{{- if not (regexMatch "^[1-9][0-9]*$" (toString $clockMonitor.consecutiveSkewedChecks)) -}}
  {{- fail "kafkaObservability.clockMonitor.consecutiveSkewedChecks must be a whole number of at least 1" -}}
{{- end -}}
{{- /* A string such as "yes" must not mean a real run, so only a boolean is accepted. */}}
{{- if not (kindIs "bool" $clockMonitor.remediation.dryRun) -}}
  {{- $dryRun := $clockMonitor.remediation.dryRun -}}
  {{- fail (printf "kafkaObservability.clockMonitor.remediation.dryRun must be true or false, got the %s %q" (kindOf $dryRun) (toString $dryRun)) -}}
{{- end -}}
{{- if le (float64 $clockMonitor.remediation.checkIntervalSeconds) 0.0 -}}
  {{- fail "kafkaObservability.clockMonitor.remediation.checkIntervalSeconds must be positive" -}}
{{- end -}}
{{- if le (float64 $clockMonitor.remediation.replacementCooldownMinutes) 0.0 -}}
  {{- fail "kafkaObservability.clockMonitor.remediation.replacementCooldownMinutes must be positive" -}}
{{- end -}}
{{- if not (regexMatch "^[1-9][0-9]*$" (toString $clockMonitor.remediation.replacementBudget)) -}}
  {{- fail "kafkaObservability.clockMonitor.remediation.replacementBudget must be a whole number of at least 1" -}}
{{- end -}}
{{- if le (float64 $clockMonitor.remediation.replacementBudgetWindowHours) 0.0 -}}
  {{- fail "kafkaObservability.clockMonitor.remediation.replacementBudgetWindowHours must be positive" -}}
{{- end -}}
{{- end -}}
{{/*
The Kafka clock alerts need the clock monitor and its metrics, a rule-evaluating Prometheus, and
kube-state-metrics (for the ClockSkew condition) from the bundled kube-prometheus-stack. They don't
need Alertmanager: Prometheus evaluates them and lists firing alerts without it.
*/}}
{{- define "migration.kafkaClockAlertsEnabled" -}}
{{- $stack := (index .Values.charts "kube-prometheus-stack").values -}}
{{- $monitor := .Values.kafkaObservability.clockMonitor -}}
{{- if and $monitor.enabled $monitor.prometheusAlerts.enabled .Values.metrics.enabled
      (get .Values.conditionalPackageInstalls "kube-prometheus-stack")
      (dig "prometheus" "enabled" true $stack) (dig "kubeStateMetrics" "enabled" true $stack)
      (not (dig "prometheus" "agentMode" false $stack)) }}true{{ end -}}
{{- end -}}
{{/*
The workload NodePool that Kafka brokers are placed on, or "" when the custom EKS NodePools are
disabled and brokers use ordinary Kubernetes scheduling. provider-config publishes this value to
the workflows, and the Kafka clock monitor runs on the same nodes.
*/}}
{{- define "migration.kafkaNodePoolName" -}}
{{- if .Values.cluster.useCustomKarpenterNodePool -}}
{{- $sharedPoolName := .Values.workloadsNodePool.name | default "general-work-pool" -}}
{{- ternary .Values.workloadsNodePool.dedicatedPools.kafka.name $sharedPoolName (eq (.Values.workloadsNodePool.mode | default "isolated") "isolated") -}}
{{- end -}}
{{- end -}}

{{/*
One kubelet volume series per Migration Assistant-managed Kafka PVC. kubelet
identifies a volume only by namespace/name, so the series are filtered by the
Strimzi labels that kube-state-metrics exports for the claim.
Arguments: root (the chart context), metric (the kubelet_volume_stats_* name).
*/}}
{{- define "migration.kafkaPvcMetric" -}}
{{- $namespace := .root.Release.Namespace -}}
(max by (namespace, persistentvolumeclaim) ({{ .metric }}{job="kubelet",metrics_path="/metrics",namespace="{{ $namespace }}"}) and on (namespace, persistentvolumeclaim) max by (namespace, persistentvolumeclaim) (kube_persistentvolumeclaim_labels{namespace="{{ $namespace }}",label_strimzi_io_cluster!="",label_strimzi_io_pool_name!=""}))
{{- end -}}

{{/*
Percentage of capacity remaining free for each managed Kafka PVC.
Arguments: root, free (the free-quantity metric), total (the capacity metric).
*/}}
{{- define "migration.kafkaPvcFreePercent" -}}
({{ include "migration.kafkaPvcMetric" (dict "root" .root "metric" .free) }} / {{ include "migration.kafkaPvcMetric" (dict "root" .root "metric" .total) }}) * 100
{{- end -}}
