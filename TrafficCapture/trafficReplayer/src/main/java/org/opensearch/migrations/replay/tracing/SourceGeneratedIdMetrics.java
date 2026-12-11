/*
 * SPDX-License-Identifier: Apache-2.0
 *
 * The OpenSearch Contributors require contributions made to
 * this file be licensed under the Apache-2.0 license or a
 * compatible open source license.
 */
package org.opensearch.migrations.replay.tracing;

import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.api.metrics.LongCounter;
import io.opentelemetry.api.metrics.Meter;
import lombok.NonNull;

/** Outcomes of adding source-generated document IDs to replayed writes. */
public final class SourceGeneratedIdMetrics {
    public static final AttributeKey<String> OUTCOME_ATTRIBUTE = AttributeKey.stringKey("sourceGeneratedIdOutcome");
    public static final AttributeKey<String> BULK_ITEM_OUTCOME_ATTRIBUTE =
        AttributeKey.stringKey("sourceGeneratedIdBulkItemOutcome");

    public static final class MetricNames {
        private MetricNames() {}

        public static final String REQUESTS = "replaySourceGeneratedIdRequests";
        public static final String BULK_ITEMS = "replaySourceGeneratedIdBulkItems";
    }

    public enum Outcome {
        /** At least one bulk ID was added, or the single write's request line was rewritten. */
        REWRITTEN,
        SOURCE_RESPONSE_UNAVAILABLE,
        /** A single write that wasn't 200 or 201, or a bulk request that wasn't 200. */
        SOURCE_STATUS_NOT_OK,
        /** A single write with no {@code _id} in its response, or a bulk response with no {@code items}. */
        NO_ID_IN_RESPONSE,
        /** The bulk actions and response items don't line up, or an action line isn't a one-key object. */
        ITEM_COUNT_MISMATCH,
        /** No line of the bulk request could take an ID, for example because the response has no {@code _id}. */
        NOTHING_TO_REWRITE,
        /** A bulk request or response too large to rewrite on the target event loop. */
        REQUEST_TOO_LARGE,
        PARSE_ERROR
    }

    public enum BulkItemOutcome {
        ID_ADDED,
        HAD_ID,
        NOT_INDEX_OR_CREATE,
        SOURCE_ITEM_FAILED,
        /** The item succeeded but its response has no ID, as when the client filters responses. */
        NO_ID_IN_ITEM
    }

    private final LongCounter requests;
    private final LongCounter bulkItems;

    public SourceGeneratedIdMetrics(@NonNull Meter meter) {
        requests = meter.counterBuilder(MetricNames.REQUESTS)
            .setUnit("requests")
            .setDescription("Writes selected by --preserve-source-generated-ids, by outcome")
            .build();
        bulkItems = meter.counterBuilder(MetricNames.BULK_ITEMS)
            .setUnit("items")
            .setDescription("Action lines of selected bulk requests, by outcome")
            .build();
    }

    public void request(@NonNull Outcome outcome) {
        requests.add(1, Attributes.of(OUTCOME_ATTRIBUTE, outcome.name()));
    }

    public void bulkItems(@NonNull BulkItemOutcome outcome, long count) {
        if (count > 0) {
            bulkItems.add(count, Attributes.of(BULK_ITEM_OUTCOME_ATTRIBUTE, outcome.name()));
        }
    }
}
