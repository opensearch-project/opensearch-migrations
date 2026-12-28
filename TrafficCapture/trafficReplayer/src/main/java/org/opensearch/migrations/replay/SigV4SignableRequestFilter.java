package org.opensearch.migrations.replay;

import java.util.Collection;
import java.util.Map;
import java.util.Optional;

import org.opensearch.migrations.aws.SigV4Signer;
import org.opensearch.migrations.transform.IJsonTransformer;
import org.opensearch.migrations.transform.JsonKeysForHttpMessage;

import lombok.extern.slf4j.Slf4j;

/**
 * The default request filter for SigV4 targets when no request filter is configured.
 *
 * <p>SigV4 signing needs a Host header and an HTTP method that the AWS signer supports. A captured
 * request without them can never be signed, so retrying it only blocks the requests behind it. This
 * wrapper runs the delegate transformations first and then checks the request that will be signed.
 * When that request cannot be signed, it throws {@link RequestFilteredException}, so the request is
 * skipped like any other filtered request: nothing is sent to the target, the reason is recorded on
 * the tuple, and its Kafka record can be committed.</p>
 */
@Slf4j
public class SigV4SignableRequestFilter implements IJsonTransformer {
    public static final String REASON_PREFIX = "Skipped by the default SigV4 request filter: ";
    public static final String MISSING_HOST_REASON = REASON_PREFIX + "the request has no Host header to sign";

    private final IJsonTransformer delegate;

    public SigV4SignableRequestFilter(IJsonTransformer delegate) {
        this.delegate = delegate;
    }

    @Override
    public Object transformJson(Object incomingJson) {
        var transformed = delegate.transformJson(incomingJson);
        var reason = unsignableReason(transformed);
        if (reason.isPresent()) {
            log.atInfo().setMessage("{}").addArgument(reason::get).log();
            throw new RequestFilteredException(reason.get());
        }
        return transformed;
    }

    /**
     * @return why SigV4 cannot sign this request, or empty when it can (or when the value isn't an
     * HTTP request map, which the signer reports on its own)
     */
    static Optional<String> unsignableReason(Object request) {
        if (!(request instanceof Map<?, ?> message)) {
            return Optional.empty();
        }
        var method = message.get(JsonKeysForHttpMessage.METHOD_KEY);
        if (!(method instanceof String methodName) || !SigV4Signer.isSignableMethod(methodName)) {
            return Optional.of(REASON_PREFIX + "SigV4 can't sign HTTP method '" + method + "'");
        }
        if (!hasHostHeader(message.get(JsonKeysForHttpMessage.HEADERS_KEY))) {
            return Optional.of(MISSING_HOST_REASON);
        }
        return Optional.empty();
    }

    private static boolean hasHostHeader(Object headers) {
        if (!(headers instanceof Map<?, ?> headerMap)) {
            return false;
        }
        return headerMap.entrySet().stream()
            .filter(e -> e.getKey() instanceof String name && name.equalsIgnoreCase("host"))
            .anyMatch(e -> hasValue(e.getValue()));
    }

    private static boolean hasValue(Object value) {
        if (value instanceof Collection<?> values) {
            return values.stream().anyMatch(SigV4SignableRequestFilter::hasValue);
        }
        return value instanceof String s && !s.isBlank();
    }

    @Override
    public void close() throws Exception {
        delegate.close();
    }
}
