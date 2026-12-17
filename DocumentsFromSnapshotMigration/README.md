# Documents from Snapshot Migration (RFS)

## What is this tool?

This tool exposes the underlying Reindex-From-Snapshot (RFS) core library in an executable that will migrate the documents from a specified snapshot to a target cluster.  Very briefly, the application will parse the contents of the specified snapshot, pick a shard from the snapshot, then extract the documents from the shard and move them to the target cluster.  After moving the contents of the shard, the application exits.  It is intended to be run iteratively until there are no more shards left to migrate.  The application keeps track of which shards have been moved by storing metadata in a special index on a coordinator cluster.  By default (when `--coordinator-host` is not provided), the target cluster is used for coordination.  When `--coordinator-host` is specified, a separate cluster handles coordination, isolating that traffic from the target.  This metadata enables many instances of the application to run simultaneously, determining which instance migrates which shard, reducing duplicated work, and retrying failures.  You can read a lot more about this in [the RFS Design Doc](../RFS/docs/DESIGN.md).

The snapshot the application extracts the documents from can be local or in S3.  You'll need network access to the target cluster because the application uses the standard REST API on the cluster to ingest the extracted documents.

## How to use the tool

Run the worker locally with Gradle. The examples use an Elasticsearch 7.10 snapshot. Set `--source-version` to the version that created your snapshot.

### S3 Snapshot

From the root directory of the repo, run a CLI command like so:

```shell
./gradlew DocumentsFromSnapshotMigration:run --args="\
  --source-version ES_7_10 \
  --snapshot-name reindex-from-snapshot \
  --s3-local-dir /tmp/s3_files \
  --s3-repo-uri s3://your-s3-uri \
  --s3-region us-fake-1 \
  --lucene-dir /tmp/lucene_files \
  --disable-failed-document-stream \
  --target-host http://hostname:9200"
```

In order for this succeed, you'll need to make sure you have valid AWS Credentials in your key ring (~/.aws/credentials) with permission to operate on the S3 URI specified

### On-Disk Snapshot

From the root directory of the repo, run a CLI command like so:

```shell
./gradlew DocumentsFromSnapshotMigration:run --args="\
  --source-version ES_7_10 \
  --snapshot-name reindex-from-snapshot \
  --snapshot-local-dir /snapshot \
  --lucene-dir /tmp/lucene_files \
  --disable-failed-document-stream \
  --target-host http://hostname:9200"
```

### Handling Auth

If your target cluster has basic auth enabled on it, you can supply those credentials to the tool via the CLI:

```shell
./gradlew DocumentsFromSnapshotMigration:run --args="\
  --source-version ES_7_10 \
  --snapshot-name reindex-from-snapshot \
  --s3-local-dir /tmp/s3_files \
  --s3-repo-uri s3://your-s3-uri \
  --s3-region us-fake-1 \
  --lucene-dir /tmp/lucene_files \
  --disable-failed-document-stream \
  --target-host http://hostname:9200 \
  --target-username <user> \
  --target-password <pass>"
```

### Limiting the amount of disk space used

In order to migrate documents from the snapshot, RFS first needs to have a local copy of the raw contents of the shard on disk.  If you're using a local snapshot, that's taken care of; but if your snapshot is in S3, RFS first downloads the portion of the snapshot related to that shard.  Either way, RFS then unpacks the raw shard stored in your snapshot into a viable Lucene Index in order to be able to pull the documents from it.  This means that, for the current design, you can estimate the total amount of disk space migrating a shard will require as ~2x the size of the data in the shard.

If you have some shards larger than the hosts running this tool can handle, you can set a maximum shard size as a CLI option.  In this case, the tool will reject shards larger than the specified size.  

Add `--max-shard-size-bytes 50000000000` to limit the size of the shards.

To see the default shard size, use the `--help` CLI option:

```shell
./gradlew DocumentsFromSnapshotMigration:run --args='--help'
```

## Arguments
| Argument                          | Description                                                                                                                                              |
|-----------------------------------|:---------------------------------------------------------------------------------------------------------------------------------------------------------|
| --source-version                  | The version of the cluster that created the snapshot (for example, `ES_7_10`). |
| --snapshot-name                   | The name of the snapshot to migrate                                                                                                                      |
| --snapshot-local-dir              | The absolute path to the directory on local disk where the snapshot exists                                                                               |
| --s3-local-dir                    | The absolute path to the directory on local disk to download S3 files to                                                                                 |
| --s3-repo-uri                     | The S3 URI of the snapshot repo, like: s3://my-bucket/dir1/dir2                                                                                          |
| --s3-region                       | The AWS Region the S3 bucket is in, like: us-east-2                                                                                                      |
| --lucene-dir                      | The absolute path to the directory where we'll put the Lucene docs                                                                                       |
| --failed-document-stream-s3-bucket | S3 bucket where documents that can't be written are recorded. This or `--disable-failed-document-stream` is required                                  |
| --disable-failed-document-stream  | Run without a failed document stream. This or `--failed-document-stream-s3-bucket` is required                                                             |
| --index-allowlist                 | Optional. List of index names to migrate (e.g. 'logs_2024_01, logs_2024_02'). Default: all non-system indices (e.g. those not starting with '.')         |
| --max-shard-size-bytes            | Optional. The maximum shard size, in bytes, to allow when performing the document migration. Default: 80 * 1024 * 1024 * 1024 (80 GB)                    |
| --initial-lease-duration          | Optional. The time that the first attempt to migrate a shard's documents should take. Default: PT10M                                                     |
| --max-lease-duration              | Optional. Upper bound on a shard's lease, which otherwise doubles each time the shard is picked up again after its lease expired. Default: P1D  |
| --bulk-response-timeout           | Optional. How long each bulk request waits for its response once sent before it's retried as unanswered. Just over the 300 s idle timeout common to load balancers in front of a cluster, so behind one a stuck bulk gets a 504 first. Default: PT310S |
| --max-document-size-bytes         | Optional. Document bodies bigger than this after transformation (or without a transform) are recorded in the failed document stream instead of being sent. Default: 0 (no limit)              |
| --otel-trace-collector-endpoint   | Optional. Endpoint (host:port or URL) for the OpenTelemetry Collector to which traces should be forwarded. Omit to disable trace export                  |
| --otel-metrics-collector-endpoint | Optional. Endpoint (host:port or URL) for the OpenTelemetry Collector to which metrics should be forwarded. Omit to disable metric export                |
| --target-host                     | The target host and port (e.g. http://localhost:9200)                                                                                                    |
| --target-username                 | The username for target cluster authentication                                                                                                           |
| --target-password                 | The password for target cluster authentication                                                                                                           |
| --target-aws-region               | The AWS region for the target cluster. Required if using SigV4 authentication                                                                            |
| --target-aws-service-signing-name | The AWS service signing name (e.g. 'es' for Amazon OpenSearch Service, 'aoss' for Amazon OpenSearch Serverless). Required if using SigV4 authentication  |
| --collection-routing              | Optional. JSON object mapping source indices to Serverless collections, e.g. '{"staticCollectionRouting": [{"sourceIndex": "shared-config", "collection": "common"}], "regexCollectionRouting": [{"sourceIndex": "(.+)-\\d{4}", "collection": "$1"}]}'. Requires SigV4 auth with service `aoss` |
| --documents-size-per-bulk-request | Optional. Maximum bulk request body size in bytes, including action metadata and newlines. A document exceeding the limit by itself is sent alone. 5–15 MB works well; keep it at or under the largest request the target accepts: its `http.max_content_length`, or a smaller limit set in front of it. Default: 10 MiB |
| --allowed-doc-exception-types     | Optional. Comma-separated list of document-level exception types to treat as successful operations. Enables idempotent migrations by allowing specific errors (e.g., 'version_conflict_engine_exception') to be treated as success. Default: none |

## Advanced Arguments

These arguments should be carefully considered before setting, can include experimental features, and can impact security posture of the solution. Tread with caution.

| Argument                    | Description                                                                                                          |
|-----------------------------|:---------------------------------------------------------------------------------------------------------------------|
| --disable-compression  | Flag to disable request compression for target cluster. Default: false                                               |
| --documents-per-bulk-request | The number of documents to be included within each bulk request sent. Default: no max (controlled by documents size) |
| --max-connections           | `M`, the most bulk requests in flight to the target at once (and so the most connections used for them). The in-flight limit starts at 1 and stays within [1/32, `M`], pacing requests below 1; see [The in-flight limit](../RFS/docs/BULK_TRAFFIC_CONTROL.md#the-in-flight-limit). Default: 10 |
| --target-insecure           | Flag to allow untrusted SSL certificates for target cluster. Default: false                                          |
| --coordinator-host          | The coordinator cluster host and port (e.g. http://localhost:9200). When provided, work coordination uses this cluster instead of the target cluster |
| --worker-instance-id        | Optional. A supervisor running one worker at a time on a dedicated hostname supplies a unique ID per launch to recover predecessor leases. Omit this when running independent workers on a shared host. |
| --coordinator-username      | Username for coordinator cluster basic authentication                                                                |
| --coordinator-password      | Password for coordinator cluster basic authentication                                                                |
| --coordinator-insecure      | Flag to allow untrusted SSL certificates for coordinator cluster. Default: false                                     |
| --coordinator-aws-region    | AWS region for coordinator cluster. Required if using SigV4 authentication for coordinator                           |
| --coordinator-aws-service-signing-name | AWS service signing name for coordinator (e.g. 'es' for Amazon OpenSearch Service). Required if using SigV4 for coordinator |
| --coordinator-retry-max-retries | Maximum number of retries when marking work items as completed on the coordinator. Default: 7                      |
| --coordinator-retry-initial-delay-ms | Initial delay in milliseconds for coordinator completion retries (doubles each attempt). Default: 1000       |
| --coordinator-retry-max-delay-ms | Maximum delay in milliseconds for any single coordinator completion retry. Default: 64000                       |
| --previous-snapshot-name    | Optional. Previous snapshot for a delta migration, in the same repository as `--snapshot-name`. The target must already contain its completed backfill. Requires `--delta-mode` |
| --delta-mode                | Optional. Delta snapshot migration mode. Requires `--previous-snapshot-name`. Use `UPDATES_AND_DELETES` to apply both kinds of changes in one session |

#### Coordinator Retry Behavior

These settings apply to coordinator work-item completion retries only and do not change target bulk indexing retry behavior. They are intended for transient coordinator outages such as pod restarts or evictions.

When `--coordinator-host` is provided, the tool uses that cluster for coordination. When omitted, the target cluster is used.

When RFS finishes migrating documents for a shard, it marks the work item as completed on the coordinator cluster. If the coordinator is temporarily unavailable during this step, RFS retries with an exponential backoff strategy. The retry parameters (`--coordinator-retry-max-retries`, `--coordinator-retry-initial-delay-ms`, `--coordinator-retry-max-delay-ms`) can be tuned for environments with longer coordinator restart times or for faster failure detection.

#### Work Coordination Mode (Orchestration)

When run via the migration workflow, the `useTargetClusterForWorkCoordination` option in `documentBackfillConfig` controls whether the orchestration deploys a dedicated coordinator cluster and passes `--coordinator-host` to this tool automatically.

| Value | Behavior                                                                                                         | Default |
|-------|------------------------------------------------------------------------------------------------------------------|---------|
| `false` | Deploys a dedicated single-node OpenSearch coordinator cluster, managed automatically for the migration lifetime. The orchestration passes `--coordinator-host` to this tool and tears down the coordinator on completion. | ✔️ |
| `true` | Uses the target OpenSearch cluster for work coordination (no `--coordinator-host` is passed).                    | |

The dedicated coordinator (`false`) isolates coordination traffic from the target cluster,
preventing work-coordination writes from competing with bulk indexing. Set to `true` when
the overhead is acceptable on the target cluster.

See the [orchestrationSpecs schema](../orchestrationSpecs/packages/schemas/src/userSchemas.ts) for the full configuration reference.

#### Early Checkpoint Before Lease Expiry

Workers checkpoint in the lease-timeout path before hard lease expiry.

Lease-timeout trigger:
- `checkpointTriggerTime = max(leaseDuration * 0.75, leaseDuration - PT4M30S)`

Behavior at trigger time:
- Cancel active shard migration work in the current process.
- Capture the latest progress cursor.
- Persist handoff metadata on the coordinator (`successor_items` + successor work item creation + parent completion).
- Exit the worker so another worker can reclaim and continue remaining work.

Why this exists:
- Reduces the risk of losing in-memory progress when coordinator connectivity drops near lease expiry.
- Provides extra time for coordinator retry/backoff to succeed before the hard lease boundary.
- Retry backoff waits in the lease-timeout path are deadline-bounded by the original lease expiry. A retry will not begin a new backoff sleep if it would exceed the lease boundary.

Dedicated coordinator outage example (PT60S lease):
- `t=0s`: worker starts migrating shard docs
- `t=40s`: coordinator becomes unavailable
- `t=45s`: early checkpoint/cancel trigger fires (`max(60s*0.75, 60s-270s)=45s`)
- `t=45s+`: coordinator retry logic attempts to persist handoff metadata
- `t=48s`: coordinator recovers; retry can succeed and persist `successor_items`
- Next worker reclaims successor work item and continues remaining docs

### Exit Code Contract

Common RFS worker outcomes:

| Exit code | Meaning |
|-----------|---------|
| `0` | Worker completed its current unit of work and exited normally. |
| `2` | Worker exited from lease-timeout/handoff flow (`PROCESS_TIMED_OUT_EXIT_CODE`). This is expected in lease handoff scenarios. |
| `3` | Worker ran out of memory (`OUT_OF_MEMORY_EXIT_CODE`). |
| `4` | Unfinished work exists, but none is available to this worker (`NO_WORK_AVAILABLE_EXIT_CODE`). |
| `5` | The snapshot couldn't be read: its repository, index or shard metadata, or a blob (`SNAPSHOT_READ_FAILED_EXIT_CODE`). Not retriable; the reason, path and context are logged at ERROR first. |
| `6` | No unfinished work remains (`NO_WORK_LEFT_EXIT_CODE`). |
| `7` | The worker's memory tier has reached its lease cap (`TIER_OVER_LEASE_CAP_EXIT_CODE`). |
| `8` | A fatal JVM error other than out-of-memory ended the worker (`FATAL_ERROR_EXIT_CODE`). |

In orchestrated runs, treat `2` as a recoverable lease handoff.
Gradle's `run` task reports a nonzero worker exit as a build failure. For a script that branches on the worker's exit code, build the launcher with `./gradlew :DocumentsFromSnapshotMigration:installDist` and invoke `DocumentsFromSnapshotMigration/build/install/DocumentsFromSnapshotMigration/bin/DocumentsFromSnapshotMigration` directly.

### Example: Handling Target Conflicts

If a transformation causes exceptions on the target, either from existing docs or more than once processing, you can allow conflicts to be treated as success:

```shell
./gradlew DocumentsFromSnapshotMigration:run --args="\
  --source-version ES_7_10 \
  --snapshot-name reindex-from-snapshot \
  --snapshot-local-dir /snapshot \
  --lucene-dir /tmp/lucene_files \
  --disable-failed-document-stream \
  --target-host http://hostname:9200 \
  --allowed-doc-exception-types version_conflict_engine_exception"
```

The migration will treat these conflicts as successful operations instead of recording them as non-retryable document failures.

### Deleted and recreated source indices

A delta migration compares immutable segment identities within each source index
UUID and shard. If an index is deleted and recreated under the same name, its new UUID makes
the old segments deletions and the new segments additions, even when segment names
are reused or the shard count changes.

The recreated index uses one coordinated work item. In `UPDATES_AND_DELETES` mode,
all old document deletions must finish before new documents are written. Checkpoints
resume this ordered stream after an interruption by rereading and skipping completed
changes. RFS keeps the target index, preserving its settings, mappings and aliases.
One worker reads each old shard against an empty current snapshot, then each new
shard against an empty previous snapshot. Each shard is downloaded once per attempt;
temporary files and downloaded caches are released before reading the next shard.

This replacement behavior assumes target-managed internal versioning. Explicit
external versioning still enforces the target's version checks; a recreated source
index can reset document versions and cause conflicts.

### Document versioning

RFS uses target-managed internal versioning by default. Bulk actions omit both
`version` and `version_type`: a document at version 7 in the snapshot starts at
version 1 on an empty target. Repeated writes replace the content and increment
the target version, including when restoring an older snapshot.

RFS always reads the Lucene `_version` for indexed documents and exposes it to
transformations as `source_metadata._version`. Reading it does not enable external
versioning. The default path sends the original source bytes without parsing the
body into a Map.

External versioning is opt-in and accepts only a version greater than the target's
current version. Equal-version retries and attempts to replace newer target versions
produce `version_conflict_engine_exception`. These follow the normal non-retryable
document failure path, including failed-document records when configured.
To explicitly treat conflicts as successful operations, use
`--allowed-doc-exception-types version_conflict_engine_exception`. No versioning
mode automatically suppresses these failures.

`version_type` is a per-request concurrency policy, not persistent document
metadata. The snapshot's `_version` cannot reveal whether source writes used
`internal`, `external`, or `external_gte`. When external versioning is enabled, RFS
preserves the number regardless of how it was assigned. Ordinary ingestion after
backfill continues to increment the target version: a normal write after a
preserved version 7 becomes version 8.

The external modifier requires a snapshot version, a write version selected by an
earlier transformation, or a configured application version field. When RFS uses
server-generated IDs, it omits both the source ID and the explicit version.
Delete operations do not inherit snapshot versions: a delta snapshot contains
the previous document's version, not the deletion's version. Snapshot version
preservation applies to index operations; transformations producing create-only operations
must remove the explicit version. The bundled data-stream backing-index
transformation does this when it selects `op_type: "create"`.

The optional built-in Java modifier supports all three policies:

| `versionType` | Behavior |
|---|---|
| `internal` | Remove `version` and `version_type`; the target assigns or increments its own version. |
| `external` | Preserve the selected version; only higher versions overwrite. |
| `external_gte` | Preserve the selected version; equal or higher versions overwrite. |

#### Native Java versioning

`BulkVersioningTransformerProvider` is bundled in the standard image. To opt into
preserving snapshot versions with strict greater-than comparison, pass this inline
startup argument:

```shell
--doc-transformer-config '[{"BulkVersioningTransformerProvider":{"versionType":"external"}}]'
```

For equal-version replay, explicitly choose `external_gte`:

```shell
--doc-transformer-config '[{"BulkVersioningTransformerProvider":{"versionType":"external_gte"}}]'
```

This permits replacing different target content at the same version; older
versions still conflict. Allowlisting a conflict suppresses its failure record
without applying the rejected write.

No modifier is needed for the default internal behavior. To remove versioning
added by an earlier transformation, use:

```shell
--doc-transformer-config '[{"BulkVersioningTransformerProvider":{"versionType":"internal"}}]'
```

New target documents start at version 1. Existing documents increment
their current version; internal mode does not reset existing counters. The modifier
removes both `version` and `version_type`: OpenSearch rejects an explicit snapshot
version with internal versioning in bulk index requests, including when `version_type` is omitted.
Explicit `if_seq_no` and `if_primary_term` checks are preserved.

Keep the default internal mode when rolling back to an older snapshot and for
delta restores that can delete and reindex the same document ID.
Delta comparison operates on Lucene segments, so updates or segment merges can
produce such pairs. The target deletion advances the version, which can cause
the subsequent index operation to conflict under either external policy.
Internal mode restores the content using target-managed versions. Allowlisting
these conflicts does not restore a document whose index operation was rejected.

Declaring the modifier without `versionType` selects `external`; the modifier
itself is never applied by default. Unknown version types are rejected.

In either external mode, changing `versionType` preserves the selected action
version, including a value selected by an earlier transformation. If absent, it
falls back to the original snapshot version, allowing internal mode to be followed
by an external mode. Metadata changes do not parse document bodies. A chain composed entirely
of native `BulkOperationTransformer` implementations retains the source bytes through
metadata changes, serialization, and retries. Adding a JavaScript or other JSON
transformer uses the existing JSON path, in the configured order.

#### Application version fields

In either external mode, the modifier can replace the selected write version with a
field from `_source`:

```shell
--doc-transformer-config '[{"BulkVersioningTransformerProvider":{"versionType":"external_gte","versionField":"ext_version"}}]'
```

A string names a literal field, including any dots in its name. For a nested
field, use an array such as `"versionField": ["metadata", "revision"]`.
Selecting an application field parses the body but preserves its contents.
Missing or invalid values fail the transformation. `versionField` is ignored in
internal mode.

Versions must be integers or decimal strings from 0 through
`9223372036854775807` (`Long.MAX_VALUE`). The Java provider preserves the full
range, including integer values above JavaScript's precision limit.
Floating-point values and out-of-range strings such as `"92233720368547758070"`
are rejected. Bulk requests always write the version as a JSON integer.

Custom JSON transformations can read the original `source_metadata._version`.
`operation.version` is present only after a transformation selects a write version.
Both use decimal strings to preserve 64-bit precision. Keep these strings intact
when using JavaScript; conversion to `Number` can lose precision. Source metadata
is never emitted in bulk requests.

When preserving `Long.MAX_VALUE`, there is no higher valid version and a subsequent
internal increment can overflow. The default internal mode starts new target
documents at version 1 regardless of the snapshot version.

Version preservation does not order independent source and target write
histories. An old snapshot document at version 100 can overwrite a newly
ingested target document at version 1. Plan backfill and live-ingestion ordering
accordingly.

The native provider has a JUnit end-to-end test under the normal `test` task.
With Docker available, it creates a real OpenSearch snapshot and migrates it twice
using `external_gte`, verifying exact versions and no failed-document records.
The test is skipped when Docker is unavailable:

```shell
./gradlew :DocumentsFromSnapshotMigration:test --tests '*ExternalVersioningMigrationTest.nativeJavaTransformationReplaysSnapshot'
```

### Supported Exception Types

Common exception types that can be allowlisted:
- `version_conflict_engine_exception` - Document already exists with a different version
- Other OpenSearch/Elasticsearch document-level exception types as needed

**Note:** Use this feature carefully. Allowlisting exceptions means those errors will be silently treated as success, which may mask legitimate issues if used incorrectly.

## Logging

Log levels come from environment variables read by `log4j2.properties`. In a workflow, set them with
`documentBackfillConfig.logLevels`; see [Turning up logging](../docs/turningUpLogging.md). Set the maximum
request or response body included in each trace entry with `documentBackfillConfig.bulkRequestTraceMaxBytes`
or `--bulk-request-trace-max-bytes`; `0` logs complete bodies.

| Variable                       | Default | Controls                                                                 |
|--------------------------------|---------|--------------------------------------------------------------------------|
| `MIGRATIONS_ROOT_LOG_LEVEL`    | `info`  | Everything not listed below, including Netty and the AWS SDK.            |
| `FAILED_REQUESTS_LOGGER_LEVEL` | `info`  | The `FailedRequestsLogger` file of bulk requests that ran out of retries. |
| `BULK_REQUEST_TRACE_LOG_LEVEL` | `off`   | The `BulkRequestTrace` logger (below).                                   |

### Tracing bulk requests

`BULK_REQUEST_TRACE_LOG_LEVEL=trace` logs every bulk attempt as JSON on the console: attempt number, index,
operation count, request size before and after gzip, and the NDJSON request body (before gzip); then the status, latency, and response
body, or the exception when no response came back. It's off by default and costs nothing while off. It has its
own logger so that it can be turned on without tracing the root logger, which would also trace Netty and the
AWS SDK.

**The trace contains document contents and can grow rapidly.** Turn it on only where the logs may hold the
migrated data, use `bulkRequestTraceMaxBytes` to bound each body, and turn it off again when you're done.

## How bulk writes are paced

A worker writes as fast as the target accepts and backs off when it doesn't: an adaptive limit on requests in
flight, jittered retry waits, a shared retry budget, and splitting a failing batch to find a document responsible.
Throttles and failures that many requests see never fail a document; a document that fails on its own is recorded in
the failed document stream after a few retries, and nothing slows a flood of such failures. Every rule, setting,
metric and log line, and the contract for failed-document records, are specified in
[Bulk Traffic Control and Failure Handling in RFS](../RFS/docs/BULK_TRAFFIC_CONTROL.md).

Once a minute, while it has bulk activity, each worker logs a summary of its bulk traffic, at WARN while documents
are waiting on the target and at INFO otherwise
([example and metrics](../RFS/docs/BULK_TRAFFIC_CONTROL.md#metrics-and-logs)). Per-work-item totals are in the
committed metrics (`metrics.flowControl`).

## Committed metrics

Document Backfill commits source/target operations, request costs, terminal failures, and work-item
duration with each checkpoint, plus whole-shard snapshot counts on completion. Sum the committed ranges to measure completed
work, and use snapshot counts to validate the target even while the source keeps
ingesting. See [committed metrics](../docs/committedMetrics.md) for the published structure, existing coordinator archives, aggregation rules,
and full/delta target comparison requirements.
