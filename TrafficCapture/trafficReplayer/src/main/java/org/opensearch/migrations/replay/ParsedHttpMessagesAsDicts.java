package org.opensearch.migrations.replay;


import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.Callable;

import org.opensearch.migrations.replay.HttpByteBufFormatter.HttpMessageType;
import org.opensearch.migrations.replay.datahandlers.NettyPacketToHttpConsumer;
import org.opensearch.migrations.replay.datahandlers.http.HttpJsonMessageWithFaultingPayload;
import org.opensearch.migrations.replay.datahandlers.http.HttpJsonRequestWithFaultingPayload;
import org.opensearch.migrations.replay.datahandlers.http.HttpJsonResponseWithFaultingPayload;
import org.opensearch.migrations.replay.datahandlers.http.NettyDecodedHttpRequestConvertHandler;
import org.opensearch.migrations.replay.datahandlers.http.NettyDecodedHttpResponseConvertHandler;
import org.opensearch.migrations.replay.datahandlers.http.NettyJsonBodyAccumulateHandler;
import org.opensearch.migrations.replay.lifecycle.ReplayOutcomes.TargetAttemptOutcome;
import org.opensearch.migrations.replay.lifecycle.RequestReplayOwner;
import org.opensearch.migrations.replay.tracing.IReplayContexts;
import org.opensearch.migrations.replay.util.RefSafeHolder;
import org.opensearch.migrations.replay.util.RefSafeStreamUtils;
import org.opensearch.migrations.tracing.IScopedInstrumentationAttributes;
import org.opensearch.migrations.transform.JsonKeysForHttpMessage;

import io.netty.buffer.ByteBuf;
import io.netty.buffer.Unpooled;
import io.netty.handler.codec.base64.Base64Dialect;
import lombok.NonNull;
import lombok.extern.slf4j.Slf4j;

/**
 * TODO - This class will pull all bodies in as a byte[], even if that byte[] isn't
 * going to be used.  While in most cases, we'll likely want to emit all of the bytes
 * anyway, we might not want to deal with them as say a 10MB single array.  We should
 * build an optional streaming approach.  The optional part would be like what
 * PayloadAccessFaultingMap does (with the ability to load lazily or throw) plus a
 * stream-like interface for bodies instead of parsing the bytes.  Just leaving the
 * ByteBufs as is might make sense, though it requires callers to understand ownership.
 */
@Slf4j
public class ParsedHttpMessagesAsDicts {
    public static final String STATUS_CODE_KEY = "Status-Code";
    /**
     * Whole ms from when the request's last bytes were written to the cluster to the last byte of its final
     * response, on source and target; absent when unknown.
     */
    public static final String RESPONSE_TIME_MS_KEY = "response_time_ms";
    /**
     * Whole ms from when the request's last bytes were written to the cluster to the first byte of its final
     * response; absent when unknown.
     */
    public static final String FIRST_BYTE_MS_KEY = "first_byte_ms";
    public static final String EXCEPTION_KEY_STRING = "Exception";
    public static final String RESPONSE_NOT_RECEIVED_MESSAGE = "Response not received";
    public static final String REQUEST_URI_KEY = "Request-URI";
    public static final String METHOD_KEY = "Method";
    public static final String HTTP_VERSION_KEY = "HTTP-Version";
    public static final String PAYLOAD_KEY = "payload";
    public static final String SOURCE_RESPONSE_STATUS_KEY = "sourceResponseStatus";
    public static final String SOURCE_RESPONSE_STATUS_EXPIRED = "expired";

    public final Optional<Map<String, Object>> sourceRequestOp;
    public final Optional<Map<String, Object>> sourceResponseOp;
    public final Optional<String> sourceResponseStatusOp;
    public final Optional<Map<String, Object>> targetRequestOp;
    public final List<Map<String, Object>> targetResponseList;
    public final IReplayContexts.ITupleHandlingContext context;

    public ParsedHttpMessagesAsDicts(
        @NonNull IReplayContexts.ITupleHandlingContext context,
        @NonNull RequestReplayOwner.RequestResult<
            HttpMessageAndTimestamp.Request,
            NettyPacketToHttpConsumer.PreparedRequest,
            AggregatedRawResponse,
            HttpMessageAndTimestamp.Response
        > result
    ) {
        this(
            context,
            Optional.of(convertRequest(context, result.sourceRequest().packetBytes)),
            getSourceResponseOp(context, result),
            getSourceResponseStatusOp(result),
            getTargetRequestOp(context, result.preparedRequest()),
            getTargetResponseOp(context, result.targetAttemptHistory())
        );
        fillResponseTimingMetrics(context, result);
    }

    /**
     * A response's spans from its request's last byte to the first and last bytes of its final (non-interim)
     * response. The span is negative when the response began before the request ended.
     */
    public record ResponseTiming(@NonNull Duration firstByte, @NonNull Duration total) {
        static Optional<ResponseTiming> between(Instant requestEnd, Instant responseStart, Instant responseEnd) {
            if (requestEnd == null || responseStart == null || responseEnd == null) {
                return Optional.empty();
            }
            return Optional.of(new ResponseTiming(
                Duration.between(requestEnd, responseStart),
                Duration.between(requestEnd, responseEnd)
            ));
        }
    }

    /**
     * From the captured time the proxy finished writing the request to the source and its final response's packets.
     */
    public static Optional<ResponseTiming> sourceResponseTiming(
        RequestReplayOwner.RequestResult<
            HttpMessageAndTimestamp.Request,
            NettyPacketToHttpConsumer.PreparedRequest,
            AggregatedRawResponse,
            HttpMessageAndTimestamp.Response
        > result
    ) {
        if (!(result.finalSourceResponse()
            instanceof RequestReplayOwner.CompleteFinalSourceResponse<HttpMessageAndTimestamp.Response> complete)) {
            return Optional.empty();
        }
        var response = complete.response();
        return ResponseTiming.between(
            response.getRequestForwardedTimestamp(),
            response.getFirstDataTimestamp(),
            response.getLastPacketTimestamp()
        );
    }

    /** From the final attempt that obtained a response: when its request was fully sent and its packets arrived. */
    public static Optional<ResponseTiming> targetResponseTiming(
        List<TargetAttemptOutcome<AggregatedRawResponse>> attempts
    ) {
        return attempts.reversed().stream()
            .<AggregatedRawResponse>mapMulti((attempt, sink) -> {
                if (attempt instanceof TargetAttemptOutcome.TargetResponseObtained<AggregatedRawResponse> obtained) {
                    sink.accept(obtained.response());
                }
            })
            .findFirst()
            .flatMap(response -> ResponseTiming.between(
                response.getRequestSentTime(),
                response.getFinalResponseFirstPacketTime(),
                response.getLastPacketTime()
            ));
    }

    private static void fillResponseTimingMetrics(
        IReplayContexts.ITupleHandlingContext context,
        RequestReplayOwner.RequestResult<
            HttpMessageAndTimestamp.Request,
            NettyPacketToHttpConsumer.PreparedRequest,
            AggregatedRawResponse,
            HttpMessageAndTimestamp.Response
        > result
    ) {
        sourceResponseTiming(result)
            .ifPresent(timing -> context.setSourceResponseTiming(timing.firstByte(), timing.total()));
        targetResponseTiming(result.targetAttemptHistory())
            .ifPresent(timing -> context.setTargetResponseTiming(timing.firstByte(), timing.total()));
    }

    private static List<Map<String, Object>> getTargetResponseOp(
        IReplayContexts.ITupleHandlingContext context,
        List<TargetAttemptOutcome<AggregatedRawResponse>> attempts
    ) {
        return attempts.stream().map(attempt -> switch (attempt) {
            case TargetAttemptOutcome.TargetResponseObtained<AggregatedRawResponse> obtained -> {
                var response = obtained.response();
                var parsed = new LinkedHashMap<>(convertResponse(
                    context,
                    List.of(response.getCopyOfPackets()),
                    response.getRequestSentTime(),
                    response.getFinalResponseFirstPacketTime(),
                    response.getLastPacketTime()
                ));
                Optional.ofNullable(response.getError())
                    .ifPresent(error -> parsed.put(EXCEPTION_KEY_STRING, error.toString()));
                yield parsed;
            }
            case TargetAttemptOutcome.NoTargetResponseObtained<AggregatedRawResponse> missing ->
                Map.<String, Object>of(EXCEPTION_KEY_STRING, missing.reason());
        }).toList();
    }

    private static Optional<Map<String, Object>> getTargetRequestOp(
        IReplayContexts.ITupleHandlingContext context,
        NettyPacketToHttpConsumer.PreparedRequest preparedRequest
    ) {
        if (preparedRequest == null) {
            return Optional.empty();
        }
        try (var diagnostic = preparedRequest.request().retainDiagnosticCopy()) {
            return Optional.of(convertRequest(
                context,
                diagnostic.packets().asByteArrayStream().toList()
            ));
        }
    }

    private static Optional<Map<String, Object>> getSourceResponseOp(
        IReplayContexts.ITupleHandlingContext context,
        RequestReplayOwner.RequestResult<
            HttpMessageAndTimestamp.Request,
            NettyPacketToHttpConsumer.PreparedRequest,
            AggregatedRawResponse,
            HttpMessageAndTimestamp.Response
        > result
    ) {
        if (!(result.finalSourceResponse()
            instanceof RequestReplayOwner.CompleteFinalSourceResponse<HttpMessageAndTimestamp.Response> complete)) {
            return Optional.empty();
        }
        var response = complete.response();
        return Optional.of(convertResponse(
            context,
            response.packetBytes,
            response.getRequestForwardedTimestamp(),
            response.getFirstDataTimestamp(),
            response.getLastPacketTimestamp()
        ));
    }

    private static Optional<String> getSourceResponseStatusOp(
        RequestReplayOwner.RequestResult<
            HttpMessageAndTimestamp.Request,
            NettyPacketToHttpConsumer.PreparedRequest,
            AggregatedRawResponse,
            HttpMessageAndTimestamp.Response
        > result
    ) {
        if (result.finalSourceResponse()
            instanceof RequestReplayOwner.IncompleteFinalSourceResponse<HttpMessageAndTimestamp.Response> incomplete) {
            return Optional.of(incomplete.reason());
        }
        return Optional.empty();
    }

    public ParsedHttpMessagesAsDicts(
        IReplayContexts.ITupleHandlingContext context,
        Optional<Map<String, Object>> sourceRequestOp1,
        Optional<Map<String, Object>> sourceResponseOp2,
        Optional<Map<String, Object>> targetRequestOp3,
        List<Map<String, Object>> targetResponseOps4
    ) {
        this(
            context,
            sourceRequestOp1,
            sourceResponseOp2,
            Optional.empty(),
            targetRequestOp3,
            targetResponseOps4
        );
    }

    private ParsedHttpMessagesAsDicts(
        IReplayContexts.ITupleHandlingContext context,
        Optional<Map<String, Object>> sourceRequestOp1,
        Optional<Map<String, Object>> sourceResponseOp2,
        Optional<String> sourceResponseStatusOp3,
        Optional<Map<String, Object>> targetRequestOp4,
        List<Map<String, Object>> targetResponseOps5
    ) {
        this.context = context;
        this.sourceRequestOp = sourceRequestOp1;
        this.sourceResponseOp = sourceResponseOp2;
        this.sourceResponseStatusOp = sourceResponseStatusOp3;
        this.targetRequestOp = targetRequestOp4;
        this.targetResponseList = targetResponseOps5;
        fillStatusCodeMetrics(context, sourceResponseOp, targetResponseOps5);
    }

    /**
     * Build the structured tuple map used by {@link org.opensearch.migrations.replay.sink.TupleSink} implementations.
     */
    public Map<String, Object> toTupleMap(
        RequestReplayOwner.RequestResult<
            HttpMessageAndTimestamp.Request,
            NettyPacketToHttpConsumer.PreparedRequest,
            AggregatedRawResponse,
            HttpMessageAndTimestamp.Response
        > result
    ) {
        var map = new LinkedHashMap<String, Object>();
        sourceRequestOp.ifPresent(r -> map.put("sourceRequest", r));
        sourceResponseOp.ifPresent(r -> map.put("sourceResponse", r));
        sourceResponseStatusOp.ifPresent(status -> map.put(SOURCE_RESPONSE_STATUS_KEY, status));
        targetRequestOp.ifPresent(r -> map.put("targetRequest", r));
        map.put("targetResponses", targetResponseList);
        map.put(
            "connectionId",
            result.requestId().connectionProcessingId().capturedConnectionId().connectionId()
                + "." + result.requestId().capturedRequestOrdinal()
        );
        map.put("numRequests", result.targetAttemptHistory().size());
        map.put(
            "numErrors",
            targetResponseList.stream().filter(r -> r.containsKey(EXCEPTION_KEY_STRING)).count()
        );
        return map;
    }

    public static void fillStatusCodeMetrics(
        @NonNull IReplayContexts.ITupleHandlingContext context,
        Optional<Map<String, Object>> sourceResponseOp,
        List<Map<String, Object>> targetResponseList
    ) {
        sourceResponseOp.ifPresent(r -> context.setSourceStatus((Integer) r.get(STATUS_CODE_KEY)));
        if (!targetResponseList.isEmpty()) {
            context.setTargetStatus((Integer) targetResponseList.get(targetResponseList.size() - 1).get(STATUS_CODE_KEY));
        }
    }
    private static String byteBufToBase64String(ByteBuf content) {
        try (var encodedBufHolder = RefSafeHolder.create(io.netty.handler.codec.base64.Base64.encode(content.duplicate(),
            false, Base64Dialect.STANDARD))) {
            var encodedBuf = encodedBufHolder.get();
            assert encodedBuf != null : "Base64.encode should not return null";
            return encodedBuf.toString(StandardCharsets.UTF_8);
        }
    }

    private static Map<String, Object> makeSafeMap(
        @NonNull IScopedInstrumentationAttributes context,
        Callable<Map<String, Object>> c
    ) {
        try {
            return c.call();
        } catch (Exception e) {
            // TODO - this isn't a good design choice.
            // We should follow through with the spirit of this class and leave this as empty optional values
            log.atDebug().setCause(e)
                .setMessage("Putting what may be a bogus value in the output because transforming it "
                        + "into json threw an exception for {}")
                .addArgument(context)
                .log();
            return Map.of(EXCEPTION_KEY_STRING, (Object) e.toString());
        }
    }

    private static Map<String, Object> convertRequest(
        @NonNull IReplayContexts.ITupleHandlingContext context,
        @NonNull List<byte[]> data
    ) {
        return makeSafeMap(context, () -> {
            try (var transformationCtx = context.getLogicalEnclosingScope().createTransformationContext();
                var messageHolder = RefSafeHolder.create(
                    RefSafeStreamUtils.refSafeTransform(
                    data.stream(),
                    Unpooled::wrappedBuffer,
                    byteBufStream ->
                        HttpByteBufFormatter.processHttpMessageFromBufs(
                            HttpMessageType.REQUEST,
                            byteBufStream,
                            new NettyDecodedHttpRequestConvertHandler(transformationCtx, false),
                            new NettyJsonBodyAccumulateHandler(transformationCtx)
                        )
                    ))) {
                var message = (HttpJsonRequestWithFaultingPayload) messageHolder.get();
                if (message != null) {
                    var map = new LinkedHashMap<>(message.headers());
                    map.put(REQUEST_URI_KEY, message.path());
                    map.put(METHOD_KEY, message.method());
                    map.put(HTTP_VERSION_KEY, message.protocol());
                    context.setMethod(message.method());
                    context.setEndpoint(message.path());
                    context.setHttpVersion(message.protocol());
                    encodeBinaryPayloadIfExists(message);
                    if (!message.payload().isEmpty()) {
                        map.put(PAYLOAD_KEY, message.payload());
                    }
                    return map;
                } else {
                    return Map.of(EXCEPTION_KEY_STRING, "Message couldn't be parsed as a full http message");
                }
            }
        });
    }

    private static Map<String, Object> convertResponse(
        @NonNull IReplayContexts.ITupleHandlingContext context,
        @NonNull List<byte[]> data,
        Instant requestEnd,
        Instant responseStart,
        Instant responseEnd
    ) {
        return makeSafeMap(context, () -> {
            try (var transformationCtx = context.getLogicalEnclosingScope().createTransformationContext()) {
                var response = parseResponse(transformationCtx, data, requestEnd, responseStart, responseEnd);
                if (response.get(HTTP_VERSION_KEY) instanceof String protocol) {
                    context.setHttpVersion(protocol);
                }
                return response;
            }
        });
    }

    static Map<String, Object> parseResponse(
        IReplayContexts.IRequestTransformationContext transformationCtx,
        List<byte[]> data,
        Instant requestEnd,
        Instant responseStart,
        Instant responseEnd
    ) {
        return makeSafeMap(
            transformationCtx,
            () -> parseResponseUnsafe(transformationCtx, data, requestEnd, responseStart, responseEnd)
        );
    }

    private static Map<String, Object> parseResponseUnsafe(
        IReplayContexts.IRequestTransformationContext transformationCtx,
        List<byte[]> data,
        Instant requestEnd,
        Instant responseStart,
        Instant responseEnd
    ) {
        if (data.stream().allMatch(packet -> packet.length == 0)) {
            return Map.of(EXCEPTION_KEY_STRING, RESPONSE_NOT_RECEIVED_MESSAGE);
        }
        try (var messageHolder = RefSafeHolder.create(
            RefSafeStreamUtils.refSafeTransform(
                data.stream(),
                Unpooled::wrappedBuffer,
                byteBufStream ->
                    HttpByteBufFormatter.processHttpMessageFromBufs(
                        HttpMessageType.RESPONSE,
                        byteBufStream,
                        new NettyDecodedHttpResponseConvertHandler(transformationCtx),
                        new NettyJsonBodyAccumulateHandler(transformationCtx)
                    )
            ))) {
            var message = (HttpJsonResponseWithFaultingPayload) messageHolder.get();
            if (message != null) {
                var map = new LinkedHashMap<>(message.headers());
                map.put(HTTP_VERSION_KEY, message.protocol());
                map.put(STATUS_CODE_KEY, Integer.parseInt(message.code()));
                map.put("Reason-Phrase", message.reason());
                millisBetween(requestEnd, responseEnd).ifPresent(ms -> map.put(RESPONSE_TIME_MS_KEY, ms));
                millisBetween(requestEnd, responseStart).ifPresent(ms -> map.put(FIRST_BYTE_MS_KEY, ms));
                encodeBinaryPayloadIfExists(message);
                if (!message.payload().isEmpty()) {
                    map.put(PAYLOAD_KEY, message.payload());
                }
                return map;
            } else {
                return Map.of(EXCEPTION_KEY_STRING, "Message couldn't be parsed as a full http message");
            }
        }
    }

    private static Optional<Long> millisBetween(Instant start, Instant end) {
        return start == null || end == null
            ? Optional.empty()
            : Optional.of(Duration.between(start, end).toMillis());
    }

    private static void encodeBinaryPayloadIfExists(HttpJsonMessageWithFaultingPayload message) {
        if (message.payload() != null &&
                message.payload().containsKey(JsonKeysForHttpMessage.INLINED_BINARY_BODY_DOCUMENT_KEY)) {
            var byteBufBinaryBody = (ByteBuf) message.payload().get(JsonKeysForHttpMessage.INLINED_BINARY_BODY_DOCUMENT_KEY);
            assert !message.payload().containsKey(JsonKeysForHttpMessage.INLINED_BASE64_BODY_DOCUMENT_KEY) :
                "Expected " + JsonKeysForHttpMessage.INLINED_BASE64_BODY_DOCUMENT_KEY + " to not exist.";
            message.payload().put(JsonKeysForHttpMessage.INLINED_BASE64_BODY_DOCUMENT_KEY, byteBufToBase64String(byteBufBinaryBody));
            message.payload().remove(JsonKeysForHttpMessage.INLINED_BINARY_BODY_DOCUMENT_KEY);
            byteBufBinaryBody.release();
        }
    }
}
