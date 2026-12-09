package org.opensearch.migrations.replay;

import java.util.Map;
import java.util.Objects;
import java.util.function.Supplier;

import org.opensearch.migrations.replay.datahandlers.http.HttpJsonRequestWithFaultingPayload;
import org.opensearch.migrations.transform.IJsonTransformer;

/** Adds an opt-in tuple stage after the existing request-only transformations. */
final class RequestTupleTransformer implements IJsonTransformer {
    private final IJsonTransformer requestTransformer;
    private final IJsonTransformer tupleTransformer;
    private final IJsonTransformer finalRequestTransformer;
    private final Supplier<Object> responseSupplier;

    private RequestTupleTransformer(
        IJsonTransformer requestTransformer,
        IJsonTransformer tupleTransformer,
        IJsonTransformer finalRequestTransformer,
        Supplier<Object> responseSupplier
    ) {
        this.requestTransformer = requestTransformer;
        this.tupleTransformer = tupleTransformer;
        this.finalRequestTransformer = finalRequestTransformer;
        this.responseSupplier = responseSupplier;
    }

    static IJsonTransformer create(
        Supplier<IJsonTransformer> requestFactory,
        Supplier<IJsonTransformer> tupleFactory,
        Supplier<IJsonTransformer> finalRequestFactory,
        Supplier<Object> responseSupplier
    ) throws Exception {
        var requestTransformer = Objects.requireNonNull(requestFactory.get(), "request transformer is missing");
        if (tupleFactory == null && finalRequestFactory == null) {
            return requestTransformer;
        }
        IJsonTransformer tupleTransformer = null;
        try {
            tupleTransformer = tupleFactory == null ? null
                : Objects.requireNonNull(tupleFactory.get(), "request tuple transformer is missing");
            return new RequestTupleTransformer(
                requestTransformer,
                tupleTransformer,
                finalRequestFactory == null ? null
                    : Objects.requireNonNull(finalRequestFactory.get(), "final request transformer is missing"),
                responseSupplier
            );
        } catch (Throwable failure) {
            if (tupleTransformer != null) {
                try {
                    tupleTransformer.close();
                } catch (Throwable closeFailure) {
                    if (failure != closeFailure) {
                        failure.addSuppressed(closeFailure);
                    }
                }
            }
            try {
                requestTransformer.close();
            } catch (Throwable closeFailure) {
                if (failure != closeFailure) {
                    failure.addSuppressed(closeFailure);
                }
            }
            throw failure;
        }
    }

    @Override
    public Object transformJson(Object incomingJson) {
        var request = requestTransformer.transformJson(incomingJson);
        if (tupleTransformer != null) {
            request = transformTuple(request);
        }
        var output = finalRequestTransformer == null ? request : finalRequestTransformer.transformJson(request);
        if (tupleTransformer != null && incomingJson instanceof HttpJsonRequestWithFaultingPayload original
            && output != original) {
            // The streaming signer retains this request. Preserve its binding for tuple replacements.
            var replacement = HttpJsonRequestWithFaultingPayload.fromObject(output);
            original.clear();
            original.putAll(replacement);
            return original;
        }
        return output;
    }

    private Object transformTuple(Object request) {
        var tuple = new RequestTransformationTuple(request, responseSupplier);
        tuple.setResponseAccessEnabled(true);
        try {
            var transformed = tupleTransformer.transformJson(tuple);
            if (!(transformed instanceof Map<?, ?> result) || !(result.get(RequestTransformationTuple.REQUEST_KEY) instanceof Map<?, ?>)) {
                throw new IllegalArgumentException("Request tuple transformer must return an object containing a request object");
            }
            return result.get(RequestTransformationTuple.REQUEST_KEY);
        } finally {
            tuple.setResponseAccessEnabled(false);
        }
    }

    @Override
    @lombok.SneakyThrows
    public void close() {
        Throwable failure = null;
        for (var transformer : new IJsonTransformer[] {finalRequestTransformer, tupleTransformer, requestTransformer}) {
            if (transformer == null) {
                continue;
            }
            try {
                transformer.close();
            } catch (Throwable closeFailure) {
                if (failure == null) {
                    failure = closeFailure;
                } else if (failure != closeFailure) {
                    failure.addSuppressed(closeFailure);
                }
            }
        }
        if (failure != null) {
            throw failure;
        }
    }
}
