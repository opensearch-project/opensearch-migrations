/*
 * SPDX-License-Identifier: Apache-2.0
 *
 * The OpenSearch Contributors require contributions made to
 * this file be licensed under the Apache-2.0 license or a
 * compatible open source license.
 */

package org.opensearch.migrations.utils.kafka;

import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import org.apache.kafka.clients.admin.Admin;
import org.apache.kafka.clients.admin.AlterConsumerGroupOffsetsResult;
import org.apache.kafka.clients.admin.ConsumerGroupDescription;
import org.apache.kafka.clients.admin.DescribeConsumerGroupsResult;
import org.apache.kafka.clients.admin.ListConsumerGroupOffsetsResult;
import org.apache.kafka.clients.admin.ListOffsetsResult;
import org.apache.kafka.clients.admin.ListOffsetsResult.ListOffsetsResultInfo;
import org.apache.kafka.clients.admin.MemberDescription;
import org.apache.kafka.clients.admin.OffsetSpec;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.common.KafkaFuture;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.errors.GroupIdNotFoundException;
import org.apache.kafka.common.errors.StaleMemberEpochException;
import org.apache.kafka.common.errors.UnknownMemberIdException;
import org.apache.kafka.common.internals.KafkaFutureImpl;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyMap;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class KafkaConsumerGroupRecordSkipTest {
    private static final String GROUP = "replayer-target";
    private static final TopicPartition PARTITION_1 = new TopicPartition("traffic", 1);
    private static final TopicPartition PARTITION_0 = new TopicPartition("traffic", 0);
    private static final long BLOCKED_AT = 572_755L;

    private Admin admin;
    private AlterConsumerGroupOffsetsResult alterResult;

    @BeforeEach
    void setUp() {
        admin = mock(Admin.class);
        alterResult = mock(AlterConsumerGroupOffsetsResult.class);
        when(alterResult.partitionResult(any())).thenReturn(KafkaFuture.completedFuture(null));
        when(admin.alterConsumerGroupOffsets(anyString(), anyMap())).thenReturn(alterResult);
        givenMembers(0);
        givenCommitted(Map.of(
            PARTITION_0, new OffsetAndMetadata(10, "900"),
            PARTITION_1, new OffsetAndMetadata(BLOCKED_AT, "1700000000000")
        ));
        givenLogRange(0, BLOCKED_AT + 100);
    }

    @Test
    void advancesOnePartitionByOneAndKeepsTheReplayWatermark() throws Exception {
        var result = KafkaConsumerGroupRecordSkip.skip(admin, GROUP, PARTITION_1, BLOCKED_AT);

        Assertions.assertEquals(KafkaConsumerGroupRecordSkip.Outcome.SKIPPED, result.outcome());
        Assertions.assertEquals(BLOCKED_AT, result.previousOffset());
        Assertions.assertEquals(BLOCKED_AT + 1, result.newOffset());
        // Only the one partition is sent, so Kafka leaves every other partition's position alone.
        verify(admin).alterConsumerGroupOffsets(
            GROUP,
            Map.of(PARTITION_1, new OffsetAndMetadata(BLOCKED_AT + 1, "1700000000000"))
        );
        Assertions.assertEquals(
            "Skipped one record: consumer group 'replayer-target', topic 'traffic' partition 1 moved from "
                + "offset 572755 to 572756. The record remains in Kafka.\n",
            KafkaConsumerGroupRecordSkip.render(result)
        );
    }

    @Test
    void retryAfterSuccessChangesNothing() throws Exception {
        givenCommitted(Map.of(PARTITION_1, new OffsetAndMetadata(BLOCKED_AT + 1, "1700000000000")));

        var result = KafkaConsumerGroupRecordSkip.skip(admin, GROUP, PARTITION_1, BLOCKED_AT);

        Assertions.assertEquals(KafkaConsumerGroupRecordSkip.Outcome.ALREADY_PAST, result.outcome());
        Assertions.assertEquals(BLOCKED_AT + 1, result.newOffset());
        verify(admin, never()).alterConsumerGroupOffsets(anyString(), anyMap());
        Assertions.assertTrue(KafkaConsumerGroupRecordSkip.render(result).contains("Nothing was changed."));
    }

    @Test
    void refusesWhileTheGroupHasActiveMembers() {
        givenMembers(2);
        assertRefused(BLOCKED_AT, "has 2 active members");
    }

    @Test
    void refusesWhenTheCommittedOffsetIsBehindTheExpectedOffset() {
        givenCommitted(Map.of(PARTITION_1, new OffsetAndMetadata(BLOCKED_AT - 5, "")));
        assertRefused(BLOCKED_AT, "is at offset 572750");
    }

    @Test
    void refusesWhenTheCommittedOffsetIsFurtherAhead() {
        givenCommitted(Map.of(PARTITION_1, new OffsetAndMetadata(BLOCKED_AT + 2, "")));
        assertRefused(BLOCKED_AT, "not the expected offset 572755");
    }

    @Test
    void refusesWhenThePartitionHasNoCommittedOffset() {
        givenCommitted(Map.of(PARTITION_0, new OffsetAndMetadata(10, "")));
        assertRefused(BLOCKED_AT, "has no committed offset for topic 'traffic' partition 1");
    }

    @Test
    void refusesWhenNoRecordExistsAtTheOffset() {
        givenLogRange(0, BLOCKED_AT);
        assertRefused(BLOCKED_AT, "There is no record at offset 572755");
    }

    @Test
    void refusesWhenRetentionHasAlreadyRemovedTheRecord() {
        givenLogRange(BLOCKED_AT + 1, BLOCKED_AT + 100);
        assertRefused(BLOCKED_AT, "already been removed by retention");
    }

    @Test
    void refusesAnUnknownGroup() {
        var described = mock(DescribeConsumerGroupsResult.class);
        when(described.describedGroups()).thenReturn(Map.of(GROUP, failed(new GroupIdNotFoundException("none"))));
        when(admin.describeConsumerGroups(List.of(GROUP))).thenReturn(described);
        assertRefused(BLOCKED_AT, "does not exist");
    }

    @ParameterizedTest
    @ValueSource(strings = { "classic", "consumer" })
    void reportsAConsumerThatJoinsBeforeTheChangeAsRefused(String groupProtocol) {
        // These are the errors kafka-clients raises when the coordinator rejects an offset change because the
        // group has live members.
        Exception rejection = groupProtocol.equals("classic")
            ? new UnknownMemberIdException("joined")
            : new StaleMemberEpochException("joined");
        when(alterResult.partitionResult(PARTITION_1)).thenReturn(failed(rejection));
        var refused = Assertions.assertThrows(
            KafkaConsumerGroupRecordSkip.RefusedException.class,
            () -> KafkaConsumerGroupRecordSkip.skip(admin, GROUP, PARTITION_1, BLOCKED_AT)
        );
        Assertions.assertTrue(refused.getMessage().contains("Kafka rejected the change"), refused::getMessage);
    }

    @Test
    void refusesANegativeOffset() {
        assertRefused(-1, "must not be negative");
    }

    private void assertRefused(long expectedOffset, String messageFragment) {
        var refused = Assertions.assertThrows(
            KafkaConsumerGroupRecordSkip.RefusedException.class,
            () -> KafkaConsumerGroupRecordSkip.skip(admin, GROUP, PARTITION_1, expectedOffset)
        );
        Assertions.assertTrue(
            refused.getMessage().contains(messageFragment),
            () -> "Expected '" + messageFragment + "' in: " + refused.getMessage()
        );
        verify(admin, never()).alterConsumerGroupOffsets(anyString(), anyMap());
    }

    private void givenMembers(int count) {
        var description = mock(ConsumerGroupDescription.class);
        when(description.members()).thenReturn(
            Collections.nCopies(count, mock(MemberDescription.class))
        );
        var described = mock(DescribeConsumerGroupsResult.class);
        when(described.describedGroups()).thenReturn(Map.of(GROUP, KafkaFuture.completedFuture(description)));
        when(admin.describeConsumerGroups(List.of(GROUP))).thenReturn(described);
    }

    private void givenCommitted(Map<TopicPartition, OffsetAndMetadata> committed) {
        var groupOffsets = mock(ListConsumerGroupOffsetsResult.class);
        when(groupOffsets.partitionsToOffsetAndMetadata()).thenReturn(KafkaFuture.completedFuture(committed));
        when(admin.listConsumerGroupOffsets(GROUP)).thenReturn(groupOffsets);
    }

    private void givenLogRange(long start, long end) {
        var earliest = mock(ListOffsetsResult.class);
        when(earliest.partitionResult(PARTITION_1)).thenReturn(KafkaFuture.completedFuture(offsetInfo(start)));
        var latest = mock(ListOffsetsResult.class);
        when(latest.partitionResult(PARTITION_1)).thenReturn(KafkaFuture.completedFuture(offsetInfo(end)));
        when(admin.listOffsets(argThat(specs -> specs != null
            && specs.get(PARTITION_1) instanceof OffsetSpec.EarliestSpec))).thenReturn(earliest);
        when(admin.listOffsets(argThat(specs -> specs != null
            && specs.get(PARTITION_1) instanceof OffsetSpec.LatestSpec))).thenReturn(latest);
    }

    private static ListOffsetsResultInfo offsetInfo(long offset) {
        return new ListOffsetsResultInfo(offset, -1, Optional.empty());
    }

    private static <T> KafkaFuture<T> failed(Throwable cause) {
        var future = new KafkaFutureImpl<T>();
        future.completeExceptionally(cause);
        return future;
    }
}
