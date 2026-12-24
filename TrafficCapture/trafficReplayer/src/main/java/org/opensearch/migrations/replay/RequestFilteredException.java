package org.opensearch.migrations.replay;

import java.util.Optional;

import org.opensearch.migrations.replay.datatypes.HttpRequestTransformationStatus;

/**
 * Thrown when a request is rejected by the configured request filter predicate.
 * The pipeline handles this as a SKIPPED request — no bytes sent to target, no retry.
 * The exception message is recorded as the skip reason on the request's tuple.
 */
public class RequestFilteredException extends RuntimeException {
    public RequestFilteredException(String message) {
        super(message);
    }

    /**
     * @return the first {@link RequestFilteredException} in the cause chain of {@code failure}, if any
     */
    public static Optional<RequestFilteredException> findInCauseChain(Throwable failure) {
        for (var current = failure; current != null; current = current.getCause()) {
            if (current instanceof RequestFilteredException filtered) {
                return Optional.of(filtered);
            }
        }
        return Optional.empty();
    }

    /**
     * @return a skipped transformation status that carries this exception's message as its reason
     */
    public HttpRequestTransformationStatus.Skipped toSkippedStatus() {
        return HttpRequestTransformationStatus.skipped(getMessage());
    }
}
