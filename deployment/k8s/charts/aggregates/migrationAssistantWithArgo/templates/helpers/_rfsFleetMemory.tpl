{{- define "migration.rfsFleetMemoryEnabled" -}}
{{- $stack := (index .Values.charts "kube-prometheus-stack").values -}}
{{- if and .Values.aws.configureAwsEksResources .Values.metrics.enabled .Values.metrics.cloudWatch.enabled
      .Values.metrics.serviceMonitor.enabled (get .Values.conditionalPackageInstalls "kube-prometheus-stack")
      (dig "prometheus" "enabled" true $stack) (dig "kubeStateMetrics" "enabled" true $stack)
      (not (dig "prometheus" "agentMode" false $stack))
      (eq 1 (int (dig "prometheus" "prometheusSpec" "shards" 1 $stack))) }}true{{ end -}}
{{- end -}}
