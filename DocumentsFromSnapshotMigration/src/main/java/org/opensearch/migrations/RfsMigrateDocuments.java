package org.opensearch.migrations;

import java.io.IOException;
import java.net.URI;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalInt;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BiFunction;
import java.util.function.Consumer;
import java.util.function.LongSupplier;
import java.util.function.Supplier;
import java.util.regex.Pattern;

import org.opensearch.migrations.arguments.ArgLogUtils;
import org.opensearch.migrations.arguments.ArgNameConstants;
import org.opensearch.migrations.bulkload.SnapshotExtractor;
import org.opensearch.migrations.bulkload.common.AzureRepo;
import org.opensearch.migrations.bulkload.common.CollectionRoutedTarget;
import org.opensearch.migrations.bulkload.common.DeltaMode;
import org.opensearch.migrations.bulkload.common.DocumentExceptionAllowlist;
import org.opensearch.migrations.bulkload.common.FatalErrors;
import org.opensearch.migrations.bulkload.common.FileSystemRepo;
import org.opensearch.migrations.bulkload.common.FilterScheme;
import org.opensearch.migrations.bulkload.common.GcsRepo;
import org.opensearch.migrations.bulkload.common.GcsUri;
import org.opensearch.migrations.bulkload.common.ObjectMapperFactory;
import org.opensearch.migrations.bulkload.common.OpenSearchClient;
import org.opensearch.migrations.bulkload.common.OpenSearchClientFactory;
import org.opensearch.migrations.bulkload.common.RepoUri;
import org.opensearch.migrations.bulkload.common.S3Repo;
import org.opensearch.migrations.bulkload.common.S3Uri;
import org.opensearch.migrations.bulkload.common.ServerlessCollectionRouting;
import org.opensearch.migrations.bulkload.common.SnapshotReadFailures;
import org.opensearch.migrations.bulkload.common.SourceRepo;
import org.opensearch.migrations.bulkload.common.http.ConnectionContext;
import org.opensearch.migrations.bulkload.common.retry.BulkFlowHeartbeat;
import org.opensearch.migrations.bulkload.common.retry.BulkFlowMetrics;
import org.opensearch.migrations.bulkload.common.retry.BulkFlowStats;
import org.opensearch.migrations.bulkload.lucene.FieldMappingContext;
import org.opensearch.migrations.bulkload.pipeline.DocumentMigrationBootstrap;
import org.opensearch.migrations.bulkload.pipeline.adapter.LuceneSnapshotSource;
import org.opensearch.migrations.bulkload.solr.SolrBackupLayout;
import org.opensearch.migrations.bulkload.solr.SolrMultiCollectionSource;
import org.opensearch.migrations.bulkload.solr.SolrShardPartition;
import org.opensearch.migrations.bulkload.tracing.IWorkCoordinationContexts;
import org.opensearch.migrations.bulkload.tracing.RfsContexts;
import org.opensearch.migrations.bulkload.tracing.WorkerPhase;
import org.opensearch.migrations.bulkload.workcoordination.CoordinateWorkHttpClient;
import org.opensearch.migrations.bulkload.workcoordination.DirtyLeaseSweeper;
import org.opensearch.migrations.bulkload.workcoordination.IWorkCoordinator;
import org.opensearch.migrations.bulkload.workcoordination.IWorkCoordinator.WorkItemAndDuration.WorkItem;
import org.opensearch.migrations.bulkload.workcoordination.LeaseExpireTrigger;
import org.opensearch.migrations.bulkload.workcoordination.OpenSearchWorkCoordinator;
import org.opensearch.migrations.bulkload.workcoordination.RetryJitter;
import org.opensearch.migrations.bulkload.workcoordination.ScopedWorkCoordinator;
import org.opensearch.migrations.bulkload.workcoordination.WorkCoordinatorFactory;
import org.opensearch.migrations.bulkload.workcoordination.WorkItemTimeProvider;
import org.opensearch.migrations.bulkload.worker.CompletionStatus;
import org.opensearch.migrations.bulkload.worker.ShardWorkPreparer;
import org.opensearch.migrations.bulkload.worker.WorkItemCursor;
import org.opensearch.migrations.cluster.SnapshotReaderRegistry;
import org.opensearch.migrations.jcommander.EnvVarParameterPuller;
import org.opensearch.migrations.jcommander.JsonCommandLineParser;
import org.opensearch.migrations.reindexer.faileddocumentstream.FailedDocumentStreamSink;
import org.opensearch.migrations.reindexer.faileddocumentstream.S3FailedDocumentStreamSink;
import org.opensearch.migrations.reindexer.metrics.WorkItemMetricsRecord;
import org.opensearch.migrations.reindexer.tracing.RootDocumentMigrationContext;
import org.opensearch.migrations.tracing.ActiveContextTracker;
import org.opensearch.migrations.tracing.ActiveContextTrackerByActivityType;
import org.opensearch.migrations.tracing.CompositeContextTracker;
import org.opensearch.migrations.tracing.OtelCollectorEndpoints;
import org.opensearch.migrations.tracing.RootOtelContext;
import org.opensearch.migrations.transform.IJsonTransformer;
import org.opensearch.migrations.transform.TransformationLoader;
import org.opensearch.migrations.transform.TransformerConfigUtils;
import org.opensearch.migrations.transform.TransformerParams;
import org.opensearch.migrations.utils.FileSystemUtils;
import org.opensearch.migrations.utils.ProcessHelpers;

import com.beust.jcommander.IStringConverter;
import com.beust.jcommander.IValueValidator;
import com.beust.jcommander.Parameter;
import com.beust.jcommander.ParameterException;
import com.beust.jcommander.ParametersDelegate;
import com.fasterxml.jackson.core.type.TypeReference;
import lombok.Getter;
import lombok.SneakyThrows;
import lombok.extern.slf4j.Slf4j;
import org.apache.logging.log4j.LogManager;
import org.slf4j.MDC;
import reactor.core.publisher.Hooks;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.s3.S3AsyncClient;

@Slf4j
public class RfsMigrateDocuments {
    @FunctionalInterface
    private interface CheckedRunnable {
        void run() throws Exception;
    }

    // Keeps the worker-phase gauge registered for the life of the process.
    @SuppressWarnings("unused")
    private static AutoCloseable workerPhaseGauge;
    public static final int PROCESS_TIMED_OUT_EXIT_CODE = 2;
    // Exit code 3 means out of memory: the JVM exits 3 on heap or metaspace OOM via
    // -XX:+ExitOnOutOfMemoryError, and the fatal-error policy (FatalErrors, wired into the uncaught
    // handler, Reactor hooks, and the HTTP/retry boundaries) does the same for OOMs thrown by library
    // code. The in-container supervisor records exit 3 as OOM evidence for the memory-tier
    // escalation. NO_WORK_LEFT therefore moved from 3 to 6 (script v3.2).
    public static final int OUT_OF_MEMORY_EXIT_CODE = FatalErrors.OUT_OF_MEMORY_EXIT_CODE;
    public static final int NO_WORK_AVAILABLE_EXIT_CODE = 4;
    // Keep harmonized with the metadata command's MigratorEvaluatorBase.SNAPSHOT_READ_FAILED_EXIT_CODE.
    public static final int SNAPSHOT_READ_FAILED_EXIT_CODE = 5;
    public static final int NO_WORK_LEFT_EXIT_CODE = 6;
    // Non-zero on purpose: the in-container supervisor sleeps 15-30s before relaunching, pacing
    // the re-checks while the pod stays Ready at a low pod-deletion-cost — exactly the pod a
    // monitor-driven scale-down should take.
    public static final int TIER_OVER_LEASE_CAP_EXIT_CODE = 7;
    // A non-OOM java.lang.Error (LinkageError, AssertionError, ...): fail fast, but the sweep must
    // release — never escalate — since a deterministic non-memory crash must not climb the ladder.
    public static final int FATAL_ERROR_EXIT_CODE = FatalErrors.FATAL_ERROR_EXIT_CODE;

    // Arbitrary value, increasing from 5 to 15 seconds due to prevalence of clock skew exceptions
    // observed on production clusters during migrations
    public static final int TOLERABLE_CLIENT_SERVER_CLOCK_DIFFERENCE_SECONDS = 15;
    public static final String LOGGING_MDC_WORKER_ID = "workerId";

    // Decrease successor nextAcquisitionLeaseExponent if shard setup takes less than 2.5% of total lease time
    // Increase successor nextAcquisitionLeaseExponent if shard setup takes more than 10% of lease total time
    private static final double DECREASE_LEASE_DURATION_SHARD_SETUP_THRESHOLD = 0.025;
    private static final double INCREASE_LEASE_DURATION_SHARD_SETUP_THRESHOLD = 0.1;

    public static final String DEFAULT_DOCUMENT_TRANSFORMATION_CONFIG = null;

    public static class DurationConverter implements IStringConverter<Duration> {
        @Override
        public Duration convert(String value) {
            return Duration.parse(value);
        }
    }

    public static class DeltaModeConverter implements IStringConverter<DeltaMode> {
        @Override
        public DeltaMode convert(String value) {
            try {
                return DeltaMode.valueOf(value.toUpperCase());
            } catch (IllegalArgumentException e) {
                throw new ParameterException("Invalid delta mode: " + value + ". Valid values are: " + 
                    String.join(", ", Arrays.stream(DeltaMode.values())
                        .map(Enum::name)
                        .toArray(String[]::new)));
            }
        }
    }

    public enum ServerGeneratedIdMode {
        AUTO,   // Auto-detect serverless TIMESERIES/VECTOR collections and enable
        ALWAYS, // Always use server-generated IDs
        NEVER   // Always preserve source IDs
    }

    public enum EmitDocTypeMode {
        AUTO, // Emit _type only when source is ES <= 6 and a doc transformer is configured
        ON,   // Always emit _type into bulk action-line metadata
        OFF   // Never emit _type
    }

    public static class Args {
        /** Default maximum documents per bulk batch. */
        static final int DEFAULT_MAX_DOCS_PER_BATCH = Integer.MAX_VALUE;
        /** Default maximum bytes per bulk batch (10 MiB). */
        static final long DEFAULT_MAX_BYTES_PER_BATCH = 10L * 1024 * 1024;
        /** Default number of concurrent batches in flight. */
        static final int DEFAULT_BATCH_CONCURRENCY = 10;

        @Parameter(
            names = {"--help", "-h"},
            help = true,
            description = "Displays information about how to use this tool")
        private boolean help;

        @Parameter(required = false,
            names = { "--snapshot-name", "--snapshotName" },
            description = "The name of the snapshot to migrate. Required when --source-type is SNAPSHOT.")
        public String snapshotName;

        @Parameter(required = false,
            names = { "--previous-snapshot-name", "--previousSnapshotName" },
            description = "Previous snapshot for delta migration, in the same repository as --snapshot-name. " +
                "The target must already contain its completed backfill. Requires --delta-mode."
        )
        public String previousSnapshotName = null;

        @Parameter(required = false,
            names = { "--delta-mode", "--deltaMode" },
            converter = DeltaModeConverter.class,
            description = "Delta snapshot migration mode. Requires --previous-snapshot-name. " +
                "Use UPDATES_AND_DELETES to apply both kinds of changes in one session."
        )
        public DeltaMode deltaMode = null;

        @Parameter(required = false,
            names = { "--repo-uri", "--s3-repo-uri", "--s3RepoUri", "--snapshot-local-dir", "--snapshotLocalDir", "--file-system-repo-path" },
            description = ("Repository URI. Schemes: file:///path, s3://bucket/path, gs://bucket/path, azure://account/container/path (or bare absolute path)"))
        public String repoUri = null;

        @Parameter(required = false,
            names = { "--local-dir", "--s3-local-dir", "--s3LocalDir", "--gcs-local-dir", "--gcsLocalDir" },
            description = ("The absolute path to the directory on local disk to download remote repo files to.  " +
                "Required for s3://, gs://, and azure:// repos."))
        public String localDir = null;

        @Parameter(required = false,
            names = { "--s3-region", "--s3Region" },
            description = ("The AWS Region the S3 bucket is in, like: us-east-2.  Required for s3:// repos."))
        public String s3Region = null;

        @Parameter(required = false,
            names = { "--endpoint", "--s3-endpoint", "--s3Endpoint" },
            description = ("Custom endpoint for the repository service (e.g. LocalStack for S3, fake-gcs-server for GCS, Azurite for Azure)"))
        public String endpoint = null;

        @Parameter(required = false,
            names = { ArgNameConstants.AZURE_STORAGE_ACCOUNT_KEY_ARG_KEBAB_CASE, ArgNameConstants.AZURE_STORAGE_ACCOUNT_KEY_ARG_CAMEL_CASE },
            description = "Optional. Storage account key for an azure:// repo. Mutually exclusive with --azure-storage-sas-token. "
                + "If neither is set, the ambient Azure identity is used.")
        public String azureStorageAccountKey = null;

        @Parameter(required = false,
            names = { ArgNameConstants.AZURE_STORAGE_SAS_TOKEN_ARG_KEBAB_CASE, ArgNameConstants.AZURE_STORAGE_SAS_TOKEN_ARG_CAMEL_CASE },
            description = "Optional. SAS token for an azure:// repo. Mutually exclusive with --azure-storage-account-key.")
        public String azureStorageSasToken = null;

        @Parameter(required = false,
            names = { "--lucene-dir", "--luceneDir" },
            description = "The absolute path to the directory where we'll put the Lucene docs. Required when --source-type is SNAPSHOT.")
        public String luceneDir;

        @Parameter(required = false,
            names = { "--clean-local-dirs", "--cleanLocalDirs" },
            description = "Optional. If enabled, deletes localDir and luceneDir before running. Default: false")
        public boolean cleanLocalDirs = false;

        @ParametersDelegate
        public ConnectionContext.TargetArgs targetArgs = new ConnectionContext.TargetArgs();

        @ParametersDelegate
        public ConnectionContext.CoordinatorArgs coordinatorArgs = new ConnectionContext.CoordinatorArgs();

        @Parameter(required = false,
            names = { "--index-allowlist", "--indexAllowlist" },
            description = ("Optional.  List of index names to migrate (e.g. 'logs_2024_01, logs_2024_02').  " +
                "Default: all non-system indices (e.g. those not starting with '.')"))
        public List<String> indexAllowlist = List.of();

        @Parameter(required = false,
            names = { "--max-shard-size-bytes", "--maxShardSizeBytes" },
            description = ("Optional. The maximum shard size, in bytes, to allow when " +
                "performing the document migration.  " +
                "Useful for preventing disk overflow.  Default: 80 * 1024 * 1024 * 1024 (80 GB)"))
        public long maxShardSizeBytes = 80 * 1024 * 1024 * 1024L;

        @Parameter(required = false,
            names = { "--initial-lease-duration", "--initialLeaseDuration" },
            converter = DurationConverter.class,
            description = "Optional. The time that the first attempt to migrate a shard's documents should take.  " +
                "If a process takes longer than this the process will terminate, allowing another process to " +
                "attempt the migration, but with double the amount of time than the last time.  Default: PT10M")
        public Duration initialLeaseDuration = Duration.ofMinutes(10);

        @Parameter(required = false,
            names = { "--max-lease-duration", "--maxLeaseDuration" },
            converter = DurationConverter.class,
            description = "Optional. Upper bound on a shard's lease. The lease doubles each time a shard is picked " +
                "up again after its lease expired; once the doubled lease would reach this value it stays at this " +
                "value. Must be at least --initial-lease-duration. Default: P1D")
        public Duration maxLeaseDuration = Duration.ofDays(1);

        @Parameter(required = false,
            names = { "--bulk-response-timeout", "--bulkResponseTimeout" },
            converter = DurationConverter.class,
            description = "Optional. How long each bulk request waits for its response once sent, before it is " +
                "retried as a request that got no response. The target keeps working on a bulk it has received, so " +
                "this should outlast the slowest bulk the target completes. Just over the 300 s idle timeout common " +
                "to load balancers in front of a cluster, so behind one a stuck request gets a 504 first. " +
                "Default: PT310S")
        public Duration bulkResponseTimeout = Duration.ofSeconds(310);

        @Parameter(
            required = false,
            names = { "--otel-trace-collector-endpoint", "--otelTraceCollectorEndpoint" },
            arity = 1,
            description = "Endpoint for the OpenTelemetry Collector to which traces should be forwarded. " +
                "Omit this option to disable trace export.")
        String otelTraceCollectorEndpoint;

        @Parameter(
            required = false,
            names = { "--otel-metrics-collector-endpoint", "--otelMetricsCollectorEndpoint" },
            arity = 1,
            description = "Endpoint for the OpenTelemetry Collector to which metrics should be forwarded. " +
                "Omit this option to disable metric export.")
        String otelMetricsCollectorEndpoint;

        @Parameter(required = false,
        names =  {"--documents-per-bulk-request", "--documentsPerBulkRequest"},
        description = "Optional.  The number of documents to be included within each bulk request sent. " +
            "Default " + DEFAULT_MAX_DOCS_PER_BATCH)
        int numDocsPerBulkRequest = DEFAULT_MAX_DOCS_PER_BATCH;

        @Parameter(required = false,
            names = { "--documents-size-per-bulk-request", "--documentsSizePerBulkRequest" },
            description = "Optional. The maximum bulk request body size in bytes, including action metadata and newlines. " +
                "A document that exceeds the limit by itself is sent alone. Default 10 MiB")
        long numBytesPerBulkRequest = DEFAULT_MAX_BYTES_PER_BATCH;

        @Parameter(required = false,
            names = { "--max-document-size-bytes", "--maxDocumentSizeBytes" },
            description = "Optional. Documents bigger than this many bytes are not sent to the target; they are " +
                "recorded in the failed document stream as document_too_large and the migration moves past them. " +
                "The limit applies to each document body after transformation, or to the original document body " +
                "when no transform is configured. It excludes bulk action metadata and NDJSON separators, so leave " +
                "room for that overhead under the target's request limit. Default: 0 (no limit)")
        long maxDocumentSizeBytes = 0;

        @Parameter(required = false,
            names = { "--bulk-request-trace-max-bytes", "--bulkRequestTraceMaxBytes" },
            description = "Optional. Maximum request or response body bytes included in each BulkRequestTrace " +
                "entry. 0 logs complete bodies. Default: 1 MiB")
        int bulkRequestTraceMaxBytes = OpenSearchClient.DEFAULT_BULK_TRACE_MAX_BYTES;

        @Parameter(required = false,
            names = {"--max-connections", "--maxConnections" },
            description = "Optional. M, the most bulk requests in flight to the target at once (and so the most " +
                "connections used for them). The limit L starts at 1; each success while L is in use adds 1 (1/L " +
                "above the threshold), each throttle multiplies it by a random 0.5-0.7, and it stays within [1/32, M], " +
                "pacing requests below 1. " +
                "Default: 10")
        int maxConnections = DEFAULT_BATCH_CONCURRENCY;

        @Parameter(required = false,
            names = { "--server-generated-ids" },
            description = "Optional. Controls document ID generation on target. " +
                "AUTO (default): auto-detect serverless TIMESERIES/VECTOR collections and enable server-generated IDs. " +
                "ALWAYS: always use server-generated IDs. " +
                "NEVER: always preserve source IDs (may fail on serverless TIMESERIES/VECTOR).")
        public ServerGeneratedIdMode serverGeneratedIds = ServerGeneratedIdMode.AUTO;

        @Parameter(required = false,
            names = { "--collection-routing", "--collectionRouting" },
            description = """
                Optional. JSON object mapping source indices to collections on an OpenSearch Serverless \
                per-account endpoint (<account-id>.aoss.<region>.on.aws), e.g. \
                {"staticCollectionRouting": [{"sourceIndex": "shared-config", "collection": "common"}], \
                "regexCollectionRouting": [{"sourceIndex": "(.+)-\\\\d{4}", "collection": "$1"}]}. \
                An exact static match wins, otherwise the first regex that matches the whole index name is used. \
                Requires SigV4 auth with service 'aoss'.""")
        public String collectionRouting;

        @Parameter(required = false,
            names = { "--source-version", "--sourceVersion" },
            converter = VersionConverter.class,
            description = ("Version of the source cluster. Required when --source-type is SNAPSHOT."))
        public Version sourceVersion;

        @Parameter(required = false,
            names = { "--session-name", "--sessionName" },
            description = "Name to disambiguate fleets of RFS workers running against the same target.  " +
                "This will be appended to the name of the index that is used for work coordination.",
            validateValueWith = IndexNameValidator.class)
        public String indexNameSuffix = "";

        // Defaults mirror OpenSearchWorkCoordinator.CompletionRetryConfig.DEFAULT
        // (defined again as literals because annotations require compile time constants)
        @Parameter(required = false,
            names = { "--coordinator-retry-max-retries" },
            description = "Optional. Maximum number of retries when marking work items as completed on the coordinator. Default: 7")
        public int coordinatorRetryMaxRetries = 7;

        @Parameter(required = false,
            names = { "--coordinator-retry-initial-delay-ms" },
            description = "Optional. Initial delay in milliseconds for coordinator completion retries (doubles each attempt). Default: 1000")
        public long coordinatorRetryInitialDelayMs = 1000;

        @Parameter(required = false,
            names = { "--coordinator-retry-max-delay-ms" },
            description = "Optional. Maximum delay in milliseconds for any single coordinator completion retry. Default: 64000")
        public long coordinatorRetryMaxDelayMs = 64_000;

        @Parameter(required = false,
            names = { "--emit-doc-type" },
            description = "Optional. Controls whether the ES _type field is propagated into bulk action-line metadata. " +
                "AUTO (default): emit _type only when the source is ES 6 or older AND a document transformer is " +
                "configured (e.g. TypeMappingSanitizationTransformerProvider for multi-type indices). " +
                "ON: always emit _type. OFF: never emit _type.")
        public EmitDocTypeMode emitDocType = EmitDocTypeMode.AUTO;

        @ParametersDelegate
        private DocParams docTransformationParams = new DocParams();

        @ParametersDelegate
        private VersionStrictness versionStrictness = new VersionStrictness();

        @ParametersDelegate
        ExperimentalArgs experimental = new ExperimentalArgs();

        @Parameter(required = false,
            names = { "--allowed-doc-exception-types", "--allowedDocExceptionTypes" },
            description = "Optional. Comma-separated list of document-level exception types that should be " +
                "treated as successful operations during bulk migration. This enables idempotent migrations by " +
                "allowing specific errors (e.g., 'version_conflict_engine_exception') to be treated as success " +
                "rather than failure. Example: --allowed-doc-exception-types version_conflict_engine_exception")
        public List<String> allowedDocExceptionTypes = List.of();

        @ParametersDelegate
        public FailedDocumentStreamArgs failedDocumentStreamArgs = new FailedDocumentStreamArgs();

        @Parameter(required = false,
            names = { "--worker-memory-tier", "--workerMemoryTier" },
            description = "Optional. The memory tier this worker's fleet runs at (an opaque integer; the worker " +
                "never inspects its own memory). Work items are matched to exactly this tier; tier 0 (the default) " +
                "also matches items that never gained the requiredMemoryTier field. Successor work items inherit " +
                "this tier. Normally injected as RFS_WORKER_MEMORY_TIER on the per-tier Deployment. Default: 0")
        public int workerMemoryTier = 0;

        @Parameter(required = false,
            names = { "--worker-instance-id", "--workerInstanceId" },
            description = "Optional. The supervisor supplies a unique id per launch when it runs one worker at a " +
                "time per hostname. This enables recovery of predecessor leases on that hostname. Without an " +
                "instance id, the worker uses a random UUID and skips predecessor lease recovery.")
        public String workerInstanceId = null;

        @Parameter(required = false,
            names = { "--predecessor-crashes", "--predecessorCrashes" },
            description = "Optional. How recent predecessor workers in this container died, as " +
                "<instanceId>=<exit code or OOMKilled>[,...]. Passed by the in-container supervisor. " +
                "The startup dirty-lease sweep escalates a dead predecessor's lease on OOM " +
                "(exit 3 or OOMKilled) and releases it at the same tier otherwise or when the holder isn't listed.")
        public String predecessorCrashes = null;

        @Parameter(required = false,
            names = { "--sweep-only", "--sweepOnly" },
            description = "Optional. Run the startup dirty-lease sweep (escalate or release leases that dead " +
                "predecessors in this pod left behind) and exit without acquiring work. The in-container " +
                "supervisor passes this when it is terminated between a worker crash and the next " +
                "worker launch. Requires --worker-instance-id.")
        public boolean sweepOnly = false;

        boolean hasSupervisorInstanceId() {
            return workerInstanceId != null && !workerInstanceId.isBlank();
        }
    }

    /**
     * Configuration for the durable failed document stream. Exactly one of the S3 bucket (stream on) or
     * {@code --disable-failed-document-stream} (stream off) is required, so terminal failures are never dropped
     * without the operator having chosen that.
     */
    public static class FailedDocumentStreamArgs {
        @Parameter(required = false,
            names = { "--failed-document-stream-s3-bucket" },
            description = "S3 bucket for durable failed document stream records. Either this or " +
                "--disable-failed-document-stream is required.")
        public String failedDocumentStreamS3Bucket = null;

        @Parameter(required = false,
            names = { "--disable-failed-document-stream" },
            description = "Run without a failed document stream: documents that can't be written are logged and " +
                "counted but not recorded, and retry exhaustion fails the work item. Either this or " +
                "--failed-document-stream-s3-bucket is required.")
        public boolean disableFailedDocumentStream = false;

        @Parameter(required = false,
            names = { "--failed-document-stream-s3-prefix" },
            description = "S3 key prefix under the failed document stream bucket. Records are written to " +
                "<prefix>/session=<sessionId>/worker=<workerId>/... Default: \"rfs-failed-document-stream/\".")
        public String failedDocumentStreamS3Prefix = "rfs-failed-document-stream/";

        @Parameter(required = false,
            names = { "--failed-document-stream-s3-region" },
            description = "AWS region for the failed document stream bucket. Defaults to the same region as --s3-region when present.")
        public String failedDocumentStreamS3Region = null;

        @Parameter(required = false,
            names = { "--failed-document-stream-s3-endpoint" },
            description = "Optional S3 endpoint override for failed document stream uploads (e.g. for localstack in tests).")
        public String failedDocumentStreamS3Endpoint = null;

        @Parameter(required = false,
            names = { "--failed-document-stream-session-id" },
            description = "Identifier for this RFS run; used as the S3 prefix that isolates this run's " +
                "failed document stream records from prior runs. Defaults to the Argo workflow UID when available.")
        public String failedDocumentStreamSessionId = null;

        @Parameter(required = false,
            names = { "--failed-document-stream-max-buffer-bytes" },
            description = "Maximum uncompressed bytes buffered in memory per target index before the failed document stream " +
                "rotates to a new S3 object. Bounds heap use when a shard produces a very large number of " +
                "terminal failures. Default 67108864 (64 MiB).")
        public long failedDocumentStreamMaxBufferBytes = S3FailedDocumentStreamSink.DEFAULT_MAX_BUFFER_BYTES;
    }

    public static class ExperimentalArgs {
        @Parameter(required = false,
            names = { "--enable-sourceless-migrations" },
            description = "Enable migration of indices that have _source disabled. When enabled, documents " +
                "are reconstructed from stored fields and doc_values instead of _source. " +
                "Without this flag, migration of sourceless indices will fail with an error.",
            arity = 0
        )
        public boolean enableSourcelessMigrations = false;

        @Parameter(required = false,
            names = { "--use-recovery-source" },
            description = "When enabled, treat the _recovery_source stored field (present in ES 7+ / OpenSearch " +
                "snapshots with soft-deletes) as _source. This field is transient and may not be present for " +
                "all documents, so results can be inconsistent. Use only when reconstruction from doc_values " +
                "and stored fields is insufficient.",
            arity = 0
        )
        public boolean useRecoverySource = false;

        @Parameter(required = false,
            names = { "--position-gap-stopword", "--positionGapStopword" },
            description = "Optional. Token used to fill skipped Lucene positions when reconstructing analyzed-text " +
                "fields from postings. ES preserves position increments for stop-word-filtered tokens (e.g. " +
                "\"i like the tree\" with stopword \"the\" indexes at positions 0,1,3 — position 2 is consumed " +
                "by \"the\" but the term itself is dropped). Without this flag the reconstructor joins on spaces " +
                "and OS re-tokenizes the document at consecutive positions [0,1,2], silently changing slop / " +
                "proximity / phrase semantics. The reconstructor splices this token into the gap so OS — assumed " +
                "to have the same token configured as a stopword — re-creates the original [0,1,3] postings while " +
                "indexing. The token MUST be on the target's stopword list or it leaks into search results; " +
                "'a' is a safe default for the english / standard analyzers. " +
                "Pass an empty string to opt out and fall back to the legacy multi-space behaviour. " +
                "Default: 'a'."
        )
        public String positionGapStopword = "a";
    }


    public static class IndexNameValidator implements IValueValidator<String> {
        @Override
        public void validate(String name, String value) throws ParameterException {
            final String REGEX_PATTERN = "[A-Za-z0-9-]*";
            if (!Pattern.compile(REGEX_PATTERN).matcher(value).matches()) {
                throw new ParameterException("Incoming value '" + value + "'did not match regex pattern " + REGEX_PATTERN);
            }
        }
    }

    @Getter
    public static class DocParams implements TransformerParams {
        public String getTransformerConfigParameterArgPrefix() {
            return DOC_CONFIG_PARAMETER_ARG_PREFIX;
        }
        private static final String DOC_CONFIG_PARAMETER_ARG_PREFIX = "doc";

        @Parameter(
                required = false,
                names = { "--" + DOC_CONFIG_PARAMETER_ARG_PREFIX + "-transformer-config-base64",
                        "--" + DOC_CONFIG_PARAMETER_ARG_PREFIX + "TransformerConfigBase64" },
                arity = 1,
                description = "Configuration of doc transformers.  The same contents as --doc-transformer-config but " +
                        "Base64 encoded so that the configuration is easier to pass as a command line parameter.")
        private String transformerConfigEncoded;

        @Parameter(
                required = false,
                names = { "--" + DOC_CONFIG_PARAMETER_ARG_PREFIX + "-transformer-config",
                        "--" + DOC_CONFIG_PARAMETER_ARG_PREFIX + "TransformerConfig" },
                arity = 1,
                description = "Configuration of doc transformers.  Either as a string that identifies the "
                        + "transformer that should be run (with default settings) or as json to specify options "
                        + "as well as multiple transformers to run in sequence.  "
                        + "For json, keys are the (simple) names of the loaded transformers and values are the "
                        + "configuration passed to each of the transformers.")
        private String transformerConfig;

        @Parameter(
                required = false,
                names = { "--" + DOC_CONFIG_PARAMETER_ARG_PREFIX + "-transformer-config-file",
                        "--" + DOC_CONFIG_PARAMETER_ARG_PREFIX + "TransformerConfigFile" },
                arity = 1,
                description = "Path to the JSON configuration file of doc transformers.")
        private String transformerConfigFile;
    }

    public static class NoWorkLeftException extends Exception {
        public NoWorkLeftException(String message) {
            super(message);
        }
    }

    public static void validateArgs(Args args) {
        try {
            args.targetArgs.setCollectionRouted(ServerlessCollectionRouting.fromJson(args.collectionRouting).isPresent());
        } catch (IllegalArgumentException e) {
            throw new ParameterException(e.getMessage(), e);
        }

        validateSourceArgs(args);
        if (args.maxLeaseDuration.compareTo(args.initialLeaseDuration) < 0) {
            throw new ParameterException("--max-lease-duration (" + args.maxLeaseDuration
                + ") must be at least --initial-lease-duration (" + args.initialLeaseDuration + ").");
        }
        if (args.bulkResponseTimeout.isZero() || args.bulkResponseTimeout.isNegative()) {
            throw new ParameterException("--bulk-response-timeout must be positive.");
        }
        if (args.maxDocumentSizeBytes < 0) {
            throw new ParameterException("--max-document-size-bytes must be 0 (no limit) or positive.");
        }
        if (args.bulkRequestTraceMaxBytes < 0) {
            throw new ParameterException("--bulk-request-trace-max-bytes must be 0 (no limit) or positive.");
        }
        if (args.workerMemoryTier < 0) {
            throw new ParameterException("--worker-memory-tier must be 0 or positive.");
        }
        if (args.workerInstanceId != null && !args.workerInstanceId.matches("[A-Za-z0-9.-]*")) {
            // The worker id is <hostname>_<instanceId>; the dirty-lease sweep splits on the last '_'.
            throw new ParameterException("--worker-instance-id may only contain letters, digits, '.' and '-'.");
        }
        if (args.sweepOnly && !args.hasSupervisorInstanceId()) {
            throw new ParameterException("--sweep-only requires --worker-instance-id.");
        }
        validateFailedDocumentStreamArgs(args.failedDocumentStreamArgs);
    }

    private static void validateSourceArgs(Args args) {
        // Solr backup path
        if (args.sourceVersion != null && args.sourceVersion.getFlavor() == Flavor.SOLR) {
            if (args.deltaMode != null || args.previousSnapshotName != null) {
                throw new ParameterException(
                    "--delta-mode and --previous-snapshot-name are not supported for Solr backup migration."
                );
            }
            if (args.repoUri == null) {
                throw new ParameterException(
                    "For Solr backup migration, provide --repo-uri with a file:// or s3:// scheme."
                );
            }
            var parsedUri = RepoUri.parse(args.repoUri);
            switch (parsedUri) {
                case RepoUri.S3RepoUri s -> {
                    if (args.localDir == null || args.s3Region == null) {
                        throw new ParameterException(
                            "For Solr backup migration with S3, --local-dir and --s3-region are required."
                        );
                    }
                }
                case RepoUri.FileRepoUri f -> { /* no additional arguments required */ }
                // Solr supports only file:// and s3:// for its backup location. Reject anything
                // else here rather than in buildSolrSourceFactory, which fails after the
                // migration has already started.
                case RepoUri.GcsRepoUri g -> throw new ParameterException(
                    "For Solr backup migration, provide --repo-uri with a file:// or s3:// scheme."
                );
                case RepoUri.AzureRepoUri a -> throw new ParameterException(
                    "For Solr backup migration, provide --repo-uri with a file:// or s3:// scheme."
                );
            }
            if (args.coordinatorArgs.host == null) {
                throw new ParameterException(
                    "When source version is SOLR, --coordinator-host must be provided for work coordination."
                );
            }
            return;
        }

        if (args.snapshotName == null) {
            throw new ParameterException("--snapshot-name is required when --source-type is SNAPSHOT.");
        }
        if (args.luceneDir == null) {
            throw new ParameterException("--lucene-dir is required when --source-type is SNAPSHOT.");
        }
        if (args.sourceVersion == null) {
            throw new ParameterException("--source-version is required when --source-type is SNAPSHOT.");
        }

        if (args.repoUri == null) {
            throw new ParameterException("--repo-uri is required.");
        }

        var parsedUri = RepoUri.parse(args.repoUri);
        switch (parsedUri) {
            case RepoUri.S3RepoUri s -> {
                if (args.localDir == null || args.s3Region == null) {
                    throw new ParameterException(
                        "If an s3 repo is being used, --s3-region and --local-dir must be set."
                    );
                }
            }
            case RepoUri.GcsRepoUri g -> {
                if (args.localDir == null) {
                    throw new ParameterException(
                        "If a GCS repo is being used, --local-dir must be set."
                    );
                }
            }
            case RepoUri.AzureRepoUri a -> {
                if (args.localDir == null) {
                    throw new ParameterException(
                        "If an Azure repo is being used, --local-dir must be set."
                    );
                }
                if (args.azureStorageAccountKey != null && args.azureStorageSasToken != null) {
                    throw new ParameterException(
                        "Supply either --azure-storage-account-key or --azure-storage-sas-token, not both."
                    );
                }
            }
            case RepoUri.FileRepoUri f -> { /* no additional arguments required */ }
        }
        
        // Validate delta mode parameters
        if (args.deltaMode != null) {
            if (args.previousSnapshotName == null) {
                throw new ParameterException(
                    "When --delta-mode is specified, --previous-snapshot-name must be provided."
                );
            }
            if (args.previousSnapshotName.isBlank()) {
                throw new ParameterException("--previous-snapshot-name must not be blank.");
            }
            if (args.serverGeneratedIds == ServerGeneratedIdMode.ALWAYS) {
                throw new ParameterException("Delta migration requires preserved source document IDs.");
            }
            if (args.experimental.enableSourcelessMigrations || args.experimental.useRecoverySource) {
                throw new ParameterException("Delta migration requires complete stored _source in both snapshots.");
            }
        } else if (args.previousSnapshotName != null) {
            throw new ParameterException(
                "When --previous-snapshot-name is specified, --delta-mode must be provided."
            );
        }

        // Validate coordinator args - the ConnectionContext constructor will validate auth param consistency,
        // but we log here if coordinator is enabled for visibility
        if (args.coordinatorArgs.isEnabled()) {
            log.atInfo().setMessage("Coordinator connection enabled with host: {}").addArgument(args.coordinatorArgs.host).log();
        }
    }

    @FunctionalInterface
    interface MigrationSourceFactory {
        CompletionStatus buildAndRun(
            IWorkCoordinator workCoordinator,
            LeaseExpireTrigger processManager,
            AtomicReference<WorkItemCursor> progressCursor,
            AtomicReference<Runnable> cancellationRunnableRef,
            WorkItemTimeProvider workItemTimeProvider,
            BiFunction<WorkItem, WorkItemCursor, Map<String, Object>> metricsReporter
        ) throws IOException, InterruptedException, NoWorkLeftException;
    }

    public static void main(String[] args) throws Exception {
        // -XX:+ExitOnOutOfMemoryError only covers OOMs the VM raises itself (heap, metaspace). Library
        // code throws its own OutOfMemoryError, e.g. when the direct-memory limit is reached; any
        // uncaught Error must end the process so the supervisor records it (exit 3 escalates, exit 8
        // releases). Reactive failures travel the onError channel rather than the stack, so the same
        // policy also guards dropped errors here and the HTTP/retry boundaries (see FatalErrors).
        Thread.setDefaultUncaughtExceptionHandler(fatalErrorExitHandler(Runtime.getRuntime()::halt));
        Hooks.onErrorDropped(error -> {
            FatalErrors.haltIfFatal(error);
            log.atWarn().setCause(error).setMessage("Dropped error (operator terminated before delivery)").log();
        });
        System.err.println("Starting program with: " + String.join(" ", ArgLogUtils.getRedactedArgs(args, ArgNameConstants.CENSORED_ARGS)));
        System.setProperty("log4j2.shutdownHookEnabled", "false");

        Args arguments = EnvVarParameterPuller.injectFromEnv(new Args(), "RFS_");
        var jCommander = JsonCommandLineParser.newBuilder().addObject(arguments).build();
        jCommander.parse(args);

        if (arguments.help) {
            jCommander.getJCommander().usage();
            return;
        }

        validateArgs(arguments);
        var workerId = resolveWorkerId(arguments);
        log.atInfo().setMessage("Starting RfsMigrateDocuments with workerId={}").addArgument(workerId).log();

        // Forward the position-gap stopword to the reconstruction layer via system property —
        // LuceneLeafReader.joinWithOffsets reads it from RfsTunables.positionGapStopword().
        // Done here (rather than threaded through DocumentMigrationBootstrap) to match the
        // existing tunables pattern for rfs.reader.parallelism, keeping the streaming-postings
        // hot path free of per-call config plumbing.
        if (arguments.experimental.positionGapStopword != null
                && !arguments.experimental.positionGapStopword.isBlank()) {
            System.setProperty(
                org.opensearch.migrations.bulkload.lucene.RfsTunables.POSITION_GAP_STOPWORD_PROP,
                arguments.experimental.positionGapStopword);
            log.atInfo().setMessage("Position-gap stopword filler enabled: '{}'")
                .addArgument(arguments.experimental.positionGapStopword).log();
        }

        if (arguments.cleanLocalDirs) {
            FileSystemUtils.deleteDirectories(arguments.localDir, arguments.luceneDir);
        }

        var context = makeRootContext(arguments, workerId);

        var targetConnectionContext = arguments.targetArgs.toConnectionContext();
        var targetClientFactory = new OpenSearchClientFactory(targetConnectionContext, arguments.maxConnections);
        OpenSearchClient targetClient = targetClientFactory.determineVersionAndCreate(
            arguments.numDocsPerBulkRequest, arguments.numBytesPerBulkRequest);
        var targetVersion = targetClient.getClusterVersion();

        // Build the failed document stream sink and attach it to the target client. The sink is closed in
        // the shutdown hook below; intermediate flushes happen per-shard in
        // DocumentMigrationBootstrap before completeWorkItem.
        var resolvedSessionId = resolveSessionId(arguments, workerId);
        var failedDocumentStreamSink = buildFailedDocumentStreamSink(arguments, workerId, resolvedSessionId);
        targetClient.setFailedDocumentStreamContext(failedDocumentStreamSink, resolvedSessionId, workerId);
        targetClient.setMaxDocumentSizeBytes(arguments.maxDocumentSizeBytes);
        targetClient.setBulkTraceMaxBytes(arguments.bulkRequestTraceMaxBytes);
        targetClient.setBulkResponseTimeout(arguments.bulkResponseTimeout);
        // Held for the life of the process: the meter keeps only a weak reference to the callback.
        workerPhaseGauge = context.makeWorkerPhaseGauge(arguments.workerMemoryTier);
        targetClient.setBulkFlowMetrics(BulkFlowMetrics.both(
            context.makeBulkFlowInstruments(targetClient.getBulkRetryBudget(), targetClient.getBulkInFlightLimit()),
            new BulkFlowHeartbeat(targetClient.getBulkRetryBudget(), targetClient.getBulkInFlightLimit())));
        logFailedDocumentStreamStatus(failedDocumentStreamSink, resolvedSessionId);

        var collectionRoutedTarget = buildCollectionRoutedTarget(arguments, targetClientFactory);
        boolean useServerGeneratedIds = resolveUseServerGeneratedIds(
            arguments.serverGeneratedIds, targetClientFactory, collectionRoutedTarget);
        if (useServerGeneratedIds && arguments.deltaMode != null) {
            throw new ParameterException("Delta migration requires a target that preserves source document IDs.");
        }

        var docTransformerConfig = TransformerConfigUtils.getTransformerConfig(arguments.docTransformationParams);
        if (docTransformerConfig != null) {
            log.atInfo().setMessage("Doc Transformations config string: {}")
                    .addArgument(docTransformerConfig).log();
        } else {
            log.atInfo().setMessage("No doc transformations configured; using raw-bytes fast path").log();
        }
        var transformationLoader = new TransformationLoader();
        Supplier<IJsonTransformer> docTransformerSupplier = docTransformerConfig == null
            ? null
            : () -> transformationLoader.getTransformerFactoryLoader(docTransformerConfig);

        boolean emitDocType = resolveEmitDocType(
            arguments.emitDocType, arguments.sourceVersion, docTransformerConfig);

        MigrationSourceFactory sourceFactory;
        if (arguments.sourceVersion != null && arguments.sourceVersion.getFlavor() == Flavor.SOLR) {
            sourceFactory = buildSolrSourceFactory(arguments, targetClient, docTransformerSupplier,
                useServerGeneratedIds, collectionRoutedTarget, context);
        } else {
            sourceFactory = buildElasticsearchSourceFactory(arguments, targetClient,
                docTransformerSupplier, useServerGeneratedIds, collectionRoutedTarget, emitDocType, context);
        }

        var coordinatorInfo = resolveCoordinatorConnection(arguments, targetConnectionContext, targetVersion);
        runMigration(workerId, arguments, coordinatorInfo, context, sourceFactory, failedDocumentStreamSink,
            targetClient::getBulkFlowSummary);
    }

    /** Returns null unless the target is collection-routed. */
    static CollectionRoutedTarget buildCollectionRoutedTarget(Args arguments, OpenSearchClientFactory targetClientFactory) {
        return ServerlessCollectionRouting.fromJson(arguments.collectionRouting)
            .map(routing -> new CollectionRoutedTarget(routing,
                collection -> requiresServerGeneratedIds(arguments.serverGeneratedIds, targetClientFactory, collection)))
            .orElse(null);
    }

    static boolean resolveUseServerGeneratedIds(
        ServerGeneratedIdMode mode,
        OpenSearchClientFactory targetClientFactory,
        CollectionRoutedTarget collectionRoutedTarget
    ) {
        return switch (mode) {
            case ALWAYS -> true;
            case NEVER -> false;
            // A collection-routed target decides per collection in CollectionRoutedTarget
            case AUTO -> {
                if (collectionRoutedTarget != null) {
                    yield false;
                }
                var collectionType = targetClientFactory.detectServerlessCollectionType();
                if (collectionType.requiresServerGeneratedIds()) {
                    log.atInfo().setMessage("Auto-enabling server-generated IDs for {} serverless collection").addArgument(collectionType).log();
                    yield true;
                }
                yield false;
            }
        };
    }

    /** Validate routing and delta ID preservation before any work item is created or acquired. */
    static void validateCollectionRouting(
        CollectionRoutedTarget collectionRoutedTarget,
        org.opensearch.migrations.bulkload.pipeline.source.DocumentSource documentSource,
        List<String> indexAllowlist,
        DeltaMode deltaMode
    ) {
        if (collectionRoutedTarget == null) {
            return;
        }
        var allowed = FilterScheme.filterByAllowList(indexAllowlist, FilterScheme.FilterContext.INDEX);
        var sourceIndices = documentSource.listCollections().stream().filter(allowed).toList();
        collectionRoutedTarget.validateSourceIndices(sourceIndices);
        if (deltaMode != null) {
            for (var sourceIndex : sourceIndices) {
                var collection = collectionRoutedTarget.collectionFor(sourceIndex);
                if (collectionRoutedTarget.requiresServerGeneratedIds(collection)) {
                    throw new ParameterException("Delta migration requires source document IDs, but target collection '"
                        + collection + "' uses server-generated IDs.");
                }
            }
        }
    }

    static boolean requiresServerGeneratedIds(
        ServerGeneratedIdMode mode,
        OpenSearchClientFactory targetClientFactory,
        String collection
    ) {
        return switch (mode) {
            case ALWAYS -> true;
            case NEVER -> false;
            case AUTO -> {
                var collectionType = targetClientFactory.detectServerlessCollectionType(collection);
                if (collectionType.requiresServerGeneratedIds()) {
                    log.atInfo().setMessage("Auto-enabling server-generated IDs for {} serverless collection {}")
                        .addArgument(collectionType).addArgument(collection).log();
                    yield true;
                }
                yield false;
            }
        };
    }

    private static void runMigration(
        String workerId,
        Args arguments,
        CoordinatorInfo coordinatorInfo,
        RootDocumentMigrationContext context,
        MigrationSourceFactory sourceFactory,
        FailedDocumentStreamSink failedDocumentStreamSink,
        Supplier<BulkFlowStats.Summary> bulkFlowSummary
    ) throws Exception {
        var workItemRef = new AtomicReference<IWorkCoordinator.WorkItemAndDuration>();
        var progressCursor = new AtomicReference<WorkItemCursor>();
        var cancellationRunnableRef = new AtomicReference<Runnable>();
        var workItemTimeProvider = new WorkItemTimeProvider();
        var completionRetryConfig = buildCompletionRetryConfig(arguments);
        var coordinatorFactory = new WorkCoordinatorFactory(
            coordinatorInfo.version(), arguments.indexNameSuffix, completionRetryConfig, arguments.maxLeaseDuration);
        var cleanShutdownCompleted = new AtomicBoolean(false);
        var metricsReporter = committedMetricsReporter(arguments.snapshotName,
            arguments.previousSnapshotName, arguments.deltaMode,
            workItemTimeProvider::freezeDurationMillis, bulkFlowSummary);

        try (var workCoordinator = coordinatorFactory.get(
                 new CoordinateWorkHttpClient(coordinatorInfo.connectionContext()),
                 TOLERABLE_CLIENT_SERVER_CLOCK_DIFFERENCE_SECONDS,
                 workerId,
                Clock.systemUTC(),
                workItemRef::set);
             var processManager = new LeaseExpireTrigger(
                w -> exitOnLeaseTimeout(
                        workItemRef,
                        workCoordinator,
                        w,
                        progressCursor,
                        workItemTimeProvider,
                        arguments.initialLeaseDuration,
                        arguments.maxLeaseDuration,
                        () -> Optional.ofNullable(cancellationRunnableRef.get()).ifPresent(Runnable::run),
                        cleanShutdownCompleted,
                        context.getWorkCoordinationContext()::createSuccessorWorkItemsContext,
                        context.getWorkCoordinationContext()::createReleaseWorkItemContext,
                        failedDocumentStreamSink, metricsReporter),
                Clock.systemUTC());) {
            // Startup dirty-lease sweep: if a predecessor process in this pod died holding a lease,
            // escalate (OOM) or release (anything else) the item before acquiring any work, using the
            // supervisor's report of how each predecessor died. The shutdown hook runs it too when
            // SIGTERM arrives before it finished, so a crashed predecessor's lease is never left behind.
            var startupSweepDone = new AtomicBoolean(false);
            CheckedRunnable startupSweep = () -> {
                sweepPredecessorLeases(arguments, workerId, workCoordinator, context);
                startupSweepDone.set(true);
            };
            Runtime.getRuntime().addShutdownHook(new Thread(() -> {
                Thread.currentThread().setName("Cleanup-Hook-Thread");
                log.atWarn().setMessage("Received shutdown signal. Trying to mark progress and shutdown cleanly.").log();
                if (!startupSweepDone.get()) {
                    try {
                        startupSweep.run();
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                    } catch (Exception e) {
                        log.atError().setCause(e).setMessage("Dirty-lease sweep during shutdown failed").log();
                    }
                }
                try {
                    Optional.ofNullable(cancellationRunnableRef.get()).ifPresent(Runnable::run);
                    executeCleanShutdownProcess(workItemRef, progressCursor, workCoordinator, cleanShutdownCompleted,
                            workItemTimeProvider, arguments.initialLeaseDuration, arguments.maxLeaseDuration,
                            context.getWorkCoordinationContext()::createSuccessorWorkItemsContext,
                            context.getWorkCoordinationContext()::createReleaseWorkItemContext,
                            failedDocumentStreamSink, metricsReporter);
                    log.atInfo().setMessage("Clean shutdown completed.").log();
                } catch (InterruptedException e) {
                    log.atError().setMessage("Clean exit process was interrupted: {}").addArgument(e).log();
                    Thread.currentThread().interrupt();
                } catch (Exception e) {
                    log.atError().setMessage("Could not complete clean exit process: {}").addArgument(e).log();
                } finally {
                    WorkerPhase.enter(WorkerPhase.Phase.EXITED);
                    // Close the failed document stream sink so any buffered records get flushed to S3 before
                    // the JVM exits. Safe to call even if completeWorkItem was never reached.
                    if (failedDocumentStreamSink != null) {
                        try {
                            failedDocumentStreamSink.close();
                        } catch (Exception e) {
                            log.atError().setCause(e).setMessage("Error closing failed document stream sink during shutdown").log();
                        }
                    }
                    LogManager.shutdown();
                }
            }));

            MDC.put(LOGGING_MDC_WORKER_ID, workerId);

            workCoordinator.setWorkerMemoryTier(arguments.workerMemoryTier);
            startupSweep.run();
            if (arguments.sweepOnly) {
                log.atInfo().setMessage("Sweep-only run finished; exiting without acquiring work").log();
                cleanShutdownCompleted.set(true);
                WorkerPhase.enter(WorkerPhase.Phase.EXITED);
                System.exit(0);
            }

            WorkerPhase.enter(WorkerPhase.Phase.ACQUIRING_WORK);
            var status = sourceFactory.buildAndRun(
                workCoordinator, processManager, progressCursor, cancellationRunnableRef, workItemTimeProvider,
                metricsReporter);
            cleanShutdownCompleted.set(true);
            WorkerPhase.enter(WorkerPhase.Phase.EXITED);
            // Close the failed document stream sink on the normal (WORK_COMPLETED) path too. This flushes
            // any buffered records and shuts down the sink's worker thread. The shutdown hook also closes
            // it, but only fires on JVM termination signals; the WORK_COMPLETED path returns from main()
            // without System.exit and relies on natural JVM shutdown, so we must release the sink here so
            // it can't delay exit (the sink worker is a daemon as a backstop, but closing is cleaner).
            if (failedDocumentStreamSink != null) {
                try {
                    failedDocumentStreamSink.close();
                } catch (Exception e) {
                    log.atWarn().setCause(e).setMessage("Error closing failed document stream sink after work completion").log();
                }
            }
            if (status == CompletionStatus.NOTHING_DONE) {
                log.atInfo().setMessage("Work exists but none available to this worker. Exiting with exit code " + NO_WORK_AVAILABLE_EXIT_CODE).log();
                System.exit(NO_WORK_AVAILABLE_EXIT_CODE);
            } else if (status == CompletionStatus.ALL_WORK_DRAINED) {
                log.atInfo().setMessage("No incomplete work remains anywhere. Exiting with exit code " + NO_WORK_LEFT_EXIT_CODE).log();
                System.exit(NO_WORK_LEFT_EXIT_CODE);
            } else if (status == CompletionStatus.LEASE_CAP_REACHED) {
                log.atInfo().setMessage("This tier's lease cap is reached; idling. Exiting with exit code " + TIER_OVER_LEASE_CAP_EXIT_CODE).log();
                System.exit(TIER_OVER_LEASE_CAP_EXIT_CODE);
            }
        } catch (NoWorkLeftException e) {
            log.atInfo().setMessage("No work left to acquire. Exiting with exit code " + NO_WORK_LEFT_EXIT_CODE).log();
            WorkerPhase.enter(WorkerPhase.Phase.EXITED);
            cleanShutdownCompleted.set(true);
            System.exit(NO_WORK_LEFT_EXIT_CODE);
        } catch (Exception e) {
            var snapshotReadExitCode = classifySnapshotReadFailure(e, arguments);
            if (snapshotReadExitCode.isPresent()) {
                // A non-retriable snapshot read failure (the snapshot's repo/index/shard metadata or
                // blob data could not be read). The labeled reason/path/context was already logged at
                // ERROR by classifySnapshotReadFailure so it is visible in the workflow log and
                // CloudWatch even if the pod is terminated immediately afterward. We exit explicitly
                // (rather than rethrowing to the JVM uncaught handler) to flush the appenders and return
                // a deterministic exit code the workflow can branch on.
                LogManager.shutdown();
                System.exit(snapshotReadExitCode.getAsInt());
            }
            log.atError().setCause(e).setMessage("Unexpected error running RfsWorker").log();
            throw e;
        }
    }

    /**
     * If {@code e} (or a wrapped cause) is a non-retriable snapshot read failure, log a labeled ERROR
     * line naming the reason, snapshot path, and context, then return the dedicated
     * {@link #SNAPSHOT_READ_FAILED_EXIT_CODE}; otherwise return empty so the caller rethrows. Extracted
     * from the {@code runMigration} catch block so the classification/logging is unit-testable without
     * forking a JVM — the caller performs the actual {@link System#exit}. Mirrors the metadata
     * command's {@code MigratorEvaluatorBase.classifyFailure}.
     */
    static OptionalInt classifySnapshotReadFailure(Exception e, Args arguments) {
        var snapshotReadFailure = SnapshotReadFailures.find(e);
        if (snapshotReadFailure == null) {
            return OptionalInt.empty();
        }
        var repo = arguments.repoUri;
        log.atError().setCause(e)
            .setMessage("{}")
            .addArgument(SnapshotReadFailures.describe(
                snapshotReadFailure, arguments.snapshotName, repo, arguments.s3Region))
            .log();
        return OptionalInt.of(SNAPSHOT_READ_FAILED_EXIT_CODE);
    }

    private static MigrationSourceFactory buildElasticsearchSourceFactory(
        Args arguments,
        OpenSearchClient targetClient,
        Supplier<IJsonTransformer> docTransformerSupplier,
        boolean useServerGeneratedIds,
        CollectionRoutedTarget collectionRoutedTarget,
        boolean emitDocType,
        RootDocumentMigrationContext context
    ) {
        return (workCoordinator, processManager, progressCursor, cancellationRunnableRef, workItemTimeProvider, metricsReporter) -> {
            DocumentExceptionAllowlist allowlist = buildDocumentExceptionAllowlist(arguments);

            var luceneDirPath = Paths.get(arguments.luceneDir);

            var finder = SnapshotReaderRegistry.getSnapshotFileFinder(
                    arguments.sourceVersion,
                    arguments.versionStrictness.allowLooseVersionMatches);

            var parsedUri = RepoUri.parse(arguments.repoUri);
            SourceRepo sourceRepo = switch (parsedUri) {
                case RepoUri.FileRepoUri f -> new FileSystemRepo(Paths.get(f.path()), finder);
                case RepoUri.GcsRepoUri g -> GcsRepo.create(
                    Paths.get(arguments.localDir),
                    new GcsUri(g.rawUri()),
                    arguments.endpoint,
                    finder);
                case RepoUri.AzureRepoUri a -> AzureRepo.create(
                    Paths.get(arguments.localDir),
                    a.azureUri(),
                    arguments.endpoint,
                    arguments.azureStorageAccountKey,
                    arguments.azureStorageSasToken,
                    finder);
                case RepoUri.S3RepoUri s -> S3Repo.create(
                    Paths.get(arguments.localDir),
                    s.s3Uri(),
                    arguments.s3Region,
                    Optional.ofNullable(arguments.endpoint).map(URI::create).orElse(null),
                    finder);
            };

            var sourceResourceProvider = SnapshotReaderRegistry.getSnapshotReader(
                arguments.sourceVersion, sourceRepo, arguments.versionStrictness.allowLooseVersionMatches);

            var extractor = SnapshotExtractor.create(
                arguments.sourceVersion, sourceResourceProvider, sourceRepo);

            var sourceBuilder = LuceneSnapshotSource.builder(extractor, arguments.snapshotName, luceneDirPath)
                .maxShardSizeBytes(arguments.maxShardSizeBytes)
                .useRecoverySource(arguments.experimental.useRecoverySource)
                .emitDocType(emitDocType);
            if (arguments.previousSnapshotName != null && arguments.deltaMode != null) {
                sourceBuilder.delta(arguments.previousSnapshotName,
                    arguments.deltaMode,
                    () -> new RfsContexts.DeltaStreamContext(context, null));
            }
            if (arguments.experimental.enableSourcelessMigrations) {
                var indexMetadataFactory = sourceResourceProvider.getIndexMetadata();
                Map<String, Optional<FieldMappingContext>> cache = new java.util.concurrent.ConcurrentHashMap<>();
                sourceBuilder.sourcelessMappingContextProvider(indexName -> cache.computeIfAbsent(indexName, name -> {
                    try {
                        var meta = indexMetadataFactory.fromRepo(arguments.snapshotName, name);
                        if (!meta.needsSourceReconstruction()) return Optional.empty();
                        return Optional.of(new FieldMappingContext(meta.getMappings()));
                    } catch (Exception e) {
                        throw new RuntimeException("Failed to read metadata for index " + name, e);
                    }
                }).orElse(null));
            }
            var documentSource = sourceBuilder.build();

            return prepareAndMigrate(documentSource,
                workCoordinator, processManager, targetClient, docTransformerSupplier,
                useServerGeneratedIds, collectionRoutedTarget, allowlist, progressCursor, cancellationRunnableRef,
                workItemTimeProvider, arguments, context, metricsReporter);
        };
    }

    private static CompletionStatus prepareAndMigrate(
        org.opensearch.migrations.bulkload.pipeline.source.DocumentSource documentSource,
        IWorkCoordinator workCoordinator,
        LeaseExpireTrigger processManager,
        OpenSearchClient targetClient,
        Supplier<IJsonTransformer> docTransformerSupplier,
        boolean useServerGeneratedIds,
        CollectionRoutedTarget collectionRoutedTarget,
        DocumentExceptionAllowlist allowlist,
        AtomicReference<WorkItemCursor> progressCursor,
        AtomicReference<Runnable> cancellationRunnableRef,
        WorkItemTimeProvider workItemTimeProvider,
        Args arguments,
        RootDocumentMigrationContext context,
        BiFunction<WorkItem, WorkItemCursor, Map<String, Object>> metricsReporter
    ) throws IOException, InterruptedException, NoWorkLeftException {
        validateCollectionRouting(
            collectionRoutedTarget, documentSource, arguments.indexAllowlist, arguments.deltaMode);
        var scopedWorkCoordinator = prepareWorkCoordination(
            workCoordinator, processManager, documentSource,
            arguments.indexAllowlist, context);

        var runner = DocumentMigrationBootstrap.builder()
            .documentSource(documentSource)
            .targetClient(targetClient)
            .maxDocsPerBatch(arguments.numDocsPerBulkRequest)
            .maxBytesPerBatch(arguments.numBytesPerBulkRequest)
            .batchConcurrency(arguments.maxConnections)
            .transformerSupplier(docTransformerSupplier)
            .allowServerGeneratedIds(useServerGeneratedIds)
            .collectionRoutedTarget(collectionRoutedTarget)
            .allowlist(allowlist)
            .workCoordinator(scopedWorkCoordinator)
            .workItemTimeProvider(workItemTimeProvider)
            .maxInitialLeaseDuration(arguments.initialLeaseDuration)
            .cursorConsumer(progressCursor::set)
            .cancellationTriggerConsumer(cancellationRunnableRef::set)
            .metricsReporter(metricsReporter)
            .build();

        return runner.migrateOneShard(context::createReindexContext);
    }

    static BiFunction<WorkItem, WorkItemCursor, Map<String, Object>> committedMetricsReporter(
        String snapshotName, String previousSnapshotName, DeltaMode deltaMode, LongSupplier workItemDurationMillis
    ) {
        return committedMetricsReporter(snapshotName, previousSnapshotName, deltaMode, workItemDurationMillis,
            () -> null);
    }

    /** @param bulkFlowSummary this process's flow-control totals; a process runs one work item, so they are its */
    static BiFunction<WorkItem, WorkItemCursor, Map<String, Object>> committedMetricsReporter(
        String snapshotName, String previousSnapshotName, DeltaMode deltaMode, LongSupplier workItemDurationMillis,
        Supplier<BulkFlowStats.Summary> bulkFlowSummary
    ) {
        var mapper = ObjectMapperFactory.createDefaultMapper();
        return (workItem, cursor) -> {
            var record = WorkItemMetricsRecord.builder()
                .indexName(workItem.getIndexName())
                .shardNumber(workItem.getShardNumber())
                .snapshotName(snapshotName)
                .previousSnapshotName(previousSnapshotName)
                .deltaMode(deltaMode == null ? null : deltaMode.name())
                .fromPosition(Math.max(0, workItem.getStartingDocId()))
                .nextPosition(cursor.getProgressCheckpointNum())
                .shardComplete(cursor.isShardComplete())
                .metrics(new WorkItemMetricsRecord.Metrics(
                    cursor.getMetrics().source(), cursor.getMetrics().target(), cursor.getMetrics().requests(),
                    cursor.getMetrics().failures(),
                    new WorkItemMetricsRecord.WorkItem(workItemDurationMillis.getAsLong()),
                    cursor.isShardComplete() ? cursor.getSnapshotDocumentCounts() : null,
                    bulkFlowSummary.get()))
                .build();
            return mapper.convertValue(record, new TypeReference<Map<String, Object>>() {});
        };
    }

    @SuppressWarnings({"java:S100", "java:S1172", "java:S1186"})
    private record CoordinatorInfo(ConnectionContext connectionContext, Version version) {}

    /**
     * Calculates the minimum total retry window in seconds based on exponential backoff with a max delay cap.
     * This sums the backoff delays (initial * 2^n, capped at maxDelay) across all retry attempts.
     * Does not include request execution time or network latency.
     * Completion retries jitter each wait upward ({@link RetryJitter}), so the actual window can be longer.
     */
    static long calculateTotalRetryWindowSeconds(OpenSearchWorkCoordinator.CompletionRetryConfig config) {
        long totalMs = 0;
        long delay = config.initialDelayMs();
        for (int i = 0; i < config.maxRetries(); i++) {
            totalMs += Math.min(delay, config.maxDelayMs());
            
            // Update delay for next iteration
            if (delay < config.maxDelayMs()) {
                delay = (delay > config.maxDelayMs() / OpenSearchWorkCoordinator.EXPONENTIAL_BACKOFF_MULTIPLIER)
                    ? config.maxDelayMs()
                    : delay * OpenSearchWorkCoordinator.EXPONENTIAL_BACKOFF_MULTIPLIER;
            }
        }
        return totalMs / 1000;
    }

    /**
     * Build the coordinator completion-retry configuration from CLI args and log its summary.
     * Shared between the ES and Solr backfill paths.
     */
    static OpenSearchWorkCoordinator.CompletionRetryConfig buildCompletionRetryConfig(Args arguments) {
        var completionRetryConfig = new OpenSearchWorkCoordinator.CompletionRetryConfig(
            arguments.coordinatorRetryMaxRetries,
            arguments.coordinatorRetryInitialDelayMs,
            arguments.coordinatorRetryMaxDelayMs);
        log.atInfo().setMessage("Coordinator completion retry config: maxRetries={}, initialDelay={}ms, maxDelay={}ms, minimumTotalBackoff=~{}s")
            .addArgument(completionRetryConfig.maxRetries())
            .addArgument(completionRetryConfig.initialDelayMs())
            .addArgument(completionRetryConfig.maxDelayMs())
            .addArgument(calculateTotalRetryWindowSeconds(completionRetryConfig))
            .log();
        return completionRetryConfig;
    }

    /**
     * Halts on any uncaught {@link Error} — {@link #OUT_OF_MEMORY_EXIT_CODE} for an OutOfMemoryError
     * anywhere in the cause chain, {@link #FATAL_ERROR_EXIT_CODE} for any other Error — and prints
     * uncaught Exceptions like the JVM default.
     */
    static Thread.UncaughtExceptionHandler fatalErrorExitHandler(java.util.function.IntConsumer halt) {
        return (thread, throwable) -> {
            var exitCode = FatalErrors.exitCodeFor(throwable);
            if (exitCode.isPresent()) {
                System.err.println("Terminating with exit " + exitCode.getAsInt() + " due to " + throwable
                    + " in thread " + thread.getName());
                halt.accept(exitCode.getAsInt());
                return;
            }
            System.err.print("Exception in thread \"" + thread.getName() + "\" ");
            throwable.printStackTrace(System.err);
        };
    }

    /** {@code <hostname>_<instanceId>}, with the supervisor's instance id when it provides one. */
    static String resolveWorkerId(Args arguments) {
        var nodeInstanceName = ProcessHelpers.getNodeInstanceName();
        if (!arguments.hasSupervisorInstanceId()) {
            return nodeInstanceName;
        }
        return DirtyLeaseSweeper.podNamePrefixOf(nodeInstanceName) + arguments.workerInstanceId;
    }

    static void sweepPredecessorLeases(Args arguments, String workerId, OpenSearchWorkCoordinator coordinator,
                                       RootDocumentMigrationContext context) throws IOException, InterruptedException {
        // Independent workers may share a hostname. Only the supervisor knows its previous launch has exited.
        if (arguments.hasSupervisorInstanceId()) {
            DirtyLeaseSweeper.runStartupSweep(coordinator, workerId, arguments.workerMemoryTier,
                DirtyLeaseSweeper.parsePredecessorCrashes(arguments.predecessorCrashes),
                context.makeEscalationRecorder(), context.makeDirtyLeaseReleaseRecorder());
        }
    }

    /**
     * Resolve the failed document stream session id, preferring an explicit CLI/env override, then the
     * Argo workflow UID, then a worker-scoped fallback. The result drives the S3
     * prefix that isolates this run's failed document stream entries from prior runs.
     */
    static String resolveSessionId(Args arguments, String workerId) {
        if (arguments.failedDocumentStreamArgs.failedDocumentStreamSessionId != null && !arguments.failedDocumentStreamArgs.failedDocumentStreamSessionId.isBlank()) {
            return arguments.failedDocumentStreamArgs.failedDocumentStreamSessionId;
        }
        var fromEnv = System.getenv("ARGO_WORKFLOW_UID");
        if (fromEnv != null && !fromEnv.isBlank()) {
            return fromEnv;
        }
        return "worker-" + workerId;
    }

    static final String FAILED_DOCUMENT_STREAM_DISABLED_REASON =
        "failed document stream disabled by --disable-failed-document-stream: documents that can't be written "
            + "will not be recorded";

    static final String FAILED_DOCUMENT_STREAM_REQUIRED_MESSAGE =
        "Configure a failed document stream with --failed-document-stream-s3-bucket, or run without one by "
            + "passing --disable-failed-document-stream. Without a stream, documents that can't be written are "
            + "not recorded anywhere.";

    static void validateFailedDocumentStreamArgs(FailedDocumentStreamArgs args) {
        boolean hasBucket = args.failedDocumentStreamS3Bucket != null && !args.failedDocumentStreamS3Bucket.isBlank();
        if (hasBucket == args.disableFailedDocumentStream) {
            throw new ParameterException(hasBucket
                ? "--failed-document-stream-s3-bucket and --disable-failed-document-stream can't both be set."
                : FAILED_DOCUMENT_STREAM_REQUIRED_MESSAGE);
        }
    }

    static void logFailedDocumentStreamStatus(FailedDocumentStreamSink sink, String sessionId) {
        if (sink == null) {
            log.atWarn().setMessage(FAILED_DOCUMENT_STREAM_DISABLED_REASON).log();
            return;
        }
        log.atInfo().setMessage("failed document stream enabled: sessionId={} location={}")
            .addArgument(sessionId)
            .addArgument(sink.getLocation())
            .log();
    }

    /**
     * Build the S3 failed document stream sink, or null when no bucket is configured. Bucket, region and
     * endpoint come from the --failed-document-stream-s3-* args, resolved by the config processor.
     */
    static FailedDocumentStreamSink buildFailedDocumentStreamSink(Args arguments, String workerId, String sessionId) {
        String bucket = arguments.failedDocumentStreamArgs.failedDocumentStreamS3Bucket;
        if (bucket == null || bucket.isBlank()) {
            return null;
        }
        var region = arguments.failedDocumentStreamArgs.failedDocumentStreamS3Region != null ? arguments.failedDocumentStreamArgs.failedDocumentStreamS3Region
            : arguments.s3Region;
        if (region == null) {
            throw new ParameterException("--failed-document-stream-s3-region (or --s3-region) is required when --failed-document-stream-s3-bucket is set");
        }
        log.atInfo().setMessage("failed document stream config: region={} bucket={}")
            .addArgument(region).addArgument(bucket).log();

        var s3ClientBuilder = S3AsyncClient.builder()
            .region(Region.of(region));
        // Mirror the region fallback above: if no failed-document-stream-specific endpoint was resolved,
        // fall back to the snapshot's --s3-endpoint so custom-S3 (LocalStack/MinIO) uploads don't silently
        // go to the default AWS endpoint while snapshot reads use the override.
        var endpoint = arguments.failedDocumentStreamArgs.failedDocumentStreamS3Endpoint != null
            ? arguments.failedDocumentStreamArgs.failedDocumentStreamS3Endpoint
            : arguments.endpoint;
        if (endpoint != null && !endpoint.isBlank()) {
            s3ClientBuilder.endpointOverride(URI.create(endpoint));
        }
        var s3Client = s3ClientBuilder.build();

        return S3FailedDocumentStreamSink.builder()
            .bucket(bucket)
            .prefix(arguments.failedDocumentStreamArgs.failedDocumentStreamS3Prefix)
            .sessionId(sessionId)
            .workerId(workerId)
            .region(region)
            .uploader(S3FailedDocumentStreamSink.s3ClientUploader(s3Client))
            .maxBufferBytes(arguments.failedDocumentStreamArgs.failedDocumentStreamMaxBufferBytes)
            .build();
    }

    /**
     * Returns true only when the coordinator confirms there are no pending work items.
     * Any exception (typically the coordination index not existing yet on first run)
     * is swallowed and treated as "not done" so the caller falls through to the normal
     * flow, which creates the index and seeds work items via ShardWorkPreparer.
     */
    static boolean isCoordinatorWorkAlreadyDone(
            IWorkCoordinator workCoordinator,
            RootDocumentMigrationContext context) {
        try {
            return !workCoordinator.workItemsNotYetComplete(
                context.getWorkCoordinationContext()::createItemsPendingContext);
        } catch (Exception e) {
            log.atDebug().setCause(e)
                .setMessage("Pre-check of coordinator pending work failed; proceeding with normal flow").log();
            return false;
        }
    }

    /**
     * Resolve {@link EmitDocTypeMode} to a boolean. AUTO enables _type emission only when the
     * source is ES 6 or older AND a document transformer is configured — the combination that
     * exercises type-mapping transformers (e.g. TypeMappingSanitizationTransformerProvider) on
     * multi-type indices.
     */
    static boolean resolveEmitDocType(EmitDocTypeMode mode, Version sourceVersion, String docTransformerConfig) {
        return switch (mode) {
            case ON -> true;
            case OFF -> false;
            case AUTO -> {
                boolean isLegacyEs = sourceVersion != null
                    && sourceVersion.getFlavor() == Flavor.ELASTICSEARCH
                    && sourceVersion.getMajor() <= 6;
                boolean hasCustomTransformer = docTransformerConfig != null;
                boolean enable = isLegacyEs && hasCustomTransformer;
                if (enable) {
                    log.atInfo().setMessage("Auto-enabling --emit-doc-type for {} with custom transformer")
                        .addArgument(sourceVersion).log();
                }
                yield enable;
            }
        };
    }

    /**
     * Build the document-exception allowlist from CLI args and log when non-empty.
     * Shared between the ES and Solr backfill paths.
     */
    static DocumentExceptionAllowlist buildDocumentExceptionAllowlist(Args arguments) {
        var allowedExceptionTypesSet = new HashSet<>(arguments.allowedDocExceptionTypes);
        var allowlist = new DocumentExceptionAllowlist(allowedExceptionTypesSet);
        if (!allowedExceptionTypesSet.isEmpty()) {
            log.atInfo().setMessage("Document exception allowlist configured with types: {}")
                .addArgument(String.join(", ", allowedExceptionTypesSet))
                .log();
        }
        return allowlist;
    }

    private static CoordinatorInfo resolveCoordinatorConnection(Args arguments, ConnectionContext targetConnectionContext, Version targetVersion) {
        if (arguments.coordinatorArgs.isEnabled()) {
            var ctx = arguments.coordinatorArgs.toConnectionContext();
            var version = new OpenSearchClientFactory(ctx).getClusterVersion();
            if (version.getFlavor() == Flavor.AMAZON_SERVERLESS_OPENSEARCH) {
                throw new IllegalArgumentException(
                    "OpenSearch Serverless cannot be used as a coordinator cluster. " +
                    "Serverless does not support the work coordination indices required for document migration. " +
                    "Please use a managed OpenSearch or self-hosted cluster for coordination."
                );
            }
            log.atInfo().setMessage("Using separate coordinator cluster: {} (version: {})")
                .addArgument(ctx.getUri()).addArgument(version).log();
            return new CoordinatorInfo(ctx, version);
        }
        if (targetVersion.getFlavor() == Flavor.AMAZON_SERVERLESS_OPENSEARCH) {
            throw new IllegalArgumentException(
                "OpenSearch Serverless cannot be used for work coordination. " +
                "Please specify a separate coordinator cluster using --coordinator-host."
            );
        }
        log.atInfo().setMessage("Using target cluster for coordination").log();
        return new CoordinatorInfo(targetConnectionContext, targetVersion);
    }

    static void executeCleanShutdownProcess(
            AtomicReference<IWorkCoordinator.WorkItemAndDuration> workItemRef,
            AtomicReference<WorkItemCursor> progressCursor,
            IWorkCoordinator coordinator,
            AtomicBoolean cleanShutdownCompleted,
            WorkItemTimeProvider workItemTimeProvider,
            Duration initialLeaseDuration,
            Duration maxLeaseDuration,
            Supplier<IWorkCoordinationContexts.ICreateSuccessorWorkItemsContext> contextSupplier,
            Supplier<IWorkCoordinationContexts.IReleaseWorkItemContext> releaseContextSupplier,
            FailedDocumentStreamSink failedDocumentStreamSink,
            BiFunction<WorkItem, WorkItemCursor, Map<String, Object>> metricsReporter
    ) throws IOException, InterruptedException {
        if (cleanShutdownCompleted.get())  {
            log.atInfo().setMessage("Clean shutdown already completed").log();
            return;
        }
        if (workItemRef.get() == null) {
            log.atInfo().setMessage("No work item found. This may indicate that the task is exiting too early to have progress to mark.").log();
            return;
        }
        var workItemAndDuration = workItemRef.get();
        if (progressCursor.get() == null) {
            // No documents have been migrated yet (the cursor is only populated after the first
            // successful bulk batch — see DocumentMigrationBootstrap), so there is nothing to
            // checkpoint and we can't seed a successor.  Releasing the lease here lets another
            // worker retry the same item immediately instead of waiting for natural expiration.
            releaseLeaseWithoutProgress(workItemAndDuration, coordinator,
                IWorkCoordinator.LeaseReleaseReason.EARLY_EXIT, releaseContextSupplier);
            cleanShutdownCompleted.set(true);
            return;
        }
        var workItemId = workItemAndDuration.getWorkItem().toString();
        log.atInfo().setMessage("Marking progress: " + workItemId + ", at doc " + progressCursor.get().getProgressCheckpointNum()).log();

        // Don't checkmark the work item as done until the failed document stream stuff is written/flushed.
        // If the flush fails, refuse to mark complete so the lease naturally expires and a
        // successor worker re-processes from a known-good state — preserving evidence of
        // any terminal failures we accumulated but couldn't persist.
        if (!flushFailedDocumentStreamBeforeComplete(failedDocumentStreamSink, workItemId)) {
            markLeaseAbandonedBestEffort(coordinator, workItemId);
            return;
        }

        // The flush succeeded, so every document processed through the current cursor is now
        // durable in the failed document stream. That cursor is our failed document stream watermark — checkpoint the successor to it
        // so we never advance the work item past what we've durably persisted. (Under the
        // current flush-before-complete gate the watermark equals the progress cursor; capturing
        // it after the flush makes that invariant explicit.)
        var failedDocumentStreamWatermark = progressCursor.get();

        commitProgress(coordinator, workItemAndDuration, failedDocumentStreamWatermark,
            getShutdownSuccessorLeaseExponent(workItemTimeProvider, initialLeaseDuration, maxLeaseDuration,
                workItemAndDuration.getLeaseExpirationTime()),
            null, contextSupplier, metricsReporter);
        cleanShutdownCompleted.set(true);
    }

    /**
     * The lease exponent for a successor created at shutdown. It's sized the same way as when the lease runs out
     * ({@link #getSuccessorNextAcquisitionLeaseExponent}): from this lease, adjusted by how much of it setting up the
     * shard took, since the successor has to set the shard up again. A fixed exponent would shrink a lease that had
     * grown to fit a slow shard download, so the successor's lease could expire while it is still downloading.
     * Falls back to 1 if the lease or setup times weren't recorded.
     */
    static int getShutdownSuccessorLeaseExponent(WorkItemTimeProvider workItemTimeProvider,
                                                 Duration initialLeaseDuration, Duration maxLeaseDuration,
                                                 Instant leaseExpirationTime) {
        if (leaseExpirationTime == null || workItemTimeProvider.getLeaseAcquisitionTimeRef().get() == null
            || workItemTimeProvider.getDocumentMigraionStartTimeRef().get() == null) {
            log.atWarn().setMessage("Lease or shard setup time not recorded; the successor's lease exponent will be 1")
                .log();
            return 1;
        }
        return getSuccessorNextAcquisitionLeaseExponent(workItemTimeProvider, initialLeaseDuration, maxLeaseDuration,
            leaseExpirationTime);
    }

    /**
     * Flush any buffered failed document stream records to S3 before marking the current work item complete.
     * Returns {@code true} if it's safe to proceed with the mark-complete call. A
     * {@code false} return means the flush failed and the caller must NOT mark the work
     * item complete — letting the lease expire naturally lets a successor worker pick
     * up the partition and re-emit terminal failures to the failed document stream.
     *
     * <p>A null {@code failedDocumentStreamSink} (failed document stream disabled) returns {@code true} immediately. The 5-min
     * timeout mirrors {@link DocumentMigrationBootstrap}'s flush deadline.
     */
    static boolean flushFailedDocumentStreamBeforeComplete(FailedDocumentStreamSink failedDocumentStreamSink, String workItemId) {
        if (failedDocumentStreamSink == null) {
            return true;
        }
        try {
            failedDocumentStreamSink.flush().block(Duration.ofMinutes(5));
            return true;
        } catch (Exception e) {
            log.atError().setCause(e)
                .setMessage("failed document stream flush failed before checkmarking work item {} complete; "
                    + "skipping mark-complete so the lease expires and a successor retries — "
                    + "any unflushed failed document stream records will be re-emitted by the successor")
                .addArgument(workItemId)
                .log();
            return false;
        }
    }

    /**
     * Best-effort write of {@code leaseAbandoned: true} on the work item whose lease we are
     * deliberately leaving to expire (failed-document-stream flush failure blocked completion).
     * Without this, the next same-pod startup sweep would read the leftover live lease as crash
     * evidence.  Failures here degrade to one spurious same-tier lease release — never a tier
     * bump (abandonment isn't an OOM verdict) — so they are logged, not propagated.
     */
    static void markLeaseAbandonedBestEffort(IWorkCoordinator coordinator, String workItemId) {
        try {
            coordinator.markLeaseAbandoned(workItemId);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            log.atWarn().setMessage("Interrupted while marking lease abandoned for {}")
                .addArgument(workItemId).log();
        } catch (Exception e) {
            log.atWarn().setCause(e).setMessage("Could not mark lease abandoned for {}")
                .addArgument(workItemId).log();
        }
    }

    /**
     * Release the lease for a work item that we acquired but made no progress on — the doc
     * cursor is still null, so there is nothing to checkpoint and no meaningful successor to
     * create.  Without this, the work item stays leased for the full expiration window and
     * blocks any other worker from picking it up.
     */
    private static void releaseLeaseWithoutProgress(
            IWorkCoordinator.WorkItemAndDuration workItemAndDuration,
            IWorkCoordinator coordinator,
            IWorkCoordinator.LeaseReleaseReason reason,
            Supplier<IWorkCoordinationContexts.IReleaseWorkItemContext> releaseContextSupplier
    ) throws IOException, InterruptedException {
        var workItemId = workItemAndDuration.getWorkItem().toString();
        log.atWarn().setMessage("Releasing lease for work item {} after {} with no progress; another worker can retry immediately.")
                .addArgument(workItemId)
                .addArgument(reason)
                .log();
        coordinator.releaseWorkItem(workItemId, reason, releaseContextSupplier);
    }

    @SneakyThrows
    private static void exitOnLeaseTimeout(
            AtomicReference<IWorkCoordinator.WorkItemAndDuration> workItemRef,
            IWorkCoordinator coordinator,
            String workItemId,
            AtomicReference<WorkItemCursor> progressCursorRef,
            WorkItemTimeProvider workItemTimeProvider,
            Duration initialLeaseDuration,
            Duration maxLeaseDuration,
            Runnable cancellationRunnable,
            AtomicBoolean cleanShutdownCompleted,
            Supplier<IWorkCoordinationContexts.ICreateSuccessorWorkItemsContext> contextSupplier,
            Supplier<IWorkCoordinationContexts.IReleaseWorkItemContext> releaseContextSupplier,
            FailedDocumentStreamSink failedDocumentStreamSink,
            BiFunction<WorkItem, WorkItemCursor, Map<String, Object>> metricsReporter) {
        log.atWarn().setMessage("Terminating RfsMigrateDocuments because the lease has expired for {}")
                .addArgument(workItemId)
                .log();
        try {
            if (progressCursorRef.get() != null) {
                log.atWarn().setMessage("Progress cursor set, cancelling active doc migration").log();
                cancellationRunnable.run();
                // Get a new progressCursor after cancellation for most up-to-date checkpoint
                var progressCursor = progressCursorRef.get();
                log.atWarn().setMessage("Progress cursor: {}")
                        .addArgument(progressCursor).log();
                var workItemAndDuration = workItemRef.get();
                if (workItemAndDuration == null) {
                    throw new IllegalStateException("Unexpected state with progressCursor set without a" +
                            "work item");
                }
                log.atWarn().setMessage("Work Item and Duration: {}").addArgument(workItemAndDuration)
                        .log();
                log.atWarn().setMessage("Work Item: {}").addArgument(workItemAndDuration.getWorkItem())
                        .log();
                var successorWorkItemIds = getSuccessorWorkItemIds(workItemAndDuration, progressCursor);
                if (!progressCursor.isShardComplete() && successorWorkItemIds.size() == 1
                    && workItemId.equals(successorWorkItemIds.get(0))) {
                    log.atWarn().setMessage("No real progress was made for work item: {}. Will retry with larger timeout").addArgument(workItemId).log();
                } else {
                    log.atWarn().setMessage("Successor Work Ids: {}").addArgument(String.join(", ", successorWorkItemIds))
                            .log();
                    var successorNextAcquisitionLeaseExponent = getSuccessorNextAcquisitionLeaseExponent(workItemTimeProvider, initialLeaseDuration, maxLeaseDuration, workItemAndDuration.getLeaseExpirationTime());

                    // Don't checkmark the work item as done until the failed document stream stuff is flushed.
                    // On flush failure, skip the mark-complete and let the lease expire so a
                    // successor reprocesses the partition and re-emits its terminal failures.
                    if (!flushFailedDocumentStreamBeforeComplete(failedDocumentStreamSink, workItemId)) {
                        markLeaseAbandonedBestEffort(coordinator, workItemId);
                        return;
                    }

                    // The flush succeeded, so everything through progressCursor is durable in the
                    // failed document stream — that cursor is the failed document stream watermark, and successorWorkItemIds (computed
                    // from it above) checkpoints the successor to exactly that point, never past
                    // what we've persisted.
                    commitProgress(coordinator, workItemAndDuration, progressCursor,
                        successorNextAcquisitionLeaseExponent, workItemAndDuration.getLeaseExpirationTime(),
                        contextSupplier, metricsReporter);
                }
            } else {
                // We held the lease but never produced a checkpoint — the most common cause is
                // shard download/unpack outliving the lease window before any docs were migrated.
                // Release the lease so another worker can immediately retry instead of waiting
                // for natural expiration.  workItemRef may be null if the trigger fired before
                // acquisition completed; in that case there's nothing to release.
                log.atWarn().setMessage("No progress cursor to create successor work items from. This can happen when " +
                        "downloading and unpacking shard takes longer than the lease.").log();
                var workItemAndDuration = workItemRef.get();
                if (workItemAndDuration != null) {
                    releaseLeaseWithoutProgress(workItemAndDuration, coordinator,
                        IWorkCoordinator.LeaseReleaseReason.LEASE_TIMEOUT, releaseContextSupplier);
                } else {
                    log.atWarn().setMessage("No work item reference available; skipping lease release.").log();
                }
            }
        } catch (Exception e) {
            if (e instanceof InterruptedException) {
                Thread.currentThread().interrupt();
            }
            log.atError().setMessage("Exception during exit on lease timeout, clean shutdown failed")
                    .setCause(e).log();
            cleanShutdownCompleted.set(false);
            System.exit(PROCESS_TIMED_OUT_EXIT_CODE);
        }
        cleanShutdownCompleted.set(true);
        System.exit(PROCESS_TIMED_OUT_EXIT_CODE);
    }

    static void commitProgress(
        IWorkCoordinator coordinator,
        IWorkCoordinator.WorkItemAndDuration work,
        WorkItemCursor cursor,
        int nextLeaseExponent,
        Instant deadline,
        Supplier<IWorkCoordinationContexts.ICreateSuccessorWorkItemsContext> contextSupplier,
        BiFunction<WorkItem, WorkItemCursor, Map<String, Object>> metricsReporter
    ) throws IOException, InterruptedException {
        WorkerPhase.enter(WorkerPhase.Phase.COMPLETING);
        var metrics = metricsReporter.apply(work.getWorkItem(), cursor);
        var workItemId = work.getWorkItem().toString();
        if (cursor.isShardComplete()) {
            try (var context = contextSupplier.get()) {
                coordinator.completeWorkItem(workItemId, metrics, context::getCompleteWorkItemContext);
            }
        } else {
            coordinator.createSuccessorWorkItemsAndMarkComplete(workItemId,
                getSuccessorWorkItemIds(work, cursor), nextLeaseExponent, deadline, metrics, contextSupplier);
        }
    }

    public static int getSuccessorNextAcquisitionLeaseExponent(WorkItemTimeProvider workItemTimeProvider, Duration initialLeaseDuration,
                                       Instant leaseExpirationTime) {
        return getSuccessorNextAcquisitionLeaseExponent(workItemTimeProvider, initialLeaseDuration, null,
            leaseExpirationTime);
    }

    /**
     * The smallest exponent whose lease, {@code initialLeaseDuration * 2^exponent}, reaches {@code maxLeaseDuration}.
     * The coordinator caps any lease at the maximum, so a larger exponent would only record growth that can't happen.
     */
    static int maxUsefulLeaseExponent(Duration initialLeaseDuration, Duration maxLeaseDuration) {
        double ratio = (double) maxLeaseDuration.toMillis() / initialLeaseDuration.toMillis();
        return ratio <= 1 ? 0 : (int) Math.ceil(Math.log(ratio) / Math.log(2));
    }

    /** As above, but never past {@link #maxUsefulLeaseExponent} when {@code maxLeaseDuration} is non-null. */
    public static int getSuccessorNextAcquisitionLeaseExponent(WorkItemTimeProvider workItemTimeProvider, Duration initialLeaseDuration,
                                       Duration maxLeaseDuration, Instant leaseExpirationTime) {
        int exponent = uncappedSuccessorNextAcquisitionLeaseExponent(workItemTimeProvider, initialLeaseDuration,
            leaseExpirationTime);
        return maxLeaseDuration == null ? exponent
            : Math.min(exponent, maxUsefulLeaseExponent(initialLeaseDuration, maxLeaseDuration));
    }

    private static int uncappedSuccessorNextAcquisitionLeaseExponent(WorkItemTimeProvider workItemTimeProvider,
                                       Duration initialLeaseDuration, Instant leaseExpirationTime) {
        if (workItemTimeProvider.getLeaseAcquisitionTimeRef().get() == null ||
            workItemTimeProvider.getDocumentMigraionStartTimeRef().get() == null) {
            throw new IllegalStateException("Unexpected state with either leaseAquisitionTime or" +
                    "documentMigrationStartTime as null while creating successor work item");
        }
        var leaseAcquisitionTime = workItemTimeProvider.getLeaseAcquisitionTimeRef().get();
        var documentMigrationStartTime = workItemTimeProvider.getDocumentMigraionStartTimeRef().get();
        var leaseDuration = Duration.between(leaseAcquisitionTime, leaseExpirationTime);
        var leaseDurationFactor = (double) leaseDuration.toMillis() / initialLeaseDuration.toMillis();
        // 2 ^ n = leaseDurationFactor <==> log2(leaseDurationFactor) = n, n >= 0
        var existingNextAcquisitionLeaseExponent = Math.max(Math.round(Math.log(leaseDurationFactor) / Math.log(2)), 0);
        var shardSetupDuration = Duration.between(leaseAcquisitionTime, documentMigrationStartTime);

        var shardSetupDurationFactor = (double) shardSetupDuration.toMillis() / leaseDuration.toMillis();
        int successorShardNextAcquisitionLeaseExponent = (int) existingNextAcquisitionLeaseExponent;
        if (shardSetupDurationFactor < DECREASE_LEASE_DURATION_SHARD_SETUP_THRESHOLD && successorShardNextAcquisitionLeaseExponent > 0) {
            // This can happen after a period of slow shard downloads e.g. S3 throttling/slow workers
            // that caused leases to grow larger than desired
            log.atInfo().setMessage("Shard setup took {}% of lease time which is less than target lower threshold of {}%." +
                    "Decreasing successor lease duration exponent.")
                    .addArgument(String.format("%.2f", shardSetupDurationFactor * 100))
                    .addArgument(String.format("%.2f", DECREASE_LEASE_DURATION_SHARD_SETUP_THRESHOLD * 100))
                    .log();
            successorShardNextAcquisitionLeaseExponent = successorShardNextAcquisitionLeaseExponent - 1;
        } else if (shardSetupDurationFactor > INCREASE_LEASE_DURATION_SHARD_SETUP_THRESHOLD) {
            log.atInfo().setMessage("Shard setup took {}% of lease time which is more than target upper threshold of {}%." +
                            "Increasing successor lease duration exponent.")
                    .addArgument(String.format("%.2f", shardSetupDurationFactor * 100))
                    .addArgument(String.format("%.2f", INCREASE_LEASE_DURATION_SHARD_SETUP_THRESHOLD * 100))
                    .log();
            successorShardNextAcquisitionLeaseExponent = successorShardNextAcquisitionLeaseExponent + 1;
        }

        log.atDebug().setMessage("SuccessorNextAcquisitionLeaseExponent calculated values:" +
                        "\nleaseAcquisitionTime:{}" +
                        "\ndocumentMigrationStartTime:{}" +
                        "\nleaseDuration:{}" +
                        "\nleaseDurationFactor:{}" +
                        "\nexistingNextAcquisitionLeaseExponent:{}" +
                        "\nshardSetupDuration:{}" +
                        "\nshardSetupDurationFactor:{}" +
                        "\nsuccessorShardNextAcquisitionLeaseExponent:{}")
                .addArgument(leaseAcquisitionTime)
                .addArgument(documentMigrationStartTime)
                .addArgument(leaseDuration)
                .addArgument(leaseDurationFactor)
                .addArgument(existingNextAcquisitionLeaseExponent)
                .addArgument(shardSetupDuration)
                .addArgument(shardSetupDurationFactor)
                .addArgument(successorShardNextAcquisitionLeaseExponent)
                .log();

        return successorShardNextAcquisitionLeaseExponent;
    }

    static List<String> getSuccessorWorkItemIds(IWorkCoordinator.WorkItemAndDuration workItemAndDuration, WorkItemCursor progressCursor) {
        if (workItemAndDuration == null) {
            throw new IllegalStateException("Unexpected worker coordination state. Expected workItem set when progressCursor not null.");
        }
        var workItem = workItemAndDuration.getWorkItem();
        var successorStartingCheckpointNum = progressCursor.getProgressCheckpointNum();
        var successorWorkItem = new IWorkCoordinator.WorkItemAndDuration
                .WorkItem(workItem.getIndexName(), workItem.getShardNumber(),
                successorStartingCheckpointNum);
        ArrayList<String> successorWorkItemIds = new ArrayList<>();
        successorWorkItemIds.add(successorWorkItem.toString());
        return successorWorkItemIds;
    }

    private static RootDocumentMigrationContext makeRootContext(Args arguments, String workerId) {
        var compositeContextTracker = new CompositeContextTracker(
            new ActiveContextTracker(),
            new ActiveContextTrackerByActivityType()
        );
        var otelSdk = RootOtelContext.initializeOpenTelemetryWithCollectorsOrAsNoop(
            new OtelCollectorEndpoints(arguments.otelTraceCollectorEndpoint, arguments.otelMetricsCollectorEndpoint),
            RootDocumentMigrationContext.SCOPE_NAME,
            workerId
        );
        return new RootDocumentMigrationContext(otelSdk, compositeContextTracker);
    }


    private static MigrationSourceFactory buildSolrSourceFactory(
        Args arguments,
        OpenSearchClient targetClient,
        Supplier<IJsonTransformer> docTransformerSupplier,
        boolean useServerGeneratedIds,
        CollectionRoutedTarget collectionRoutedTarget,
        RootDocumentMigrationContext context
    ) {
        return (workCoordinator, processManager, progressCursor, cancellationRunnableRef, workItemTimeProvider, metricsReporter) -> {
            DocumentExceptionAllowlist allowlist = buildDocumentExceptionAllowlist(arguments);

            // Check the coordinator for pending work before any S3 setup so a pod restart
            // after the migration finishes doesn't redo the bucket-list + S3 client setup.
            // The first run throws here because the coordination index doesn't exist yet;
            // we swallow that and fall through to the normal flow, which creates the index
            // via ShardWorkPreparer.
            if (isCoordinatorWorkAlreadyDone(workCoordinator, context)) {
                throw new NoWorkLeftException("All work items already complete; skipping Solr metadata download.");
            }

            Path backupDir;
            S3Repo s3Repo = null;
            var parsedUri = RepoUri.parse(arguments.repoUri);
            switch (parsedUri) {
                case RepoUri.FileRepoUri f -> {
                    backupDir = Paths.get(f.path());
                    log.atInfo().setMessage("Starting Solr backup document migration from local dir: {}").addArgument(backupDir).log();
                }
                case RepoUri.S3RepoUri s -> {
                    var backupS3Uri = SolrBackupLayout.buildBackupS3Uri(s.s3Uri(), arguments.snapshotName);
                    log.atInfo().setMessage("Downloading Solr backup metadata from S3: {}").addArgument(backupS3Uri).log();
                    s3Repo = S3Repo.createRaw(
                        Paths.get(arguments.localDir),
                        new S3Uri(backupS3Uri),
                        arguments.s3Region,
                        arguments.endpoint != null ? URI.create(arguments.endpoint) : null
                    );
                    backupDir = s3Repo.getRepoRootDir();
                }
                default -> throw new ParameterException(
                    "When source version is SOLR, provide --repo-uri with a file:// or s3:// scheme."
                );
            }

            var documentSource = buildSolrDocumentSource(arguments, backupDir, s3Repo);

            return prepareAndMigrate(documentSource,
                workCoordinator, processManager, targetClient, docTransformerSupplier,
                useServerGeneratedIds, collectionRoutedTarget, allowlist, progressCursor, cancellationRunnableRef,
                workItemTimeProvider, arguments, context, metricsReporter);
        };
    }

    static SolrMultiCollectionSource buildSolrDocumentSource(Args arguments, Path backupDir, S3Repo s3Repo)
        throws IOException {
        var discovery = SolrBackupDiscovery.discover(
            s3Repo, backupDir, arguments.indexAllowlist);
        var schemas = discovery.schemas();
        var dataDirByCollection = discovery.dataDirByCollection();

        Consumer<String> collectionPreparer = discovery::prepareCollection;
        Consumer<SolrShardPartition> shardPreparer = discovery.shardPreparationNeeded()
            ? discovery::prepareShard : null;

        var solrMajor = arguments.sourceVersion.getMajor();
        return new SolrMultiCollectionSource(
            backupDir, schemas, collectionPreparer, shardPreparer, solrMajor, dataDirByCollection);
    }

    /**
     * Shared work-coordination setup: creates a scoped coordinator, ensures shard prep
     * is complete, and verifies there is still work to do.
     */
    public static ScopedWorkCoordinator prepareWorkCoordination(
        IWorkCoordinator workCoordinator,
        LeaseExpireTrigger leaseExpireTrigger,
        org.opensearch.migrations.bulkload.pipeline.source.DocumentSource documentSource,
        List<String> indexAllowlist,
        RootDocumentMigrationContext rootDocumentContext
    ) throws IOException, InterruptedException, NoWorkLeftException {
        var scopedWorkCoordinator = new ScopedWorkCoordinator(workCoordinator, leaseExpireTrigger);
        confirmShardPrepIsComplete(documentSource, indexAllowlist,
            scopedWorkCoordinator, rootDocumentContext);
        if (!workCoordinator.workItemsNotYetComplete(
            rootDocumentContext.getWorkCoordinationContext()::createItemsPendingContext
        )) {
            throw new NoWorkLeftException("No work items are pending/all work items have been processed.  Returning.");
        }
        return scopedWorkCoordinator;
    }

    private static void confirmShardPrepIsComplete(
        org.opensearch.migrations.bulkload.pipeline.source.DocumentSource documentSource,
        List<String> indexAllowlist,
        ScopedWorkCoordinator scopedWorkCoordinator,
        RootDocumentMigrationContext rootContext
    ) throws IOException, InterruptedException {
        // assume that the shard setup work will be done quickly, much faster than its lease in most cases.
        // in cases where that isn't true, doing random backoff across the fleet should guarantee that eventually,
        // these workers will attenuate enough that it won't cause an impact on the coordination server
        long lockRenegotiationMillis = 1000;
        for (int shardSetupAttemptNumber = 0;; ++shardSetupAttemptNumber) {
            try {
                new ShardWorkPreparer().run(
                    scopedWorkCoordinator,
                    documentSource,
                    indexAllowlist,
                    rootContext
                );
                return;
            } catch (IWorkCoordinator.LeaseLockHeldElsewhereException e) {
                long sleepMillis = RetryJitter.equalJitterMillis(lockRenegotiationMillis);
                log.atInfo().setMessage("After {} another process holds the lock for setting up the shard work items." +
                        "  Waiting {} ms before trying again.")
                    .addArgument(shardSetupAttemptNumber)
                    .addArgument(sleepMillis)
                    .log();
                Thread.sleep(sleepMillis);
                lockRenegotiationMillis *= 2;
            }
        }
    }
}
