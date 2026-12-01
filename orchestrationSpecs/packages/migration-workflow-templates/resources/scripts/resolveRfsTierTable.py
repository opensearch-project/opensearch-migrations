"""Resolve the monitor and worker tier table when claiming an RFS session."""

import base64
import json
import os
import sys
from pathlib import Path

from kubernetes.utils.quantity import parse_quantity


def resolve_tiers(previous, configured, enabled):
    """Extend an existing ladder without changing the ordinal of a shard's next retry."""
    if not previous:
        return configured
    old_limit = parse_quantity(previous[-1])
    if parse_quantity(configured[-1]) < old_limit:
        raise ValueError("The backfill memory ceiling cannot decrease")
    if not enabled:
        return configured
    return previous + [size for size in configured if parse_quantity(size) > old_limit]


if __name__ == "__main__":
    config = json.loads(base64.b64decode(os.environ["CONSOLE_CONFIG_BASE64"]))
    scaling = config["backfill"]["reindex_from_snapshot"]["memory_scaling"]
    previous_cm = Path(sys.argv[1]).read_text().strip()
    previous = []
    if previous_cm:
        policy = json.loads(json.loads(previous_cm)["data"]["policy.json"])
        if policy.get("memoryScalingEnabled", True) and not scaling["enabled"]:
            raise ValueError("Memory scaling cannot be disabled once enabled")
        previous = policy["tierTable"]
    scaling["tiers"] = resolve_tiers(previous, scaling["tiers"], scaling["enabled"])
    Path(sys.argv[2]).write_text(json.dumps(scaling["tiers"]))
    print(base64.b64encode(json.dumps(config).encode()).decode())
