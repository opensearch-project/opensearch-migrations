package org.opensearch.migrations.bulkload.delta;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Set;

import org.opensearch.migrations.bulkload.common.DeltaMode;
import org.opensearch.migrations.bulkload.common.DocumentChangeType;
import org.opensearch.migrations.bulkload.lucene.LuceneDirectoryReader;
import org.opensearch.migrations.bulkload.lucene.LuceneDocument;
import org.opensearch.migrations.bulkload.lucene.LuceneField;
import org.opensearch.migrations.bulkload.lucene.LuceneLeafReader;
import org.opensearch.migrations.bulkload.lucene.LuceneLeafReaderContext;
import org.opensearch.migrations.bulkload.tracing.IRfsContexts;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import reactor.core.publisher.Flux;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.mockito.Mockito.CALLS_REAL_METHODS;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class DeltaLuceneReaderIdentityTest {
    @ParameterizedTest
    @CsvSource({"new-uuid, 0", "old-uuid, 1"})
    void differentIndexOrShardCanReuseTheSameSegment(String currentUuid, int currentShard) throws Exception {
        var previous = shard("old-uuid", 0, "old-only", "reused");
        var current = shard(currentUuid, currentShard, "new-only", "reused");
        var context = mock(IRfsContexts.IDeltaStreamContext.class);

        var delta = DeltaLuceneReader.readDeltaDocsByLeavesFromStartingPosition(
            previous, current, 0, context, DeltaMode.UPDATES_AND_DELETES, Set.of());
        var changes = Flux.concat(delta.deletions, delta.additions).collectList().block();

        assertEquals(List.of("old-only", "reused", "new-only", "reused"),
            changes.stream().map(change -> change.getId()).toList());
        assertEquals(List.of(DocumentChangeType.DELETE, DocumentChangeType.DELETE,
            DocumentChangeType.INDEX, DocumentChangeType.INDEX),
            changes.stream().map(change -> change.getOperation()).toList());
        verify(context).recordDeltaDeletions(2);
        verify(context).recordDeltaAdditions(2);
    }

    @Test
    void unchangedIndexShardAndSegmentStillUseTheOrdinaryDelta() throws Exception {
        var previous = shard("same-uuid", 0, "unchanged");
        var current = shard("same-uuid", 0, "unchanged");
        var context = mock(IRfsContexts.IDeltaStreamContext.class);

        var delta = DeltaLuceneReader.readDeltaDocsByLeavesFromStartingPosition(
            previous, current, 0, context, DeltaMode.UPDATES_AND_DELETES, Set.of());

        assertEquals(List.of(), Flux.concat(delta.deletions, delta.additions).collectList().block());
        verify(context).recordDeltaDeletions(0);
        verify(context).recordDeltaAdditions(0);
    }

    private static DeltaLuceneReader.ShardReader shard(String uuid, int shardNumber, String... ids) throws Exception {
        var leaf = mock(LuceneLeafReader.class, CALLS_REAL_METHODS);
        when(leaf.getSegmentName()).thenReturn("_0");
        when(leaf.getSegmentId()).thenReturn("stable-segment-id");
        when(leaf.maxDoc()).thenReturn(ids.length);
        when(leaf.newView()).thenReturn(leaf);
        for (int i = 0; i < ids.length; i++) {
            var id = mock(LuceneField.class);
            when(id.name()).thenReturn("_id");
            when(id.asUid()).thenReturn(ids[i]);
            var source = mock(LuceneField.class);
            when(source.name()).thenReturn("_source");
            when(source.utf8Value()).thenReturn("{}".getBytes(StandardCharsets.UTF_8));
            LuceneDocument document = () -> List.of(id, source);
            when(leaf.document(i)).thenReturn(document);
        }
        var directory = mock(LuceneDirectoryReader.class);
        when(directory.leaves()).thenAnswer(call -> List.of((LuceneLeafReaderContext) () -> leaf));
        return new DeltaLuceneReader.ShardReader(uuid, shardNumber, directory);
    }
}
