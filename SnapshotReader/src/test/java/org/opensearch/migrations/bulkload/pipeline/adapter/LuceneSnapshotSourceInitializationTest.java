package org.opensearch.migrations.bulkload.pipeline.adapter;

import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.atomic.AtomicBoolean;

import org.opensearch.migrations.Version;
import org.opensearch.migrations.bulkload.SnapshotExtractor;
import org.opensearch.migrations.bulkload.common.DeltaMode;
import org.opensearch.migrations.bulkload.common.TestResources;
import org.opensearch.migrations.bulkload.pipeline.DocumentMigrationPipeline;
import org.opensearch.migrations.bulkload.pipeline.model.BatchResult;
import org.opensearch.migrations.bulkload.pipeline.model.Document;
import org.opensearch.migrations.bulkload.pipeline.sink.DocumentSink;
import org.opensearch.migrations.bulkload.tracing.IRfsContexts;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.api.parallel.Isolated;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import reactor.core.publisher.Mono;
import reactor.core.scheduler.Scheduler;
import reactor.core.scheduler.Schedulers;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

@Isolated("Temporarily replaces Reactor's shared bounded-elastic scheduler")
class LuceneSnapshotSourceInitializationTest {
    private static final String INDEX = "test_updates_deletes";
    private static final Duration TIMEOUT = Duration.ofSeconds(30);

    @TempDir
    private Path workDir;
    private Schedulers.Snapshot schedulerSnapshot;

    @BeforeEach
    void constrainSharedScheduler() {
        var firstPool = new AtomicBoolean(true);
        schedulerSnapshot = Schedulers.setFactoryWithSnapshot(new Schedulers.Factory() {
            @Override
            public Scheduler newBoundedElastic(int threadCap, int queuedTaskCap, ThreadFactory factory, int ttlSeconds) {
                return Schedulers.Factory.super.newBoundedElastic(
                    firstPool.getAndSet(false) ? 1 : threadCap, queuedTaskCap, factory, ttlSeconds);
            }
        });
        // Constrain only the shared pool, leaving independently owned schedulers unchanged.
        Schedulers.boundedElastic();
    }

    @AfterEach
    void restoreSchedulers() {
        Schedulers.resetFrom(schedulerSnapshot);
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void migratesRealSnapshotWithOneSharedWorker(boolean delta) {
        var snapshot = TestResources.SNAPSHOT_ES_6_8;
        var extractor = spy(SnapshotExtractor.forLocalSnapshot(snapshot.dir, Version.fromString("ES 6.8")));
        var builder = LuceneSnapshotSource.builder(extractor, snapshot.name, workDir);
        if (delta) {
            builder.delta(snapshot.name, DeltaMode.UPDATES_AND_DELETES, () -> mock(IRfsContexts.IDeltaStreamContext.class));
        }
        try (var source = builder.build()) {
            var partition = new EsShardPartition(snapshot.name, INDEX, 0);
            assertNotNull(source.readDocuments(partition, 0));
            verifyNoInteractions(extractor);

            var written = new ArrayList<Document>();
            var pipeline = pipeline(source, written);

            // This uses the real adapter, extractor, unpacker and pipeline; only the sink is mocked.
            // Sharing the initialization worker with the unpacker deadlocks even on a local fixture.
            var cursors = pipeline.migratePartition(partition, INDEX, 0).collectList().block(TIMEOUT);
            assertNotNull(cursors);
            assertEquals(delta ? 0 : 3, written.size());
            assertEquals(delta ? 0 : 3, cursors.stream().mapToLong(cursor -> cursor.docsInBatch()).sum());
        }
    }

    private static DocumentMigrationPipeline pipeline(LuceneSnapshotSource source, List<Document> written) {
        var sink = mock(DocumentSink.class);
        when(sink.writeBatch(eq(INDEX), anyList())).thenAnswer(invocation -> {
            List<Document> batch = invocation.getArgument(1);
            written.addAll(batch);
            return Mono.just(new BatchResult(batch.size(), batch.stream().mapToLong(Document::sourceLength).sum()));
        });
        return new DocumentMigrationPipeline(source, sink, 100, 1024 * 1024);
    }
}
