package org.opensearch.migrations.replay.e2etests;

import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;

import org.opensearch.migrations.replay.ParsedHttpMessagesAsDicts;
import org.opensearch.migrations.replay.RequestFilteredException;
import org.opensearch.migrations.replay.SigV4SignableRequestFilter;
import org.opensearch.migrations.replay.datahandlers.TargetConnectionLimiter;
import org.opensearch.migrations.replay.datatypes.HttpRequestTransformationStatus;
import org.opensearch.migrations.replay.tracing.RootReplayerContext;
import org.opensearch.migrations.testutils.SimpleHttpResponse;
import org.opensearch.migrations.testutils.SimpleNettyHttpServer;
import org.opensearch.migrations.transform.SigV4AuthTransformerFactory;
import org.opensearch.migrations.transform.TransformationLoader;

import io.netty.handler.codec.http.HttpHeaderNames;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;


@Tag("longTest")
class RequestFilterE2ETest extends FullTrafficReplayerTest {

    @Test
    void rejectedRequestSkipsTargetAndStillCommitsItsKafkaRecord() throws Exception {
        var targetRequests = new AtomicInteger();
        try (var server = SimpleNettyHttpServer.makeServer(false, request -> {
            targetRequests.incrementAndGet();
            return new SimpleHttpResponse(
                Map.of(HttpHeaderNames.CONTENT_LENGTH.toString(), "2"),
                "OK".getBytes(StandardCharsets.UTF_8),
                "OK",
                200
            );
        })) {
            var result = replayOne(
                server.localhostEndpoint(),
                requestResponseAndClose("GET /filtered HTTP/1.1\r\nHost: source\r\n\r\n"),
                () -> input -> {
                    throw new RequestFilteredException("rejected by test filter");
                },
                null
            );

            Assertions.assertEquals(0, targetRequests.get());
            Assertions.assertEquals(1, result.tuples().size());
            Assertions.assertEquals(
                "rejected by test filter",
                result.tuples().getFirst().get(ParsedHttpMessagesAsDicts.SKIP_REASON_KEY)
            );
            Assertions.assertEquals(
                "rejected by test filter",
                ((HttpRequestTransformationStatus.Skipped) result.transformationStatuses().getFirst())
                    .getReason().orElseThrow()
            );
            Assertions.assertEquals(
                1L,
                result.committedOffsets().get(TOPIC_PARTITION).offset()
            );
            Assertions.assertTrue(result.fatalFailures().isEmpty());
        }
    }

    @Test
    void defaultSigV4FilterSkipsUnsignableRequestsAndReplaysTheNextOne() throws Exception {
        var targetRequests = new AtomicInteger();
        var targetAuthorizations = new CopyOnWriteArrayList<String>();
        try (var server = SimpleNettyHttpServer.makeNettyServer(false, request -> {
            targetRequests.incrementAndGet();
            var authorization = request.headers().get(HttpHeaderNames.AUTHORIZATION);
            targetAuthorizations.add(authorization == null ? "" : authorization);
            return new SimpleHttpResponse(
                Map.of(HttpHeaderNames.CONTENT_LENGTH.toString(), "2"),
                "OK".getBytes(StandardCharsets.UTF_8),
                "OK",
                200
            );
        })) {
            var result = replay(
                server.localhostEndpoint(),
                List.of(requestsAndClose(
                    "writer",
                    "connection",
                    List.of(
                        "GET /no-host HTTP/1.1\r\n\r\n",
                        "PROPFIND /unsupported HTTP/1.1\r\nHost: source\r\n\r\n",
                        "GET /signable HTTP/1.1\r\nHost: source\r\n\r\n"
                    )
                )),
                () -> new SigV4SignableRequestFilter(
                    new TransformationLoader().getTransformerFactoryLoaderWithNewHostName("localhost")
                ),
                null,
                new RootReplayerContext(io.opentelemetry.api.OpenTelemetry.noop()),
                3,
                TargetConnectionLimiter.UNLIMITED,
                null,
                new SigV4AuthTransformerFactory(
                    software.amazon.awssdk.auth.credentials.StaticCredentialsProvider.create(
                        software.amazon.awssdk.auth.credentials.AwsBasicCredentials.create("accessKey", "secretKey")
                    ),
                    "es",
                    "us-east-1",
                    "http",
                    null
                )
            );

            Assertions.assertEquals(1, targetRequests.get());
            Assertions.assertEquals(1, targetAuthorizations.size());
            Assertions.assertTrue(
                targetAuthorizations.getFirst().startsWith("AWS4-HMAC-SHA256 "),
                targetAuthorizations.toString()
            );
            Assertions.assertEquals(3, result.tuples().size());
            var reasons = result.tuples().stream()
                .map(tuple -> tuple.get(ParsedHttpMessagesAsDicts.SKIP_REASON_KEY))
                .toList();
            Assertions.assertEquals(
                java.util.Arrays.asList(
                    SigV4SignableRequestFilter.MISSING_HOST_REASON,
                    SigV4SignableRequestFilter.REASON_PREFIX
                        + "SigV4 can't sign HTTP method 'PROPFIND'",
                    null
                ),
                reasons
            );
            Assertions.assertTrue(result.transformationStatuses().get(0).isSkipped());
            Assertions.assertTrue(result.transformationStatuses().get(1).isSkipped());
            Assertions.assertTrue(result.transformationStatuses().get(2).isCompleted());
            Assertions.assertEquals(
                1L,
                result.committedOffsets().get(TOPIC_PARTITION).offset()
            );
            Assertions.assertTrue(result.fatalFailures().isEmpty());
        }
    }
}
