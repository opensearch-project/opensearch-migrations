#!/usr/bin/env bash
set -euo pipefail

# Shell callers capture the chart path on stdout. Keep build diagnostics on stderr.
k8s_dir="$(cd "$(dirname "$0")" && pwd)"
"$k8s_dir/../../gradlew" -p "$k8s_dir" :deployment:k8s:stageMigrationAssistantHelmChart >&2
echo "$k8s_dir/build/helm-staging/migrationAssistantWithArgo"
