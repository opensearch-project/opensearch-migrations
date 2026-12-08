/*
 * SPDX-License-Identifier: Apache-2.0
 *
 * The OpenSearch Contributors require contributions made to
 * this file be licensed under the Apache-2.0 license or a
 * compatible open source license.
 */
package org.opensearch.migrations.replay.e2etests;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;
import java.util.function.Function;

import org.opensearch.migrations.replay.AggregatedRawResponse;
import org.opensearch.migrations.replay.HttpMessageAndTimestamp;
import org.opensearch.migrations.replay.ProcessSupervisor;
import org.opensearch.migrations.replay.ResultsToLogsConsumer;
import org.opensearch.migrations.replay.SourceGeneratedIdPreparer;
import org.opensearch.migrations.replay.TrafficReplayerTopLevel;
import org.opensearch.migrations.replay.datahandlers.NettyPacketToHttpConsumer;
import org.opensearch.migrations.replay.datahandlers.TargetConnectionLimiter;
import org.opensearch.migrations.replay.http.retries.BulkItemErrorClassifier;
import org.opensearch.migrations.replay.http.retries.OpenSearchDefaultRetry;
import org.opensearch.migrations.replay.intake.PartitionIntakeState;
import org.opensearch.migrations.replay.kafkasource.KafkaSourceOwner;
import org.opensearch.migrations.replay.lifecycle.OutstandingOperationRegistry;
import org.opensearch.migrations.replay.lifecycle.RequestReplayOwner;
import org.opensearch.migrations.replay.tracing.IReplayContexts;
import org.opensearch.migrations.replay.tracing.RootReplayerContext;
import org.opensearch.migrations.testutils.HttpRequest;
import org.opensearch.migrations.testutils.SimpleHttpResponse;
import org.opensearch.migrations.testutils.SimpleNettyHttpServer;
import org.opensearch.migrations.trafficcapture.protos.CaptureRecord;
import org.opensearch.migrations.trafficcapture.protos.CloseObservation;
import org.opensearch.migrations.trafficcapture.protos.EndOfMessageIndication;
import org.opensearch.migrations.trafficcapture.protos.ReadObservation;
import org.opensearch.migrations.trafficcapture.protos.TrafficObservation;
import org.opensearch.migrations.trafficcapture.protos.TrafficStream;
import org.opensearch.migrations.trafficcapture.protos.WriteObservation;
import org.opensearch.migrations.transform.TransformationLoader;

import com.google.protobuf.ByteString;
import com.google.protobuf.Timestamp;
import io.netty.channel.EventLoop;
import io.netty.channel.nio.NioEventLoopGroup;
import io.netty.handler.codec.http.HttpHeaderNames;
import io.netty.util.concurrent.DefaultThreadFactory;
import lombok.extern.slf4j.Slf4j;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.MockConsumer;
import org.apache.kafka.clients.consumer.OffsetResetStrategy;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.header.internals.RecordHeaders;
import org.apache.kafka.common.record.TimestampType;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;

/**
 * Replays writes that let the source generate the document ID, with source responses that arrive in later Kafka
 * records, through the real intake, owners and a real target.
 */
@Slf4j
@Tag("longTest")
class SourceGeneratedIdReplayE2ETest {
    private static final TopicPartition TOPIC_PARTITION = new TopicPartition("source-generated-ids", 0);
    private static final String DOC_BODY = "{\"field\":\"value\"}";
    private static final String INDEX_REQUEST = "POST /logs/_doc HTTP/1.1\r\nHost: source\r\n"
        + "Content-Type: application/json\r\nContent-Length: " + DOC_BODY.length() + "\r\n\r\n" + DOC_BODY;
    private static final String CREATED_RESPONSE_BODY =
        "{\"_index\":\"logs\",\"_id\":\"src-id-1\",\"result\":\"created\"}";
    private static final String CREATED_RESPONSE = "HTTP/1.1 201 Created\r\nContent-Type: application/json\r\n"
        + "Content-Length: " + CREATED_RESPONSE_BODY.length() + "\r\n\r\n" + CREATED_RESPONSE_BODY;
    private static final String GET_REQUEST = "GET /other HTTP/1.1\r\nHost: source\r\n\r\n";
    private static final String OK_RESPONSE = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n";

    private static final Duration STALL_TIMEOUT = Duration.ofSeconds(3);
    private static final Duration COMPLETION_TIMEOUT = Duration.ofSeconds(10);

    @Test
    void sourceIdFromALaterRecordIsUsedOnTheTarget() throws Exception {
        var seen = new CopyOnWriteArrayList<String>();
        var targetReceivedNanos = new AtomicLong();
        try (var server = SimpleNettyHttpServer.makeServer(false, recording(seen, request -> {
            targetReceivedNanos.set(System.nanoTime());
            return created();
        }));
             var harness = new Harness(server.localhostEndpoint(), true, 2)) {
            harness.deliver(new Rec(0, 0, indexRequestOnly("a")));
            Assertions.assertTrue(harness.waitingBeforePreparation(), harness.diagnostics());
            Assertions.assertTrue(seen.isEmpty());

            harness.scheduleDelivery(new Rec(1, 100, responseAndClose("a", CREATED_RESPONSE)));
            var responsePolled = System.nanoTime();
            harness.pump();
            harness.awaitTuples(1, COMPLETION_TIMEOUT);
            log.atInfo().setMessage("source response polled to target request received: {} ms")
                .addArgument(() -> (targetReceivedNanos.get() - responsePolled) / 1_000_000.0).log();

            Assertions.assertEquals(List.of("PUT /logs/_doc/src-id-1?op_type=create"), seen);
            Assertions.assertTrue(harness.fatalFailures.isEmpty());
            harness.closeOrderly();
        }
    }

    @Test
    void bulkSourceIdsFromALaterRecordAreUsedOnTheTarget() throws Exception {
        var bulkBody = "{\"index\":{\"_index\":\"logs\"}}\n{\"n\":1}\n{\"index\":{\"_index\":\"logs\"}}\n{\"n\":2}\n";
        var bulkRequest = "POST /_bulk HTTP/1.1\r\nHost: source\r\nContent-Type: application/x-ndjson\r\n"
            + "Content-Length: " + bulkBody.length() + "\r\n\r\n" + bulkBody;
        var bulkResponseBody = "{\"errors\":false,\"items\":["
            + "{\"index\":{\"_index\":\"logs\",\"_id\":\"gen-1\",\"status\":201}},"
            + "{\"index\":{\"_index\":\"logs\",\"_id\":\"gen-2\",\"status\":201}}]}";
        var bulkResponse = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: "
            + bulkResponseBody.length() + "\r\n\r\n" + bulkResponseBody;
        var bodies = new CopyOnWriteArrayList<String>();
        try (var server = SimpleNettyHttpServer.makeServer(false, request -> {
            bodies.add(body(request));
            return ok();
        });
             var harness = new Harness(server.localhostEndpoint(), true, 2)) {
            harness.deliver(new Rec(0, 0, requestOnly("a", bulkRequest)));
            Assertions.assertTrue(harness.waitingBeforePreparation(), harness.diagnostics());

            harness.deliver(new Rec(1, 100, responseAndClose("a", bulkResponse)));
            harness.awaitTuples(1, COMPLETION_TIMEOUT);

            Assertions.assertEquals(
                List.of("{\"create\":{\"_index\":\"logs\",\"_id\":\"gen-1\"}}\n{\"n\":1}\n"
                    + "{\"create\":{\"_index\":\"logs\",\"_id\":\"gen-2\"}}\n{\"n\":2}\n"),
                bodies
            );
            harness.closeOrderly();
        }
    }

    /** The body of a request the test server received. */
    private static String body(HttpRequest request) {
        return ((SimpleNettyHttpServer.RequestToAdapter) request).getBodyAsString();
    }

    /** A document the backfill already copied returns 409 to the rewritten create, which must not be retried. */
    @Test
    void conflictOnTheRewrittenCreateIsNotRetried() throws Exception {
        var seen = new CopyOnWriteArrayList<String>();
        try (var server = SimpleNettyHttpServer.makeServer(false, recording(seen, request -> conflict()));
             var harness = new Harness(server.localhostEndpoint(), true, 2)) {
            harness.deliver(
                new Rec(0, 0, indexRequestOnly("a")),
                new Rec(1, 100, responseAndClose("a", CREATED_RESPONSE))
            );
            harness.awaitTuples(1, COMPLETION_TIMEOUT);
            // Retries start after 100 ms, so give one the chance to show up.
            harness.pumpFor(Duration.ofSeconds(2));

            Assertions.assertEquals(List.of("PUT /logs/_doc/src-id-1?op_type=create"), seen);
            Assertions.assertEquals(1, harness.tuples.size());
            harness.closeOrderly();
        }
    }

    private static SimpleHttpResponse conflict() {
        var body = "{\"error\":{\"type\":\"version_conflict_engine_exception\"},\"status\":409}"
            .getBytes(StandardCharsets.UTF_8);
        return new SimpleHttpResponse(
            Map.of(HttpHeaderNames.CONTENT_LENGTH.toString(), Integer.toString(body.length)),
            body,
            "Conflict",
            409
        );
    }

    @Test
    void withoutTheFlagTheTargetGeneratesItsOwnId() throws Exception {
        var seen = new CopyOnWriteArrayList<String>();
        try (var server = SimpleNettyHttpServer.makeServer(false, recording(seen, request -> created()));
             var harness = new Harness(server.localhostEndpoint(), false, 2)) {
            harness.deliver(
                new Rec(0, 0, indexRequestOnly("a")),
                new Rec(1, 100, responseAndClose("a", CREATED_RESPONSE))
            );
            harness.awaitTuples(1, COMPLETION_TIMEOUT);

            Assertions.assertEquals(List.of("POST /logs/_doc"), seen);
            harness.closeOrderly();
        }
    }

    /**
     * With room for one ready request, a ready request on another connection that the target holds closes intake
     * demand, so the record with the waiting request's response is not read. Releasing the target must reopen demand
     * and let the waiting request finish.
     */
    @Test
    void waitingRequestDoesNotStallIntakeOnceOtherReadyWorkFinishes() throws Exception {
        var seen = new CopyOnWriteArrayList<String>();
        var releaseOther = new CompletableFuture<Void>();
        try (var server = SimpleNettyHttpServer.makeServer(false, recording(seen, request -> {
            if (request.getPath().getPath().equals("/other")) {
                releaseOther.join();
                return ok();
            }
            return created();
        }));
             var harness = new Harness(server.localhostEndpoint(), true, 1)) {
            harness.deliver(
                new Rec(0, 0, indexRequestOnly("a")),
                new Rec(1, 0, requestResponseAndClose("b", GET_REQUEST))
            );
            // The outstanding batch request was made before b counted as ready, so let it deliver another held request.
            harness.deliver(new Rec(2, 0, requestResponseAndClose("c", GET_REQUEST)));
            harness.scheduleDelivery(new Rec(3, 100, responseAndClose("a", CREATED_RESPONSE)));
            harness.pumpFor(STALL_TIMEOUT);
            Assertions.assertTrue(harness.kafkaPaused(), harness.diagnostics());

            Assertions.assertEquals(List.of("GET /other", "GET /other"), seen);
            Assertions.assertTrue(harness.waitingBeforePreparation(), harness.diagnostics());

            releaseOther.complete(null);
            harness.awaitTuples(3, COMPLETION_TIMEOUT);

            Assertions.assertEquals(
                List.of("GET /other", "GET /other", "PUT /logs/_doc/src-id-1?op_type=create"),
                seen
            );
            Assertions.assertTrue(harness.fatalFailures.isEmpty());
            harness.closeOrderly();
        } finally {
            releaseOther.complete(null);
        }
    }

    /** Shows that the test above can detect a stall: if the other request never finishes, nothing moves. */
    @Test
    void negativeControlHeldTargetKeepsTheWaitingRequestWaiting() throws Exception {
        var seen = new CopyOnWriteArrayList<String>();
        var releaseOther = new CompletableFuture<Void>();
        try (var server = SimpleNettyHttpServer.makeServer(false, recording(seen, request -> {
            if (request.getPath().getPath().equals("/other")) {
                releaseOther.join();
                return ok();
            }
            return created();
        }));
             var harness = new Harness(server.localhostEndpoint(), true, 1)) {
            harness.deliver(
                new Rec(0, 0, indexRequestOnly("a")),
                new Rec(1, 0, requestResponseAndClose("b", GET_REQUEST))
            );
            // The outstanding batch request was made before b counted as ready, so let it deliver another held request.
            harness.deliver(new Rec(2, 0, requestResponseAndClose("c", GET_REQUEST)));
            harness.scheduleDelivery(new Rec(3, 100, responseAndClose("a", CREATED_RESPONSE)));
            harness.pumpFor(STALL_TIMEOUT.multipliedBy(2));
            Assertions.assertTrue(harness.kafkaPaused(), harness.diagnostics());

            Assertions.assertEquals(List.of("GET /other", "GET /other"), seen);
            Assertions.assertTrue(harness.waitingBeforePreparation(), harness.diagnostics());
            Assertions.assertTrue(harness.tuples.isEmpty());
        } finally {
            releaseOther.complete(null);
        }
    }

    /**
     * On a partition with no later records, nothing resolves the wait. A record whose append time is past the
     * retry window resolves it as unavailable, and the request is replayed unchanged.
     */
    @Test
    void quietPartitionWaitsUntilALaterRecordPassesTheRetryWindow() throws Exception {
        var seen = new CopyOnWriteArrayList<String>();
        try (var server = SimpleNettyHttpServer.makeServer(false, recording(seen, request -> created()));
             var harness = new Harness(server.localhostEndpoint(), true, 2)) {
            harness.deliver(new Rec(0, 0, indexRequestOnly("a")));
            harness.pumpFor(STALL_TIMEOUT);

            Assertions.assertTrue(seen.isEmpty());
            Assertions.assertTrue(harness.waitingBeforePreparation(), harness.diagnostics());

            harness.deliver(new Rec(1, Harness.RETRY_WINDOW_MILLIS + 1_000, requestResponseAndClose("c", GET_REQUEST)));
            harness.awaitCondition(() -> seen.contains("POST /logs/_doc"), COMPLETION_TIMEOUT);
            Assertions.assertFalse(harness.waitingBeforePreparation());

            harness.deliver(new Rec(2, Harness.RETRY_WINDOW_MILLIS + 2_000, responseAndClose("a", CREATED_RESPONSE)));
            harness.awaitTuples(2, COMPLETION_TIMEOUT);
            harness.closeOrderly();
        }
    }

    private static Function<HttpRequest, SimpleHttpResponse> recording(
        List<String> seen,
        Function<HttpRequest, SimpleHttpResponse> respond
    ) {
        return request -> {
            var path = request.getPath();
            var query = path.getRawQuery() == null ? "" : "?" + path.getRawQuery();
            seen.add(request.getVerb() + " " + path.getRawPath() + query);
            return respond.apply(request);
        };
    }

    private static SimpleHttpResponse created() {
        var body = "{\"result\":\"created\"}".getBytes(StandardCharsets.UTF_8);
        return new SimpleHttpResponse(
            Map.of(HttpHeaderNames.CONTENT_LENGTH.toString(), Integer.toString(body.length)),
            body,
            "Created",
            201
        );
    }

    private static SimpleHttpResponse ok() {
        return new SimpleHttpResponse(
            Map.of(HttpHeaderNames.CONTENT_LENGTH.toString(), "0"),
            new byte[0],
            "OK",
            200
        );
    }

    private record Rec(long offset, long appendTimeMillis, CaptureRecord record) {}

    private static TrafficObservation.Builder observation(long sequence) {
        return TrafficObservation.newBuilder()
            .setTs(Timestamp.newBuilder().setSeconds(sequence))
            .setConnectionObservationSequence(sequence);
    }

    private static CaptureRecord record(TrafficStream.Builder stream) {
        return CaptureRecord.newBuilder().setTrafficStream(stream.build()).build();
    }

    /** The first record of a connection: a request and its end of message, with no response yet. */
    private static CaptureRecord indexRequestOnly(String connectionId) {
        return requestOnly(connectionId, INDEX_REQUEST);
    }

    private static CaptureRecord requestOnly(String connectionId, String request) {
        return record(TrafficStream.newBuilder()
            .setNodeId("writer")
            .setConnectionId(connectionId)
            .setNumber(0)
            .addSubStream(observation(0).setRead(ReadObservation.newBuilder()
                .setData(ByteString.copyFromUtf8(request))))
            .addSubStream(observation(1).setEndOfMessageIndicator(EndOfMessageIndication.getDefaultInstance())));
    }

    /** The second record of a connection begun by {@link #indexRequestOnly}: the response, then a close. */
    private static CaptureRecord responseAndClose(String connectionId, String response) {
        return record(TrafficStream.newBuilder()
            .setNodeId("writer")
            .setConnectionId(connectionId)
            .setNumberOfThisLastChunk(1)
            .setPriorRequestsReceived(1)
            .addSubStream(observation(2).setWrite(WriteObservation.newBuilder()
                .setData(ByteString.copyFromUtf8(response))))
            .addSubStream(observation(3).setClose(CloseObservation.getDefaultInstance())));
    }

    private static CaptureRecord requestResponseAndClose(String connectionId, String request) {
        return record(TrafficStream.newBuilder()
            .setNodeId("writer")
            .setConnectionId(connectionId)
            .setNumberOfThisLastChunk(0)
            .addSubStream(observation(0).setRead(ReadObservation.newBuilder()
                .setData(ByteString.copyFromUtf8(request))))
            .addSubStream(observation(1).setEndOfMessageIndicator(EndOfMessageIndication.getDefaultInstance()))
            .addSubStream(observation(2).setWrite(WriteObservation.newBuilder()
                .setData(ByteString.copyFromUtf8(OK_RESPONSE))))
            .addSubStream(observation(3).setClose(CloseObservation.getDefaultInstance())));
    }

    /** Drives a real replayer from a {@link MockConsumer}, polling from the test thread. */
    private static final class Harness implements AutoCloseable {
        static final long RETRY_WINDOW_MILLIS = 5_000;

        final MockConsumer<String, byte[]> consumer = new MockConsumer<>(OffsetResetStrategy.EARLIEST);
        final List<Map<String, Object>> tuples = new CopyOnWriteArrayList<>();
        final List<ProcessSupervisor.FatalSignal> fatalFailures = new CopyOnWriteArrayList<>();
        final NioEventLoopGroup eventLoopGroup = new NioEventLoopGroup(1, new DefaultThreadFactory("source-ids-e2e"));
        final EventLoop eventLoop = eventLoopGroup.next();
        final TrafficReplayerTopLevel<NettyPacketToHttpConsumer.PreparedRequest, AggregatedRawResponse,
            Map<String, Object>> replayer;
        private boolean closed;

        Harness(URI targetUri, boolean preserveSourceGeneratedIds, int readyRequestsBufferPerThread) {
            var rootContext = new RootReplayerContext(io.opentelemetry.api.OpenTelemetry.noop());
            var clock = Clock.systemUTC();
            var resultsToLogs = new ResultsToLogsConsumer();
            consumer.updateBeginningOffsets(Map.of(TOPIC_PARTITION, 0L));
            var configuration = new TrafficReplayerTopLevel.Configuration<
                NettyPacketToHttpConsumer.PreparedRequest,
                AggregatedRawResponse,
                Map<String, Object>
            >(
                clock,
                System::nanoTime,
                ignored -> clock.instant(),
                ignored -> eventLoop,
                List.of(eventLoop),
                TrafficReplayerTopLevel.deployedOwnerTaskRunner(),
                (connectionId, connectionContext) -> {
                    var preparer = TrafficReplayerTopLevel.deployedRequestPreparer(
                        () -> new TransformationLoader().getTransformerFactoryLoaderWithNewHostName("localhost"),
                        null,
                        1.0,
                        rootContext.getResourceOwnershipMetrics()
                    );
                    return preserveSourceGeneratedIds
                        ? new SourceGeneratedIdPreparer<>(preparer, rootContext.getSourceGeneratedIdMetrics())
                        : preparer;
                },
                new OpenSearchDefaultRetry(new BulkItemErrorClassifier()),
                (connectionId, owner, connectionContext) -> {
                    return NettyPacketToHttpConsumer.create(
                        connectionId,
                        owner,
                        clock,
                        connectionContext,
                        targetUri,
                        null,
                        Duration.ofSeconds(30),
                        TargetConnectionLimiter.UNLIMITED
                    );
                },
                resultsToLogs::createTupleAndReportProgress,
                resourceReleaser(),
                ignored -> TrafficReplayerTopLevel.deployedTupleTransformer(() -> input -> input, null),
                ignored -> new TrafficReplayerTopLevel.ManagedPhysicalTupleSink<>() {
                    @Override
                    public CompletionStage<Void> write(
                        IReplayContexts.ITupleHandlingContext replayContext,
                        Map<String, Object> tuple
                    ) {
                        tuples.add(Map.copyOf(tuple));
                        return CompletableFuture.completedFuture(null);
                    }

                    @Override
                    public void flush() {}

                    @Override
                    public void close() {}
                },
                ignored -> {},
                Duration.ZERO,
                new PartitionIntakeState.BrokerTimeConfiguration(30_000, 5_000, RETRY_WINDOW_MILLIS),
                readyRequestsBufferPerThread,
                4,
                4
            );
            replayer = new TrafficReplayerTopLevel<>(
                consumer,
                rootContext,
                configuration,
                Duration.ZERO,
                KafkaSourceOwner.DEFAULT_REVOCATION_GRACE,
                exitCode -> {},
                fatalFailures::add
            );
            replayer.startIntake();
            consumer.subscribe(List.of(TOPIC_PARTITION.topic()), replayer.rebalanceListener());
            consumer.schedulePollTask(() -> consumer.rebalance(List.of(TOPIC_PARTITION)));
            pump();
            pump();
        }

        void scheduleDelivery(Rec... records) {
            consumer.schedulePollTask(() -> {
                for (var rec : records) {
                    var value = rec.record().toByteArray();
                    consumer.addRecord(new ConsumerRecord<>(
                        TOPIC_PARTITION.topic(),
                        TOPIC_PARTITION.partition(),
                        rec.offset(),
                        rec.appendTimeMillis(),
                        TimestampType.LOG_APPEND_TIME,
                        3,
                        value.length,
                        "key-" + rec.offset(),
                        value,
                        new RecordHeaders(),
                        Optional.empty()
                    ));
                }
            });
        }

        void deliver(Rec... records) throws Exception {
            scheduleDelivery(records);
            pumpFor(Duration.ofMillis(500));
        }

        void pump() {
            replayer.runSourceOnce();
            replayer.intakeInputs().awaitPriorInputsHandled().toCompletableFuture().join();
        }

        void pumpFor(Duration duration) throws InterruptedException {
            var deadline = System.nanoTime() + duration.toNanos();
            while (System.nanoTime() < deadline) {
                pump();
                Thread.sleep(20);
            }
        }

        void awaitTuples(int count, Duration timeout) throws Exception {
            awaitCondition(() -> tuples.size() >= count, timeout);
        }

        void awaitCondition(BooleanSupplier condition, Duration timeout) throws Exception {
            var deadline = System.nanoTime() + timeout.toNanos();
            while (!condition.getAsBoolean() && fatalFailures.isEmpty() && System.nanoTime() < deadline) {
                pump();
                Thread.sleep(20);
            }
            Assertions.assertTrue(fatalFailures.isEmpty(), () -> "fatal: " + fatalFailures);
            var activity = activity();
            Assertions.assertTrue(
                condition.getAsBoolean(),
                () -> "condition not met; tuples=" + tuples.size() + " activity=" + activity
                    + " source=" + replayer.sourceOwner().partitionState(TOPIC_PARTITION)
            );
        }

        /** Intake has closed demand: no batch is requested and the partition is paused. */
        boolean kafkaPaused() {
            return replayer.sourceOwner().partitionState(TOPIC_PARTITION)
                .map(state -> state.isKafkaPaused() && state.outstandingRequest().isEmpty())
                .orElse(false);
        }

        String diagnostics() throws Exception {
            return "tuples=" + tuples.size() + " activity=" + activity()
                + " source=" + replayer.sourceOwner().partitionState(TOPIC_PARTITION);
        }

        boolean waitingBeforePreparation() throws Exception {
            return activity().stream().anyMatch(snapshot -> snapshot.waitReason()
                == OutstandingOperationRegistry.WaitReason.WAITING_FOR_SOURCE_RESPONSE_BEFORE_PREPARATION);
        }

        @SuppressWarnings("unchecked")
        List<OutstandingOperationRegistry.Snapshot> activity() throws Exception {
            var method = TrafficReplayerTopLevel.class.getDeclaredMethod("activitySnapshots");
            method.setAccessible(true);
            return (List<OutstandingOperationRegistry.Snapshot>) method.invoke(replayer);
        }

        void closeOrderly() throws Exception {
            eventLoop.submit(() -> {}).sync();
            pump();
            replayer.close();
            closed = true;
        }

        @Override
        public void close() {
            try {
                if (!closed) {
                    replayer.stopNewInputForFatal(new ProcessSupervisor.FatalSignal(
                        ProcessSupervisor.Reason.UNEXPECTED_FATAL_ERROR,
                        "test diagnostic",
                        "avoid entering orderly close with an unfinished connection",
                        new Error("unfinished connection")
                    ));
                }
                replayer.allowTargetEventLoopTermination();
            } finally {
                eventLoopGroup.shutdownGracefully(0, 0, TimeUnit.MILLISECONDS).syncUninterruptibly();
            }
        }

        private static RequestReplayOwner.ResourceReleaser<
            HttpMessageAndTimestamp.Request,
            NettyPacketToHttpConsumer.PreparedRequest,
            AggregatedRawResponse,
            HttpMessageAndTimestamp.Response
        > resourceReleaser() {
            return new RequestReplayOwner.ResourceReleaser<>() {
                @Override
                public void releaseSourceRequest(HttpMessageAndTimestamp.Request sourceRequest) {}

                @Override
                public void releasePreparedRequest(NettyPacketToHttpConsumer.PreparedRequest preparedRequest) {
                    preparedRequest.close();
                }

                @Override
                public void releaseTargetResponse(AggregatedRawResponse targetResponse) {}

                @Override
                public void releaseSourceResponse(HttpMessageAndTimestamp.Response sourceResponse) {}
            };
        }
    }
}
