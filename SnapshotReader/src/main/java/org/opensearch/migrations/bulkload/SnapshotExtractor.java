package org.opensearch.migrations.bulkload;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.TreeSet;
import java.util.function.Consumer;
import java.util.function.Supplier;
import java.util.stream.IntStream;

import org.opensearch.migrations.Version;
import org.opensearch.migrations.bulkload.common.DeltaMode;
import org.opensearch.migrations.bulkload.common.FileSystemRepo;
import org.opensearch.migrations.bulkload.common.LuceneDocumentChange;
import org.opensearch.migrations.bulkload.common.SnapshotDocumentCounts;
import org.opensearch.migrations.bulkload.common.SnapshotShardUnpacker;
import org.opensearch.migrations.bulkload.common.SourceRepo;
import org.opensearch.migrations.bulkload.common.SourceRepoAccessor;
import org.opensearch.migrations.bulkload.delta.DeltaLuceneReader;
import org.opensearch.migrations.bulkload.lucene.FieldMappingContext;
import org.opensearch.migrations.bulkload.lucene.LuceneDirectoryReader;
import org.opensearch.migrations.bulkload.lucene.LuceneIndexReader;
import org.opensearch.migrations.bulkload.lucene.LuceneReader;
import org.opensearch.migrations.bulkload.models.ShardFileInfo;
import org.opensearch.migrations.bulkload.models.ShardMetadata;
import org.opensearch.migrations.bulkload.tracing.IRfsContexts;
import org.opensearch.migrations.cluster.ClusterSnapshotReader;
import org.opensearch.migrations.cluster.SnapshotReaderRegistry;

import lombok.Getter;
import lombok.extern.slf4j.Slf4j;
import reactor.core.publisher.Flux;
import reactor.core.scheduler.Scheduler;
import reactor.core.scheduler.Schedulers;

/**
 * High-level entry point for extracting documents from Elasticsearch/OpenSearch snapshots.
 * Hides version detection, shard unpacking, and Lucene reader wiring.
 *
 * <pre>{@code
 * var extractor = SnapshotExtractor.forLocalSnapshot(Path.of("/snapshots"), version);
 * var shards = extractor.listShards("my-snapshot", "my-index");
 * for (var shard : shards) {
 *     Flux<LuceneDocumentChange> docs = extractor.readDocuments(shard, workDir);
 *     docs.subscribe(doc -> ...);
 * }
 * }</pre>
 */
@Slf4j
public class SnapshotExtractor {

    private static final int OPENSEARCH_VERSION_MASK = 0x08000000;

    @Getter
    private final Version version;
    private final ClusterSnapshotReader snapshotReader;
    private final SourceRepo sourceRepo;

    private SnapshotExtractor(Version version, ClusterSnapshotReader snapshotReader, SourceRepo sourceRepo) {
        this.version = version;
        this.snapshotReader = snapshotReader;
        this.sourceRepo = sourceRepo;
    }

    /**
     * Creates a SnapshotExtractor with the given components. Useful when the caller
     * has already constructed the snapshot reader and source repo (e.g. from CLI args).
     */
    public static SnapshotExtractor create(Version version, ClusterSnapshotReader snapshotReader, SourceRepo sourceRepo) {
        return new SnapshotExtractor(version, snapshotReader, sourceRepo);
    }

    /**
     * Creates a SnapshotExtractor for a local snapshot directory with a known version.
     */
    public static SnapshotExtractor forLocalSnapshot(Path snapshotDir, Version version) {
        var fileFinder = SnapshotReaderRegistry.getSnapshotFileFinder(version, true);
        var sourceRepo = new FileSystemRepo(snapshotDir, fileFinder);
        var reader = SnapshotReaderRegistry.getSnapshotReader(version, sourceRepo, true);
        return new SnapshotExtractor(version, reader, sourceRepo);
    }

    /**
     * Lists all shards for a given index in the snapshot.
     */
    public List<ShardEntry> listShards(String snapshotName, String indexName) {
        var repoDataProvider = snapshotReader.getShardMetadata().getRepoDataProvider();
        var indexId = repoDataProvider.getIndexId(indexName);

        // Get shard count from index metadata
        var indexMetadata = snapshotReader.getIndexMetadata().fromRepo(snapshotName, indexName);
        int shardCount = indexMetadata.getNumberOfShards();

        return IntStream.range(0, shardCount)
            .mapToObj(shardId -> {
                var meta = snapshotReader.getShardMetadata().fromRepo(snapshotName, indexName, shardId);
                return new ShardEntry(snapshotName, indexName, indexId, shardId, meta);
            })
            .toList();
    }

    /**
     * Lists all index names in the given snapshot.
     */
    public List<String> listIndices(String snapshotName) {
        return snapshotReader.getShardMetadata()
            .getRepoDataProvider()
            .getIndicesInSnapshot(snapshotName)
            .stream()
            .map(idx -> idx.getName())
            .toList();
    }

    /**
     * Lists all snapshot names in the repository.
     */
    public List<String> listSnapshots() {
        return snapshotReader.getShardMetadata()
            .getRepoDataProvider()
            .getSnapshots()
            .stream()
            .map(s -> s.getName())
            .toList();
    }

    /** Delta comparison requires complete stored source in both commits. */
    public void validateDeltaSource(String snapshotName, String indexName) {
        var metadata = snapshotReader.getIndexMetadata().fromRepo(snapshotName, indexName);
        if (metadata.needsSourceReconstruction()) {
            throw new IllegalArgumentException("Delta migration requires complete _source: snapshot "
                + snapshotName + ", index " + indexName);
        }
    }

    /**
     * Reads all documents from a shard entry. Unpacks shard files to workDir first.
     *
     * @param shard   the shard to read (from {@link #listShards})
     * @param workDir temporary directory for unpacked Lucene files
     * @return a Flux of document changes (additions and deletions)
     */
    public Flux<LuceneDocumentChange> readDocuments(ShardEntry shard, Path workDir) {
        return readDocuments(shard, workDir, 0);
    }

    /**
     * Reads documents from a shard entry starting at the given Lucene doc index.
     * Uses binary search to skip directly to the right segment — no re-reading.
     *
     * @param shard       the shard to read (from {@link #listShards})
     * @param workDir     temporary directory for unpacked Lucene files
     * @param startDocIdx the Lucene doc index to resume from (0 for start)
     * @return a Flux of document changes starting from startDocIdx
     */
    public Flux<LuceneDocumentChange> readDocuments(ShardEntry shard, Path workDir, int startDocIdx) {
        return readDocuments(shard, workDir, startDocIdx, null);
    }

    /**
     * Reads documents from a shard entry starting at the given Lucene doc index,
     * optionally using a FieldMappingContext for sourceless document reconstruction.
     *
     * @param shard          the shard to read (from {@link #listShards})
     * @param workDir        temporary directory for unpacked Lucene files
     * @param startDocIdx    the Lucene doc index to resume from (0 for start)
     * @param mappingContext mapping context for _source reconstruction (null to skip sourceless docs)
     * @return a Flux of document changes starting from startDocIdx
     */
    public Flux<LuceneDocumentChange> readDocuments(ShardEntry shard, Path workDir, int startDocIdx,
                                                     FieldMappingContext mappingContext) {
        return readDocuments(shard, workDir, startDocIdx, mappingContext, false);
    }

    public Flux<LuceneDocumentChange> readDocuments(ShardEntry shard, Path workDir, int startDocIdx,
                                                     FieldMappingContext mappingContext, boolean useRecoverySource) {
        return readDocuments(shard, workDir, startDocIdx, mappingContext, useRecoverySource, null);
    }

    /**
     * @param snapshotCountsSink receives the shard's document counts once the reader is
     *                         open. May be null.
     */
    public Flux<LuceneDocumentChange> readDocuments(ShardEntry shard, Path workDir, int startDocIdx,
                                                     FieldMappingContext mappingContext, boolean useRecoverySource,
                                                     Consumer<SnapshotDocumentCounts> snapshotCountsSink) {
        var repoAccessor = new SourceRepoAccessor(sourceRepo);
        var unpackerFactory = new SnapshotShardUnpacker.Factory(repoAccessor, workDir);
        var readerFactory = new LuceneIndexReader.Factory(snapshotReader);

        // Unpack shard files
        var unpacker = unpackerFactory.create(
            new HashSet<>(shard.metadata().getFiles()),
            shard.indexName(),
            shard.indexId(),
            shard.shardId()
        );
        unpacker.unpack();

        // Read documents from startDocIdx (binary search to segment)
        Path shardPath = workDir.resolve(shard.indexName()).resolve(String.valueOf(shard.shardId()));
        LuceneIndexReader indexReader = readerFactory.getReader(shardPath);
        return LuceneReader.streamDocumentChanges(indexReader, shard.metadata().getSegmentFileName(), startDocIdx,
            mappingContext, useRecoverySource, snapshotCountsSink == null ? null : nestedPathField(shard),
            snapshotCountsSink);
    }

    private String nestedPathField(ShardEntry shard) {
        var settings = snapshotReader.getIndexMetadata().fromRepo(shard.snapshotName(), shard.indexName()).getSettings();
        return nestedPathField(settings.path("index").path("version").path("created").asInt());
    }

    static String nestedPathField(int indexCreationVersion) {
        boolean modern = indexCreationVersion >= OPENSEARCH_VERSION_MASK
            ? (indexCreationVersion ^ OPENSEARCH_VERSION_MASK) >= 2_00_00_99
            : indexCreationVersion >= 8_00_00_99;
        return modern ? "_nested_path" : "_type";
    }

    /**
     * Reads delta documents between a previous and current shard. Returns deletions first,
     * then additions — matching the ordering used by {@code MigrationPipeline}.
     *
     * @param currentShard        the current snapshot's shard entry
     * @param previousShard       the previous snapshot's shard entry
     * @param deltaMode           which changes to include (additions, deletions, or both)
     * @param workDir             temporary directory for unpacked Lucene files
     * @param deltaContextFactory supplier for delta stream metrics context
     * @return a Flux of document changes (deletions first, then additions)
     */
    public Flux<LuceneDocumentChange> readDeltaDocuments(
        ShardEntry currentShard,
        ShardEntry previousShard,
        DeltaMode deltaMode,
        Path workDir,
        Supplier<IRfsContexts.IDeltaStreamContext> deltaContextFactory
    ) {
        return readDeltaDocuments(currentShard, previousShard, deltaMode, workDir, deltaContextFactory, null);
    }

    public Flux<LuceneDocumentChange> readDeltaDocuments(
        ShardEntry currentShard,
        ShardEntry previousShard,
        DeltaMode deltaMode,
        Path workDir,
        Supplier<IRfsContexts.IDeltaStreamContext> deltaContextFactory,
        Consumer<SnapshotDocumentCounts> snapshotCounts
    ) {
        return readDeltaPair(currentShard, previousShard, deltaMode, workDir, deltaContextFactory, snapshotCounts, true);
    }

    /** The snapshot repository's index ID is not the source index's incarnation UUID. */
    public String getIndexUuid(String snapshotName, String indexName) {
        var settings = snapshotReader.getIndexMetadata().fromRepo(snapshotName, indexName).getSettings();
        var uuid = settings.path("index").path("uuid").asText(settings.path("index.uuid").asText(""));
        if (uuid.isBlank()) {
            throw new IllegalArgumentException("Snapshot index has no source UUID: " + snapshotName + "/" + indexName);
        }
        return uuid;
    }

    /**
     * Diff a coordinated group of shards, completing every deletion before any addition.
     * Readers are opened one shard pair at a time to preserve the worker's bounded disk usage.
     */
    public Flux<LuceneDocumentChange> readDeltaDocuments(
        List<ShardEntry> currentShards, List<ShardEntry> previousShards, DeltaMode deltaMode, Path workDir,
        Supplier<IRfsContexts.IDeltaStreamContext> deltaContextFactory,
        Consumer<SnapshotDocumentCounts> snapshotCounts
    ) {
        return Flux.using(
            () -> Schedulers.newBoundedElastic(1, Schedulers.DEFAULT_BOUNDED_ELASTIC_QUEUESIZE,
                "delta-initialization", 60, true),
            scheduler -> Flux.defer(() -> {
                var current = new HashMap<Integer, ShardEntry>();
                var previous = new HashMap<Integer, ShardEntry>();
                currentShards.forEach(shard -> current.put(shard.shardId(), shard));
                previousShards.forEach(shard -> previous.put(shard.shardId(), shard));
                var shardNumbers = new TreeSet<Integer>(current.keySet());
                shardNumbers.addAll(previous.keySet());
                var counts = new HashMap<Integer, SnapshotDocumentCounts>();
                var phases = switch (deltaMode) {
                    case UPDATES_ONLY -> List.of(DeltaMode.UPDATES_ONLY);
                    case DELETES_ONLY -> List.of(DeltaMode.DELETES_ONLY);
                    case UPDATES_AND_DELETES -> List.of(DeltaMode.DELETES_ONLY, DeltaMode.UPDATES_ONLY);
                };
                return Flux.fromIterable(phases).concatMap(phase -> Flux.fromIterable(shardNumbers).concatMap(shard ->
                    readDeltaPair(current.get(shard), previous.get(shard), phase, workDir, deltaContextFactory, count -> {
                        counts.put(shard, count);
                        if (snapshotCounts != null && counts.size() == current.size()) {
                            snapshotCounts.accept(new SnapshotDocumentCounts(
                                counts.values().stream().mapToLong(SnapshotDocumentCounts::liveDocuments).sum(),
                                counts.values().stream().mapToLong(SnapshotDocumentCounts::nestedDocuments).sum(),
                                counts.values().stream().mapToLong(SnapshotDocumentCounts::tombstonedDocuments).sum()));
                        }
                    }, phase == phases.getFirst()).subscribeOn(scheduler)));
        }), Scheduler::dispose);
    }

    private static Set<ShardFileInfo> compatibleFiles(ShardEntry previous, ShardEntry current) {
        if (!previous.indexId().equals(current.indexId()) || previous.shardId() != current.shardId()) return null;
        var files = new HashMap<String, ShardFileInfo>();
        for (var shard : List.of(previous, current)) {
            for (var file : shard.metadata().getFiles()) {
                var existing = files.putIfAbsent(file.getPhysicalName(), file);
                if (existing != null && !existing.key().equals(file.key())) return null;
            }
        }
        return new HashSet<>(files.values());
    }

    private DeltaLuceneReader.ShardReader openDeltaReader(
        ShardEntry shard, Path workDir, Set<ShardFileInfo> files
    ) throws IOException {
        var uuid = getIndexUuid(shard.snapshotName(), shard.indexName());
        if (files != null) {
            new SnapshotShardUnpacker.Factory(new SourceRepoAccessor(sourceRepo), workDir)
                .create(files, shard.indexName(), shard.indexId(), shard.shardId()).unpack();
        }
        var path = workDir.resolve(shard.indexName()).resolve(String.valueOf(shard.shardId()));
        var reader = new LuceneIndexReader.Factory(snapshotReader).getReader(path)
            .getReader(shard.metadata().getSegmentFileName());
        return new DeltaLuceneReader.ShardReader(uuid, shard.shardId(), reader);
    }

    private Flux<LuceneDocumentChange> readDeltaPair(
        ShardEntry currentShard, ShardEntry previousShard, DeltaMode deltaMode, Path workDir,
        Supplier<IRfsContexts.IDeltaStreamContext> deltaContextFactory, Consumer<SnapshotDocumentCounts> snapshotCounts,
        boolean recordSegments
    ) {
        return Flux.using(() -> {
            var opened = new ArrayList<DeltaLuceneReader.ShardReader>();
            var directory = Files.createTempDirectory(Files.createDirectories(workDir), "delta-");
            var resource = new DeltaReaders(directory, opened, new ArrayList<>());
            try {
                // Shared immutable files can be unpacked once, but reused names across incarnations cannot.
                var sharedFiles = previousShard != null && currentShard != null
                    && getIndexUuid(previousShard.snapshotName(), previousShard.indexName())
                        .equals(getIndexUuid(currentShard.snapshotName(), currentShard.indexName()))
                    ? compatibleFiles(previousShard, currentShard) : null;
                if (previousShard != null) {
                    resource.sourceShards().add(previousShard);
                    opened.add(openDeltaReader(previousShard, directory.resolve("previous"),
                        sharedFiles == null ? new HashSet<>(previousShard.metadata().getFiles()) : sharedFiles));
                }
                if (currentShard != null) {
                    resource.sourceShards().add(currentShard);
                    opened.add(openDeltaReader(currentShard, directory.resolve(sharedFiles == null ? "current" : "previous"),
                        sharedFiles == null ? new HashSet<>(currentShard.metadata().getFiles()) : null));
                    if (snapshotCounts != null) {
                        snapshotCounts.accept(LuceneReader.countSnapshotDocuments(
                            opened.get(opened.size() - 1).reader(), nestedPathField(currentShard)));
                    }
                }
                return resource;
            } catch (Exception | Error e) {
                try {
                    closeDeltaReaders(resource);
                } catch (RuntimeException cleanupFailure) {
                    e.addSuppressed(cleanupFailure);
                }
                throw e;
            }
        }, resource -> {
            var opened = resource.shards();
            var previous = previousShard == null ? List.<DeltaLuceneReader.ShardReader>of() : List.of(opened.get(0));
            var current = currentShard == null ? List.<DeltaLuceneReader.ShardReader>of()
                : List.of(opened.get(opened.size() - 1));
            DeltaLuceneReader.DeltaResult delta;
            try (var context = deltaContextFactory.get()) {
                delta = DeltaLuceneReader.readDeltaDocsByLeavesFromStartingPosition(previous, current, 0, context,
                    deltaMode, recordSegments, previousShard == null || currentShard == null ? java.util.Set.of()
                        : DeltaLuceneReader.sharedLegacySegments(previousShard.metadata(), currentShard.metadata()));
            }
            var deletes = deltaMode == DeltaMode.UPDATES_ONLY ? Flux.<LuceneDocumentChange>empty() : delta.deletions;
            var additions = deltaMode == DeltaMode.DELETES_ONLY ? Flux.<LuceneDocumentChange>empty() : delta.additions;
            return Flux.concat(deletes, additions);
        }, this::closeDeltaReaders);
    }

    private record DeltaReaders(
        Path directory, List<DeltaLuceneReader.ShardReader> shards, List<ShardEntry> sourceShards
    ) {}

    private void closeDeltaReaders(DeltaReaders readers) {
        LuceneDirectoryReader.getCleanupRunnable(
            readers.shards().stream().map(DeltaLuceneReader.ShardReader::reader).toArray(LuceneDirectoryReader[]::new)).run();
        try (var paths = Files.walk(readers.directory())) {
            for (var path : paths.sorted(Comparator.reverseOrder()).toList()) {
                Files.deleteIfExists(path);
            }
        } catch (IOException e) {
            throw new UncheckedIOException("Cannot clean up delta shard files", e);
        } finally {
            readers.sourceShards().forEach(shard -> sourceRepo.releaseShardFiles(shard.indexId(), shard.shardId()));
        }
    }

    /**
     * Provides access to the underlying ClusterSnapshotReader for advanced use cases.
     */
    public ClusterSnapshotReader getSnapshotReader() {
        return snapshotReader;
    }

    /**
     * Represents a shard within a snapshot index.
     */
    @SuppressWarnings({"java:S100", "java:S1186"})
    public record ShardEntry(
        String snapshotName,
        String indexName,
        String indexId,
        int shardId,
        ShardMetadata metadata
    ) {}
}
