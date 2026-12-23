/*
 * SPDX-License-Identifier: Apache-2.0
 *
 * The OpenSearch Contributors require contributions made to
 * this file be licensed under the Apache-2.0 license or a
 * compatible open source license.
 */
package org.opensearch.migrations.replay;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.EnumMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Supplier;
import java.util.regex.Pattern;
import java.util.stream.Stream;

import org.opensearch.migrations.replay.identity.ReplayRequestId;
import org.opensearch.migrations.replay.lifecycle.RequestReplayOwner;
import org.opensearch.migrations.replay.tracing.IReplayContexts;
import org.opensearch.migrations.replay.tracing.SourceGeneratedIdMetrics;
import org.opensearch.migrations.replay.tracing.SourceGeneratedIdMetrics.BulkItemOutcome;
import org.opensearch.migrations.replay.tracing.SourceGeneratedIdMetrics.Outcome;
import org.opensearch.migrations.utils.TrackedFuture;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import io.netty.handler.codec.http.FullHttpRequest;
import io.netty.handler.codec.http.FullHttpResponse;
import io.netty.handler.codec.http.HttpHeaderNames;
import lombok.NonNull;
import lombok.extern.slf4j.Slf4j;

/**
 * Replays a write that left the document ID to the source with the ID the source generated, so later updates
 * and deletes by ID find the same document on the target.
 *
 * <p>Selected requests wait for their source response before preparation. A single write,
 * {@code POST /<index>/_doc}, becomes {@code PUT /<index>/_doc/<id>} with {@code op_type=create} unless the client
 * set {@code op_type}, which is what the source's auto-ID handler does. Only the request line changes. Bulk
 * {@code index} and {@code create} lines without an ID get the ID from the matching response item, and an
 * {@code index} line that gets one becomes {@code create}.</p>
 */
@Slf4j
public final class SourceGeneratedIdPreparer<P> implements RequestReplayOwner.RequestPreparer<
    HttpMessageAndTimestamp.Request,
    P,
    HttpMessageAndTimestamp.Response
> {
    // Index names can't start with '_', so this excludes endpoints such as /_bulk.
    private static final Pattern SINGLE_WRITE_PATH = Pattern.compile("^/[^/_][^/]*/_doc/?$");
    // Typeless only, unlike the retry classifier's bulk pattern.
    private static final Pattern BULK_PATH = Pattern.compile("^(/[^/_][^/]*)?/_bulk/?$");
    private static final int MAX_SOURCE_RESPONSE_BYTES = 1024 * 1024;
    private static final int MAX_REQUEST_LINE_BYTES = 8 * 1024;
    // Bulk rewriting runs on the target event loop, so larger requests are replayed unchanged.
    static final int MAX_BULK_REQUEST_BYTES = 10 * 1024 * 1024;
    private static final int MAX_DECODED_BULK_BYTES = 4 * MAX_BULK_REQUEST_BYTES;
    private static final ObjectMapper OBJECT_MAPPER = new ObjectMapper();

    private final RequestReplayOwner.RequestPreparer<
        HttpMessageAndTimestamp.Request,
        P,
        HttpMessageAndTimestamp.Response
    > delegate;
    private final SourceGeneratedIdMetrics metrics;

    public SourceGeneratedIdPreparer(
        @NonNull RequestReplayOwner.RequestPreparer<
            HttpMessageAndTimestamp.Request,
            P,
            HttpMessageAndTimestamp.Response
        > delegate,
        @NonNull SourceGeneratedIdMetrics metrics
    ) {
        this.delegate = delegate;
        this.metrics = metrics;
    }

    /** A single write whose ID this preparer added, so the retry policy can tell it from a client-chosen ID. */
    public static final class SingleWriteWithSourceId extends HttpMessageAndTimestamp.Request {
        SingleWriteWithSourceId(Instant firstPacketTimestamp) {
            super(firstPacketTimestamp);
        }
    }

    record RequestLine(String method, String path, String query, String version, int length) {
        boolean isSingleWrite() {
            return "POST".equals(method) && SINGLE_WRITE_PATH.matcher(path).matches();
        }

        boolean isBulk() {
            return ("POST".equals(method) || "PUT".equals(method)) && BULK_PATH.matcher(path).matches();
        }
    }

    record Result(
        HttpMessageAndTimestamp.Request request,
        Outcome outcome,
        Map<BulkItemOutcome, Long> bulkItems,
        Throwable failure
    ) {
        static Result unchanged(HttpMessageAndTimestamp.Request request, Outcome outcome) {
            return new Result(request, outcome, Map.of(), null);
        }

        static Result parseError(HttpMessageAndTimestamp.Request request, Throwable failure) {
            return new Result(request, Outcome.PARSE_ERROR, Map.of(), failure);
        }
    }

    @Override
    public boolean requiresSourceResponse(HttpMessageAndTimestamp.Request sourceRequest) {
        return isSelected(parseRequestLine(sourceRequest)) || delegate.requiresSourceResponse(sourceRequest);
    }

    private static boolean isSelected(RequestLine line) {
        return line != null && (line.isSingleWrite() || line.isBulk());
    }

    @Override
    public RequestReplayOwner.PreparationOperation<P> begin(
        ReplayRequestId requestId,
        HttpMessageAndTimestamp.Request sourceRequest,
        IReplayContexts.IRequestTransformationContext replayContext
    ) {
        return delegate.begin(requestId, sourceRequest, replayContext);
    }

    @Override
    public RequestReplayOwner.PreparationOperation<P> begin(
        ReplayRequestId requestId,
        HttpMessageAndTimestamp.Request sourceRequest,
        IReplayContexts.IRequestTransformationContext replayContext,
        RequestReplayOwner.RetrySourceResponse<HttpMessageAndTimestamp.Response> retrySourceResponse
    ) {
        return begin(requestId, sourceRequest, replayContext, retrySourceResponse, () -> null);
    }

    @Override
    public RequestReplayOwner.PreparationOperation<P> begin(
        ReplayRequestId requestId,
        HttpMessageAndTimestamp.Request sourceRequest,
        IReplayContexts.IRequestTransformationContext replayContext,
        RequestReplayOwner.RetrySourceResponse<HttpMessageAndTimestamp.Response> retrySourceResponse,
        Supplier<HttpMessageAndTimestamp.Response> sourceResponse
    ) {
        // The delegate may also have asked for the source response; only requests this preparer selected count.
        if (retrySourceResponse == null || !isSelected(parseRequestLine(sourceRequest))) {
            return delegate.begin(requestId, sourceRequest, replayContext, retrySourceResponse, sourceResponse);
        }
        var result = withSourceGeneratedId(sourceRequest, retrySourceResponse);
        var operation = delegate.begin(
            requestId, result.request(), replayContext, retrySourceResponse, sourceResponse);
        // A preparation that stops to wait for the source response runs again; count only the final run.
        operation.completion().whenComplete((prepared, failure) -> {
            if (!(TrackedFuture.unwindPossibleCompletionException(failure)
                    instanceof RequestReplayOwner.SourceResponsePendingException)) {
                record(requestId, result);
            }
        });
        return operation;
    }

    private void record(ReplayRequestId requestId, Result result) {
        metrics.request(result.outcome());
        result.bulkItems().forEach(metrics::bulkItems);
        if (result.outcome() != Outcome.REWRITTEN) {
            log.atDebug().setCause(result.failure())
                .setMessage("event=source_generated_id_unchanged request={} outcome={}")
                .addArgument(requestId)
                .addArgument(result.outcome())
                .log();
        }
    }

    static Result withSourceGeneratedId(
        HttpMessageAndTimestamp.Request sourceRequest,
        RequestReplayOwner.RetrySourceResponse<HttpMessageAndTimestamp.Response> sourceResponse
    ) {
        if (!(sourceResponse
            instanceof RequestReplayOwner.CompleteSourceResponseForRetry<HttpMessageAndTimestamp.Response> complete)) {
            return Result.unchanged(sourceRequest, Outcome.SOURCE_RESPONSE_UNAVAILABLE);
        }
        var line = parseRequestLine(sourceRequest);
        if (line == null) {
            return Result.unchanged(sourceRequest, Outcome.PARSE_ERROR);
        }
        if (line.isBulk()) {
            return withBulkSourceIds(sourceRequest, line, complete.response());
        }
        if (!line.isSingleWrite()) {
            return Result.unchanged(sourceRequest, Outcome.NOTHING_TO_REWRITE);
        }
        try {
            var body = successfulBody(complete.response(), MAX_SOURCE_RESPONSE_BYTES, 200, 201);
            if (body == null) {
                return Result.unchanged(sourceRequest, Outcome.SOURCE_STATUS_NOT_OK);
            }
            var id = OBJECT_MAPPER.readTree(body).get("_id");
            if (id == null || !id.isTextual() || id.asText().isEmpty()) {
                return Result.unchanged(sourceRequest, Outcome.NO_ID_IN_RESPONSE);
            }
            return new Result(
                rewriteRequestLine(sourceRequest, line, rewrittenRequestLine(line, id.asText())),
                Outcome.REWRITTEN,
                Map.of(),
                null
            );
        } catch (Exception e) {
            return Result.parseError(sourceRequest, e);
        }
    }

    /**
     * Adds each source-generated ID to its {@code index} or {@code create} line. Lines that already have an ID,
     * {@code update} and {@code delete} lines, and items that failed on the source are kept as they are. The
     * request is kept unchanged if the response doesn't have one item per action, or if no line takes an ID.
     *
     * <p>A rewritten request has an uncompressed body with a new {@code Content-Length}.</p>
     */
    static Result withBulkSourceIds(
        HttpMessageAndTimestamp.Request sourceRequest,
        RequestLine line,
        HttpMessageAndTimestamp.Response sourceResponse
    ) {
        if (sourceRequest.packetBytes.stream().mapToLong(packet -> packet.length).sum() > MAX_BULK_REQUEST_BYTES) {
            return Result.unchanged(sourceRequest, Outcome.REQUEST_TOO_LARGE);
        }
        try {
            var responseBody = successfulBody(sourceResponse, MAX_DECODED_BULK_BYTES, 200);
            if (responseBody == null) {
                return Result.unchanged(sourceRequest, Outcome.SOURCE_STATUS_NOT_OK);
            }
            if (responseBody.length >= MAX_DECODED_BULK_BYTES) {
                return Result.unchanged(sourceRequest, Outcome.REQUEST_TOO_LARGE);
            }
            var items = OBJECT_MAPPER.readTree(responseBody).get("items");
            if (items == null || !items.isArray()) {
                return Result.unchanged(sourceRequest, Outcome.NO_ID_IN_RESPONSE);
            }
            // With no _id in the response, as when filter_path removes it, there's nothing to add.
            if (!anyItemHasId(items)) {
                return new Result(sourceRequest, Outcome.NOTHING_TO_REWRITE, outcomesFromResponseOnly(items), null);
            }
            var requestBytes = sourceRequest.asByteBuf();
            FullHttpRequest parsed;
            try {
                parsed = HttpByteBufFormatter.parseHttpRequestFromBufs(Stream.of(requestBytes), MAX_DECODED_BULK_BYTES);
            } finally {
                requestBytes.release();
            }
            if (parsed == null) {
                return Result.parseError(sourceRequest, new IOException("the source request could not be parsed"));
            }
            try {
                if (parsed.content().readableBytes() >= MAX_DECODED_BULK_BYTES) {
                    return Result.unchanged(sourceRequest, Outcome.REQUEST_TOO_LARGE);
                }
                var contentType = parsed.headers().get(HttpHeaderNames.CONTENT_TYPE);
                if (!isNdjson(contentType)) {
                    return Result.parseError(sourceRequest, new IOException("bulk body is " + contentType));
                }
                var rewrite = bulkBodyWithIds(parsed.content().toString(StandardCharsets.UTF_8), items);
                if (rewrite == null) {
                    return Result.unchanged(sourceRequest, Outcome.ITEM_COUNT_MISMATCH);
                }
                if (rewrite.itemOutcomes().getOrDefault(BulkItemOutcome.ID_ADDED, 0L) == 0) {
                    return new Result(sourceRequest, Outcome.NOTHING_TO_REWRITE, rewrite.itemOutcomes(), null);
                }
                var head = new StringBuilder(line.method() + " " + line.path()
                    + (line.query().isEmpty() ? "" : "?" + line.query()) + " " + line.version() + "\r\n");
                for (var header : parsed.headers()) {
                    var name = header.getKey();
                    if (!name.equalsIgnoreCase("Content-Length")
                        && !name.equalsIgnoreCase("Transfer-Encoding")
                        && !name.equalsIgnoreCase("Content-Encoding")) {
                        head.append(name).append(": ").append(header.getValue()).append("\r\n");
                    }
                }
                var bodyBytes = rewrite.body().getBytes(StandardCharsets.UTF_8);
                head.append("Content-Length: ").append(bodyBytes.length).append("\r\n\r\n");
                var rewritten = new HttpMessageAndTimestamp.Request(sourceRequest.getFirstPacketTimestamp());
                rewritten.setLastPacketTimestamp(sourceRequest.getLastPacketTimestamp());
                rewritten.add(head.toString().getBytes(StandardCharsets.ISO_8859_1));
                rewritten.add(bodyBytes);
                return new Result(rewritten, Outcome.REWRITTEN, rewrite.itemOutcomes(), null);
            } finally {
                parsed.release();
            }
        } catch (Exception e) {
            return Result.parseError(sourceRequest, e);
        }
    }

    /** Bulk bodies are NDJSON; SMILE and CBOR bulks can't be rewritten line by line. */
    private static boolean isNdjson(String contentType) {
        if (contentType == null) {
            return true;
        }
        var type = contentType.toLowerCase(Locale.ROOT);
        return !type.contains("smile") && !type.contains("cbor");
    }

    private static boolean anyItemHasId(JsonNode items) {
        for (var item : items) {
            var result = item.elements().hasNext() ? item.elements().next() : null;
            if (result != null && result.path("_id").isTextual()) {
                return true;
            }
        }
        return false;
    }

    private static Map<BulkItemOutcome, Long> outcomesFromResponseOnly(JsonNode items) {
        var outcomes = new EnumMap<BulkItemOutcome, Long>(BulkItemOutcome.class);
        for (var item : items) {
            var result = item.elements().hasNext() ? item.elements().next() : null;
            var failed = result == null || result.path("status").asInt(500) >= 300;
            outcomes.merge(failed ? BulkItemOutcome.SOURCE_ITEM_FAILED : BulkItemOutcome.NO_ID_IN_ITEM, 1L, Long::sum);
        }
        return outcomes;
    }

    /** The response body if its status is one of {@code okStatuses}, otherwise null. */
    private static byte[] successfulBody(
        HttpMessageAndTimestamp.Response response,
        int maxBytes,
        int... okStatuses
    ) throws IOException {
        var responseBytes = response.asByteBuf();
        FullHttpResponse parsed;
        try {
            parsed = HttpByteBufFormatter.parseHttpResponseFromBufs(Stream.of(responseBytes), maxBytes);
        } finally {
            responseBytes.release();
        }
        if (parsed == null) {
            throw new IOException("the source response could not be parsed");
        }
        try {
            var status = parsed.status().code();
            if (Arrays.stream(okStatuses).noneMatch(ok -> ok == status)) {
                return null;
            }
            var body = new byte[parsed.content().readableBytes()];
            parsed.content().getBytes(parsed.content().readerIndex(), body);
            return body;
        } finally {
            parsed.release();
        }
    }

    record BulkRewrite(String body, Map<BulkItemOutcome, Long> itemOutcomes) {}

    /** The body with IDs added and how each action line fared, or null if the actions and items don't line up. */
    static BulkRewrite bulkBodyWithIds(String body, JsonNode items) throws IOException {
        var lines = body.split("\n", -1);
        var outcomes = new EnumMap<BulkItemOutcome, Long>(BulkItemOutcome.class);
        var actionIndex = 0;
        var expectSource = false;
        for (var i = 0; i < lines.length; i++) {
            if (lines[i].isBlank()) {
                continue;
            }
            if (expectSource) {
                expectSource = false;
                continue;
            }
            if (actionIndex >= items.size()) {
                return null;
            }
            var action = OBJECT_MAPPER.readTree(lines[i]);
            if (!(action instanceof ObjectNode actionObject) || action.size() != 1) {
                return null;
            }
            var op = action.fieldNames().next();
            expectSource = !"delete".equals(op);
            var outcome = addIdFromItem(actionObject, op, items.get(actionIndex++));
            if (outcome == null) {
                return null;
            }
            outcomes.merge(outcome, 1L, Long::sum);
            if (outcome == BulkItemOutcome.ID_ADDED) {
                lines[i] = OBJECT_MAPPER.writeValueAsString(action) + (lines[i].endsWith("\r") ? "\r" : "");
            }
        }
        return actionIndex == items.size() ? new BulkRewrite(String.join("\n", lines), outcomes) : null;
    }

    /**
     * Adds the item's ID to the action if it can take one; null if the action is malformed. An {@code index} line
     * that gets an ID becomes {@code create}: the ID was new on the source, and as a create it can't overwrite a
     * newer copy of the document already on the target, such as one from the backfill or a replayed update.
     */
    private static BulkItemOutcome addIdFromItem(ObjectNode action, String op, JsonNode item) {
        if (!"index".equals(op) && !"create".equals(op)) {
            return BulkItemOutcome.NOT_INDEX_OR_CREATE;
        }
        if (!(action.get(op) instanceof ObjectNode meta)) {
            return null;
        }
        // The source generates an ID for "_id": null, and rejects "".
        var existingId = meta.get("_id");
        if (existingId != null && !existingId.isNull() && !existingId.asText().isEmpty()) {
            return BulkItemOutcome.HAD_ID;
        }
        var result = item.get(op);
        if (result == null || result.path("status").asInt(500) >= 300) {
            return BulkItemOutcome.SOURCE_ITEM_FAILED;
        }
        if (!result.path("_id").isTextual() || result.get("_id").asText().isEmpty()) {
            return BulkItemOutcome.NO_ID_IN_ITEM;
        }
        meta.put("_id", result.get("_id").asText());
        if ("index".equals(op)) {
            action.remove("index");
            action.set("create", meta);
        }
        return BulkItemOutcome.ID_ADDED;
    }

    static String rewrittenRequestLine(RequestLine line, String id) {
        var path = line.path().endsWith("/") ? line.path() : line.path() + "/";
        var encodedId = URLEncoder.encode(id, StandardCharsets.UTF_8).replace("+", "%20");
        var query = line.query();
        if (!hasParameter(query, "op_type")) {
            query = query.isEmpty() ? "op_type=create" : query + "&op_type=create";
        }
        return "PUT " + path + encodedId + "?" + query + " " + line.version();
    }

    private static boolean hasParameter(String query, String name) {
        return !query.isEmpty() && Arrays.stream(query.split("&"))
            .anyMatch(parameter -> parameter.equals(name) || parameter.startsWith(name + "="));
    }

    /** Parses the request line, which may span packets. Null if it isn't complete, well formed, and under 8 KiB. */
    static RequestLine parseRequestLine(HttpMessageAndTimestamp.Request request) {
        var bytes = new ByteArrayOutputStream();
        for (var packet : request.packetBytes) {
            for (var b : packet) {
                if (bytes.size() >= MAX_REQUEST_LINE_BYTES) {
                    return null;
                }
                if (b == '\n') {
                    return parseRequestLine(bytes.toString(StandardCharsets.ISO_8859_1), bytes.size() + 1);
                }
                bytes.write(b);
            }
        }
        return null;
    }

    private static RequestLine parseRequestLine(String line, int lengthIncludingNewline) {
        var trimmed = line.endsWith("\r") ? line.substring(0, line.length() - 1) : line;
        var parts = trimmed.split(" ", -1);
        if (parts.length != 3) {
            return null;
        }
        var target = parts[1];
        var queryStart = target.indexOf('?');
        var path = queryStart < 0 ? target : target.substring(0, queryStart);
        var query = queryStart < 0 ? "" : target.substring(queryStart + 1);
        return new RequestLine(parts[0], path, query, parts[2], lengthIncludingNewline);
    }

    /** Copies the request with a new request line, keeping its headers, body and timestamps. */
    private static SingleWriteWithSourceId rewriteRequestLine(
        HttpMessageAndTimestamp.Request request,
        RequestLine original,
        String newLine
    ) {
        var rewritten = new SingleWriteWithSourceId(request.getFirstPacketTimestamp());
        rewritten.setLastPacketTimestamp(request.getLastPacketTimestamp());
        var newLineBytes = (newLine + "\r\n").getBytes(StandardCharsets.ISO_8859_1);
        var remainingLineBytes = original.length();
        List<byte[]> packets = new ArrayList<>(request.packetBytes);
        boolean lineWritten = false;
        for (var packet : packets) {
            if (remainingLineBytes >= packet.length) {
                // This whole packet is part of the original request line.
                remainingLineBytes -= packet.length;
                continue;
            }
            var rest = Arrays.copyOfRange(packet, remainingLineBytes, packet.length);
            remainingLineBytes = 0;
            if (!lineWritten) {
                var combined = new byte[newLineBytes.length + rest.length];
                System.arraycopy(newLineBytes, 0, combined, 0, newLineBytes.length);
                System.arraycopy(rest, 0, combined, newLineBytes.length, rest.length);
                rewritten.add(combined);
                lineWritten = true;
            } else {
                rewritten.add(rest);
            }
        }
        if (!lineWritten) {
            rewritten.add(newLineBytes);
        }
        return rewritten;
    }
}
