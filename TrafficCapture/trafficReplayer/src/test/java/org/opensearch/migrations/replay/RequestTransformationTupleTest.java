package org.opensearch.migrations.replay;

import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;

import org.opensearch.migrations.replay.lifecycle.RequestReplayOwner;

import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

class RequestTransformationTupleTest {
    @Test
    void responseFaultsOnlyWhenReadDuringTransformation() {
        var accesses = new AtomicInteger();
        var tuple = new RequestTransformationTuple(Map.of("URI", "/original"), () -> {
            accesses.incrementAndGet();
            throw new RequestReplayOwner.SourceResponsePendingException();
        });
        Assertions.assertEquals(Set.of("request", "sourceResponse"), tuple.keySet());
        Assertions.assertEquals(2, tuple.size());
        Assertions.assertNull(tuple.get("sourceResponse"));
        Assertions.assertDoesNotThrow(tuple::toString);
        Assertions.assertDoesNotThrow(tuple::hashCode);
        Assertions.assertEquals(0, accesses.get());

        tuple.setResponseAccessEnabled(true);
        Assertions.assertDoesNotThrow(tuple::toString);
        Assertions.assertEquals(tuple, tuple);
        Assertions.assertNotEquals("not a tuple", tuple);
        Assertions.assertThrows(UnsupportedOperationException.class, () -> tuple.remove("sourceResponse"));
        Assertions.assertThrows(UnsupportedOperationException.class, tuple::clear);
        Assertions.assertEquals(0, accesses.get());
        Assertions.assertThrows(RequestReplayOwner.SourceResponsePendingException.class,
            () -> tuple.entrySet().stream().filter(e -> e.getKey().equals("sourceResponse"))
                .findFirst().orElseThrow().getValue());
        tuple.setResponseAccessEnabled(false);
        Assertions.assertNull(tuple.get("sourceResponse"));
        Assertions.assertEquals(1, accesses.get());
    }

    @Test
    void entriesAndLookupsAgreeAndRequestCanBeReplacedWithoutShadowingResponse() {
        var accesses = new AtomicInteger();
        var response = Map.of("Status-Code", 201);
        var tuple = new RequestTransformationTuple(Map.of("URI", "/original"), () -> {
            accesses.incrementAndGet();
            return response;
        });
        tuple.setResponseAccessEnabled(true);
        tuple.put("request", Map.of("URI", "/replacement"));
        var copy = new LinkedHashMap<>(tuple);
        Assertions.assertEquals(Map.of("request", Map.of("URI", "/replacement"), "sourceResponse", response), copy);
        Assertions.assertEquals(copy, tuple);
        Assertions.assertEquals(copy.hashCode(), tuple.hashCode());
        Assertions.assertEquals(response, tuple.getOrDefault("sourceResponse", "missing"));
        Assertions.assertEquals(1, accesses.get());
        Assertions.assertThrows(UnsupportedOperationException.class, () -> tuple.put("sourceResponse", "replacement"));
        Assertions.assertEquals(response, tuple.get("sourceResponse"));
    }
}
