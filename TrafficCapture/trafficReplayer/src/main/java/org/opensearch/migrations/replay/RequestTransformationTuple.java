package org.opensearch.migrations.replay;

import java.util.AbstractMap;
import java.util.AbstractSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.function.Supplier;

/**
 * Pre-send transformation input. The request remains an HTTP request; the captured response is a
 * separate, lazy tuple member. Response faults are enabled only while executing the tuple transform.
 */
final class RequestTransformationTuple extends AbstractMap<String, Object> {
    static final String REQUEST_KEY = "request";
    static final String SOURCE_RESPONSE_KEY = "sourceResponse";

    private Object request;
    private final Supplier<Object> responseSupplier;
    private boolean responseAccessEnabled;
    private boolean responseLoaded;
    private Object response;

    RequestTransformationTuple(Object request, Supplier<Object> responseSupplier) {
        this.request = request;
        this.responseSupplier = responseSupplier;
    }

    void setResponseAccessEnabled(boolean enabled) {
        responseAccessEnabled = enabled;
    }

    @Override
    public boolean containsKey(Object key) {
        return REQUEST_KEY.equals(key) || SOURCE_RESPONSE_KEY.equals(key);
    }

    @Override
    public Object get(Object key) {
        if (REQUEST_KEY.equals(key)) {
            return request;
        }
        if (SOURCE_RESPONSE_KEY.equals(key)) {
            if (responseAccessEnabled && !responseLoaded) {
                response = responseSupplier.get();
                responseLoaded = true;
            }
            return response;
        }
        return null;
    }

    @Override
    public Object put(String key, Object value) {
        if (!REQUEST_KEY.equals(key)) {
            throw new UnsupportedOperationException("Only the tuple's request can be replaced");
        }
        var previous = request;
        request = value;
        return previous;
    }

    @Override
    public Object remove(Object key) {
        throw new UnsupportedOperationException("Tuple members cannot be removed");
    }

    @Override
    public void clear() {
        throw new UnsupportedOperationException("Tuple members cannot be removed");
    }

    @Override
    public Set<Entry<String, Object>> entrySet() {
        return new AbstractSet<>() {
            @Override
            public Iterator<Entry<String, Object>> iterator() {
                return List.<Entry<String, Object>>of(
                    entry(REQUEST_KEY),
                    entry(SOURCE_RESPONSE_KEY)
                ).iterator();
            }

            @Override
            public int size() {
                return 2;
            }
        };
    }

    private Entry<String, Object> entry(String key) {
        return new Entry<>() {
            @Override
            public String getKey() {
                return key;
            }

            @Override
            public Object getValue() {
                return get(key);
            }

            @Override
            public Object setValue(Object value) {
                return put(key, value);
            }

            @Override
            public boolean equals(Object other) {
                return other instanceof Entry<?, ?> entry
                    && key.equals(entry.getKey()) && Objects.equals(getValue(), entry.getValue());
            }

            @Override
            public int hashCode() {
                return key.hashCode() ^ Objects.hashCode(getValue());
            }
        };
    }

    @Override
    public boolean equals(Object other) {
        // Map equality compares the tuple entries, independent of the supplier and fault state.
        return this == other || other instanceof Map<?, ?> map && entrySet().equals(map.entrySet());
    }

    @Override
    public int hashCode() {
        return entrySet().hashCode();
    }

    @Override
    public String toString() {
        return "RequestTransformationTuple{sourceResponse=" + (responseLoaded ? "loaded" : "unresolved") + "}";
    }
}
