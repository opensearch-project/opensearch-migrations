/*
 * SPDX-License-Identifier: Apache-2.0
 *
 * The OpenSearch Contributors require contributions made to
 * this file be licensed under the Apache-2.0 license or a
 * compatible open source license.
 */

package org.opensearch.migrations.utils.kafka;

import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutionException;

import lombok.NonNull;
import org.apache.kafka.clients.admin.Admin;
import org.apache.kafka.clients.admin.OffsetSpec;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.errors.GroupIdNotFoundException;
import org.apache.kafka.common.errors.StaleMemberEpochException;
import org.apache.kafka.common.errors.UnknownMemberIdException;

/**
 * Moves one consumer group's committed position on one partition past exactly one record.
 *
 * <p>The replayer never commits past a record it cannot process, so after it stops on such a record the
 * group's committed next-read offset is that record's offset. This operation advances that position by one,
 * leaving the record in Kafka and every other partition untouched.</p>
 *
 * <p>It acts only as a compare-and-set: the group must have no active members and the committed offset must
 * equal the offset the operator expects. Re-running the same request after it has succeeded therefore
 * cannot skip a second record; it reports that the group is already past the record and changes nothing.
 * Kafka itself rejects the offset change if a consumer joins the group between the check and the change.</p>
 *
 * <p>The committed offset metadata (the replayer's replayed-through timestamp) is carried over unchanged:
 * the skipped record was not replayed, so the watermark it describes is still accurate.</p>
 */
public final class KafkaConsumerGroupRecordSkip {

    private KafkaConsumerGroupRecordSkip() {}

    public enum Outcome {
        /** The committed offset moved from the expected offset to the next one. */
        SKIPPED,
        /** The committed offset was already one past the expected offset; nothing changed. */
        ALREADY_PAST
    }

    @SuppressWarnings({"java:S100", "java:S1172", "java:S1186"})
    public record Result(
        @NonNull String consumerGroup,
        @NonNull TopicPartition topicPartition,
        @NonNull Outcome outcome,
        long previousOffset,
        long newOffset
    ) {}

    /** The request was refused before any offset was changed. */
    public static class RefusedException extends Exception {
        public RefusedException(String message) {
            super(message);
        }
    }

    public static Result skip(
        @NonNull Admin admin,
        @NonNull String consumerGroup,
        @NonNull TopicPartition topicPartition,
        long expectedOffset
    ) throws RefusedException, ExecutionException, InterruptedException {
        if (expectedOffset < 0) {
            throw new RefusedException("The expected offset must not be negative; got " + expectedOffset + ".");
        }

        requireNoActiveMembers(admin, consumerGroup);

        var committed = admin.listConsumerGroupOffsets(consumerGroup)
            .partitionsToOffsetAndMetadata()
            .get()
            .get(topicPartition);
        if (committed == null) {
            throw new RefusedException(
                "Consumer group '" + consumerGroup + "' has no committed offset for " + describe(topicPartition)
                    + ". Nothing was changed."
            );
        }
        if (committed.offset() == expectedOffset + 1) {
            return new Result(consumerGroup, topicPartition, Outcome.ALREADY_PAST, committed.offset(),
                committed.offset());
        }
        if (committed.offset() != expectedOffset) {
            throw new RefusedException(
                "Consumer group '" + consumerGroup + "' is at offset " + committed.offset() + " on "
                    + describe(topicPartition) + ", not the expected offset " + expectedOffset
                    + ". Nothing was changed. If the committed offset is lower, the replayer has not yet "
                    + "committed up to the blocking record; restart it so it stops on that record again, "
                    + "then retry."
            );
        }

        var logStart = offsetFor(admin, topicPartition, OffsetSpec.earliest());
        var logEnd = offsetFor(admin, topicPartition, OffsetSpec.latest());
        if (expectedOffset >= logEnd) {
            throw new RefusedException(
                "There is no record at offset " + expectedOffset + " on " + describe(topicPartition)
                    + "; the next record will be written at offset " + logEnd + ". Nothing was changed."
            );
        }
        if (expectedOffset < logStart) {
            throw new RefusedException(
                "The record at offset " + expectedOffset + " on " + describe(topicPartition)
                    + " has already been removed by retention; the earliest retained offset is " + logStart
                    + ". Nothing was changed."
            );
        }

        var newOffset = expectedOffset + 1;
        try {
            admin.alterConsumerGroupOffsets(
                consumerGroup,
                Map.of(topicPartition, new OffsetAndMetadata(newOffset, committed.metadata()))
            ).partitionResult(topicPartition).get();
        } catch (ExecutionException e) {
            // The coordinator answers an offset change for a group with live members as if the admin client
            // were an unknown (classic protocol) or stale (consumer protocol) member of that group.
            if (e.getCause() instanceof UnknownMemberIdException
                || e.getCause() instanceof StaleMemberEpochException) {
                throw new RefusedException(
                    "A consumer joined group '" + consumerGroup + "' while the offset was being changed, so "
                        + "Kafka rejected the change. Nothing was changed. Stop the replayer and retry."
                );
            }
            throw e;
        }
        return new Result(consumerGroup, topicPartition, Outcome.SKIPPED, expectedOffset, newOffset);
    }

    public static String render(Result result) {
        var location = "consumer group '" + result.consumerGroup() + "', " + describe(result.topicPartition());
        if (result.outcome() == Outcome.ALREADY_PAST) {
            return "Already past the record: " + location + " is at offset " + result.previousOffset()
                + ". Nothing was changed.\n";
        }
        return "Skipped one record: " + location + " moved from offset " + result.previousOffset()
            + " to " + result.newOffset() + ". The record remains in Kafka.\n";
    }

    private static void requireNoActiveMembers(Admin admin, String consumerGroup)
        throws RefusedException, ExecutionException, InterruptedException {
        try {
            var description = admin.describeConsumerGroups(List.of(consumerGroup))
                .describedGroups()
                .get(consumerGroup)
                .get();
            var members = description.members().size();
            if (members > 0) {
                throw new RefusedException(
                    "Consumer group '" + consumerGroup + "' has " + members + " active member"
                        + (members == 1 ? "" : "s") + ". Stop the replayer, wait for the group to become "
                        + "empty, then retry. Nothing was changed."
                );
            }
        } catch (ExecutionException e) {
            if (e.getCause() instanceof GroupIdNotFoundException) {
                throw new RefusedException(
                    "Consumer group '" + consumerGroup + "' does not exist. Nothing was changed."
                );
            }
            throw e;
        }
    }

    private static long offsetFor(Admin admin, TopicPartition topicPartition, OffsetSpec spec)
        throws ExecutionException, InterruptedException {
        return admin.listOffsets(Map.of(topicPartition, spec)).partitionResult(topicPartition).get().offset();
    }

    private static String describe(TopicPartition topicPartition) {
        return "topic '" + topicPartition.topic() + "' partition " + topicPartition.partition();
    }
}
