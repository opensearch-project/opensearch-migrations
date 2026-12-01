package org.opensearch.migrations.bulkload;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.Stream;

import org.opensearch.migrations.bulkload.common.DeltaMode;
import org.opensearch.migrations.bulkload.common.DocumentExceptionAllowlist;
import org.opensearch.migrations.bulkload.common.OpenSearchClientFactory;
import org.opensearch.migrations.bulkload.common.RepoUri;
import org.opensearch.migrations.bulkload.common.SnapshotCreator;
import org.opensearch.migrations.bulkload.common.SourceRepo;
import org.opensearch.migrations.bulkload.common.http.ConnectionContextTestParams;
import org.opensearch.migrations.bulkload.http.ClusterOperations;
import org.opensearch.migrations.bulkload.pipeline.DocumentMigrationPipeline;
import org.opensearch.migrations.bulkload.pipeline.PipelineException;
import org.opensearch.migrations.bulkload.pipeline.adapter.LuceneSnapshotSource;
import org.opensearch.migrations.bulkload.pipeline.adapter.OpenSearchDocumentSink;
import org.opensearch.migrations.bulkload.pipeline.model.BatchResult;
import org.opensearch.migrations.bulkload.pipeline.model.CollectionMetadata;
import org.opensearch.migrations.bulkload.pipeline.model.Document;
import org.opensearch.migrations.bulkload.pipeline.sink.DocumentSink;
import org.opensearch.migrations.bulkload.tracing.RfsContexts;
import org.opensearch.migrations.bulkload.worker.SnapshotRunner;
import org.opensearch.migrations.cluster.SnapshotReaderRegistry;
import org.opensearch.migrations.reindexer.tracing.DocumentMigrationTestContext;
import org.opensearch.migrations.snapshot.creation.tracing.SnapshotTestContext;
import org.opensearch.migrations.testfixtures.SearchClusterContainer;
import org.opensearch.migrations.testfixtures.SupportedClusters;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import reactor.core.publisher.Mono;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;

@Tag("isolatedTest")
class RecreatedIndexDeltaTest {
    private static final String INDEX = "recreated-index";
    private static final ObjectMapper MAPPER = new ObjectMapper();
    @TempDir Path directory;

    static Stream<Arguments> recreatedIndexScenarios() {
        return SupportedClusters.supportedSources(true).stream().flatMap(source ->
            Stream.of(Arguments.of(source, 3, 1), Arguments.of(source, 1, 3)));
    }

    @ParameterizedTest(name = "{0}: recreated index {1} old shards -> {2} new shards")
    @MethodSource("recreatedIndexScenarios")
    void deletesOldIncarnationBeforeReloadAndResumesWithoutReplacingTargetMetadata(
        SearchClusterContainer.ContainerVersion sourceVersion, int oldShards, int newShards
    )
        throws Exception {
        try (var sourceCluster = new SearchClusterContainer(sourceVersion);
             var targetCluster = new SearchClusterContainer(SearchClusterContainer.OS_V2_19_4)) {
            sourceCluster.start();
            targetCluster.start();
            var sourceOps = new ClusterOperations(sourceCluster);
            var targetOps = new ClusterOperations(targetCluster);
            sourceOps.createIndex(INDEX, indexSettings(oldShards));
            var oldRoutes = routesForEveryShard(sourceOps, oldShards, "old");
            for (int shard = 0; shard < oldShards; shard++) {
                sourceOps.createDocument(INDEX, "old-only-" + shard, "{\"value\":\"old\"}", oldRoutes.get(shard), null);
            }
            sourceOps.createDocument(INDEX, "reused", "{\"value\":\"before\"}", oldRoutes.getFirst(), null);
            sourceOps.refresh(INDEX);
            snapshot(sourceCluster, "before");
            assertEquals(200, sourceOps.delete("/" + INDEX).getKey());
            sourceOps.createIndex(INDEX, indexSettings(newShards));
            var newRoutes = routesForEveryShard(sourceOps, newShards, "new");
            for (int shard = 0; shard < newShards; shard++) {
                sourceOps.createDocument(INDEX, "new-only-" + shard, "{\"value\":\"new\"}", newRoutes.get(shard), null);
            }
            sourceOps.createDocument(INDEX, "reused", "{\"value\":\"after\"}", newRoutes.getLast(), null);
            sourceOps.refresh(INDEX);
            snapshot(sourceCluster, "after");
            sourceCluster.copySnapshotData(directory.resolve("snapshots").toString());
            var extractor = SnapshotExtractor.forLocalSnapshot(directory.resolve("snapshots"),
                sourceCluster.getContainerVersion().getVersion());
            assertNotEquals(extractor.getIndexUuid("before", INDEX), extractor.getIndexUuid("after", INDEX));

            targetOps.createIndex(INDEX, """
                {"settings":{"number_of_shards":2,"number_of_replicas":0,"refresh_interval":"17s"},
                 "mappings":{"_meta":{"preserve":"target-metadata"},"properties":{"value":{"type":"keyword"}}},
                 "aliases":{"preserved-alias":{}}}
                """);
            var metadataBefore = MAPPER.readTree(targetOps.get("/" + INDEX).getValue());
            var targetClient = client(targetCluster);
            try (var sink = new OpenSearchDocumentSink(targetClient, null, false, DocumentExceptionAllowlist.empty(), null);
                 var initial = LuceneSnapshotSource.builder(extractor, "before", directory.resolve("initial")).build()) {
                new DocumentMigrationPipeline(initial, sink, 1, Long.MAX_VALUE, 4, 4)
                    .migrateAll().blockLast(Duration.ofMinutes(2));
                assertEquals(oldShards + 1, targetOps.getDocCount(INDEX));
                var cached = cachingExtractor(extractor, directory.resolve("download-cache"));
                var measuredContext = DocumentMigrationTestContext.factory().withTracking(false, true, false);
                try (var measured = LuceneSnapshotSource.builder(cached.extractor(), "after", directory.resolve("measure"))
                    .delta("before", DeltaMode.UPDATES_AND_DELETES,
                        () -> new RfsContexts.DeltaStreamContext(measuredContext, null)).build()) {
                    var changes = measured.readDocuments(measured.listPartitions(INDEX).getFirst(), 0)
                        .collectList().block(Duration.ofMinutes(2));
                    assertEquals(oldShards + newShards + 2, changes.size());
                    for (var expected : java.util.Map.of("deltaDeletions", oldShards + 1, "deltaAdditions", newShards + 1)
                        .entrySet()) {
                        long actual = measuredContext.inMemoryInstrumentationBundle.getFinishedMetrics().stream()
                            .filter(metric -> metric.getName().equals(expected.getKey()))
                            .flatMap(metric -> metric.getLongSumData().getPoints().stream())
                            .mapToLong(point -> point.getValue()).sum();
                        assertEquals(expected.getValue().longValue(), actual, "grouped metrics must not count both phases twice");
                    }
                }
                var context = DocumentMigrationTestContext.factory().noOtelTracking();
                try (var delta = LuceneSnapshotSource.builder(cached.extractor(), "after", directory.resolve("delta"))
                    .delta("before", DeltaMode.UPDATES_AND_DELETES,
                        () -> new RfsContexts.DeltaStreamContext(context, null)).build()) {
                    var partitions = delta.listPartitions(INDEX);
                    assertEquals(1, partitions.size());
                    var checkpoint = new AtomicLong();
                    var stopBeforeUpserts = new DocumentSink() {
                        @Override
                        public Mono<Void> createCollection(CollectionMetadata metadata) {
                            return sink.createCollection(metadata);
                        }

                        @Override
                        public Mono<BatchResult> writeBatch(String index, List<Document> batch) {
                            if (batch.stream().anyMatch(doc -> doc.operation() == Document.Operation.UPSERT)) {
                                // This runs while multiple bulk requests are allowed in flight. Every old
                                // delete must already be acknowledged, including the old routed document.
                                assertEquals(0, targetOps.getDocCount(INDEX));
                                return Mono.error(new IllegalStateException("injected interruption before reload"));
                            }
                            return sink.writeBatch(index, batch);
                        }
                    };
                    var interrupted = new DocumentMigrationPipeline(delta, stopBeforeUpserts, 1, Long.MAX_VALUE, 4, 4);
                    var failure = assertThrows(PipelineException.class, () ->
                        interrupted.migratePartition(partitions.get(0), INDEX, 0)
                            .doOnNext(cursor -> checkpoint.set(cursor.nextPosition()))
                            .blockLast(Duration.ofMinutes(2)));
                    assertEquals("injected interruption before reload", failure.getCause().getMessage());
                    assertEquals(oldShards + 1, checkpoint.get());
                    assertEquals(0, targetOps.getDocCount(INDEX));
                    assertTrue(cached.activeShards().isEmpty(), "release cached shards before resuming an interrupted read");
                    new DocumentMigrationPipeline(delta, sink, 1, Long.MAX_VALUE, 4, 4)
                        .migratePartition(partitions.get(0), INDEX, checkpoint.get()).blockLast(Duration.ofMinutes(2));
                    assertEquals(newShards + 1, targetOps.getDocCount(INDEX));
                    for (int shard = 0; shard < oldShards; shard++) {
                        assertEquals(404, targetOps.get("/" + INDEX + "/_doc/old-only-" + shard
                            + "?routing=" + oldRoutes.get(shard)).getKey());
                    }
                    var reused = MAPPER.readTree(targetOps.get("/" + INDEX + "/_doc/reused?routing="
                        + newRoutes.getLast()).getValue());
                    assertEquals("after", reused.path("_source").path("value").asText());
                    assertFalse(reused.path("_source").isMissingNode());
                }
                assertTrue(cached.downloads().get() > 0);
                assertTrue(cached.peakShards().get() <= 2, "remote blob downloads must not accumulate beyond one shard pair");
                try (var files = Files.walk(directory.resolve("download-cache"))) {
                    assertEquals(0, files.filter(Files::isRegularFile).count(), "downloaded blobs must be released");
                }
                assertTrue(cached.activeShards().isEmpty(), "release cached shards after completion or cancellation");
            }
            assertEquals(metadataBefore, MAPPER.readTree(targetOps.get("/" + INDEX).getValue()),
                "Index UUID, shard count, mappings, settings and aliases must survive the document replacement");
        }
    }

    private record CachedShard(String indexId, int shardId) {}

    private record CachedExtractor(
        SnapshotExtractor extractor, Set<CachedShard> activeShards, AtomicInteger peakShards, AtomicInteger downloads
    ) {}

    private static CachedExtractor cachingExtractor(SnapshotExtractor original, Path cache) {
        var delegate = original.getSnapshotReader().getShardMetadata().getRepoDataProvider().getRepo();
        var active = new HashSet<CachedShard>();
        var peak = new AtomicInteger();
        var downloads = new AtomicInteger();
        var cachedRepo = mock(SourceRepo.class, invocation -> {
            var args = invocation.getArguments();
            if (invocation.getMethod().getName().equals("releaseShardFiles")) {
                SourceRepo.deleteCachedShard(cache, cache.resolve((String) args[0]).resolve(args[1].toString()));
                active.remove(new CachedShard((String) args[0], (Integer) args[1]));
                return null;
            }
            var value = invocation.getMethod().invoke(delegate, args);
            if (invocation.getMethod().getName().equals("getBlobFilePath")) {
                var file = cache.resolve((String) args[0]).resolve(args[1].toString()).resolve((String) args[2]);
                Files.createDirectories(file.getParent());
                if (!Files.exists(file)) {
                    Files.copy((Path) value, file);
                    downloads.incrementAndGet();
                }
                active.add(new CachedShard((String) args[0], (Integer) args[1]));
                peak.accumulateAndGet(active.size(), Math::max);
                return file;
            }
            return value;
        });
        var version = original.getVersion();
        return new CachedExtractor(SnapshotExtractor.create(version,
            SnapshotReaderRegistry.getSnapshotReader(version, cachedRepo, true), cachedRepo), active, peak, downloads);
    }

    private static String indexSettings(int shards) {
        return "{\"settings\":{\"number_of_shards\":" + shards + ",\"number_of_replicas\":0}}";
    }

    private static List<String> routesForEveryShard(ClusterOperations operations, int shardCount, String prefix)
        throws Exception {
        var routes = new TreeMap<Integer, String>();
        for (int candidate = 0; candidate < 100 && routes.size() < shardCount; candidate++) {
            var routing = prefix + "-" + candidate;
            var response = operations.get("/" + INDEX + "/_search_shards?routing=" + routing);
            assertEquals(200, response.getKey());
            int shard = MAPPER.readTree(response.getValue()).path("shards").get(0).get(0).path("shard").asInt();
            routes.putIfAbsent(shard, routing);
        }
        assertEquals(shardCount, routes.size(), "the regression must put documents on every shard");
        return List.copyOf(routes.values());
    }

    private static org.opensearch.migrations.bulkload.common.OpenSearchClient client(SearchClusterContainer cluster) {
        return new OpenSearchClientFactory(ConnectionContextTestParams.builder()
            .host(cluster.getUrl()).insecure(true).build().toConnectionContext()).determineVersionAndCreate();
    }

    private static void snapshot(SearchClusterContainer cluster, String name) throws Exception {
        SnapshotRunner.runAndWaitForCompletion(new SnapshotCreator(name, "recreated-index-repo", client(cluster),
            RepoUri.parse(SearchClusterContainer.CLUSTER_SNAPSHOT_DIR), List.of(INDEX),
            SnapshotTestContext.factory().noOtelTracking().createSnapshotCreateContext()));
    }
}
