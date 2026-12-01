# Successive snapshot backfills

Declare a `backfill` with a `repeat` policy to create a baseline snapshot and then
apply changes from successive snapshots to the same target. Declare snapshot and
migration options once. The workflow generates the names and takes each new
snapshot after the preceding backfill and its approval finish.

The [complete example](../orchestrationSpecs/examples/successive-snapshots.yaml)
allows up to three rounds, stopping when snapshot lag is at most two minutes.
Configure its endpoints, snapshot repository, failed-document bucket,
authentication, and index selection for your deployment, then use the
workflow configuration and start commands:

```bash
workflow configure edit --stdin < successive-snapshots.yaml
workflow submit
```

`repoName` refers to `sourceClusters.source.snapshotInfo.repos.migration`.
Set `failedDocumentStream` to an S3 bucket or explicitly select `{type: disabled}`.

## Repeat policy

- `maxRuns` accepts positive integers up to JavaScript's safe integer limit
  (9,007,199,254,740,991) and counts the initial full backfill. Without `until`,
  the workflow completes exactly that many rounds. Only the current round is
  materialized, so increasing the budget does not expand the submitted plan.
- `until.snapshotLag` accepts positive durations such as `30s`, `2m`, `1h`, and
  `1d`. The monitor measures lag from snapshot start to observed backfill
  completion, including polling delay and any earlier metadata approval waits.
  The final backfill approval wait is excluded.
- Each `SnapshotMigration` records the round, lag and stop reason. When lag
  meets the target, the workflow skips subsequent snapshots and can start
  replay. Exhausting the budget first records `lagTargetNotMet` and fails.
- Generated labels are `backfill-1`, `backfill-2`, and so on. Snapshot names
  include the durable `DataSnapshot` UID, so retries use the same snapshot.
- Increase `maxRuns` to extend a policy before replay or other target writes
  start. Decreasing the budget or changing the lag target requires a reset.

Use `workflow approve step` for approvals. For unattended execution use
`skipApprovals: true`, or configure `documentBackfillConfig.skipApproval`,
`metadataMigrationConfig.skipEvaluateApproval`, and `metadataMigrationConfig.skipMigrateApproval` individually.

## Explicit snapshot sequences

Use `snapshotSequence` to choose the labels or to include externally managed
snapshots. Configure each label in `sourceClusters.source.snapshotInfo.snapshots`
and provide one document backfill configuration per label.

```yaml
snapshotMigrationConfigs:
  - fromSource: source
    toTarget: target
    snapshotSequence: [baseline, catchup]
    perSnapshotConfig:
      baseline:
        - metadataMigrationConfig: {}
          documentBackfillConfig:
            failedDocumentStream: {type: s3, bucket: migration-failures}
      catchup:
        - metadataMigrationConfig: {}
          documentBackfillConfig:
            failedDocumentStream: {type: s3, bucket: migration-failures}
```

All labels must use the same snapshot repository, document `indexAllowlist`,
collection routing and target. To use an external snapshot for a round, set
`externallyManagedSnapshotName` to a complete, immutable snapshot. Configure
traffic replay for an explicit sequence to depend on its final snapshot.

## Ordering, recovery and limits

Each delta uses one RFS session. Within a shard, deletes complete before
additions. Lucene segment merges can cause an unchanged document to be deleted
and re-added. A deleted and recreated index has a new source UUID: RFS treats its
old segments as deletions and its new segments as additions through the same diff.
One coordinated work item completes all old-shard deletions before writing any
replacement document, including when the recreated index has a different shard
count. RFS keeps the target index and its metadata. One worker processes the recreated
index one shard at a time, releasing files between shards. Resume rereads the ordered
stream and skips changes through the checkpoint.

Moving a document ID between shards via custom routing within the same index
UUID requires a fresh full backfill. A shard-count change without a new source
UUID is rejected in `UPDATES_AND_DELETES` mode. Explicit external versioning can
conflict when recreated source documents reset their versions; target-managed
internal versioning supports the replacement flow.

A round must complete without document errors and pass its approval gate before
the next snapshot begins. Each round runs in a separate child workflow; the
parent records its position before removing the completed child. Workflow status
and the live child count stay bounded as rounds accumulate. Snapshot and migration
resources retain their history, and storage usage grows with retained snapshots.
The supervisor retries transient Kubernetes errors and allows up to 20 workflow
retries across the sequence; a persistent failure requires resubmission.

The usual workflow status and approval commands include the active child.
Stopping the parent stops its child. Resubmission resumes the current round with
the same snapshot; resetting stops the sequence before removing its resources.
Reset removes resources in dependency order, so cleanup time grows with the number
of retained rounds.
Append new labels to extend an explicit sequence. To change
a delta's baseline, reset dependent rounds and rebuild the target from the baseline.

- Preserve document IDs and complete stored `_source` in both snapshots.
  Sequences reject server-generated IDs, source reconstruction and document
  transformations. Every destination collection must preserve source IDs.
- Retain both snapshots through retries. Provision worker disk and
  `maxShardSizeBytes` for the combined old and new shard sizes.
- Keep one migration configuration for the sequence's source and target.
  Avoid writes to migrated target documents until the sequence finishes.
  Removing a source index deletes its migrated documents while preserving the
  target index and target-only documents. Optional metadata migration uses
  its usual mapping and settings compatibility rules.
- Snapshots capture shards at different times. Stop source writes before the
  cutover snapshot or use capture and replay to account for subsequent writes.

To run RFS directly, pass `--previous-snapshot-name` and
`--delta-mode UPDATES_AND_DELETES`.
