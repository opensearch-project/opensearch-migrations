package org.opensearch.migrations.trafficcapture.netty;

import java.util.List;
import java.util.function.Consumer;

import io.netty.handler.codec.http.DefaultHttpHeaders;
import io.netty.handler.codec.http.DefaultHttpRequest;
import io.netty.handler.codec.http.HttpMethod;
import io.netty.handler.codec.http.HttpVersion;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;

class HeaderValueFilteringCapturePredicateTest {
    @Test
    public void suppresses() {
        var req = new DefaultHttpRequest(HttpVersion.HTTP_1_1, HttpMethod.GET, "/thing1/andThenSome", new DefaultHttpHeaders());
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.DROP,
            build(b->b.methodPattern("GET")).apply(req));
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.CAPTURE,
            build(b->b.methodPattern("POST")).apply(req));

        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.DROP,
            build(b->b.pathPattern("/.*")).apply(req));
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.DROP,
            build(b->b.pathPattern("/thing1/.*")).apply(req));
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.CAPTURE,
            build(b->b.pathPattern("/_cat")).apply(req));

        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.DROP,
            build(b->b.protocolPattern("HTTP/1\\.0")).apply(
                new DefaultHttpRequest(HttpVersion.HTTP_1_0, HttpMethod.GET, "/", new DefaultHttpHeaders())
            ));
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.CAPTURE,
            build(b->b.protocolPattern("HTTP/1.0")).apply(req));

        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.DROP,
            build(b->b.methodAndPathPattern("GET /thing.*")).apply(req));
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.CAPTURE,
            build(b->b.methodAndPathPattern("POST /thing/.*")).apply(req));
    }

    @Test
    public void suppressesWhenListedHeaderIsMissing() {
        var predicate = build(b -> b.suppressCaptureIfHeadersMissing(List.of("Host")));
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.DROP,
            predicate.apply(request(new DefaultHttpHeaders())));
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.CAPTURE,
            predicate.apply(request(new DefaultHttpHeaders().add("Host", "localhost"))));
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.CAPTURE,
            predicate.apply(request(new DefaultHttpHeaders().add("host", "localhost"))),
            "header names should match case-insensitively");
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.CAPTURE,
            predicate.apply(request(new DefaultHttpHeaders().add("Host", ""))),
            "a header present with an empty value counts as present");
    }

    @Test
    public void suppressesWhenAnyListedHeaderIsMissing() {
        var predicate = build(b -> b.suppressCaptureIfHeadersMissing(List.of("Host", "Authorization")));
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.DROP,
            predicate.apply(request(new DefaultHttpHeaders().add("Host", "localhost"))));
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.CAPTURE,
            predicate.apply(request(new DefaultHttpHeaders().add("Host", "localhost").add("Authorization", "x"))));
    }

    @Test
    public void emptyOrAbsentMissingHeaderListCapturesEverything() {
        var noHeaders = request(new DefaultHttpHeaders());
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.CAPTURE,
            build(b -> b.suppressCaptureIfHeadersMissing(List.of())).apply(noHeaders));
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.CAPTURE,
            build(b -> {}).apply(noHeaders));
    }

    @Test
    public void presentHeaderRemainsSubjectToOtherRules() {
        var predicate = build(b -> b
            .suppressCaptureIfHeadersMissing(List.of("Host"))
            .pathPattern("/_cat.*"));
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.DROP,
            predicate.apply(new DefaultHttpRequest(HttpVersion.HTTP_1_1, HttpMethod.GET, "/_cat/indices",
                new DefaultHttpHeaders().add("Host", "localhost"))));
    }

    @Test
    public void missingHeadersArePreservedForTheMatcher() {
        var predicate = build(b -> b.suppressCaptureIfHeadersMissing(List.of("Host")));
        var strippedHeaders = new PassThruHttpHeaders(predicate.getHeadersRequiredForMatcher());
        strippedHeaders.add("HOST", "localhost");
        strippedHeaders.add("User-Agent", "curl");
        Assertions.assertTrue(strippedHeaders.contains("host"));
        Assertions.assertFalse(strippedHeaders.contains("user-agent"));
        Assertions.assertEquals(RequestCapturePredicate.CaptureDirective.CAPTURE,
            predicate.apply(request(strippedHeaders)));
    }

    private static DefaultHttpRequest request(io.netty.handler.codec.http.HttpHeaders headers) {
        return new DefaultHttpRequest(HttpVersion.HTTP_1_1, HttpMethod.GET, "/", headers);
    }

    private static HeaderValueFilteringCapturePredicate
    build(Consumer<HeaderValueFilteringCapturePredicate.HeaderValueFilteringCapturePredicateBuilder> filler) {
        var b = HeaderValueFilteringCapturePredicate.builder();
        filler.accept(b);
        return b.build();
    }
}
