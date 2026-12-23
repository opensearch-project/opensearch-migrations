/*
 * SPDX-License-Identifier: Apache-2.0
 *
 * The OpenSearch Contributors require contributions made to
 * this file be licensed under the Apache-2.0 license or a
 * compatible open source license.
 */
package org.opensearch.migrations.replay;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.Collection;
import java.util.Map;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.stream.Collectors;
import java.util.zip.GZIPOutputStream;

import org.opensearch.migrations.replay.lifecycle.ReplayOutcomes;
import org.opensearch.migrations.replay.lifecycle.RequestReplayOwner;
import org.opensearch.migrations.replay.tracing.SourceGeneratedIdMetrics;
import org.opensearch.migrations.replay.tracing.SourceGeneratedIdMetrics.BulkItemOutcome;
import org.opensearch.migrations.replay.tracing.SourceGeneratedIdMetrics.Outcome;
import org.opensearch.migrations.tracing.InMemoryInstrumentationBundle;

import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.AttributeKey;
import io.opentelemetry.sdk.metrics.data.LongPointData;
import io.opentelemetry.sdk.metrics.data.MetricData;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

class SourceGeneratedIdPreparerTest {
    private static final String BODY = "{\"field\":\"value\"}";
    private static final String HEADERS = "Host: localhost\r\nContent-Type: application/json\r\n"
        + "Content-Length: " + BODY.length() + "\r\n\r\n";

    private static HttpMessageAndTimestamp.Request request(String... packets) {
        var request = new HttpMessageAndTimestamp.Request(Instant.EPOCH);
        request.setLastPacketTimestamp(Instant.EPOCH.plusMillis(5));
        for (var packet : packets) {
            request.add(packet.getBytes(StandardCharsets.ISO_8859_1));
        }
        return request;
    }

    private static HttpMessageAndTimestamp.Response response(byte[]... packets) {
        var response = new HttpMessageAndTimestamp.Response(Instant.EPOCH);
        for (var packet : packets) {
            response.add(packet);
        }
        return response;
    }

    private static HttpMessageAndTimestamp.Response jsonResponse(int status, String body) {
        return response(("HTTP/1.1 " + status + " X\r\nContent-Type: application/json\r\nContent-Length: "
            + body.length() + "\r\n\r\n" + body).getBytes(StandardCharsets.ISO_8859_1));
    }

    private static RequestReplayOwner.RetrySourceResponse<HttpMessageAndTimestamp.Response> complete(
        HttpMessageAndTimestamp.Response response
    ) {
        return new RequestReplayOwner.CompleteSourceResponseForRetry<>(response);
    }

    private static HttpMessageAndTimestamp.Request rewritten(
        HttpMessageAndTimestamp.Request request,
        RequestReplayOwner.RetrySourceResponse<HttpMessageAndTimestamp.Response> sourceResponse
    ) {
        return SourceGeneratedIdPreparer.withSourceGeneratedId(request, sourceResponse).request();
    }

    private static String text(HttpMessageAndTimestamp.Request request) {
        var out = new ByteArrayOutputStream();
        request.stream().forEach(out::writeBytes);
        return out.toString(StandardCharsets.ISO_8859_1);
    }

    @ParameterizedTest
    @CsvSource({
        "POST /logs/_doc, true",
        "POST /logs/_doc/, true",
        "POST /logs/_doc?refresh=true, true",
        "POST /_bulk, true",
        "POST /_bulk?refresh=true, true",
        "PUT /logs/_bulk, true",
        "POST /logs/_doc/abc, false",
        "PUT /logs/_doc/abc, false",
        "PUT /logs/_create/abc, false",
        "GET /logs/_doc, false",
        "POST /logs/_search, false",
        "POST /_doc, false"
    })
    void selectsWritesThatCanLetTheSourceGenerateTheId(String methodAndTarget, boolean selected) {
        var preparer = new SourceGeneratedIdPreparer<>(
            (id, source, context) -> null,
            new SourceGeneratedIdMetrics(OpenTelemetry.noop().getMeter("test"))
        );
        Assertions.assertEquals(
            selected,
            preparer.requiresSourceResponse(request(methodAndTarget + " HTTP/1.1\r\n" + HEADERS + BODY))
        );
    }

    @Test
    void singleWriteUsesTheSourceIdAndCreateOnly() {
        var rewritten = rewritten(
            request("POST /logs/_doc HTTP/1.1\r\n" + HEADERS + BODY),
            complete(jsonResponse(201, "{\"_index\":\"logs\",\"_id\":\"aB3-x_9\",\"result\":\"created\"}"))
        );
        Assertions.assertEquals(
            "PUT /logs/_doc/aB3-x_9?op_type=create HTTP/1.1\r\n" + HEADERS + BODY,
            text(rewritten)
        );
        Assertions.assertEquals(Instant.EPOCH, rewritten.getFirstPacketTimestamp());
        Assertions.assertEquals(Instant.EPOCH.plusMillis(5), rewritten.getLastPacketTimestamp());
        Assertions.assertInstanceOf(SourceGeneratedIdPreparer.SingleWriteWithSourceId.class, rewritten);
    }

    @Test
    void singleWriteKeepsQueryParametersAndAnExplicitOpType() {
        var source = complete(jsonResponse(201, "{\"_id\":\"id1\"}"));
        Assertions.assertTrue(text(rewritten(
            request("POST /logs/_doc?refresh=true&pipeline=p HTTP/1.1\r\n" + HEADERS + BODY),
            source
        )).startsWith("PUT /logs/_doc/id1?refresh=true&pipeline=p&op_type=create HTTP/1.1\r\n"));
        Assertions.assertTrue(text(rewritten(
            request("POST /logs/_doc/?op_type=index HTTP/1.1\r\n" + HEADERS + BODY),
            source
        )).startsWith("PUT /logs/_doc/id1?op_type=index HTTP/1.1\r\n"));
    }

    @Test
    void requestLineThatSpansPacketsIsRewrittenAndTheRestIsKept() {
        var rewritten = rewritten(
            request("POST /lo", "gs/_doc HTTP/1.1\r\nHost: localhost\r\n", "Content-Type: application/json\r\n"
                + "Content-Length: " + BODY.length() + "\r\n\r\n", BODY),
            complete(jsonResponse(201, "{\"_id\":\"id2\"}"))
        );
        Assertions.assertEquals(
            "PUT /logs/_doc/id2?op_type=create HTTP/1.1\r\n" + HEADERS + BODY,
            text(rewritten)
        );
        Assertions.assertEquals(3, rewritten.packetBytes.size());
    }

    @Test
    void idsThatNeedEscapingAreEncodedInThePath() {
        Assertions.assertEquals(
            "PUT /logs/_doc/a%2Fb%20c?op_type=create HTTP/1.1",
            SourceGeneratedIdPreparer.rewrittenRequestLine(
                new SourceGeneratedIdPreparer.RequestLine("POST", "/logs/_doc", "", "HTTP/1.1", 0),
                "a/b c"
            )
        );
    }

    @Test
    void readsTheIdFromGzipAndChunkedResponses() throws Exception {
        var gzipped = new ByteArrayOutputStream();
        try (var gzip = new GZIPOutputStream(gzipped)) {
            gzip.write("{\"_id\":\"gz1\"}".getBytes(StandardCharsets.UTF_8));
        }
        var head = ("HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\n"
            + "Content-Length: " + gzipped.size() + "\r\n\r\n").getBytes(StandardCharsets.ISO_8859_1);
        var single = request("POST /logs/_doc HTTP/1.1\r\n" + HEADERS + BODY);
        Assertions.assertTrue(text(rewritten(single, complete(response(head, gzipped.toByteArray()))))
            .startsWith("PUT /logs/_doc/gz1?op_type=create HTTP/1.1\r\n"));

        var chunked = "HTTP/1.1 201 Created\r\nTransfer-Encoding: chunked\r\n\r\n"
            + "6\r\n{\"_id\"\r\n7\r\n:\"ch1\"}\r\n0\r\n\r\n";
        Assertions.assertTrue(text(rewritten(single, complete(response(chunked.getBytes(StandardCharsets.ISO_8859_1)))))
            .startsWith("PUT /logs/_doc/ch1?op_type=create HTTP/1.1\r\n"));
    }

    @Test
    void failedOrUnusableSourceResponsesLeaveTheRequestUnchanged() {
        var original = request("POST /logs/_doc HTTP/1.1\r\n" + HEADERS + BODY);
        Assertions.assertSame(original, rewritten(
            original,
            complete(jsonResponse(400, "{\"error\":{\"type\":\"mapper_parsing_exception\"}}"))
        ));
        Assertions.assertSame(original, rewritten(
            original,
            complete(jsonResponse(201, "{\"result\":\"created\"}"))
        ));
        Assertions.assertSame(original, rewritten(
            original,
            complete(jsonResponse(201, "not json"))
        ));
        Assertions.assertSame(original, rewritten(
            original,
            new RequestReplayOwner.SourceResponseUnavailableForRetry<>()
        ));
    }

    private static final String BULK_BODY = String.join("\n",
        "{\"index\":{\"_index\":\"logs\"}}",
        "{\"n\":1}",
        "{\"create\":{\"_index\":\"logs\"}}",
        "{\"n\":2}",
        "{\"index\":{\"_index\":\"logs\",\"_id\":\"mine\"}}",
        "{\"n\":3}",
        "{\"update\":{\"_index\":\"logs\",\"_id\":\"u1\"}}",
        "{\"doc\":{\"n\":4}}",
        "{\"delete\":{\"_index\":\"logs\",\"_id\":\"d1\"}}",
        "{\"index\":{\"_index\":\"logs\"}}",
        "{\"n\":6}",
        "");
    private static final String BULK_RESPONSE = "{\"errors\":true,\"items\":["
        + "{\"index\":{\"_index\":\"logs\",\"_id\":\"gen-1\",\"status\":201}},"
        + "{\"create\":{\"_index\":\"logs\",\"_id\":\"gen-2\",\"status\":201}},"
        + "{\"index\":{\"_index\":\"logs\",\"_id\":\"mine\",\"status\":200}},"
        + "{\"update\":{\"_index\":\"logs\",\"_id\":\"u1\",\"status\":200}},"
        + "{\"delete\":{\"_index\":\"logs\",\"_id\":\"d1\",\"status\":200}},"
        + "{\"index\":{\"_index\":\"logs\",\"_id\":\"gen-6\",\"status\":400,"
        + "\"error\":{\"type\":\"mapper_parsing_exception\"}}}"
        + "]}";
    private static final String BULK_BODY_WITH_IDS = String.join("\n",
        "{\"create\":{\"_index\":\"logs\",\"_id\":\"gen-1\"}}",
        "{\"n\":1}",
        "{\"create\":{\"_index\":\"logs\",\"_id\":\"gen-2\"}}",
        "{\"n\":2}",
        "{\"index\":{\"_index\":\"logs\",\"_id\":\"mine\"}}",
        "{\"n\":3}",
        "{\"update\":{\"_index\":\"logs\",\"_id\":\"u1\"}}",
        "{\"doc\":{\"n\":4}}",
        "{\"delete\":{\"_index\":\"logs\",\"_id\":\"d1\"}}",
        "{\"index\":{\"_index\":\"logs\"}}",
        "{\"n\":6}",
        "");

    private static String bulkRequest(String target, String extraHeaders, String body) {
        return "POST " + target + " HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/x-ndjson\r\n"
            + extraHeaders
            + "Content-Length: " + body.getBytes(StandardCharsets.UTF_8).length + "\r\n\r\n" + body;
    }

    @Test
    void bulkAddsSourceIdsOnlyToSuccessfulIndexAndCreateLinesWithoutAnId() {
        var rewritten = rewritten(
            request(bulkRequest("/_bulk?refresh=true", "", BULK_BODY)),
            complete(jsonResponse(200, BULK_RESPONSE))
        );
        Assertions.assertEquals(
            "POST /_bulk?refresh=true HTTP/1.1\r\n"
                + "Host: localhost\r\nContent-Type: application/x-ndjson\r\n"
                + "Content-Length: " + BULK_BODY_WITH_IDS.length() + "\r\n\r\n" + BULK_BODY_WITH_IDS,
            text(rewritten)
        );
        Assertions.assertEquals(Instant.EPOCH, rewritten.getFirstPacketTimestamp());
        Assertions.assertFalse(rewritten instanceof SourceGeneratedIdPreparer.SingleWriteWithSourceId);
    }

    @Test
    void gzipBulkBodyIsReplayedUncompressedWithIds() throws Exception {
        var gzipped = new ByteArrayOutputStream();
        try (var gzip = new GZIPOutputStream(gzipped)) {
            gzip.write(BULK_BODY.getBytes(StandardCharsets.UTF_8));
        }
        var head = ("POST /logs/_bulk HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/x-ndjson\r\n"
            + "Content-Encoding: gzip\r\nContent-Length: " + gzipped.size() + "\r\n\r\n")
            .getBytes(StandardCharsets.ISO_8859_1);
        var source = new HttpMessageAndTimestamp.Request(Instant.EPOCH);
        source.add(head);
        source.add(gzipped.toByteArray());

        var text = text(rewritten(source, complete(jsonResponse(200, BULK_RESPONSE))));

        Assertions.assertTrue(text.endsWith("\r\n\r\n" + BULK_BODY_WITH_IDS), text);
        Assertions.assertFalse(text.toLowerCase().contains("content-encoding"), text);
        Assertions.assertTrue(text.contains("Content-Length: " + BULK_BODY_WITH_IDS.length() + "\r\n"), text);
    }

    @Test
    void bulkIsUnchangedWhenItemsDoNotMatchActionsOrTheRequestFailed() {
        var original = request(bulkRequest("/_bulk", "", BULK_BODY));
        Assertions.assertSame(original, rewritten(
            original,
            complete(jsonResponse(200, "{\"errors\":false,\"items\":[{\"index\":{\"_id\":\"x\",\"status\":201}}]}"))
        ));
        Assertions.assertSame(original, rewritten(
            original,
            complete(jsonResponse(429, "{\"error\":{\"type\":\"es_rejected_execution_exception\"}}"))
        ));
        Assertions.assertSame(original, rewritten(
            original,
            complete(jsonResponse(200, "{\"errors\":false}"))
        ));
    }

    @Test
    void bulkItemWithoutAnIdInTheResponseKeepsItsLine() {
        var body = "{\"index\":{\"_index\":\"logs\"}}\n{\"n\":1}\n";
        var original = request(bulkRequest("/_bulk", "", body));
        var text = text(rewritten(
            original,
            complete(jsonResponse(200, "{\"errors\":false,\"items\":[{\"index\":{\"status\":201}}]}"))
        ));
        Assertions.assertTrue(text.endsWith("\r\n\r\n" + body), text);
    }

    // Beats sends create lines without _id and filters bulk responses down to errors and statuses.
    private static final String BEATS_BULK_BODY = "{\"create\":{\"_index\":\"logs\"}}\n{\"n\":1}\n"
        + "{\"create\":{\"_index\":\"logs\"}}\n{\"n\":2}\n";
    private static final String BEATS_BULK_RESPONSE =
        "{\"errors\":false,\"items\":[{\"create\":{\"status\":201}},{\"create\":{\"status\":201}}]}";

    private static Outcome outcome(
        HttpMessageAndTimestamp.Request request,
        RequestReplayOwner.RetrySourceResponse<HttpMessageAndTimestamp.Response> sourceResponse
    ) {
        return SourceGeneratedIdPreparer.withSourceGeneratedId(request, sourceResponse).outcome();
    }

    @Test
    void reportsEachRequestOutcome() {
        var single = request("POST /logs/_doc HTTP/1.1\r\n" + HEADERS + BODY);
        var bulk = request(bulkRequest("/_bulk", "", BULK_BODY));
        var beats = request(bulkRequest("/_bulk?filter_path=errors,items.*.error,items.*.status", "", BEATS_BULK_BODY));

        Assertions.assertEquals(Outcome.REWRITTEN, outcome(single, complete(jsonResponse(201, "{\"_id\":\"a\"}"))));
        Assertions.assertEquals(Outcome.REWRITTEN, outcome(bulk, complete(jsonResponse(200, BULK_RESPONSE))));
        Assertions.assertEquals(
            Outcome.SOURCE_RESPONSE_UNAVAILABLE,
            outcome(single, new RequestReplayOwner.SourceResponseUnavailableForRetry<>())
        );
        Assertions.assertEquals(Outcome.SOURCE_STATUS_NOT_OK, outcome(single, complete(jsonResponse(400, "{}"))));
        Assertions.assertEquals(Outcome.SOURCE_STATUS_NOT_OK, outcome(bulk, complete(jsonResponse(429, "{}"))));
        Assertions.assertEquals(
            Outcome.NO_ID_IN_RESPONSE,
            outcome(single, complete(jsonResponse(201, "{\"result\":\"created\"}")))
        );
        Assertions.assertEquals(
            Outcome.ITEM_COUNT_MISMATCH,
            outcome(bulk, complete(jsonResponse(200, "{\"items\":[{\"index\":{\"_id\":\"x\",\"status\":201}}]}")))
        );
        Assertions.assertEquals(Outcome.NO_ID_IN_RESPONSE, outcome(bulk, complete(jsonResponse(200, "{}"))));
        Assertions.assertEquals(
            Outcome.ITEM_COUNT_MISMATCH,
            outcome(
                request(bulkRequest("/_bulk", "", "[\"not an action\"]\n{\"n\":1}\n")),
                complete(jsonResponse(200, "{\"items\":[{\"index\":{\"_id\":\"x\",\"status\":201}}]}"))
            )
        );
        Assertions.assertEquals(
            Outcome.NOTHING_TO_REWRITE,
            outcome(beats, complete(jsonResponse(200, BEATS_BULK_RESPONSE)))
        );
        Assertions.assertEquals(Outcome.PARSE_ERROR, outcome(single, complete(jsonResponse(201, "not json"))));
        Assertions.assertEquals(Outcome.PARSE_ERROR, outcome(bulk, complete(jsonResponse(200, "{"))));
        Assertions.assertEquals(
            Outcome.PARSE_ERROR,
            outcome(request("POST /_bulk\r\n\r\n"), complete(jsonResponse(200, BULK_RESPONSE)))
        );
    }

    @Test
    void countsEachBulkItemOutcome() {
        var result = SourceGeneratedIdPreparer.withSourceGeneratedId(
            request(bulkRequest("/_bulk", "", BULK_BODY + "{\"index\":{\"_index\":\"logs\"}}\n{\"n\":7}\n")),
            complete(jsonResponse(200, BULK_RESPONSE.replace("]}", ",{\"index\":{\"status\":201}}]}")))
        );
        Assertions.assertEquals(Outcome.REWRITTEN, result.outcome());
        Assertions.assertEquals(
            Map.of(
                BulkItemOutcome.ID_ADDED, 2L,
                BulkItemOutcome.HAD_ID, 1L,
                BulkItemOutcome.NOT_INDEX_OR_CREATE, 2L,
                BulkItemOutcome.SOURCE_ITEM_FAILED, 1L,
                BulkItemOutcome.NO_ID_IN_ITEM, 1L
            ),
            result.bulkItems()
        );
    }

    @Test
    void bulkLineWithANullIdGetsTheSourceIdAndAnEmptyIdIsLeftAsTheSourceRejectedIt() {
        var body = "{\"index\":{\"_index\":\"logs\",\"_id\":null}}\n{\"n\":1}\n"
            + "{\"index\":{\"_index\":\"logs\",\"_id\":\"\"}}\n{\"n\":2}\n";
        var response = "{\"errors\":true,\"items\":["
            + "{\"index\":{\"_index\":\"logs\",\"_id\":\"gen-1\",\"status\":201}},"
            + "{\"index\":{\"_index\":\"logs\",\"_id\":\"\",\"status\":400,"
            + "\"error\":{\"type\":\"illegal_argument_exception\"}}}]}";
        var result = SourceGeneratedIdPreparer.withSourceGeneratedId(
            request(bulkRequest("/_bulk", "", body)),
            complete(jsonResponse(200, response))
        );
        Assertions.assertEquals(Outcome.REWRITTEN, result.outcome());
        Assertions.assertEquals(
            Map.of(BulkItemOutcome.ID_ADDED, 1L, BulkItemOutcome.SOURCE_ITEM_FAILED, 1L),
            result.bulkItems()
        );
        var expectedBody = "{\"create\":{\"_index\":\"logs\",\"_id\":\"gen-1\"}}\n{\"n\":1}\n"
            + "{\"index\":{\"_index\":\"logs\",\"_id\":\"\"}}\n{\"n\":2}\n";
        Assertions.assertTrue(text(result.request()).endsWith("\r\n\r\n" + expectedBody));
    }

    @Test
    void requestLineOverTheScanLimitIsNotSelected() {
        var preparer = new SourceGeneratedIdPreparer<>(
            (id, source, context) -> null,
            new SourceGeneratedIdMetrics(OpenTelemetry.noop().getMeter("test"))
        );
        var longLine = "POST /logs/_doc?pipeline=" + "p".repeat(8 * 1024) + " HTTP/1.1\r\n";
        Assertions.assertFalse(preparer.requiresSourceResponse(request(longLine + HEADERS + BODY)));
    }

    @Test
    void beatsShapedBulkIsReplayedUnchangedWithEveryItemCountedAsHavingNoId() {
        var original = request(bulkRequest(
            "/_bulk?filter_path=errors,items.*.error,items.*.status,items.*.failure_store",
            "",
            BEATS_BULK_BODY
        ));
        var result = SourceGeneratedIdPreparer.withSourceGeneratedId(
            original,
            complete(jsonResponse(200, BEATS_BULK_RESPONSE))
        );
        Assertions.assertEquals(Outcome.NOTHING_TO_REWRITE, result.outcome());
        Assertions.assertSame(original, result.request());
        Assertions.assertEquals(Map.of(BulkItemOutcome.NO_ID_IN_ITEM, 2L), result.bulkItems());
    }

    @Test
    void beginRecordsTheRequestAndItemCounters() {
        try (var telemetry = new InMemoryInstrumentationBundle(false, true)) {
            var preparer = new SourceGeneratedIdPreparer<Object>(
                (id, source, context) -> operation(CompletableFuture.completedFuture(null)),
                new SourceGeneratedIdMetrics(telemetry.openTelemetrySdk.getMeter("source-generated-id-test"))
            );
            preparer.begin(
                null,
                request(bulkRequest("/_bulk", "", BEATS_BULK_BODY)),
                null,
                complete(jsonResponse(200, BEATS_BULK_RESPONSE))
            );
            preparer.begin(
                null,
                request("POST /logs/_doc HTTP/1.1\r\n" + HEADERS + BODY),
                null,
                complete(jsonResponse(201, "{\"_id\":\"a\"}"))
            );
            // Not selected by this preparer, so not counted, even when it's given a source response.
            preparer.begin(
                null,
                request("GET /logs/_search HTTP/1.1\r\n" + HEADERS + BODY),
                null,
                complete(jsonResponse(200, "{}"))
            );

            var recorded = telemetry.getFinishedMetrics();
            Assertions.assertEquals(
                Map.of("NOTHING_TO_REWRITE", 1L, "REWRITTEN", 1L),
                sumsByAttribute(recorded, SourceGeneratedIdMetrics.MetricNames.REQUESTS,
                    SourceGeneratedIdMetrics.OUTCOME_ATTRIBUTE)
            );
            Assertions.assertEquals(
                Map.of("NO_ID_IN_ITEM", 2L),
                sumsByAttribute(recorded, SourceGeneratedIdMetrics.MetricNames.BULK_ITEMS,
                    SourceGeneratedIdMetrics.BULK_ITEM_OUTCOME_ATTRIBUTE)
            );
        }
    }

    @Test
    void passesLazySourceResponseOnAndCountsOnlyTheRunThatDoesNotWaitForIt() {
        try (var telemetry = new InMemoryInstrumentationBundle(false, true)) {
            RequestReplayOwner.SourceAwareRequestPreparer<
                HttpMessageAndTimestamp.Request, Object, HttpMessageAndTimestamp.Response
            > delegate = (id, source, context, sourceResponse) -> {
                try {
                    Assertions.assertNotNull(sourceResponse.get());
                    return operation(CompletableFuture.completedFuture(null));
                } catch (RequestReplayOwner.SourceResponsePendingException pending) {
                    return operation(CompletableFuture.failedFuture(pending));
                }
            };
            var preparer = new SourceGeneratedIdPreparer<>(
                delegate,
                new SourceGeneratedIdMetrics(telemetry.openTelemetrySdk.getMeter("source-generated-id-test"))
            );
            var original = request("POST /logs/_doc HTTP/1.1\r\n" + HEADERS + BODY);
            var response = jsonResponse(201, "{\"_id\":\"a\"}");
            preparer.begin(null, original, null, new RequestReplayOwner.SourceResponseUnavailableForRetry<>(),
                () -> { throw new RequestReplayOwner.SourceResponsePendingException(); });
            preparer.begin(null, original, null, new RequestReplayOwner.SourceResponseUnavailableForRetry<>(),
                () -> response);

            Assertions.assertEquals(
                Map.of("SOURCE_RESPONSE_UNAVAILABLE", 1L),
                sumsByAttribute(telemetry.getFinishedMetrics(), SourceGeneratedIdMetrics.MetricNames.REQUESTS,
                    SourceGeneratedIdMetrics.OUTCOME_ATTRIBUTE)
            );
        }
    }

    private static <T> RequestReplayOwner.PreparationOperation<T> operation(
        CompletableFuture<ReplayOutcomes.RequestPreparationResult<T>> completion
    ) {
        return new RequestReplayOwner.PreparationOperation<>() {
            @Override
            public CompletionStage<ReplayOutcomes.RequestPreparationResult<T>> completion() {
                return completion;
            }

            @Override
            public void cancel(CancellationException cause) {
                completion.cancel(false);
            }
        };
    }

    private static Map<String, Long> sumsByAttribute(
        Collection<MetricData> recorded,
        String metricName,
        AttributeKey<String> attribute
    ) {
        return recorded.stream()
            .filter(metric -> metric.getName().equals(metricName))
            .flatMap(metric -> metric.getLongSumData().getPoints().stream())
            .collect(Collectors.groupingBy(
                point -> point.getAttributes().get(attribute),
                Collectors.summingLong(LongPointData::getValue)
            ));
    }

    @Test
    void bulkOverTheSizeLimitIsReplayedUnchanged() {
        var line = "{\"index\":{\"_index\":\"logs\"}}\n{\"n\":\"" + "x".repeat(1024) + "\"}\n";
        var body = line.repeat(SourceGeneratedIdPreparer.MAX_BULK_REQUEST_BYTES / line.length() + 1);
        var original = request(bulkRequest("/_bulk", "", body));
        var result = SourceGeneratedIdPreparer.withSourceGeneratedId(
            original,
            complete(jsonResponse(200, "{\"items\":[{\"index\":{\"_id\":\"x\",\"status\":201}}]}"))
        );
        Assertions.assertEquals(Outcome.REQUEST_TOO_LARGE, result.outcome());
        Assertions.assertSame(original, result.request());
    }

    @Test
    void smileBulkIsAParseError() {
        var original = request(
            bulkRequest("/_bulk", "", BULK_BODY).replace("application/x-ndjson", "application/smile")
        );
        var result = SourceGeneratedIdPreparer.withSourceGeneratedId(
            original,
            complete(jsonResponse(200, BULK_RESPONSE))
        );
        Assertions.assertEquals(Outcome.PARSE_ERROR, result.outcome());
        Assertions.assertNotNull(result.failure());
    }

    @Test
    void bulkKeepsCrlfLineEndingsAndActionMetadata() {
        var body = "{\"delete\":{\"_index\":\"logs\",\"_id\":\"d1\"}}\r\n"
            + "{\"index\":{\"_index\":\"logs\",\"routing\":\"r1\",\"pipeline\":\"p\"}}\r\n{\"n\":1}\r\n";
        var response = "{\"errors\":false,\"items\":[{\"delete\":{\"_id\":\"d1\",\"status\":200}},"
            + "{\"index\":{\"_id\":\"gen-1\",\"status\":201}}]}";
        var result = SourceGeneratedIdPreparer.withSourceGeneratedId(
            request(bulkRequest("/_bulk", "", body)),
            complete(jsonResponse(200, response))
        );
        Assertions.assertEquals(Outcome.REWRITTEN, result.outcome());
        Assertions.assertTrue(text(result.request()).endsWith("\r\n\r\n"
            + "{\"delete\":{\"_index\":\"logs\",\"_id\":\"d1\"}}\r\n"
            + "{\"create\":{\"_index\":\"logs\",\"routing\":\"r1\",\"pipeline\":\"p\",\"_id\":\"gen-1\"}}\r\n"
            + "{\"n\":1}\r\n"), text(result.request()));
        Assertions.assertEquals(
            Map.of(BulkItemOutcome.NOT_INDEX_OR_CREATE, 1L, BulkItemOutcome.ID_ADDED, 1L),
            result.bulkItems()
        );
    }
}
