{{/*
Replayer fatal-termination alerts need a rule-evaluating Prometheus and kube-state-metrics from the
bundled kube-prometheus-stack. They do not need Alertmanager: Prometheus evaluates the rules and
lists firing alerts without it, and notification routing stays the operator's choice.
*/}}
{{- define "migration.replayerAlertsEnabled" -}}
{{- $stack := (index .Values.charts "kube-prometheus-stack").values -}}
{{- if and .Values.replayerObservability.prometheusAlerts.enabled .Values.metrics.enabled
      (get .Values.conditionalPackageInstalls "kube-prometheus-stack")
      (dig "prometheus" "enabled" true $stack) (dig "kubeStateMetrics" "enabled" true $stack)
      (not (dig "prometheus" "agentMode" false $stack)) }}true{{ end -}}
{{- end -}}
