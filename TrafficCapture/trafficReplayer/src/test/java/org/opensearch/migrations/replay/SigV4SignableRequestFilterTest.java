package org.opensearch.migrations.replay;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

import org.opensearch.migrations.replay.datatypes.HttpRequestTransformationStatus;
import org.opensearch.migrations.transform.IJsonTransformer;
import org.opensearch.migrations.transform.TransformationLoader;

import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class SigV4SignableRequestFilterTest {

    private static Map<String, Object> request(String method, Map<String, Object> headers) {
        var request = new LinkedHashMap<String, Object>();
        request.put("method", method);
        request.put("URI", "/index/_doc/1");
        request.put("protocol", "HTTP/1.1");
        request.put("headers", headers);
        return request;
    }

    private static Map<String, Object> hostHeaders() {
        return new LinkedHashMap<>(Map.of("Host", List.of("target.example.com")));
    }

    @ParameterizedTest
    @ValueSource(strings = { "GET", "POST", "PUT", "DELETE", "HEAD", "PATCH", "OPTIONS", "get" })
    void signableRequestsPassThroughUnchanged(String method) {
        var input = request(method, hostHeaders());
        var filter = new SigV4SignableRequestFilter(json -> json);
        Assertions.assertSame(input, filter.transformJson(input));
    }

    @Test
    void hostHeaderNameIsMatchedCaseInsensitively() {
        var input = request("GET", new LinkedHashMap<>(Map.of("host", "target.example.com")));
        Assertions.assertTrue(SigV4SignableRequestFilter.unsignableReason(input).isEmpty());
    }

    @Test
    void requestWithoutHostHeaderIsSkippedWithReason() {
        var input = request("GET", new LinkedHashMap<>(Map.of("Content-Type", List.of("application/json"))));
        var filter = new SigV4SignableRequestFilter(json -> json);
        var thrown = Assertions.assertThrows(RequestFilteredException.class, () -> filter.transformJson(input));
        Assertions.assertEquals(SigV4SignableRequestFilter.MISSING_HOST_REASON, thrown.getMessage());
    }

    @Test
    void requestWithEmptyHostHeaderIsSkipped() {
        var emptyValues = new LinkedHashMap<String, Object>();
        emptyValues.put("Host", new ArrayList<String>());
        Assertions.assertEquals(
            SigV4SignableRequestFilter.MISSING_HOST_REASON,
            SigV4SignableRequestFilter.unsignableReason(request("GET", emptyValues)).orElseThrow()
        );
        Assertions.assertEquals(
            SigV4SignableRequestFilter.MISSING_HOST_REASON,
            SigV4SignableRequestFilter.unsignableReason(request("GET", Map.of("Host", List.of(" ")))).orElseThrow()
        );
    }

    @ParameterizedTest
    @ValueSource(strings = { "PROPFIND", "TRACE", "CONNECT", "BREW" })
    void requestWithMethodTheSignerCannotSignIsSkippedWithReason(String method) {
        var filter = new SigV4SignableRequestFilter(json -> json);
        var thrown = Assertions.assertThrows(
            RequestFilteredException.class,
            () -> filter.transformJson(request(method, hostHeaders()))
        );
        Assertions.assertEquals(
            SigV4SignableRequestFilter.REASON_PREFIX + "SigV4 can't sign HTTP method '" + method + "'",
            thrown.getMessage()
        );
    }

    @Test
    void checksTheTransformedRequestThatWillBeSigned() {
        // A transform that adds the Host header makes the request signable again.
        IJsonTransformer addHost = json -> {
            @SuppressWarnings("unchecked")
            var map = (Map<String, Object>) json;
            map.put("headers", hostHeaders());
            return map;
        };
        var input = request("GET", new LinkedHashMap<>());
        Assertions.assertSame(input, new SigV4SignableRequestFilter(addHost).transformJson(input));

        // A transform that drops the Host header makes it unsignable.
        IJsonTransformer dropHost = json -> request("GET", new LinkedHashMap<>());
        Assertions.assertThrows(
            RequestFilteredException.class,
            () -> new SigV4SignableRequestFilter(dropHost).transformJson(request("GET", hostHeaders()))
        );
    }

    @Test
    void closeClosesTheDelegate() throws Exception {
        var closed = new AtomicBoolean();
        var filter = new SigV4SignableRequestFilter(new IJsonTransformer() {
            @Override
            public Object transformJson(Object incomingJson) {
                return incomingJson;
            }

            @Override
            public void close() {
                closed.set(true);
            }
        });
        filter.close();
        Assertions.assertTrue(closed.get());
    }

    @Test
    void sigV4TargetWithoutFilterConfigGetsTheDefaultFilter() {
        var supplier = TrafficReplayer.buildTransformerSupplier(
            new TransformationLoader(), "target.example.com", null, null, null, true);
        var transformer = supplier.get();
        Assertions.assertInstanceOf(SigV4SignableRequestFilter.class, transformer);
        Assertions.assertThrows(
            RequestFilteredException.class,
            () -> transformer.transformJson(request("GET", new LinkedHashMap<>()))
        );
        Assertions.assertDoesNotThrow(() -> transformer.transformJson(request("GET", hostHeaders())));
    }

    @Test
    void operatorFilterConfigReplacesTheSigV4Default() {
        var supplier = TrafficReplayer.buildTransformerSupplier(
            new TransformationLoader(),
            "target.example.com",
            null,
            null,
            "{\"JsonJMESPathPredicateProvider\":{\"script\":\"method != 'DELETE'\"}}",
            true
        );
        var transformer = supplier.get();
        Assertions.assertInstanceOf(FilteringTransformerWrapper.class, transformer);
        Assertions.assertDoesNotThrow(() -> transformer.transformJson(request("GET", new LinkedHashMap<>())));
        Assertions.assertThrows(
            RequestFilteredException.class,
            () -> transformer.transformJson(request("DELETE", hostHeaders()))
        );
    }

    @Test
    void nonSigV4TargetWithoutFilterConfigIsNotFiltered() {
        var supplier = TrafficReplayer.buildTransformerSupplier(
            new TransformationLoader(), "target.example.com", null, null, null, false);
        var transformer = supplier.get();
        Assertions.assertFalse(transformer instanceof SigV4SignableRequestFilter);
        Assertions.assertDoesNotThrow(() -> transformer.transformJson(request("PROPFIND", new LinkedHashMap<>())));
    }

    @Test
    void filteredExceptionBecomesSkippedStatusWithReason() {
        var wrapped = new IllegalStateException("outer", new RequestFilteredException("no Host header"));
        var status = RequestFilteredException.findInCauseChain(wrapped).orElseThrow().toSkippedStatus();
        Assertions.assertTrue(status.isSkipped());
        Assertions.assertEquals("no Host header", status.getReason().orElseThrow());
        Assertions.assertTrue(RequestFilteredException.findInCauseChain(new IllegalStateException()).isEmpty());
        Assertions.assertTrue(HttpRequestTransformationStatus.skipped().getReason().isEmpty());
        Assertions.assertSame(HttpRequestTransformationStatus.skipped(), HttpRequestTransformationStatus.skipped(" "));
    }
}
