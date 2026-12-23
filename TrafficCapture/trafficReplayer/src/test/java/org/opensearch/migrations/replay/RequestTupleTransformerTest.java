package org.opensearch.migrations.replay;

import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

import org.opensearch.migrations.transform.IJsonTransformer;
import org.opensearch.migrations.transform.JsonCompositeTransformer;

import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

class RequestTupleTransformerTest {
    @Test
    void tupleStageRunsBetweenRequestTransformationAndFinalHeaderRewrites() throws Exception {
        try (var transformer = RequestTupleTransformer.create(
            () -> request -> Map.of("URI", "/legacy"),
            () -> tuple -> {
                var map = (Map<?, ?>) tuple;
                Assertions.assertEquals(Map.of("URI", "/legacy"), map.get("request"));
                Assertions.assertEquals(Map.of("Status-Code", 201), map.get("sourceResponse"));
                return Map.of("request", Map.of("URI", "/tuple"));
            },
            () -> request -> {
                Assertions.assertEquals(Map.of("URI", "/tuple"), request);
                return Map.of("URI", "/final");
            },
            () -> Map.of("Status-Code", 201)
        )) {
            Assertions.assertEquals(Map.of("URI", "/final"), transformer.transformJson(Map.of()));
        }
    }

    @Test
    void tupleMustReturnARequestAndResponseDoesNotBecomeRequestData() throws Exception {
        for (var invalid : new Object[] {null, "request", Map.of(), Map.of("request", "invalid")}) {
            try (var transformer = RequestTupleTransformer.create(
                () -> request -> request, () -> tuple -> invalid, null, () -> null
            )) {
                Assertions.assertThrows(IllegalArgumentException.class, () -> transformer.transformJson(Map.of()));
            }
        }
        try (var transformer = RequestTupleTransformer.create(
            () -> request -> request, () -> tuple -> tuple, null, () -> {
                throw new AssertionError("an unused response must not be resolved");
            }
        )) {
            Assertions.assertEquals(Map.of("URI", "/original"),
                transformer.transformJson(Map.of("URI", "/original")));
        }
    }

    @Test
    void allStagesCloseEvenWhenOneFailsAndFailedConstructionClosesEarlierStages() throws Exception {
        var closed = new AtomicInteger();
        IJsonTransformer failing = new IJsonTransformer() {
            public Object transformJson(Object input) { return input; }
            public void close() {
                closed.incrementAndGet();
                throw new IllegalStateException("close failed");
            }
        };
        var transformer = RequestTupleTransformer.create(
            () -> failing, () -> new JsonCompositeTransformer(failing, failing), () -> failing, () -> null);
        Assertions.assertThrows(IllegalStateException.class, transformer::close);
        Assertions.assertEquals(4, closed.get());
        Assertions.assertThrows(IllegalStateException.class, () -> RequestTupleTransformer.create(
            () -> failing, () -> failing, () -> { throw new IllegalStateException("construction failed"); }, () -> null));
        Assertions.assertEquals(6, closed.get());
    }
}
