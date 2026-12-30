/*
 * SPDX-License-Identifier: Apache-2.0
 *
 * The OpenSearch Contributors require contributions made to
 * this file be licensed under the Apache-2.0 license or a
 * compatible open source license.
 */

package org.opensearch.migrations.replay;

import java.net.ServerSocket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.AbstractMap;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Properties;
import java.util.Set;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import org.opensearch.migrations.replay.TrafficReplayerTopLevel.ManagedPhysicalTupleSink;
import org.opensearch.migrations.replay.TrafficReplayerTopLevel.ManagedTupleTransformer;
import org.opensearch.migrations.replay.datahandlers.NettyPacketToHttpConsumer;
import org.opensearch.migrations.replay.datatypes.ByteBufList;
import org.opensearch.migrations.replay.datatypes.ByteBufListProducer;
import org.opensearch.migrations.replay.datatypes.HttpRequestTransformationStatus;
import org.opensearch.migrations.replay.identity.CapturedConnectionId;
import org.opensearch.migrations.replay.identity.ConnectionProcessingId;
import org.opensearch.migrations.replay.identity.KafkaRecordId;
import org.opensearch.migrations.replay.identity.PartitionBatchRequestId;
import org.opensearch.migrations.replay.identity.PartitionGenerationId;
import org.opensearch.migrations.replay.identity.ReplayRequestId;
import org.opensearch.migrations.replay.kafka.KafkaConsumerProperties;
import org.opensearch.migrations.replay.kafka.ProxyWrittenTopic;
import org.opensearch.migrations.replay.kafkasource.KafkaSourceOwner;
import org.opensearch.migrations.replay.kafkasource.assignor.AssignorControl;
import org.opensearch.migrations.replay.kafkasource.assignor.QuietWindowAssignor;
import org.opensearch.migrations.replay.lifecycle.OutstandingOperationRegistry.OperationType;
import org.opensearch.migrations.replay.lifecycle.ReplayOutcomes.RequestPreparationReady;
import org.opensearch.migrations.replay.lifecycle.ReplayOutcomes.RequestPreparationResult;
import org.opensearch.migrations.replay.lifecycle.ReplayOutcomes.RetryDecision;
import org.opensearch.migrations.replay.lifecycle.ReplayOutcomes.TargetAttemptOutcome;
import org.opensearch.migrations.replay.lifecycle.RequestReplayOwner;
import org.opensearch.migrations.replay.lifecycle.TargetChannelPort;
import org.opensearch.migrations.replay.sink.TupleWriter;
import org.opensearch.migrations.replay.testing.FakeClock;
import org.opensearch.migrations.replay.testing.TestEventLoop;
import org.opensearch.migrations.replay.testing.TestLogAppender;
import org.opensearch.migrations.replay.tracing.ChannelContextManager;
import org.opensearch.migrations.replay.tracing.IReplayContexts;
import org.opensearch.migrations.replay.tracing.KafkaCommitStateMetrics;
import org.opensearch.migrations.replay.tracing.ReplayActivityMetrics;
import org.opensearch.migrations.replay.tracing.ReplayIntakeMetrics;
import org.opensearch.migrations.replay.tracing.ResourceOwnershipMetrics;
import org.opensearch.migrations.replay.tracing.RootReplayerContext;
import org.opensearch.migrations.replay.tracing.TargetAttemptPermitMetrics;
import org.opensearch.migrations.replay.tracing.TupleDurabilityMetrics;
import org.opensearch.migrations.testutils.SimpleHttpResponse;
import org.opensearch.migrations.testutils.SimpleNettyHttpServer;
import org.opensearch.migrations.tracing.InMemoryInstrumentationBundle;
import org.opensearch.migrations.trafficcapture.protos.CaptureRecord;
import org.opensearch.migrations.trafficcapture.protos.CloseObservation;
import org.opensearch.migrations.trafficcapture.protos.EndOfMessageIndication;
import org.opensearch.migrations.trafficcapture.protos.ReadObservation;
import org.opensearch.migrations.trafficcapture.protos.TrafficObservation;
import org.opensearch.migrations.trafficcapture.protos.TrafficStream;
import org.opensearch.migrations.trafficcapture.protos.WriteObservation;
import org.opensearch.migrations.transform.IAuthTransformerFactory;
import org.opensearch.migrations.transform.TransformationLoader;

import com.google.protobuf.ByteString;
import com.google.protobuf.Timestamp;
import io.netty.buffer.Unpooled;
import io.netty.channel.EventLoop;
import io.netty.channel.nio.NioEventLoopGroup;
import io.netty.handler.codec.http.HttpHeaderNames;
import io.netty.handler.ssl.SslContextBuilder;
import io.netty.handler.ssl.util.InsecureTrustManagerFactory;
import io.netty.util.concurrent.DefaultThreadFactory;
import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.Attributes;
import io.opentelemetry.sdk.metrics.data.MetricData;
import org.apache.kafka.clients.admin.AdminClient;
import org.apache.kafka.clients.admin.AdminClientConfig;
import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.consumer.MockConsumer;
import org.apache.kafka.clients.consumer.OffsetResetStrategy;
import org.apache.kafka.common.KafkaException;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.header.internals.RecordHeaders;
import org.apache.kafka.common.record.TimestampType;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class TrafficReplayerTopLevelConstructionTest {
    /** Short enough for the assignment waits below, and longer than the default revocation grace. */
    private static final long TEST_QUIET_WINDOW_MS = 2_000;
    private static final TopicPartition TOPIC_PARTITION = new TopicPartition("traffic", 0);

    @Test
    @Tag("isolatedTest")
    @Timeout(value = 110, unit = TimeUnit.SECONDS)
    void twoLiveCaptureProxiesAndReplayersProcessDistinctPartitionsExactlyOnce()
        throws Exception {
        final int requestsPerProxy = 20;
        final int expectedRequestCount = requestsPerProxy * 2;
        final String topic = "g10-two-proxies-two-replayers";
        final String groupId = "g10-two-replayers";
        final String firstClientId = "g10-replayer-a";
        final String secondClientId = "g10-replayer-b";
        // CaptureProxyContainer.start() proves the listener is up with an HTTP GET through the proxy, so
        // every proxy contributes one genuinely captured readiness request that the replayers are correct
        // to replay. Classifying by the generated document namespace keeps that expected fixture traffic
        // out of the document oracle without filtering anything out of the exact assertions below.
        final String documentPathPrefix = "/documents/_doc/";
        final TargetDocument startupReadinessProbe = new TargetDocument("GET", "/", "");
        var targetRequests = new ConcurrentLinkedQueue<TargetDocument>();
        var allDocumentsReplayed = new CountDownLatch(expectedRequestCount);
        var expected = new java.util.LinkedHashSet<TargetDocument>();

        try (
            var supply = ProxyWrittenTopic.start(topic, 2, 2);
            var target = SimpleNettyHttpServer.makeNettyServer(false, request -> {
                var observed = new TargetDocument(
                    request.method().name(),
                    URI.create(request.uri()).getPath(),
                    request.content().toString(StandardCharsets.UTF_8)
                );
                targetRequests.add(observed);
                if (observed.path().startsWith(documentPathPrefix)) {
                    allDocumentsReplayed.countDown();
                }
                return okResponse();
            });
            var firstReplayer = LiveDeployedReplayer.start(
                firstClientId,
                supply,
                groupId,
                target.localhostEndpoint()
            );
            var secondReplayer = LiveDeployedReplayer.start(
                secondClientId,
                supply,
                groupId,
                target.localhostEndpoint()
            )
        ) {
            var assignmentByClient = awaitDistinctAssignments(
                supply.brokers(),
                groupId,
                Set.of(firstClientId, secondClientId),
                Set.of(new TopicPartition(topic, 0), new TopicPartition(topic, 1))
            );

            for (var proxyIndex = 0; proxyIndex < 2; proxyIndex++) {
                var proxyName = proxyIndex == 0 ? "a" : "b";
                for (var documentIndex = 0; documentIndex < requestsPerProxy; documentIndex++) {
                    var documentId = "proxy-" + proxyName + "-" + documentIndex;
                    var path = documentPathPrefix + documentId;
                    var body = "{\"proxy\":\"" + proxyName + "\",\"document\":" + documentIndex + "}";
                    expected.add(new TargetDocument("PUT", path, body));
                    Assertions.assertEquals(
                        200,
                        supply.sendPutDocument(proxyIndex, path, body),
                        "source request failed for " + documentId
                    );
                }
            }

            var capturedTraffic = supply.readTrafficStreamValues(
                expectedRequestCount,
                Duration.ofSeconds(30)
            );
            Assertions.assertTrue(
                capturedTraffic.size() >= expectedRequestCount,
                () -> "expected at least one captured TrafficStream per document, got "
                    + capturedTraffic.size()
            );
            Assertions.assertEquals(
                Set.of(0, 1),
                supply.readTrafficStreamMetadata().stream()
                    .map(ProxyWrittenTopic.RecordLocation::partition)
                    .collect(java.util.stream.Collectors.toSet()),
                "the two live proxies must put captured traffic on both topic partitions"
            );

            Assertions.assertTrue(
                allDocumentsReplayed.await(45, TimeUnit.SECONDS),
                () -> "target received "
                    + targetRequests.stream()
                        .filter(request -> request.path().startsWith(documentPathPrefix))
                        .count()
                    + " of " + expectedRequestCount + " generated documents; every target request"
                    + " observed was " + targetRequests
            );
            Assertions.assertAll(
                () -> Assertions.assertEquals(
                    1,
                    assignmentByClient.get(firstClientId).size(),
                    "first replayer partition ownership"
                ),
                () -> Assertions.assertEquals(
                    1,
                    assignmentByClient.get(secondClientId).size(),
                    "second replayer partition ownership"
                ),
                () -> Assertions.assertNotEquals(
                    assignmentByClient.get(firstClientId),
                    assignmentByClient.get(secondClientId),
                    "the live replayers must own distinct partitions"
                ),
                () -> Assertions.assertTrue(
                    firstReplayer.metric(IReplayContexts.MetricNames.TRAFFIC_STREAMS_READ) > 0,
                    "the first replayer owned a partition but processed no captured traffic"
                ),
                () -> Assertions.assertTrue(
                    secondReplayer.metric(IReplayContexts.MetricNames.TRAFFIC_STREAMS_READ) > 0,
                    "the second replayer owned a partition but processed no captured traffic"
                ),
                firstReplayer::assertHealthy,
                secondReplayer::assertHealthy
            );
        }

        // The replayers have completed orderly shutdown before this snapshot, so no late duplicate can
        // arrive after the exactly-once assertions.
        var actual = List.copyOf(targetRequests);
        var documents = actual.stream()
            .filter(request -> request.path().startsWith(documentPathPrefix))
            .collect(java.util.stream.Collectors.toList());
        var nonDocumentTraffic = actual.stream()
            .filter(request -> !request.path().startsWith(documentPathPrefix))
            .collect(java.util.stream.Collectors.toList());
        Assertions.assertEquals(
            List.of(),
            nonDocumentTraffic.stream()
                .filter(request -> !startupReadinessProbe.equals(request))
                .collect(java.util.stream.Collectors.toList()),
            () -> "the target received traffic that is neither a generated document nor the fixture"
                + " proxy readiness probe " + startupReadinessProbe
                + "; all non-document traffic observed was " + nonDocumentTraffic
        );
        Assertions.assertEquals(
            expectedRequestCount,
            documents.size(),
            () -> "the target must receive exactly one request per source document;"
                + " non-document traffic observed was " + nonDocumentTraffic
        );
        Assertions.assertEquals(
            expected,
            Set.copyOf(documents),
            "target method, path, or document body differed from the exact source request set"
        );
        Assertions.assertEquals(
            documents.size(),
            Set.copyOf(documents).size(),
            "a target document was replayed more than once"
        );
    }

    private record TargetDocument(String method, String path, String body) {}

    private static Map<String, Set<TopicPartition>> awaitDistinctAssignments(
        String brokers,
        String groupId,
        Set<String> expectedClientIds,
        Set<TopicPartition> expectedPartitions
    ) throws Exception {
        var properties = new Properties();
        properties.setProperty(AdminClientConfig.BOOTSTRAP_SERVERS_CONFIG, brokers);
        var deadline = System.nanoTime() + Duration.ofSeconds(30).toNanos();
        Map<String, Set<TopicPartition>> lastAssignments = Map.of();
        Throwable lastFailure = null;
        try (var admin = AdminClient.create(properties)) {
            while (System.nanoTime() < deadline) {
                try {
                    var description = admin.describeConsumerGroups(List.of(groupId))
                        .all()
                        .get(2, TimeUnit.SECONDS)
                        .get(groupId);
                    var assignments = new LinkedHashMap<String, Set<TopicPartition>>();
                    for (var member : description.members()) {
                        if (expectedClientIds.contains(member.clientId())) {
                            assignments.put(
                                member.clientId(),
                                Set.copyOf(member.assignment().topicPartitions())
                            );
                        }
                    }
                    lastAssignments = Map.copyOf(assignments);
                    var assignedPartitions = assignments.values().stream()
                        .flatMap(Set::stream)
                        .collect(java.util.stream.Collectors.toSet());
                    if (assignments.keySet().equals(expectedClientIds)
                        && assignments.values().stream().allMatch(assignment -> assignment.size() == 1)
                        && assignedPartitions.equals(expectedPartitions)) {
                        return lastAssignments;
                    }
                } catch (Exception notStableYet) {
                    lastFailure = notStableYet;
                }
            }
        }
        var failure = new AssertionError(
            "consumer group did not settle with one distinct partition per live replayer; assignments="
                + lastAssignments
        );
        if (lastFailure != null) {
            failure.addSuppressed(lastFailure);
        }
        throw failure;
    }

    private static final class LiveDeployedReplayer implements AutoCloseable {
        private final TrafficReplayer.DeployedReplayApplication deployed;
        private final InMemoryInstrumentationBundle telemetry;
        private final Thread thread;

        private LiveDeployedReplayer(
            TrafficReplayer.DeployedReplayApplication deployed,
            InMemoryInstrumentationBundle telemetry,
            String clientId
        ) {
            this.deployed = deployed;
            this.telemetry = telemetry;
            thread = new Thread(deployed.application()::run, clientId + "-source-owner");
        }

        private static LiveDeployedReplayer start(
            String clientId,
            ProxyWrittenTopic supply,
            String groupId,
            URI targetUri
        ) throws Exception {
            var parameters = new TrafficReplayer.Parameters();
            parameters.kafkaTrafficBrokers = supply.brokers();
            parameters.kafkaTrafficTopic = supply.topic();
            parameters.kafkaTrafficGroupId = groupId;
            parameters.kafkaTrafficAuthType = TrafficReplayer.KAFKA_AUTH_TYPE_NONE;
            parameters.numClientThreads = 1;
            parameters.maxConcurrentRequests = 8;
            parameters.targetServerResponseTimeoutSeconds = 5;

            var kafkaProperties = KafkaConsumerProperties.buildKafkaProperties(
                supply.brokers(),
                groupId,
                TrafficReplayer.KAFKA_AUTH_TYPE_NONE,
                null,
                null,
                null
            );
            kafkaProperties.setProperty(ConsumerConfig.CLIENT_ID_CONFIG, clientId);
            // Wired exactly as production does: the assignor's rebalance requests reach the owner through this
            // shared control, and a fresh group waits one quiet window before its first assignment.
            var assignorControl = new AssignorControl();
            kafkaProperties.put(QuietWindowAssignor.CONTROL_CONFIG, assignorControl);
            kafkaProperties.put(QuietWindowAssignor.QUIET_MILLIS_CONFIG, TEST_QUIET_WINDOW_MS);
            parameters.kafkaQuietWindowMs = TEST_QUIET_WINDOW_MS;
            var consumer = new KafkaConsumer<String, byte[]>(kafkaProperties);
            var targetEventLoops = new NioEventLoopGroup(
                1,
                new DefaultThreadFactory(clientId + "-target")
            );
            var telemetry = new InMemoryInstrumentationBundle(false, true);
            try {
                var deployed = TrafficReplayer.createDeployedReplayApplication(
                    parameters,
                    targetUri,
                    new org.opensearch.migrations.replay.intake.PartitionIntakeState.BrokerTimeConfiguration(
                        30_000,
                        5_000,
                        5_000
                    ),
                    TupleWriter.fixedRetryDelay(Duration.ZERO),
                    new RootReplayerContext(telemetry.openTelemetrySdk),
                    consumer,
                    targetEventLoops,
                    IAuthTransformerFactory.NullAuthTransformerFactory.instance,
                    Optional.empty(),
                    Clock.systemUTC(),
                    System::nanoTime,
                    (metrics, inputStopper) -> new ProcessSupervisor(
                        metrics,
                        inputStopper,
                        ignored -> {},
                        ignored -> {},
                        (delay, action) -> {},
                        ignored -> {},
                        () -> {},
                        System.err
                    ),
                    assignorControl
                );
                var live = new LiveDeployedReplayer(deployed, telemetry, clientId);
                live.thread.start();
                return live;
            } catch (Throwable constructionFailure) {
                consumer.close();
                targetEventLoops.shutdownGracefully().syncUninterruptibly();
                telemetry.close();
                if (constructionFailure instanceof Exception exception) {
                    throw exception;
                }
                if (constructionFailure instanceof Error error) {
                    throw error;
                }
                throw new AssertionError(
                    "unexpected throwable while constructing live replayer",
                    constructionFailure
                );
            }
        }

        private long metric(String metricName) {
            return InMemoryInstrumentationBundle.getMetricValueOrZero(
                telemetry.getFinishedMetrics(),
                metricName
            );
        }

        private void assertHealthy() {
            Assertions.assertTrue(
                thread.isAlive(),
                "live replayer source loop stopped before orderly shutdown"
            );
            Assertions.assertTrue(
                deployed.supervisor().firstFatalSignal().isEmpty(),
                () -> "live replayer failed: " + deployed.supervisor().firstFatalSignal()
            );
        }

        @Override
        public void close() throws Exception {
            Throwable failure = null;
            try {
                deployed.application().requestAndAwaitOrderlyShutdown();
                thread.join(TimeUnit.SECONDS.toMillis(20));
                if (thread.isAlive()) {
                    failure = new AssertionError(
                        "live replayer did not stop within 20 seconds"
                    );
                }
            } catch (Throwable shutdownFailure) {
                failure = shutdownFailure;
            }
            try {
                telemetry.close();
            } catch (Throwable telemetryFailure) {
                if (failure == null) {
                    failure = telemetryFailure;
                } else if (failure != telemetryFailure) {
                    failure.addSuppressed(telemetryFailure);
                }
            }
            if (failure instanceof Exception exception) {
                throw exception;
            }
            if (failure instanceof Error error) {
                throw error;
            }
        }
    }

    @Test
    void deployedApplicationFactorySelectsThePreservedMetricAndOwnerChain()
        throws Exception {
        var parameters = new TrafficReplayer.Parameters();
        parameters.kafkaTrafficTopic = TOPIC_PARTITION.topic();
        parameters.numClientThreads = 2;
        parameters.readyRequestsBufferPerThread = 3;
        parameters.maxConcurrentRequests = 7;
        var consumer = new MockConsumer<String, byte[]>(OffsetResetStrategy.EARLIEST);
        var targetEventLoops = new NioEventLoopGroup(
            parameters.numClientThreads,
            new DefaultThreadFactory("g9-deployed-construction")
        );

        try (var telemetry = new InMemoryInstrumentationBundle(false, true)) {
            var rootContext = new RootReplayerContext(telemetry.openTelemetrySdk);
            var deployed = TrafficReplayer.createDeployedReplayApplication(
                parameters,
                URI.create("http://localhost:9200"),
                new org.opensearch.migrations.replay.intake.PartitionIntakeState.BrokerTimeConfiguration(
                    30_000,
                    1_000,
                    5_000
                ),
                Duration.ZERO,
                rootContext,
                consumer,
                targetEventLoops,
                IAuthTransformerFactory.NullAuthTransformerFactory.instance,
                Optional.empty(),
                Clock.systemUTC(),
                System::nanoTime
            );
            try {
                var replayer = deployed.lifecycle().replayer();
                var configuration = replayer.configuration();

                Assertions.assertEquals(2, replayer.tupleWriterWorkerCount());
                Assertions.assertEquals(2, configuration.targetEventLoops().size());
                Assertions.assertEquals(3, configuration.readyRequestsBufferPerThread());
                Assertions.assertEquals(6, configuration.retryReadyRequestSupplyTarget());
                Assertions.assertEquals(7, configuration.maximumTargetAttempts());
                Assertions.assertInstanceOf(
                    org.opensearch.migrations.replay.http.retries.OpenSearchDefaultRetry.class,
                    configuration.retryPolicy()
                );

                Assertions.assertAll(
                    "the deployed root constructs every producer group for the 33 preserved names",
                    () -> Assertions.assertNotNull(rootContext.kafkaRecordInstruments),
                    () -> Assertions.assertNotNull(rootContext.trafficStreamLifecycleInstruments),
                    () -> Assertions.assertNotNull(rootContext.httpTransactionInstruments),
                    () -> Assertions.assertNotNull(rootContext.transformationInstruments),
                    () -> Assertions.assertNotNull(rootContext.scheduledInstruments),
                    () -> Assertions.assertNotNull(rootContext.targetRequestInstruments),
                    () -> Assertions.assertNotNull(rootContext.channelKeyInstruments),
                    () -> Assertions.assertNotNull(rootContext.socketInstruments),
                    () -> Assertions.assertNotNull(rootContext.tupleHandlingInstruments),
                    () -> Assertions.assertNotNull(rootContext.getTupleSinkUploadMetrics()),
                    () -> Assertions.assertEquals(33, preservedReplayPipelineMetricNames().size())
                );

                deployed.lifecycle().start();
                Assertions.assertEquals(
                    java.util.Set.of(TOPIC_PARTITION.topic()),
                    consumer.subscription()
                );
                Assertions.assertFalse(deployed.supervisor().fatalTerminationStarted());
            } finally {
                try {
                    deployed.lifecycle().closeOrderly();
                } finally {
                    deployed.lifecycle().closeTargetOwnersAfterOrderly();
                }
            }
            Assertions.assertTrue(consumer.closed());
        }
    }

    private static Set<String> preservedReplayPipelineMetricNames() {
        return Set.of(
            IReplayContexts.MetricNames.KAFKA_RECORD_READ,
            IReplayContexts.MetricNames.KAFKA_BYTES_READ,
            IReplayContexts.MetricNames.TRAFFIC_STREAMS_READ,
            IReplayContexts.MetricNames.TRANSFORM_HEADER_PARSE,
            IReplayContexts.MetricNames.TRANSFORM_PAYLOAD_PARSE_REQUIRED,
            IReplayContexts.MetricNames.TRANSFORM_PAYLOAD_PARSE_SUCCESS,
            IReplayContexts.MetricNames.TRANSFORM_JSON_REQUIRED,
            IReplayContexts.MetricNames.TRANSFORM_JSON_SUCCEEDED,
            IReplayContexts.MetricNames.TRANSFORM_TEXT_SUCCEEDED,
            IReplayContexts.MetricNames.TRANSFORM_TEXT_FAILED,
            IReplayContexts.MetricNames.TRANSFORM_PAYLOAD_BINARY,
            IReplayContexts.MetricNames.TRANSFORM_PAYLOAD_BYTES_IN,
            IReplayContexts.MetricNames.TRANSFORM_UNCOMPRESSED_BYTES_IN,
            IReplayContexts.MetricNames.TRANSFORM_UNCOMPRESSED_BYTES_OUT,
            IReplayContexts.MetricNames.TRANSFORM_FINAL_PAYLOAD_BYTES_OUT,
            IReplayContexts.MetricNames.TRANSFORM_SUCCESS,
            IReplayContexts.MetricNames.TRANSFORM_SKIPPED,
            IReplayContexts.MetricNames.TRANSFORM_ERROR,
            IReplayContexts.MetricNames.TRANSFORM_BYTES_IN,
            IReplayContexts.MetricNames.TRANSFORM_BYTES_OUT,
            IReplayContexts.MetricNames.TRANSFORM_CHUNKS_IN,
            IReplayContexts.MetricNames.TRANSFORM_CHUNKS_OUT,
            IReplayContexts.MetricNames.NETTY_SCHEDULE_LAG,
            IReplayContexts.MetricNames.NUM_REQUEST_RETRIES,
            IReplayContexts.MetricNames.SOURCE_TO_TARGET_REQUEST_LAG,
            IReplayContexts.MetricNames.ACTIVE_CHANNELS_YET_TO_BE_FULLY_DISCARDED,
            IReplayContexts.MetricNames.NONRETRYABLE_CONNECTION_FAILURES,
            IReplayContexts.MetricNames.ACTIVE_TARGET_CONNECTIONS,
            IReplayContexts.MetricNames.CONNECTIONS_OPENED,
            IReplayContexts.MetricNames.CONNECTIONS_CLOSED,
            IReplayContexts.MetricNames.BYTES_WRITTEN_TO_TARGET,
            IReplayContexts.MetricNames.BYTES_READ_FROM_TARGET,
            IReplayContexts.MetricNames.TUPLE_COMPARISON
        );
    }

    @Test
    void deployedKafkaSourceFailureReachesTheProcessSupervisor() throws Exception {
        var parameters = new TrafficReplayer.Parameters();
        parameters.kafkaTrafficTopic = TOPIC_PARTITION.topic();
        parameters.numClientThreads = 1;
        var consumer = new MockConsumer<String, byte[]>(OffsetResetStrategy.EARLIEST);
        consumer.setPollException(new KafkaException("injected source-owner failure"));
        var targetEventLoops = new NioEventLoopGroup(
            parameters.numClientThreads,
            new DefaultThreadFactory("g9-source-fatal-routing")
        );
        var exits = new ArrayList<Integer>();
        var watchdogAction = new AtomicReference<Runnable>();

        try (var telemetry = new InMemoryInstrumentationBundle(false, true)) {
            var rootContext = new RootReplayerContext(telemetry.openTelemetrySdk);
            var deployed = TrafficReplayer.createDeployedReplayApplication(
                parameters,
                URI.create("http://localhost:9200"),
                new org.opensearch.migrations.replay.intake.PartitionIntakeState.BrokerTimeConfiguration(
                    30_000,
                    5_000,
                    5_000
                ),
                TrafficReplayer.deployedTupleRetryDelayPolicy(() -> 0.5),
                rootContext,
                consumer,
                targetEventLoops,
                IAuthTransformerFactory.NullAuthTransformerFactory.instance,
                Optional.empty(),
                Clock.systemUTC(),
                System::nanoTime,
                (metrics, inputStopper) -> new ProcessSupervisor(
                    metrics,
                    inputStopper,
                    exits::add,
                    ignored -> Assertions.fail("halt must wait for the watchdog"),
                    (delay, action) -> {
                        Assertions.assertEquals(
                            ProcessSupervisor.EXIT_WATCHDOG_LIMIT,
                            delay
                        );
                        watchdogAction.set(action);
                    },
                    ignored -> Assertions.fail("thread dump must wait for the watchdog"),
                    () -> {},
                    System.err
                )
            );
            try {
                deployed.lifecycle().start();
                deployed.lifecycle().runSourceOnce();

                Assertions.assertEquals(
                    List.of(ProcessSupervisor.UNEXPECTED_OWNER_EXIT_CODE),
                    exits
                );
                var signal = deployed.supervisor().firstFatalSignal().orElseThrow();
                Assertions.assertEquals("Kafka source owner", signal.owner());
                Assertions.assertEquals("run-loop iteration", signal.operation());
                Assertions.assertTrue(
                    signal.failure().getCause().getMessage()
                        .contains("injected source-owner failure")
                );
                Assertions.assertTrue(
                    deployed.lifecycle().replayer().sourceInputs().isClosed()
                );
                Assertions.assertNotNull(watchdogAction.get());
            } finally {
                try {
                    deployed.lifecycle().closeOrderly();
                } finally {
                    deployed.lifecycle().closeTargetOwnersAfterOrderly();
                }
            }
        }
    }

    @Test
    @org.junit.jupiter.api.parallel.ResourceLock("TrafficReplayerTopLevelLogger")
    void realOwnerQueuesCarrySourceAdmissionAndCompletionUsingOneOperationRegistry() throws Exception {
        var clock = new FakeClock();
        var eventLoop = new TestEventLoop(clock);
        var consumer = new MockConsumer<String, byte[]>(OffsetResetStrategy.EARLIEST);
        consumer.updateBeginningOffsets(Map.of(TOPIC_PARTITION, 0L));
        var targetAttempts = new AtomicInteger();
        var tupleTransformations = new AtomicInteger();
        var tupleWrites = new AtomicInteger();
        var tupleCompletion = new CompletableFuture<Void>();
        var fatalFailures = new ArrayList<ProcessSupervisor.FatalSignal>();
        var transformerWorkerIndices = new ArrayList<Integer>();
        var sinkWorkerIndices = new ArrayList<Integer>();
        var closedTransformerIndices = new ArrayList<Integer>();
        var closedSinkIndices = new ArrayList<Integer>();

        try (
            var telemetry = new InMemoryInstrumentationBundle(false, true);
            var logs = new TestLogAppender(TrafficReplayerTopLevel.class)
        ) {
            var configuration = new TrafficReplayerTopLevel.Configuration<
                NettyPacketToHttpConsumer.PreparedRequest,
                AggregatedRawResponse,
                Map<String, Object>
            >(
                clock,
                () -> Duration.between(Instant.EPOCH, clock.instant()).toNanos(),
                sourceTime -> sourceTime,
                ignored -> eventLoop,
                List.of(eventLoop, new TestEventLoop(clock), new TestEventLoop(clock)),
                (loop, task) -> {
                    loop.execute(task);
                    ((TestEventLoop) loop).runUntilIdle();
                },
                (connectionId, context) -> filteredPreparer(),
                terminalRetryPolicy(),
                (connectionId, loop, context) -> new NettyPacketToHttpConsumer(
                    connectionId,
                    loop,
                    clock,
                    new NettyPacketToHttpConsumer.TargetPacketConsumerFactory() {
                        @Override
                        public org.opensearch.migrations.replay.datahandlers.TargetPacketConsumer
                        create(
                            org.opensearch.migrations.replay.lifecycle.TargetChannelPort.AttemptInput<
                                NettyPacketToHttpConsumer.PreparedRequest
                            > input,
                            java.util.function.IntConsumer targetWriteAccepted
                        ) {
                            targetAttempts.incrementAndGet();
                            throw new AssertionError(
                                "filtered request opened a target exchange"
                            );
                        }

                        @Override
                        public CompletionStage<Void> close(ConnectionProcessingId ignored) {
                            return CompletableFuture.completedFuture(null);
                        }
                    }
                ),
                (replayContext, result) -> {
                    var tuple = new LinkedHashMap<String, Object>();
                    tuple.put("requestId", result.requestId().toString());
                    tuple.put("status", result.transformationStatus().isSkipped() ? "skipped" : "completed");
                    tuple.put("sourceRequest", result.sourceRequest().toString());
                    return tuple;
                },
                noOpReleaser(),
                workerIndex -> {
                    transformerWorkerIndices.add(workerIndex);
                    return new ManagedTupleTransformer<>() {
                    @Override
                    public TupleWriter.TupleTransformation<Map<String, Object>> transform(
                        org.opensearch.migrations.replay.tracing.IReplayContexts.ITupleHandlingContext
                            replayContext,
                        Map<String, Object> tuple
                    ) {
                        Assertions.assertTrue(eventLoop.inEventLoop());
                        tupleTransformations.incrementAndGet();
                        var transformed = new LinkedHashMap<>(tuple);
                        transformed.put("transformed", true);
                        return new TupleWriter.TransformedTuple<>(transformed);
                    }

                    @Override
                    public void close() {
                        closedTransformerIndices.add(workerIndex);
                    }
                    };
                },
                workerIndex -> {
                    sinkWorkerIndices.add(workerIndex);
                    return new ManagedPhysicalTupleSink<>() {
                    @Override
                    public CompletionStage<Void> write(
                        org.opensearch.migrations.replay.tracing.IReplayContexts.ITupleHandlingContext
                            replayContext,
                        Map<String, Object> tuple
                    ) {
                        Assertions.assertTrue(eventLoop.inEventLoop());
                        tupleWrites.incrementAndGet();
                        return tupleCompletion;
                    }

                    @Override
                    public void flush() {}

                    @Override
                    public void close() {
                        closedSinkIndices.add(workerIndex);
                    }
                    };
                },
                ignored -> {},
                Duration.ofMillis(1),
                new org.opensearch.migrations.replay.intake.PartitionIntakeState.BrokerTimeConfiguration(
                    30_000,
                    1_000,
                    5_000
                ),
                4,
                1
            );
            Assertions.assertEquals(
                TrafficReplayerTopLevel.DEFAULT_READY_REQUESTS_BUFFER_PER_THREAD,
                configuration.readyRequestsBufferPerThread()
            );
            Assertions.assertEquals(6, configuration.retryReadyRequestSupplyTarget(), "N = P * T_threads");
            var rootContext = new RootReplayerContext(telemetry.openTelemetrySdk);
            var replayer = new TrafficReplayerTopLevel<>(
                consumer,
                rootContext,
                configuration,
                Duration.ZERO,
                fatalFailures::add
            );
            Assertions.assertEquals(List.of(0, 1, 2), transformerWorkerIndices);
            Assertions.assertEquals(List.of(0, 1, 2), sinkWorkerIndices);
            var cancellationGrace = KafkaSourceOwner.class.getDeclaredField("cancellationGrace");
            cancellationGrace.setAccessible(true);
            Assertions.assertEquals(
                KafkaSourceOwner.DEFAULT_REVOCATION_GRACE,
                cancellationGrace.get(replayer.sourceOwner()),
                "the real default construction path must wire the one-second revocation grace"
            );
            try {
                replayer.startIntake();
                consumer.subscribe(List.of(TOPIC_PARTITION.topic()), replayer.rebalanceListener());
                consumer.schedulePollTask(() -> consumer.rebalance(List.of(TOPIC_PARTITION)));
                replayer.runSourceOnce();

                var generation = replayer.sourceOwner().partitionState(TOPIC_PARTITION)
                    .orElseThrow()
                    .generation();
                intakeFence(replayer);
                replayer.runSourceOnce();

                Assertions.assertEquals(
                    new PartitionBatchRequestId(generation, 1),
                    replayer.sourceOwner().partitionState(TOPIC_PARTITION)
                        .orElseThrow()
                        .outstandingRequest()
                        .orElseThrow(),
                    "assignment's ordinary demand pass must install one explicit request beside bootstrap"
                );
                consumer.schedulePollTask(() -> {
                    var value = requestResponseAndClose().toByteArray();
                    consumer.addRecord(new ConsumerRecord<>(
                        TOPIC_PARTITION.topic(),
                        TOPIC_PARTITION.partition(),
                        0,
                        0L,
                        TimestampType.CREATE_TIME,
                        3,
                        value.length,
                        "key",
                        value,
                        new RecordHeaders(),
                        Optional.empty()
                    ));
                });
                replayer.runSourceOnce();
                intakeFence(replayer);

                eventLoop.runUntilIdle();

                Assertions.assertEquals(0, targetAttempts.get());
                Assertions.assertEquals(1, tupleTransformations.get());
                Assertions.assertEquals(1, tupleWrites.get());
                Assertions.assertTrue(logs.contains(
                    "request_admitted",
                    "request=",
                    "new_connection=true"
                ));
                Assertions.assertEquals(List.of(0, 1, 2), transformerWorkerIndices);
                Assertions.assertEquals(List.of(0, 1, 2), sinkWorkerIndices);
                var connectionId = new ConnectionProcessingId(
                    generation,
                    new CapturedConnectionId("writer", "connection"),
                    0
                );
                var activity = replayer.activitySnapshot(connectionId);
                Assertions.assertTrue(
                    activity.stream().anyMatch(snapshot ->
                        snapshot.operationType() == OperationType.PHYSICAL_TUPLE_WRITE
                    ),
                    "activity must project the tuple writer's live physical operation"
                );
                Assertions.assertTrue(fatalFailures.isEmpty());

                tupleCompletion.complete(null);
                eventLoop.advance(Duration.ofSeconds(3));
                eventLoop.runUntilIdle();
                intakeFence(replayer);
                eventLoop.runUntilIdle();
                intakeFence(replayer);
                eventLoop.runUntilIdle();
                intakeFence(replayer);
                eventLoop.runUntilIdle();

                Assertions.assertEquals(
                    0,
                    replayer.activeConnectionCount(),
                    () -> "remaining activity=" + replayer.activitySnapshot(connectionId)
                        + " fatal=" + fatalFailures
                );
                Assertions.assertTrue(fatalFailures.isEmpty());
                var recordedMetrics = telemetry.getFinishedMetrics();
                Assertions.assertEquals(
                    1,
                    InMemoryInstrumentationBundle.getMetricValueOrZero(
                        recordedMetrics,
                        TupleDurabilityMetrics.MetricNames.WRITES_ACCEPTED
                    )
                );
                Assertions.assertEquals(
                    1,
                    InMemoryInstrumentationBundle.getMetricValueOrZero(
                        recordedMetrics,
                        TupleDurabilityMetrics.MetricNames.WRITES_DURABLE
                    )
                );
                Assertions.assertEquals(
                    0,
                    InMemoryInstrumentationBundle.getMetricValueOrZero(
                        recordedMetrics,
                        TupleDurabilityMetrics.MetricNames.WRITES_PENDING
                    )
                );
            } finally {
                replayer.close();
            }
            Assertions.assertTrue(
                replayer.intakeOwner().termination().toCompletableFuture().isDone(),
                "a fully drained orderly shutdown must stop replay intake before returning"
            );
            Assertions.assertTrue(
                consumer.closed(),
                "a fully drained orderly shutdown must close the Kafka consumer before returning"
            );
            Assertions.assertEquals(List.of(0, 1, 2), closedTransformerIndices);
            Assertions.assertEquals(List.of(0, 1, 2), closedSinkIndices);
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = { false, true })
    void deployedTargetChannelCreatesAndReusesOneRealNettyConnection(boolean useTls)
        throws Exception {
        var requests = new AtomicInteger();
        try (
            var telemetry = new InMemoryInstrumentationBundle(false, true);
            var server = SimpleNettyHttpServer.makeServer(useTls, request -> {
                requests.incrementAndGet();
                if ("HEAD".equals(request.getVerb())) {
                    return new SimpleHttpResponse(
                        Map.of(HttpHeaderNames.CONTENT_LENGTH.toString(), "377"),
                        new byte[0],
                        "Not Found",
                        404
                    );
                }
                return new SimpleHttpResponse(
                    Map.of(HttpHeaderNames.CONTENT_LENGTH.toString(), "2"),
                    "OK".getBytes(StandardCharsets.UTF_8),
                    "OK",
                    200
                );
            })
        ) {
            var eventLoops = new NioEventLoopGroup(
                1,
                new DefaultThreadFactory("g5-real-target-channel")
            );
            try {
                var generation = new PartitionGenerationId(TOPIC_PARTITION, 11);
                var connectionId = new ConnectionProcessingId(
                    generation,
                    new CapturedConnectionId("writer", "real-target"),
                    3
                );
                var rootContext = new RootReplayerContext(telemetry.openTelemetrySdk);
                var contextManager = new ChannelContextManager(rootContext);
                var connectionContext = contextManager.apply(connectionId);
                var eventLoop = eventLoops.next();
                var targetChannel = NettyPacketToHttpConsumer.create(
                    connectionId,
                    eventLoop,
                    Clock.systemUTC(),
                    connectionContext,
                    server.localhostEndpoint(),
                    useTls
                        ? SslContextBuilder.forClient()
                            .trustManager(InsecureTrustManagerFactory.INSTANCE)
                            .build()
                        : null,
                    Duration.ofSeconds(5)
                );

                var first = runRealTargetAttempt(
                    targetChannel,
                    rootContext,
                    generation,
                    connectionId,
                    eventLoop,
                    1
                );
                var second = runRealTargetAttempt(
                    targetChannel,
                    rootContext,
                    generation,
                    connectionId,
                    eventLoop,
                    2
                );
                var head = runRealTargetAttempt(
                    targetChannel,
                    rootContext,
                    generation,
                    connectionId,
                    eventLoop,
                    3,
                    "HE",
                    "AD /geonames HTTP/1.1\r\n"
                        + "Host: localhost\r\n"
                        + "Connection: Keep-Alive\r\n"
                        + "\r\n"
                );

                Assertions.assertInstanceOf(
                    TargetAttemptOutcome.TargetResponseObtained.class,
                    first
                );
                Assertions.assertInstanceOf(
                    TargetAttemptOutcome.TargetResponseObtained.class,
                    second
                );
                Assertions.assertInstanceOf(
                    TargetAttemptOutcome.TargetResponseObtained.class,
                    head
                );
                var headResponse = (
                    (TargetAttemptOutcome.TargetResponseObtained<AggregatedRawResponse>) head
                ).response();
                Assertions.assertNull(headResponse.getError());
                Assertions.assertEquals(404, headResponse.getRawResponse().status().code());
                Assertions.assertEquals(
                    "377",
                    headResponse.getRawResponse().headers().get(HttpHeaderNames.CONTENT_LENGTH)
                );
                Assertions.assertEquals(3, requests.get());

                var close = eventLoop.submit(() -> targetChannel.close(connectionId))
                    .sync()
                    .getNow();
                close.toCompletableFuture().get(10, TimeUnit.SECONDS);
                contextManager.releaseContextFor(connectionContext);

                Assertions.assertEquals(
                    1,
                    InMemoryInstrumentationBundle.getMetricValueOrZero(
                        telemetry.getFinishedMetrics(),
                        IReplayContexts.MetricNames.CONNECTIONS_OPENED
                    ),
                    "both requests must reuse one target socket"
                );
                // The socket's close is recorded when its channel goes inactive, which can trail the close
                // future -- a TLS close_notify adds a round trip -- so wait for it rather than reading once.
                awaitMetricValue(telemetry, IReplayContexts.MetricNames.CONNECTIONS_CLOSED, 1);
                Assertions.assertEquals(
                    0,
                    InMemoryInstrumentationBundle.getMetricValueOrZero(
                        telemetry.getFinishedMetrics(),
                        IReplayContexts.MetricNames.ACTIVE_TARGET_CONNECTIONS
                    )
                );
            } finally {
                eventLoops.shutdownGracefully().sync();
            }
        }
    }

    @Test
    void failedTcpConnectDoesNotLeaveSocketContextActive() throws Exception {
        final int unusedPort;
        try (var socket = new ServerSocket(0)) {
            unusedPort = socket.getLocalPort();
        }

        try (var telemetry = new InMemoryInstrumentationBundle(false, true)) {
            var eventLoops = new NioEventLoopGroup(
                1,
                new DefaultThreadFactory("g5-failed-target-connect")
            );
            try {
                var generation = new PartitionGenerationId(TOPIC_PARTITION, 12);
                var connectionId = new ConnectionProcessingId(
                    generation,
                    new CapturedConnectionId("writer", "failed-target"),
                    4
                );
                var rootContext = new RootReplayerContext(telemetry.openTelemetrySdk);
                var contextManager = new ChannelContextManager(rootContext);
                var connectionContext = contextManager.apply(connectionId);
                var eventLoop = eventLoops.next();
                var targetChannel = NettyPacketToHttpConsumer.create(
                    connectionId,
                    eventLoop,
                    Clock.systemUTC(),
                    connectionContext,
                    URI.create("http://127.0.0.1:" + unusedPort),
                    null,
                    Duration.ofSeconds(5)
                );

                var outcome = runRealTargetAttemptExpectingWrites(
                    targetChannel,
                    rootContext,
                    generation,
                    connectionId,
                    eventLoop,
                    1,
                    0
                );
                Assertions.assertInstanceOf(
                    TargetAttemptOutcome.NoTargetResponseObtained.class,
                    outcome
                );

                var close = eventLoop.submit(() -> targetChannel.close(connectionId))
                    .sync()
                    .getNow();
                close.toCompletableFuture().get(10, TimeUnit.SECONDS);
                contextManager.releaseContextFor(connectionContext);

                Assertions.assertEquals(
                    0,
                    rootContext.activeContextTracker.getActiveScopesByAge()
                        .filter(context ->
                            IReplayContexts.ActivityNames.TCP_CONNECTION.equals(
                                context.getActivityName()
                            )
                        )
                        .count(),
                    "a failed pre-active TCP connect must not leave a socket context open"
                );
                Assertions.assertEquals(
                    0,
                    InMemoryInstrumentationBundle.getMetricValueOrZero(
                        telemetry.getFinishedMetrics(),
                        IReplayContexts.MetricNames.CONNECTIONS_OPENED
                    ),
                    "a refused connect is an attempt, not an opened TCP connection"
                );
                Assertions.assertEquals(
                    0,
                    InMemoryInstrumentationBundle.getMetricValueOrZero(
                        telemetry.getFinishedMetrics(),
                        IReplayContexts.MetricNames.ACTIVE_TARGET_CONNECTIONS
                    )
                );
            } finally {
                eventLoops.shutdownGracefully().sync();
            }
        }
    }

    @Test
    void realTopLevelReconnectsAfterTargetIdleCloseWithoutReplacingConnectionOwner()
        throws Exception {
        var targetRequests = new AtomicInteger();
        var firstDurable = new CountDownLatch(1);
        try (
            var server = SimpleNettyHttpServer.makeServer(
                false,
                Duration.ofMillis(100),
                request -> {
                    targetRequests.incrementAndGet();
                    return okResponse();
                }
            );
            var harness = new RealChannelTopLevelHarness(
                server,
                2,
                sourceTime -> Instant.now().plus(
                    Duration.between(Instant.EPOCH, sourceTime)
                ),
                2,
                durable -> {
                    if (durable.requestId().capturedRequestOrdinal() == 0) {
                        firstDurable.countDown();
                    }
                }
            )
        ) {
            var generation = harness.assignPartition();
            harness.feedCaptureRecords(List.of(twoRequestConnection(
                "reconnect",
                "/first",
                0,
                "/second",
                1
            )));

            await(firstDurable, "first tuple durability");
            Assertions.assertEquals(
                1,
                harness.replayer.activeConnectionCount(),
                "the captured connection owner must remain after its first durable tuple"
            );
            await(harness.allTuplesDurable, "both tuples to become durable");
            harness.replayer.runActivityMonitorOnce();

            var connectionId = new ConnectionProcessingId(
                generation,
                new CapturedConnectionId("writer", "reconnect"),
                0
            );
            Assertions.assertAll(
                () -> Assertions.assertEquals(1, harness.selectionCounts.get(connectionId)),
                () -> Assertions.assertEquals(1, harness.targetFactoryCounts.get(connectionId)),
                () -> Assertions.assertEquals(2, harness.durableRequestIds.size()),
                () -> Assertions.assertEquals(2, targetRequests.get()),
                // At least, not exactly: the server's read timeout also closes a fresh socket that a slow
                // runner hasn't written to yet, and the replayer then correctly retries on another one.
                () -> Assertions.assertTrue(
                    harness.metric(IReplayContexts.MetricNames.CONNECTIONS_OPENED) >= 2,
                    "the target idle timeout must force the later request onto a second socket"
                ),
                () -> Assertions.assertTrue(
                    harness.metric(ReplayIntakeMetrics.MetricNames.RECORDS_APPLIED) > 0
                ),
                () -> Assertions.assertTrue(
                    harness.metric(KafkaCommitStateMetrics.MetricNames.RECORDS_READ) > 0
                ),
                () -> Assertions.assertTrue(
                    harness.metric(TargetAttemptPermitMetrics.MetricNames.PERMITS_ACQUIRED) > 0
                ),
                () -> Assertions.assertTrue(
                    harness.hasMetric(ResourceOwnershipMetrics.MetricNames.OWNED_HANDLES)
                ),
                () -> Assertions.assertTrue(
                    harness.hasMetric(ReplayActivityMetrics.MetricNames.ACTIVE_CONTEXTS)
                ),
                () -> Assertions.assertEquals(
                    2,
                    harness.metric(TupleDurabilityMetrics.MetricNames.WRITES_ACCEPTED)
                ),
                () -> Assertions.assertEquals(
                    2,
                    harness.metric(TupleDurabilityMetrics.MetricNames.WRITES_DURABLE)
                ),
                () -> Assertions.assertEquals(
                    0,
                    harness.metric(TupleDurabilityMetrics.MetricNames.WRITES_PENDING)
                ),
                () -> Assertions.assertTrue(harness.fatalFailures.isEmpty()),
                () -> Assertions.assertTrue(harness.asynchronousFailures.isEmpty())
            );
        }
    }

    @Test
    void realTopLevelHashSelectionSpreadsStickyConnectionsAndIsolatesBlockedResponse()
        throws Exception {
        final int eventLoopCount = 4;
        final int connectionsPerLoop = 3;
        final int connectionCount = eventLoopCount * connectionsPerLoop;
        var blockedRequestEntered = new CountDownLatch(1);
        var releaseBlockedResponse = new CountDownLatch(1);
        var blockedPath = new AtomicReference<String>();
        var blockedConnection = new AtomicReference<ConnectionProcessingId>();
        var blockedDurable = new AtomicInteger();
        var unrelatedDurable = new CountDownLatch((connectionCount - 1) * 2);
        try (
            var server = SimpleNettyHttpServer.makeServer(false, request -> {
                if (request.getPath().getPath().equals(blockedPath.get())) {
                    blockedRequestEntered.countDown();
                    try {
                        if (!releaseBlockedResponse.await(15, TimeUnit.SECONDS)) {
                            throw new AssertionError(
                                "blocked target response was not released"
                            );
                        }
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        throw new AssertionError(
                            "blocked target response wait was interrupted",
                            e
                        );
                    }
                }
                return okResponse();
            });
            var harness = new RealChannelTopLevelHarness(
                server,
                eventLoopCount,
                ignored -> Instant.now(),
                connectionCount * 2,
                durable -> {
                    if (durable.connectionId().equals(blockedConnection.get())) {
                        blockedDurable.incrementAndGet();
                    } else {
                        unrelatedDurable.countDown();
                    }
                }
            )
        ) {
            try {
                var generation = harness.assignPartition();
                var connections = connectionsForLoops(
                    generation,
                    eventLoopCount,
                    connectionsPerLoop
                );
                var blocked = connections.getFirst();
                blockedConnection.set(blocked.connectionId());
                blockedPath.set("/" + blocked.name() + "/first");

                var records = connections.stream()
                    .map(connection -> twoRequestConnection(
                        connection.name(),
                        "/" + connection.name() + "/first",
                        0,
                        "/" + connection.name() + "/second",
                        0
                    ))
                    .toList();
                harness.feedCaptureRecords(records);

                await(blockedRequestEntered, "blocked target request to reach the server");
                await(
                    unrelatedDurable,
                    "every unrelated connection to become durable before release"
                );
                Assertions.assertEquals(
                    0,
                    blockedDurable.get(),
                    "the blocked connection must still be waiting for its first response"
                );

                releaseBlockedResponse.countDown();
                await(harness.allTuplesDurable, "all target responses and tuples");

                Assertions.assertEquals(
                    eventLoopCount,
                    Set.copyOf(harness.ownerLoops.values()).size(),
                    "the deployed hash policy must use every selected real event loop"
                );
                for (var connection : connections) {
                    Assertions.assertSame(
                        harness.eventLoops.get(connection.loopIndex()),
                        harness.ownerLoops.get(connection.connectionId()),
                        "target owner loop for " + connection.name()
                    );
                    Assertions.assertEquals(
                        1,
                        harness.selectionCounts.get(connection.connectionId()),
                        "eventLoopFor must select once when the owner is created"
                    );
                    Assertions.assertEquals(
                        1,
                        harness.targetFactoryCounts.get(connection.connectionId()),
                        "both requests must use one target-channel factory/owner"
                    );
                    Assertions.assertEquals(
                        Set.of(connection.loopIndex()),
                        harness.tupleWorkerIndices.get(connection.connectionId()),
                        "both durable tuples must remain on the selected owner loop"
                    );
                    Assertions.assertEquals(
                        2,
                        harness.durableCounts.get(connection.connectionId()),
                        "both requests must become durable for " + connection.name()
                    );
                }
                Assertions.assertEquals(2, blockedDurable.get());
                Assertions.assertTrue(harness.fatalFailures.isEmpty());
                Assertions.assertTrue(
                    harness.asynchronousFailures.isEmpty(),
                    () -> "asynchronous failures=" + harness.asynchronousFailures
                );
            } finally {
                releaseBlockedResponse.countDown();
            }
        }
    }

    private static TargetAttemptOutcome<AggregatedRawResponse> runRealTargetAttempt(
        NettyPacketToHttpConsumer targetChannel,
        RootReplayerContext rootContext,
        PartitionGenerationId generation,
        ConnectionProcessingId connectionId,
        EventLoop eventLoop,
        long ordinal,
        String... requestFragments
    ) throws Exception {
        return runRealTargetAttemptExpectingWrites(
            targetChannel,
            rootContext,
            generation,
            connectionId,
            eventLoop,
            ordinal,
            1,
            requestFragments
        );
    }

    private static TargetAttemptOutcome<AggregatedRawResponse>
        runRealTargetAttemptExpectingWrites(
            NettyPacketToHttpConsumer targetChannel,
            RootReplayerContext rootContext,
            PartitionGenerationId generation,
            ConnectionProcessingId connectionId,
            EventLoop eventLoop,
            long ordinal,
            int expectedWrites,
            String... requestFragments
        ) throws Exception {
        var recordContext = rootContext.createKafkaRecordContext(
            new KafkaRecordId(generation, ordinal),
            0
        );
        var trafficContext = recordContext.createTrafficStreamContext(ordinal);
        var requestContext = trafficContext.createRequestContext(
            new ReplayRequestId(connectionId, ordinal),
            Instant.now()
        );
        requestContext.onRequestReconstituted();
        var targetContext = requestContext.createTargetRequestContext();
        if (requestFragments.length == 0) {
            requestFragments = new String[] {
                "GET / HTTP/1.1\r\n"
                    + "Host: localhost\r\n"
                    + "Content-Length: 0\r\n"
                    + "\r\n"
            };
        }
        var rawPackets = new io.netty.buffer.ByteBuf[requestFragments.length];
        for (var i = 0; i < requestFragments.length; ++i) {
            rawPackets[i] = Unpooled.copiedBuffer(
                requestFragments[i],
                StandardCharsets.UTF_8
            );
        }
        var packets = new ByteBufList(rawPackets);
        for (var rawPacket : rawPackets) {
            rawPacket.release();
        }
        var prepared = ByteBufListProducer.of(packets);
        prepared.trackOwnership(rootContext.getResourceOwnershipMetrics());
        var firstWrites = new AtomicInteger();
        var finalWrites = new AtomicInteger();
        try {
            var attempt = eventLoop.submit(() ->
                targetChannel.startAttempt(
                    new TargetChannelPort.AttemptInput<>(
                        Math.toIntExact(ordinal),
                        new NettyPacketToHttpConsumer.PreparedRequest(
                            prepared,
                            Duration.ZERO
                        ),
                        targetContext,
                        new TargetChannelPort.WriteMilestoneListener() {
                            @Override
                            public void firstTargetWriteSubmitted(int attemptNumber) {
                                firstWrites.incrementAndGet();
                            }

                            @Override
                            public void finalTargetWriteSubmitted(int attemptNumber) {
                                finalWrites.incrementAndGet();
                            }
                        }
                    )
                )
            ).sync().getNow();
            var outcome = attempt.outcome()
                .toCompletableFuture()
                .get(10, TimeUnit.SECONDS);
            Assertions.assertEquals(expectedWrites, firstWrites.get());
            Assertions.assertEquals(expectedWrites, finalWrites.get());
            return outcome;
        } finally {
            prepared.close();
            targetContext.close();
            requestContext.close();
            trafficContext.close();
            recordContext.complete(IReplayContexts.RecordDisposition.COMMIT_INELIGIBLE);
        }
    }

    @Test
    void deployedTransformerDropSignalStaysOutsideTheCoreWriter() throws Exception {
        var transformations = new AtomicInteger();
        var contexts = new TupleContextFixture();
        var transformer = TrafficReplayerTopLevel.deployedTupleTransformer(() -> tuple -> {
            transformations.incrementAndGet();
            throw new RequestFilteredException("drop tuple");
        });
        try {
            Assertions.assertInstanceOf(
                TupleWriter.TupleDropped.class,
                transformer.transform(contexts.tuple, new HashMap<>())
            );
            Assertions.assertEquals(1, transformations.get());
        } finally {
            transformer.close();
            contexts.close();
        }
    }

    @Test
    void deployedRequestPreparerDrivesInheritedTransformationMetrics() {
        var generation = new PartitionGenerationId(TOPIC_PARTITION, 10);
        var connection = new ConnectionProcessingId(
            generation,
            new CapturedConnectionId("writer", "connection"),
            1
        );
        var requestId = new ReplayRequestId(connection, 3);
        var sourceRequest = request(
            "POST /index HTTP/1.1\r\n"
                + "Host: source.example\r\n"
                + "Content-Type: text/plain\r\n"
                + "Content-Length: 15\r\n"
                + "\r\n"
                + "This is a test\r\n"
        );
        var transformerConfig = "[{\"JsonJoltTransformerProvider\":{\"script\":"
            + "{\"operation\":\"modify-overwrite-beta\",\"spec\":{\"payload\":"
            + "{\"inlinedTextBody\":\"ReplacedPlainText\"}}}}}]";
        try (var telemetry = new InMemoryInstrumentationBundle(true, true)) {
            var root = new RootReplayerContext(telemetry.openTelemetrySdk);
            var record = root.createKafkaRecordContext(
                new KafkaRecordId(generation, 2),
                0
            );
            var traffic = record.createTrafficStreamContext(2);
            var requestContext = traffic.createRequestContext(requestId, Instant.EPOCH);
            requestContext.onRequestReconstituted();
            var transformationContext = requestContext.createTransformationContext();
            NettyPacketToHttpConsumer.PreparedRequest prepared = null;
            try {
                var preparer = TrafficReplayerTopLevel.deployedRequestPreparer(
                    () -> new TransformationLoader()
                        .getTransformerFactoryLoader(transformerConfig),
                    null,
                    Duration.ZERO,
                    root.getResourceOwnershipMetrics()
                );
                var result = preparer.begin(
                    requestId,
                    sourceRequest,
                    transformationContext
                ).completion().toCompletableFuture().join();
                var ready = Assertions.assertInstanceOf(
                    RequestPreparationReady.class,
                    result
                );
                prepared = Assertions.assertInstanceOf(
                    NettyPacketToHttpConsumer.PreparedRequest.class,
                    ready.value()
                );
                Assertions.assertTrue(ready.transformationStatus().isCompleted());
            } finally {
                transformationContext.close();
                if (prepared != null) {
                    prepared.close();
                }
                requestContext.close();
                traffic.close();
                record.complete(IReplayContexts.RecordDisposition.COMMIT_INELIGIBLE);
            }

            var metrics = telemetry.getFinishedMetrics();
            Assertions.assertEquals(
                1,
                InMemoryInstrumentationBundle.getMetricValueOrZero(
                    metrics,
                    IReplayContexts.MetricNames.TRANSFORM_HEADER_PARSE
                )
            );
            Assertions.assertEquals(
                1,
                InMemoryInstrumentationBundle.getMetricValueOrZero(
                    metrics,
                    IReplayContexts.MetricNames.TRANSFORM_TEXT_SUCCEEDED
                )
            );
            Assertions.assertEquals(
                1,
                InMemoryInstrumentationBundle.getMetricValueOrZero(
                    metrics,
                    IReplayContexts.MetricNames.TRANSFORM_SUCCESS
                )
            );
            Assertions.assertTrue(
                InMemoryInstrumentationBundle.getMetricValueOrZero(
                    metrics,
                    IReplayContexts.MetricNames.TRANSFORM_BYTES_IN
                ) > 0
            );
            Assertions.assertTrue(
                InMemoryInstrumentationBundle.getMetricValueOrZero(
                    metrics,
                    IReplayContexts.MetricNames.TRANSFORM_BYTES_OUT
                ) > 0
            );
        }
    }

    @Test
    void deployedRequestPreparerPreservesCapturedPacketPacingAtConfiguredSpeed() {
        var sourceRequest = new HttpMessageAndTimestamp.Request(Instant.EPOCH);
        sourceRequest.setLastPacketTimestamp(Instant.EPOCH.plusSeconds(4));
        var first = Unpooled.wrappedBuffer(new byte[] { 1 });
        var second = Unpooled.wrappedBuffer(new byte[] { 2 });
        var third = Unpooled.wrappedBuffer(new byte[] { 3 });
        var packets = new ByteBufList(first, second, third);
        first.release();
        second.release();
        third.release();
        var prepared = ByteBufListProducer.of(packets);
        try {
            Assertions.assertEquals(
                Duration.ofSeconds(1),
                TrafficReplayerTopLevel.deployedPacketInterval(
                    sourceRequest,
                    prepared,
                    2.0
                ),
                "four captured seconds at 2x over three packets produces two one-second gaps"
            );
        } finally {
            prepared.close();
        }
    }

    @Test
    void deployedRequestPreparerCompletesExceptionallyAndReleasesOutputWhenFinalPreparationFails() {
        var generation = new PartitionGenerationId(TOPIC_PARTITION, 12);
        var requestId = new ReplayRequestId(
            new ConnectionProcessingId(
                generation,
                new CapturedConnectionId("writer", "connection"),
                1
            ),
            5
        );
        var sourceRequest = request(
            "GET /index HTTP/1.1\r\n"
                + "Host: source.example\r\n"
                + "Content-Length: 0\r\n\r\n"
        );
        var transformedOutput = new AtomicReference<
            org.opensearch.migrations.replay.datatypes.OwnedPreparedRequest
        >();
        var expectedFailure = new IllegalStateException("injected packet interval failure");
        var preparer = TrafficReplayerTopLevel.deployedRequestPreparer(
            () -> input -> input,
            null,
            (ignoredSourceRequest, output) -> {
                transformedOutput.set(output);
                throw expectedFailure;
            },
            new ResourceOwnershipMetrics(OpenTelemetry.noop().getMeter("test"))
        );
        var root = new RootReplayerContext(OpenTelemetry.noop());
        var record = root.createKafkaRecordContext(new KafkaRecordId(generation, 4), 0);
        var traffic = record.createTrafficStreamContext(4);
        var requestContext = traffic.createRequestContext(requestId, Instant.EPOCH);
        requestContext.onRequestReconstituted();
        var transformationContext = requestContext.createTransformationContext();
        try {
            var failure = Assertions.assertThrows(
                java.util.concurrent.CompletionException.class,
                () -> preparer.begin(
                    requestId,
                    sourceRequest,
                    transformationContext
                ).completion().toCompletableFuture().join()
            );

            Assertions.assertSame(expectedFailure, failure.getCause());
            var output = Assertions.assertInstanceOf(
                ByteBufListProducer.class,
                transformedOutput.get()
            );
            Assertions.assertEquals(0, output.refCnt());
        } finally {
            transformationContext.close();
            requestContext.close();
            traffic.close();
            record.complete(IReplayContexts.RecordDisposition.COMMIT_INELIGIBLE);
        }
    }

    @Test
    void deployedRequestPreparerRepresentsSuccessfulPassThroughAsReady() throws Exception {
        var generation = new PartitionGenerationId(TOPIC_PARTITION, 13);
        var requestId = new ReplayRequestId(
            new ConnectionProcessingId(
                generation,
                new CapturedConnectionId("writer", "connection"),
                1
            ),
            6
        );
        var sourceRequest = request(
            "GET /index HTTP/1.1\r\n"
                + "Host: source.example\r\n"
                + "Content-Length: 0\r\n\r\n"
        );
        var preparer = TrafficReplayerTopLevel.deployedRequestPreparer(
            () -> input -> input,
            null,
            Duration.ZERO,
            new ResourceOwnershipMetrics(OpenTelemetry.noop().getMeter("test"))
        );
        var root = new RootReplayerContext(OpenTelemetry.noop());
        var record = root.createKafkaRecordContext(new KafkaRecordId(generation, 5), 0);
        var traffic = record.createTrafficStreamContext(5);
        var requestContext = traffic.createRequestContext(requestId, Instant.EPOCH);
        requestContext.onRequestReconstituted();
        var transformationContext = requestContext.createTransformationContext();
        NettyPacketToHttpConsumer.PreparedRequest prepared = null;
        try {
            var result = preparer.begin(
                requestId,
                sourceRequest,
                transformationContext
            ).completion().toCompletableFuture().get(5, TimeUnit.SECONDS);
            var ready = Assertions.assertInstanceOf(
                RequestPreparationReady.class,
                result
            );
            prepared = Assertions.assertInstanceOf(
                NettyPacketToHttpConsumer.PreparedRequest.class,
                ready.value()
            );
            Assertions.assertTrue(ready.transformationStatus().isCompleted());
        } finally {
            if (prepared != null) {
                prepared.close();
            }
            transformationContext.close();
            requestContext.close();
            traffic.close();
            record.complete(IReplayContexts.RecordDisposition.COMMIT_INELIGIBLE);
        }
    }

    /** Outcome of one preparation, with the prepared request's bytes read out before it is released. */
    private record PreparedOutcome(
        HttpRequestTransformationStatus transformationStatus,
        String preparedText
    ) { }

    private static PreparedOutcome prepareOnce(
        RequestReplayOwner.RequestPreparer<
            HttpMessageAndTimestamp.Request,
            NettyPacketToHttpConsumer.PreparedRequest,
            HttpMessageAndTimestamp.Response
        > preparer,
        RootReplayerContext root,
        long generationNumber,
        HttpMessageAndTimestamp.Request sourceRequest
    ) throws Exception {
        var generation = new PartitionGenerationId(TOPIC_PARTITION, generationNumber);
        var requestId = new ReplayRequestId(
            new ConnectionProcessingId(
                generation,
                new CapturedConnectionId("writer", "connection"),
                1
            ),
            7
        );
        var record = root.createKafkaRecordContext(new KafkaRecordId(generation, 6), 0);
        var traffic = record.createTrafficStreamContext(6);
        var requestContext = traffic.createRequestContext(requestId, Instant.EPOCH);
        requestContext.onRequestReconstituted();
        var transformationContext = requestContext.createTransformationContext();
        NettyPacketToHttpConsumer.PreparedRequest prepared = null;
        try {
            var result = preparer.begin(
                requestId,
                sourceRequest,
                transformationContext
            ).completion().toCompletableFuture().get(5, TimeUnit.SECONDS);
            var ready = Assertions.assertInstanceOf(
                RequestPreparationReady.class,
                result,
                "a failed transform must not fail request preparation"
            );
            prepared = (NettyPacketToHttpConsumer.PreparedRequest) ready.value();
            String text = null;
            if (prepared != null) {
                var bytes = new java.io.ByteArrayOutputStream();
                ((ByteBufListProducer) prepared.request()).get().asByteArrayStream().forEach(bytes::writeBytes);
                text = bytes.toString(StandardCharsets.UTF_8);
            }
            return new PreparedOutcome(ready.transformationStatus(), text);
        } finally {
            if (prepared != null) {
                prepared.close();
            }
            transformationContext.close();
            requestContext.close();
            traffic.close();
            record.complete(IReplayContexts.RecordDisposition.COMMIT_INELIGIBLE);
        }
    }

    private static RequestReplayOwner.RequestPreparer<
        HttpMessageAndTimestamp.Request,
        NettyPacketToHttpConsumer.PreparedRequest,
        HttpMessageAndTimestamp.Response
    > preparerWithTransformer(
        org.opensearch.migrations.transform.IJsonTransformer transformer,
        IAuthTransformerFactory authTransformerFactory
    ) {
        return TrafficReplayerTopLevel.deployedRequestPreparer(
            () -> transformer,
            authTransformerFactory,
            Duration.ZERO,
            new ResourceOwnershipMetrics(OpenTelemetry.noop().getMeter("test"))
        );
    }

    private static final org.opensearch.migrations.transform.IJsonTransformer THROWING_TRANSFORMER = input -> {
        throw new IllegalStateException("injected transform failure");
    };

    // Regression tests for https://github.com/opensearch-project/opensearch-migrations/issues/3620

    @Test
    void deployedRequestPreparerReportsTransformFailureAndSendsTheOriginalRequest() throws Exception {
        var sourceText = "GET /index HTTP/1.1\r\n"
            + "Host: source.example\r\n"
            + "Content-Length: 0\r\n\r\n";
        var transformerCalls = new AtomicInteger();
        var outcome = prepareOnce(
            preparerWithTransformer(input -> {
                transformerCalls.incrementAndGet();
                throw new IllegalStateException("injected transform failure");
            }, null),
            new RootReplayerContext(OpenTelemetry.noop()),
            14,
            request(sourceText)
        );

        Assertions.assertTrue(transformerCalls.get() > 0, "the transformer should have been invoked");
        Assertions.assertTrue(
            outcome.transformationStatus().isError(),
            "a throwing transform should be reported as a transform failure"
        );
        Assertions.assertEquals(
            sourceText,
            outcome.preparedText(),
            "with no auth handling configured, the original request is sent unchanged, as in 3.3.x"
        );
    }

    @Test
    void deployedRequestPreparerDoesNotSendPartialTransformedOutputWhenSerializationFails() throws Exception {
        var sourceText = "POST /index/_doc HTTP/1.1\r\n"
            + "Host: source.example\r\n"
            + "Content-Type: application/json\r\n"
            + "Transfer-Encoding: chunked\r\n"
            + "\r\n"
            + "e\r\n{\"field\":\"v1\"}\r\n"
            + "0\r\n\r\n";
        // The body serializer flushes the large field as chunks before it reaches the value that
        // cannot be serialized, so part of the transformed request is already in the receiver.
        @SuppressWarnings("unchecked")
        org.opensearch.migrations.transform.IJsonTransformer unserializableBody = input -> {
            var message = (Map<String, Object>) input;
            var payload = (Map<String, Object>) message.get("payload");
            payload.get(org.opensearch.migrations.transform.JsonKeysForHttpMessage.INLINED_JSON_BODY_DOCUMENT_KEY);
            var body = new LinkedHashMap<String, Object>();
            body.put("large", "x".repeat(16 * 1024));
            body.put("unserializable", new Object());
            payload.put(
                org.opensearch.migrations.transform.JsonKeysForHttpMessage.INLINED_JSON_BODY_DOCUMENT_KEY,
                body
            );
            return message;
        };
        try (var telemetry = new InMemoryInstrumentationBundle(true, true)) {
            var outcome = prepareOnce(
                preparerWithTransformer(unserializableBody, null),
                new RootReplayerContext(telemetry.openTelemetrySdk),
                15,
                request(sourceText)
            );

            Assertions.assertTrue(outcome.transformationStatus().isError());
            Assertions.assertEquals(
                sourceText,
                outcome.preparedText(),
                "the original request must be sent alone, without the partially transformed output before it"
            );
            var metrics = telemetry.getFinishedMetrics();
            Assertions.assertEquals(1, InMemoryInstrumentationBundle.getMetricValueOrZero(
                metrics, IReplayContexts.MetricNames.TRANSFORM_ERROR));
            Assertions.assertEquals(0, InMemoryInstrumentationBundle.getMetricValueOrZero(
                metrics, IReplayContexts.MetricNames.TRANSFORM_SUCCESS),
                "rebuilding the original request must not also count as a successful transform");
            Assertions.assertEquals(0, InMemoryInstrumentationBundle.getMetricValueOrZero(
                metrics, IReplayContexts.MetricNames.TRANSFORM_SKIPPED));
        }
    }

    @Test
    void deployedRequestPreparerReplacesSourceCredentialsWhenTheTransformFails() throws Exception {
        var outcome = prepareOnce(
            preparerWithTransformer(
                THROWING_TRANSFORMER,
                new org.opensearch.migrations.transform.StaticAuthTransformerFactory("Basic dGFyZ2V0")
            ),
            new RootReplayerContext(OpenTelemetry.noop()),
            16,
            request("GET /index HTTP/1.1\r\n"
                + "Host: source.example\r\n"
                + "Authorization: Basic c291cmNl\r\n"
                + "Content-Length: 0\r\n\r\n")
        );

        Assertions.assertTrue(outcome.transformationStatus().isError());
        var sent = outcome.preparedText().toLowerCase(java.util.Locale.ROOT);
        Assertions.assertFalse(sent.contains("c291cmnl"),
            "the source's credentials must not reach the target: " + outcome.preparedText());
        Assertions.assertTrue(sent.contains("authorization: basic dgfyz2v0"),
            "the configured target credentials should be applied: " + outcome.preparedText());
        Assertions.assertTrue(sent.startsWith("get /index http/1.1\r\n"));
    }

    @Test
    void deployedRequestPreparerRemovesSourceCredentialsWhenTheTransformFails() throws Exception {
        var outcome = prepareOnce(
            preparerWithTransformer(
                THROWING_TRANSFORMER,
                org.opensearch.migrations.transform.RemovingAuthTransformerFactory.instance
            ),
            new RootReplayerContext(OpenTelemetry.noop()),
            17,
            request("GET /index HTTP/1.1\r\n"
                + "Host: source.example\r\n"
                + "Authorization: Basic c291cmNl\r\n"
                + "Content-Length: 0\r\n\r\n")
        );

        Assertions.assertTrue(outcome.transformationStatus().isError());
        Assertions.assertFalse(outcome.preparedText().toLowerCase(java.util.Locale.ROOT).contains("authorization"),
            "the source's credentials must be removed: " + outcome.preparedText());
    }

    @Test
    void deployedRequestPreparerDoesNotSendTheRequestWhenAuthHandlingAlsoFails() throws Exception {
        IAuthTransformerFactory failingAuth = message -> {
            throw new IllegalStateException("injected auth failure");
        };
        var outcome = prepareOnce(
            preparerWithTransformer(THROWING_TRANSFORMER, failingAuth),
            new RootReplayerContext(OpenTelemetry.noop()),
            18,
            request("GET /index HTTP/1.1\r\n"
                + "Host: source.example\r\n"
                + "Authorization: Basic c291cmNl\r\n"
                + "Content-Length: 0\r\n\r\n")
        );

        Assertions.assertTrue(outcome.transformationStatus().isSkipped(),
            "a request that cannot be sent with its auth handling must not be sent with the source's credentials");
        Assertions.assertNull(outcome.preparedText());
    }

    @ParameterizedTest(name = "source response tail: {0}")
    @ValueSource(strings = {
        "unexpected trailing response bytes",
        "HTTP/1.1 599 Bogus Second Response\r\nContent-Length: 0\r\n\r\n"
    })
    void deployedTupleFactoryUsesTheFirstResponseWhenRawEvidenceHasTrailingBytes(
        String sourceResponseTail
    ) {
        var generation = new PartitionGenerationId(TOPIC_PARTITION, 11);
        var connection = new ConnectionProcessingId(
            generation,
            new CapturedConnectionId("writer", "connection"),
            1
        );
        var requestId = new ReplayRequestId(connection, 4);
        var sourceRequest = request(
            "POST /index HTTP/1.1\r\n"
                + "Host: source.example\r\n"
                + "Content-Length: 0\r\n\r\n"
        );
        var sourceResponse = response(
            "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n" + sourceResponseTail
        );
        var targetRequestBytes = (
            "POST /index HTTP/1.1\r\n"
                + "Host: target.example\r\n"
                + "Content-Length: 0\r\n\r\n"
        ).getBytes(StandardCharsets.UTF_8);
        var targetResponseBytes = (
            "HTTP/1.1 503 Service Unavailable\r\n"
                + "Content-Length: 0\r\n\r\n"
        ).getBytes(StandardCharsets.UTF_8);
        var targetRequestBuffer = Unpooled.wrappedBuffer(targetRequestBytes);
        var targetRequestPackets = new ByteBufList(targetRequestBuffer);
        targetRequestBuffer.release();
        var targetRequestProducer = ByteBufListProducer.of(targetRequestPackets);
        targetRequestProducer.trackOwnership(
            new ResourceOwnershipMetrics(OpenTelemetry.noop().getMeter("test"))
        );
        var prepared = new NettyPacketToHttpConsumer.PreparedRequest(
            targetRequestProducer,
            Duration.ZERO
        );
        var targetResponse = new AggregatedRawResponse(
            null,
            targetResponseBytes.length,
            Duration.ofMillis(2),
            List.of(new AbstractMap.SimpleEntry<>(
                Instant.EPOCH.plusMillis(2),
                targetResponseBytes
            )),
            null
        );
        var terminal = new TargetAttemptOutcome.TargetResponseObtained<>(
            targetResponse
        );
        try (var telemetry = new InMemoryInstrumentationBundle(true, true)) {
            var root = new RootReplayerContext(telemetry.openTelemetrySdk);
            var record = root.createKafkaRecordContext(
                new KafkaRecordId(generation, 3),
                0
            );
            var traffic = record.createTrafficStreamContext(3);
            var requestContext = traffic.createRequestContext(requestId, Instant.EPOCH);
            requestContext.onRequestReconstituted();
            var tupleContext = requestContext.createTupleContext();
            try {
                var result = new RequestReplayOwner.RequestResult<>(
                    requestId,
                    sourceRequest,
                    prepared,
                    HttpRequestTransformationStatus.completed(),
                    List.of(terminal),
                    terminal,
                    new RequestReplayOwner.CompleteFinalSourceResponse<>(
                        sourceResponse,
                        SourceResponseCompletionEvidence.NEXT_REQUEST
                    )
                );
                var tuple = TrafficReplayerTopLevel.deployedTupleFactory().create(
                    tupleContext,
                    result
                );
                Assertions.assertEquals(
                    200,
                    ((Map<?, ?>) tuple.get("sourceResponse"))
                        .get(ParsedHttpMessagesAsDicts.STATUS_CODE_KEY)
                );
                var targetResponses = (List<?>) tuple.get("targetResponses");
                Assertions.assertEquals(
                    503,
                    ((Map<?, ?>) targetResponses.getLast())
                        .get(ParsedHttpMessagesAsDicts.STATUS_CODE_KEY)
                );
            } finally {
                tupleContext.close();
                prepared.close();
                requestContext.close();
                traffic.close();
                record.complete(IReplayContexts.RecordDisposition.COMMIT_INELIGIBLE);
            }

            assertLongPoint(
                telemetry.getFinishedMetrics(),
                IReplayContexts.MetricNames.TUPLE_COMPARISON,
                Attributes.builder()
                    .put(
                        IReplayContexts.ITupleHandlingContext.SOURCE_STATUS_CODE_KEY,
                        "200"
                    )
                    .put(
                        IReplayContexts.ITupleHandlingContext.TARGET_STATUS_CODE_KEY,
                        "500"
                    )
                    .put(IReplayContexts.ITupleHandlingContext.METHOD_KEY, "POST")
                    .put(
                        IReplayContexts.ITupleHandlingContext.STATUS_CODE_MATCH_KEY,
                        false
                    )
                    .build(),
                1
            );
        }
    }

    private static HttpMessageAndTimestamp.Request request(String text) {
        var request = new HttpMessageAndTimestamp.Request(Instant.EPOCH);
        request.add(text.getBytes(StandardCharsets.UTF_8));
        request.setLastPacketTimestamp(Instant.EPOCH);
        return request;
    }

    private static HttpMessageAndTimestamp.Response response(String text) {
        var response = new HttpMessageAndTimestamp.Response(
            Instant.EPOCH.plusMillis(1)
        );
        response.add(text.getBytes(StandardCharsets.UTF_8));
        response.setLastPacketTimestamp(Instant.EPOCH.plusMillis(1));
        return response;
    }

    private static void assertLongPoint(
        Iterable<MetricData> metrics,
        String name,
        Attributes attributes,
        long expectedValue
    ) {
        for (var metric : metrics) {
            if (metric.getName().equals(name)) {
                var point = metric.getLongSumData()
                    .getPoints()
                    .stream()
                    .filter(candidate -> candidate.getAttributes().equals(attributes))
                    .findFirst()
                    .orElseThrow();
                Assertions.assertEquals(expectedValue, point.getValue());
                return;
            }
        }
        throw new AssertionError("Missing metric " + name);
    }

    private static RequestReplayOwner.RequestPreparer<
        HttpMessageAndTimestamp.Request,
        NettyPacketToHttpConsumer.PreparedRequest,
        HttpMessageAndTimestamp.Response
    >
    filteredPreparer() {
        return (requestId, sourceRequest, replayContext) ->
            new RequestReplayOwner.PreparationOperation<>() {
                private final CompletableFuture<RequestPreparationResult<
                    NettyPacketToHttpConsumer.PreparedRequest
                >> completion =
                    CompletableFuture.completedFuture(new RequestPreparationReady<>(
                        null,
                        HttpRequestTransformationStatus.skipped()
                    ));

                @Override
                public CompletionStage<RequestPreparationResult<
                    NettyPacketToHttpConsumer.PreparedRequest
                >> completion() {
                    return completion;
                }

                @Override
                public void cancel(CancellationException cause) {}
            };
    }

    private static RequestReplayOwner.RetryPolicy<
        NettyPacketToHttpConsumer.PreparedRequest,
        AggregatedRawResponse,
        HttpMessageAndTimestamp.Response
    >
    terminalRetryPolicy() {
        return new RequestReplayOwner.RetryPolicy<>() {
            @Override
            public boolean requiresSourceResponse(
                NettyPacketToHttpConsumer.PreparedRequest preparedRequest,
                AggregatedRawResponse targetResponse
            ) {
                return false;
            }

            @Override
            public RetryDecision decide(
                NettyPacketToHttpConsumer.PreparedRequest preparedRequest,
                AggregatedRawResponse targetResponse,
                RequestReplayOwner.RetrySourceResponse<HttpMessageAndTimestamp.Response> sourceResponse
            ) {
                return new RetryDecision.TargetServerAttemptsFinished();
            }

            @Override
            public Duration retryDelay(int completedAttemptCount) {
                return Duration.ZERO;
            }
        };
    }

    private static RequestReplayOwner.ResourceReleaser<
        HttpMessageAndTimestamp.Request,
        NettyPacketToHttpConsumer.PreparedRequest,
        AggregatedRawResponse,
        HttpMessageAndTimestamp.Response
    > noOpReleaser() {
        return new RequestReplayOwner.ResourceReleaser<>() {
            @Override
            public void releaseSourceRequest(HttpMessageAndTimestamp.Request sourceRequest) {}

            @Override
            public void releasePreparedRequest(
                NettyPacketToHttpConsumer.PreparedRequest preparedRequest
            ) {
                preparedRequest.close();
            }

            @Override
            public void releaseTargetResponse(AggregatedRawResponse targetResponse) {}

            @Override
            public void releaseSourceResponse(HttpMessageAndTimestamp.Response sourceResponse) {}
        };
    }

    private static void intakeFence(
        TrafficReplayerTopLevel<?, ?, ?> replayer
    ) {
        replayer.intakeInputs().awaitPriorInputsHandled().toCompletableFuture().join();
    }

    private static void await(CountDownLatch latch, String description)
        throws InterruptedException {
        Assertions.assertTrue(
            latch.await(15, TimeUnit.SECONDS),
            description + " did not complete before timeout"
        );
    }

    private static void awaitMetricValue(
        InMemoryInstrumentationBundle telemetry,
        String metricName,
        long expected
    ) throws InterruptedException {
        var deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        long value = InMemoryInstrumentationBundle.getMetricValueOrZero(telemetry.getFinishedMetrics(), metricName);
        while (value != expected && System.nanoTime() < deadline) {
            Thread.sleep(20);
            value = InMemoryInstrumentationBundle.getMetricValueOrZero(telemetry.getFinishedMetrics(), metricName);
        }
        Assertions.assertEquals(expected, value, metricName);
    }

    private static SimpleHttpResponse okResponse() {
        return new SimpleHttpResponse(
            Map.of(HttpHeaderNames.CONTENT_LENGTH.toString(), "2"),
            "OK".getBytes(StandardCharsets.UTF_8),
            "OK",
            200
        );
    }

    private static List<ExpectedConnection> connectionsForLoops(
        PartitionGenerationId generation,
        int eventLoopCount,
        int connectionsPerLoop
    ) {
        var result = new ArrayList<ExpectedConnection>();
        var candidate = 0;
        var connectionCount = Math.multiplyExact(
            eventLoopCount,
            connectionsPerLoop
        );
        for (var localSequence = 0; localSequence < connectionCount; localSequence++) {
            var desiredLoop = localSequence % eventLoopCount;
            while (true) {
                var name = "fanout-" + candidate++;
                var connectionId = new ConnectionProcessingId(
                    generation,
                    new CapturedConnectionId("writer", name),
                    localSequence
                );
                var selected = Math.floorMod(
                    connectionId.hashCode(),
                    eventLoopCount
                );
                if (selected == desiredLoop) {
                    result.add(new ExpectedConnection(
                        name,
                        connectionId,
                        selected
                    ));
                    break;
                }
            }
        }
        return List.copyOf(result);
    }

    private static CaptureRecord twoRequestConnection(
        String connectionId,
        String firstPath,
        long firstTimestampSeconds,
        String secondPath,
        long secondTimestampSeconds
    ) {
        var stream = TrafficStream.newBuilder()
            .setNodeId("writer")
            .setConnectionId(connectionId)
            .setNumber(0);
        addRequestAndResponse(
            stream,
            0,
            firstTimestampSeconds,
            firstPath
        );
        addRequestAndResponse(
            stream,
            3,
            secondTimestampSeconds,
            secondPath
        );
        stream.addSubStream(observation(6, secondTimestampSeconds).setClose(
            CloseObservation.getDefaultInstance()
        ));
        return CaptureRecord.newBuilder().setTrafficStream(stream).build();
    }

    private static void addRequestAndResponse(
        TrafficStream.Builder stream,
        long firstSequence,
        long timestampSeconds,
        String path
    ) {
        stream.addSubStream(observation(firstSequence, timestampSeconds).setRead(
            ReadObservation.newBuilder().setData(ByteString.copyFromUtf8(
                "GET " + path + " HTTP/1.1\r\n"
                    + "Host: source\r\n"
                    + "Connection: keep-alive\r\n"
                    + "Content-Length: 0\r\n"
                    + "\r\n"
            ))
        ));
        stream.addSubStream(observation(firstSequence + 1, timestampSeconds)
            .setEndOfMessageIndicator(
                EndOfMessageIndication.getDefaultInstance()
            ));
        stream.addSubStream(observation(firstSequence + 2, timestampSeconds).setWrite(
            WriteObservation.newBuilder().setData(ByteString.copyFromUtf8(
                "HTTP/1.1 200 OK\r\n"
                    + "Connection: keep-alive\r\n"
                    + "Content-Length: 0\r\n"
                    + "\r\n"
            ))
        ));
    }

    private static CaptureRecord requestResponseAndClose() {
        var stream = TrafficStream.newBuilder()
            .setNodeId("writer")
            .setConnectionId("connection")
            .setNumber(0)
            .addSubStream(observation(0).setRead(
                ReadObservation.newBuilder().setData(
                    ByteString.copyFromUtf8("GET / HTTP/1.1\r\nHost: source\r\n\r\n")
                )
            ))
            .addSubStream(observation(1).setEndOfMessageIndicator(
                EndOfMessageIndication.getDefaultInstance()
            ))
            .addSubStream(observation(2).setWrite(
                WriteObservation.newBuilder().setData(
                    ByteString.copyFromUtf8("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
                )
            ))
            .addSubStream(observation(3).setClose(CloseObservation.getDefaultInstance()))
            .build();
        return CaptureRecord.newBuilder().setTrafficStream(stream).build();
    }

    private static TrafficObservation.Builder observation(long sequence) {
        return observation(sequence, sequence);
    }

    private static TrafficObservation.Builder observation(
        long sequence,
        long timestampSeconds
    ) {
        return TrafficObservation.newBuilder()
            .setTs(Timestamp.newBuilder().setSeconds(timestampSeconds))
            .setConnectionObservationSequence(sequence);
    }

    private record DurableTuple(
        ConnectionProcessingId connectionId,
        ReplayRequestId requestId,
        int workerIndex
    ) {}

    private record ExpectedConnection(
        String name,
        ConnectionProcessingId connectionId,
        int loopIndex
    ) {}

    private static final class RealChannelTopLevelHarness implements AutoCloseable {
        private final MockConsumer<String, byte[]> consumer =
            new MockConsumer<>(OffsetResetStrategy.EARLIEST);
        private final NioEventLoopGroup eventLoopGroup;
        private final List<EventLoop> eventLoops;
        private final InMemoryInstrumentationBundle telemetry;
        private final TrafficReplayerTopLevel<
            NettyPacketToHttpConsumer.PreparedRequest,
            AggregatedRawResponse,
            Map<String, Object>
        > replayer;
        private final CountDownLatch allTuplesDurable;
        private final Set<ReplayRequestId> durableRequestIds =
            ConcurrentHashMap.newKeySet();
        private final Map<ConnectionProcessingId, Integer> selectionCounts =
            new ConcurrentHashMap<>();
        private final Map<ConnectionProcessingId, Integer> targetFactoryCounts =
            new ConcurrentHashMap<>();
        private final Map<ConnectionProcessingId, Integer> durableCounts =
            new ConcurrentHashMap<>();
        private final Map<ConnectionProcessingId, EventLoop> ownerLoops =
            new ConcurrentHashMap<>();
        private final Map<ConnectionProcessingId, Set<Integer>> tupleWorkerIndices =
            new ConcurrentHashMap<>();
        private final ConcurrentLinkedQueue<ProcessSupervisor.FatalSignal> fatalFailures =
            new ConcurrentLinkedQueue<>();
        private final ConcurrentLinkedQueue<Throwable> asynchronousFailures =
            new ConcurrentLinkedQueue<>();
        private final java.util.function.Consumer<DurableTuple> durableObserver;

        private RealChannelTopLevelHarness(
            SimpleNettyHttpServer server,
            int eventLoopCount,
            java.util.function.Function<Instant, Instant> replayTimeMapper,
            int expectedDurableTuples,
            java.util.function.Consumer<DurableTuple> durableObserver
        ) {
            eventLoopGroup = new NioEventLoopGroup(
                eventLoopCount,
                new DefaultThreadFactory("g95-real-target-owner")
            );
            var mutableEventLoops = new ArrayList<EventLoop>();
            eventLoopGroup.forEach(executor ->
                mutableEventLoops.add((EventLoop) executor)
            );
            eventLoops = List.copyOf(mutableEventLoops);
            telemetry = new InMemoryInstrumentationBundle(false, true);
            allTuplesDurable = new CountDownLatch(expectedDurableTuples);
            this.durableObserver = durableObserver;
            consumer.updateBeginningOffsets(Map.of(TOPIC_PARTITION, 0L));
            var rootContext = new RootReplayerContext(telemetry.openTelemetrySdk);
            var configuration = new TrafficReplayerTopLevel.Configuration<
                NettyPacketToHttpConsumer.PreparedRequest,
                AggregatedRawResponse,
                Map<String, Object>
            >(
                Clock.systemUTC(),
                System::nanoTime,
                replayTimeMapper,
                connectionId -> {
                    selectionCounts.merge(connectionId, 1, Integer::sum);
                    return TrafficReplayer.selectDeployedTargetEventLoop(
                        eventLoops,
                        connectionId
                    );
                },
                eventLoops,
                TrafficReplayerTopLevel.deployedOwnerTaskRunner(),
                (connectionId, connectionContext) ->
                    TrafficReplayerTopLevel.deployedRequestPreparer(
                        () -> input -> input,
                        null,
                        Duration.ZERO,
                        rootContext.getResourceOwnershipMetrics()
                    ),
                terminalRetryPolicy(),
                (connectionId, eventLoop, connectionContext) -> {
                    targetFactoryCounts.merge(connectionId, 1, Integer::sum);
                    var previous = ownerLoops.putIfAbsent(connectionId, eventLoop);
                    if (previous != null && previous != eventLoop) {
                        asynchronousFailures.add(new AssertionError(
                            connectionId + " moved between target event loops"
                        ));
                    }
                    var expected = TrafficReplayer.selectDeployedTargetEventLoop(
                        eventLoops,
                        connectionId
                    );
                    if (eventLoop != expected) {
                        asynchronousFailures.add(new AssertionError(
                            connectionId + " selected " + eventLoop
                                + " instead of deployed hash loop " + expected
                        ));
                    }
                    return NettyPacketToHttpConsumer.create(
                        connectionId,
                        eventLoop,
                        Clock.systemUTC(),
                        connectionContext,
                        server.localhostEndpoint(),
                        null,
                        Duration.ofSeconds(5)
                    );
                },
                (replayContext, result) -> {
                    var connectionId = result.requestId().connectionProcessingId();
                    var ownerLoop = ownerLoops.get(connectionId);
                    if (ownerLoop == null || !ownerLoop.inEventLoop()) {
                        asynchronousFailures.add(new AssertionError(
                            "tuple creation left the selected owner loop for " + connectionId
                        ));
                    }
                    return Map.of(
                        "connectionId", connectionId,
                        "requestId", result.requestId()
                    );
                },
                noOpReleaser(),
                workerIndex -> new ManagedTupleTransformer<>() {
                    @Override
                    public TupleWriter.TupleTransformation<Map<String, Object>> transform(
                        IReplayContexts.ITupleHandlingContext replayContext,
                        Map<String, Object> tuple
                    ) {
                        if (!eventLoops.get(workerIndex).inEventLoop()) {
                            asynchronousFailures.add(new AssertionError(
                                "tuple transformation left worker " + workerIndex
                            ));
                        }
                        return new TupleWriter.TransformedTuple<>(tuple);
                    }

                    @Override
                    public void close() {}
                },
                workerIndex -> new ManagedPhysicalTupleSink<>() {
                    @Override
                    public CompletionStage<Void> write(
                        IReplayContexts.ITupleHandlingContext replayContext,
                        Map<String, Object> tuple
                    ) {
                        if (!eventLoops.get(workerIndex).inEventLoop()) {
                            asynchronousFailures.add(new AssertionError(
                                "tuple durability left worker " + workerIndex
                            ));
                        }
                        var connectionId =
                            (ConnectionProcessingId) tuple.get("connectionId");
                        var requestId = (ReplayRequestId) tuple.get("requestId");
                        tupleWorkerIndices.computeIfAbsent(
                            connectionId,
                            ignored -> ConcurrentHashMap.newKeySet()
                        ).add(workerIndex);
                        durableCounts.merge(connectionId, 1, Integer::sum);
                        durableRequestIds.add(requestId);
                        try {
                            RealChannelTopLevelHarness.this.durableObserver.accept(
                                new DurableTuple(connectionId, requestId, workerIndex)
                            );
                        } catch (Throwable failure) {
                            asynchronousFailures.add(failure);
                        } finally {
                            allTuplesDurable.countDown();
                        }
                        return CompletableFuture.completedFuture(null);
                    }

                    @Override
                    public void flush() {}

                    @Override
                    public void close() {}
                },
                ignored -> {},
                Duration.ZERO,
                new org.opensearch.migrations.replay.intake.PartitionIntakeState.BrokerTimeConfiguration(
                    30_000,
                    1_000,
                    5_000
                ),
                4,
                4,
                64
            );
            replayer = new TrafficReplayerTopLevel<>(
                consumer,
                rootContext,
                configuration,
                Duration.ZERO,
                Duration.ofSeconds(1),
                exitCode -> asynchronousFailures.add(new AssertionError(
                    "capture protocol terminated with exit " + exitCode
                )),
                fatalFailures::add
            );
        }

        private PartitionGenerationId assignPartition() {
            replayer.startIntake();
            consumer.subscribe(
                List.of(TOPIC_PARTITION.topic()),
                replayer.rebalanceListener()
            );
            consumer.schedulePollTask(() ->
                consumer.rebalance(List.of(TOPIC_PARTITION))
            );
            replayer.runSourceOnce();
            intakeFence(replayer);
            replayer.runSourceOnce();
            return replayer.sourceOwner().partitionState(TOPIC_PARTITION)
                .orElseThrow()
                .generation();
        }

        private void feedCaptureRecords(List<CaptureRecord> records) {
            consumer.schedulePollTask(() -> {
                for (var offset = 0; offset < records.size(); offset++) {
                    var value = records.get(offset).toByteArray();
                    var key = "key-" + offset;
                    consumer.addRecord(new ConsumerRecord<>(
                        TOPIC_PARTITION.topic(),
                        TOPIC_PARTITION.partition(),
                        offset,
                        offset,
                        TimestampType.LOG_APPEND_TIME,
                        key.length(),
                        value.length,
                        key,
                        value,
                        new RecordHeaders(),
                        Optional.empty()
                    ));
                }
            });
            replayer.runSourceOnce();
            intakeFence(replayer);
        }

        private long metric(String metricName) {
            return InMemoryInstrumentationBundle.getMetricValueOrZero(
                telemetry.getFinishedMetrics(),
                metricName
            );
        }

        private boolean hasMetric(String metricName) {
            return telemetry.getFinishedMetrics().stream()
                .anyMatch(metric -> metric.getName().equals(metricName));
        }

        @Override
        public void close() throws Exception {
            Throwable failure = null;
            try {
                replayer.close();
            } catch (Throwable closeFailure) {
                failure = closeFailure;
            } finally {
                replayer.allowTargetEventLoopTermination();
                try {
                    eventLoopGroup.shutdownGracefully(
                        0,
                        5,
                        TimeUnit.SECONDS
                    ).syncUninterruptibly();
                } catch (Throwable closeFailure) {
                    if (failure == null) {
                        failure = closeFailure;
                    } else if (failure != closeFailure) {
                        failure.addSuppressed(closeFailure);
                    }
                }
                try {
                    telemetry.close();
                } catch (Throwable closeFailure) {
                    if (failure == null) {
                        failure = closeFailure;
                    } else if (failure != closeFailure) {
                        failure.addSuppressed(closeFailure);
                    }
                }
            }
            if (failure instanceof Exception exception) {
                throw exception;
            }
            if (failure instanceof Error error) {
                throw error;
            }
        }
    }

    private static final class TupleContextFixture implements AutoCloseable {
        private final PartitionGenerationId generation =
            new PartitionGenerationId(TOPIC_PARTITION, 1);
        private final ConnectionProcessingId connection = new ConnectionProcessingId(
            generation,
            new CapturedConnectionId("writer", "connection"),
            1
        );
        private final ReplayRequestId requestId = new ReplayRequestId(connection, 1);
        private final RootReplayerContext root =
            new RootReplayerContext(OpenTelemetry.noop());
        private final IReplayContexts.IKafkaRecordContext record =
            root.createKafkaRecordContext(new KafkaRecordId(generation, 1), 0);
        private final IReplayContexts.ITrafficStreamsLifecycleContext traffic =
            record.createTrafficStreamContext(1);
        private final IReplayContexts.IRequestContext request =
            traffic.createRequestContext(requestId, Instant.EPOCH);
        private final IReplayContexts.ITupleHandlingContext tuple;

        private TupleContextFixture() {
            request.onRequestReconstituted();
            tuple = request.createTupleContext();
        }

        @Override
        public void close() {
            tuple.close();
            request.close();
            traffic.close();
            record.complete(IReplayContexts.RecordDisposition.COMMIT_INELIGIBLE);
        }
    }
}
