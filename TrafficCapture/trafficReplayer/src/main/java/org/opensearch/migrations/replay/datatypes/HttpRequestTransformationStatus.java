package org.opensearch.migrations.replay.datatypes;

import java.util.Optional;

import lombok.AllArgsConstructor;
import lombok.Getter;
import lombok.NonNull;

public interface HttpRequestTransformationStatus {
    final class Completed implements HttpRequestTransformationStatus {
        public static final Completed INSTANCE = new Completed();

        private Completed() {
        }

        @Override
        public boolean isCompleted() {
            return true;
        }
    }

    final class Skipped implements HttpRequestTransformationStatus {
        public static final Skipped INSTANCE = new Skipped(null);

        private final String reason;

        private Skipped(String reason) {
            this.reason = reason;
        }

        /**
         * @return why the request was skipped, when the component that skipped it gave a reason
         */
        public Optional<String> getReason() {
            return Optional.ofNullable(reason);
        }

        @Override
        public boolean isSkipped() {
            return true;
        }
    }

    @Getter
    @AllArgsConstructor
    final class Error implements HttpRequestTransformationStatus {
        @NonNull
        private final Throwable exception;

        @Override
        public boolean isError() {
            return true;
        }
    }

    static Completed completed() {
        return Completed.INSTANCE;
    }

    static Skipped skipped() {
        return Skipped.INSTANCE;
    }

    static Skipped skipped(String reason) {
        return reason == null || reason.isBlank() ? Skipped.INSTANCE : new Skipped(reason);
    }

    static Error makeError(Throwable e) {
        return new Error(e);
    }

    default Throwable getException() {
        return null;
    }

    default boolean isCompleted() {
        return false;
    }

    default boolean isSkipped() {
        return false;
    }

    default boolean isError() {
        return false;
    }
}
