#!/usr/bin/env bash
set -euo pipefail

scripts_dir="$(dirname "$0")"
cloudwatch="$1/files/cloudwatch-dashboards"
grafana="$1/templates/resources"
mkdir -p "$cloudwatch" "$grafana"

python3 "$scripts_dir/generate-rfs-dashboards.py" \
  "$cloudwatch/reindex-from-snapshot-dashboard.json" "$grafana/rfsGrafanaDashboard.yaml"
python3 "$scripts_dir/generate-capture-replay-dashboard.py" columns "$cloudwatch/capture-replay-dashboard.json"
python3 "$scripts_dir/generate-capture-replay-grafana-dashboard.py" "$grafana/grafanaDashboard.yaml"
