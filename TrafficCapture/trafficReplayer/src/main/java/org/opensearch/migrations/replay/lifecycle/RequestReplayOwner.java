/*
 * SPDX-License-Identifier: Apache-2.0
 *
 * The OpenSearch Contributors require contributions made to
 * this file be licensed under the Apache-2.0 license or a
 * compatible open source license.
 */

package org.opensearch.migrations.replay.lifecycle;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.LongSupplier;
import java.util.function.Supplier;

import org.opensearch.migrations.replay.SourceResponseCompletionEvidence;
import org.opensearch.migrations.replay.datatypes.HttpRequestTransformationStatus;
import org.opensearch.migrations.replay.identity.CancellationDeadline;
import org.opensearch.migrations.replay.identity.ConnectionProcessingId;
import org.opensearch.migrations.replay.identity.PartitionGenerationId;
import org.opensearch.migrations.replay.identity.ReplayRequestId;
import org.opensearch.migrations.replay.lifecycle.OutstandingOperationRegistry.OperationType;
import org.opensearch.migrations.replay.lifecycle.OutstandingOperationRegistry.WaitReason;
import org.opensearch.migrations.replay.lifecycle.ReplayOutcomes.RequestPreparationCancelled;
import org.opensearch.migrations.replay.lifecycle.ReplayOutcomes.RequestPreparationReady;
import org.opensearch.migrations.replay.lifecycle.ReplayOutcomes.RequestPreparationResult;
import org.opensearch.migrations.replay.lifecycle.ReplayOutcomes.RetryDecision;
import org.opensearch.migrations.replay.lifecycle.ReplayOutcomes.TargetAttemptOutcome;
import org.opensearch.migrations.replay.sink.TupleWriter;
import org.opensearch.migrations.replay.sink.TupleWriter.TupleWriteCancelled;
import org.opensearch.migrations.replay.sink.TupleWriter.TupleWriteResult;
import org.opensearch.migrations.replay.tracing.IReplayContexts;

import io.netty.channel.EventLoop;
import io.netty.util.concurrent.ScheduledFuture;
import lombok.NonNull;
import lombok.extern.slf4j.Slf4j;

/**
 * Runs the complete event-loop-confined lifecycle state machine for one replay request.
 *
 * <p>The request is prepared, waits for its connection turn and an application-wide attempt permit, performs
 * a target attempt, and may wait for source-response evidence and a retry delay before trying again. Target
 * attempt history and the final source response evolve independently; once the terminal target result and
 * final source result are known, the owner builds a tuple and waits for durable output before declaring
 * request processing complete.</p>
 *
 * <p>Each asynchronous edge is registered before submission and its result is posted back to the owner event
 * loop before state changes. Graceful cancellation stops work that can still be abandoned and escalates at
 * its deadline; forced cancellation aborts transport, tuple, timers, and waits while retaining resources
 * until their cleanup boundaries settle. Separate connection-turn, processing, and cleanup milestones let
 * ordering, Kafka record retention, and generation teardown progress at their correct times.</p>
 */
@Slf4j
public final class RequestReplayOwner<S, P extends AutoCloseable, R, F, T> {
    public interface Metrics {
        void targetAttemptWithoutResponse(TargetAttemptOutcome.NoTargetResponseKind kind);

        void targetRetriesExhausted();
    }

    public sealed interface RetrySourceResponse<F>
        permits CompleteSourceResponseForRetry, SourceResponseUnavailableForRetry {}

    public record CompleteSourceResponseForRetry<F>(
        @NonNull F response
    ) implements RetrySourceResponse<F> {}

    public record SourceResponseUnavailableForRetry<F>()
        implements RetrySourceResponse<F> {}

    public sealed interface FinalSourceResponse<F>
        permits CompleteFinalSourceResponse, IncompleteFinalSourceResponse {}

    public record CompleteFinalSourceResponse<F>(
        @NonNull F response,
        @NonNull SourceResponseCompletionEvidence completionEvidence
    ) implements FinalSourceResponse<F> {}

    public record IncompleteFinalSourceResponse<F>(
        @NonNull String reason
    ) implements FinalSourceResponse<F> {}

    public enum ConnectionTurnCompletion {
        TARGET_WORK_FINISHED,
        CANCELLATION_ENDED_STARTED_TURN
    }

    public record RequestResult<S, P, R, F>(
        @NonNull ReplayRequestId requestId,
        @NonNull S sourceRequest,
        P preparedRequest,
        @NonNull HttpRequestTransformationStatus transformationStatus,
        @NonNull List<TargetAttemptOutcome<R>> targetAttemptHistory,
        TargetAttemptOutcome.TargetResponseObtained<R> terminalTargetResponse,
        @NonNull FinalSourceResponse<F> finalSourceResponse
    ) {
        public RequestResult {
            targetAttemptHistory = List.copyOf(targetAttemptHistory);
            if (transformationStatus.isCompleted() || transformationStatus.isError()) {
                Objects.requireNonNull(preparedRequest, "replayable request has no prepared request");
                Objects.requireNonNull(terminalTargetResponse, "replayable request has no target response");
            } else if (transformationStatus.isSkipped()) {
                if (preparedRequest != null || terminalTargetResponse != null || !targetAttemptHistory.isEmpty()) {
                    throw new IllegalArgumentException(
                        "skipped request must have no prepared request, target response, or attempts"
                    );
                }
            } else {
                throw new IllegalArgumentException(
                    "tuple input requires a completed, fallback-error, or skipped transformation status"
                );
            }
        }
    }

    public interface PreparationOperation<P> {
        CompletionStage<RequestPreparationResult<P>> completion();

        /**
         * Requests cancellation. The operation must settle {@link #completion()} exactly once with
         * {@link RequestPreparationCancelled} carrying this cause.
         */
        void cancel(CancellationException cause);
    }

    @FunctionalInterface
    public interface RequestPreparer<S, P, F> {
        PreparationOperation<P> begin(
            ReplayRequestId requestId,
            S sourceRequest,
            IReplayContexts.IRequestTransformationContext replayContext
        );

        /**
         * Whether preparing this request needs its source response, such as an ID the source generated. A preparer
         * that returns true should also override the four-argument {@code begin}, which receives the response.
         */
        default boolean requiresSourceResponse(S sourceRequest) {
            return false;
        }

        /**
         * Called instead of the three-argument form for requests that {@link #requiresSourceResponse} selects, once
         * their source response is resolved. The default ignores the response.
         */
        default PreparationOperation<P> begin(
            ReplayRequestId requestId,
            S sourceRequest,
            IReplayContexts.IRequestTransformationContext replayContext,
            RetrySourceResponse<F> sourceResponse
        ) {
            return begin(requestId, sourceRequest, replayContext);
        }

        /**
         * The form the request owner calls. Preparers that wrap another one pass both arguments through.
         *
         * @param retrySourceResponse null when {@link #requiresSourceResponse} did not select the request
         * @param sourceResponse see {@link SourceAwareRequestPreparer}
         */
        default PreparationOperation<P> begin(
            ReplayRequestId requestId,
            S sourceRequest,
            IReplayContexts.IRequestTransformationContext replayContext,
            RetrySourceResponse<F> retrySourceResponse,
            Supplier<F> sourceResponse
        ) {
            return retrySourceResponse == null
                ? begin(requestId, sourceRequest, replayContext)
                : begin(requestId, sourceRequest, replayContext, retrySourceResponse);
        }
    }

    /** A preparer that may read the source response while preparing, without waiting for it up front. */
    @FunctionalInterface
    public interface SourceAwareRequestPreparer<S, P, F> extends RequestPreparer<S, P, F> {
        /**
         * @param sourceResponse returns the source response, or null if the source sent none. Throws
         *     {@link SourceResponsePendingException} while it is unresolved; failing the preparation with that
         *     exception runs it again once the response resolves.
         */
        PreparationOperation<P> beginWithLazySourceResponse(
            ReplayRequestId requestId,
            S sourceRequest,
            IReplayContexts.IRequestTransformationContext replayContext,
            Supplier<F> sourceResponse
        );

        @Override
        default PreparationOperation<P> begin(
            ReplayRequestId requestId,
            S sourceRequest,
            IReplayContexts.IRequestTransformationContext replayContext
        ) {
            return beginWithLazySourceResponse(requestId, sourceRequest, replayContext, () -> null);
        }

        @Override
        default PreparationOperation<P> begin(
            ReplayRequestId requestId,
            S sourceRequest,
            IReplayContexts.IRequestTransformationContext replayContext,
            RetrySourceResponse<F> retrySourceResponse,
            Supplier<F> sourceResponse
        ) {
            return beginWithLazySourceResponse(requestId, sourceRequest, replayContext, sourceResponse);
        }
    }

    public static final class SourceResponsePendingException extends RuntimeException {}

    public interface RetryPolicy<P, R, F> {
        boolean requiresSourceResponse(P preparedRequest, R targetResponse);

        RetryDecision decide(
            P preparedRequest,
            R targetResponse,
            RetrySourceResponse<F> sourceResponse
        );

        Duration retryDelay(int completedAttemptCount);

        /** Called as each target attempt for a request begins, numbered from 1. */
        default void targetAttemptStarted(int attemptNumber) {}
    }

    @FunctionalInterface
    public interface TupleFactory<S, P, R, F, T> {
        T create(
            IReplayContexts.ITupleHandlingContext replayContext,
            RequestResult<S, P, R, F> result
        );
    }

    public interface ResourceReleaser<S, P, R, F> {
        void releaseSourceRequest(S sourceRequest);

        void releasePreparedRequest(P preparedRequest) throws Exception;

        void releaseTargetResponse(R targetResponse);

        void releaseSourceResponse(F sourceResponse);
    }

    public interface ConnectionCallbacks {
        CompletionStage<Void> preparationFinished(
            ReplayRequestId requestId,
            RequestPreparationResult<?> result
        );

        CompletionStage<Void> requestAttemptPermit(ReplayRequestId requestId);

        void cancelAttemptPermit(ReplayRequestId requestId, CancellationException cause);

        CompletionStage<Void> firstTargetWriteSubmitted(ReplayRequestId requestId);

        CompletionStage<Void> finalTargetWriteSubmitted(ReplayRequestId requestId);

        CompletionStage<Void> connectionTurnFinished(
            ReplayRequestId requestId,
            ConnectionTurnCompletion completion
        );

        CompletionStage<Void> requestProcessingFinished(ReplayRequestId requestId);

        CompletionStage<Void> requestCleanupFinished(
            ReplayRequestId requestId,
            CancellationException cause
        );
    }

    @FunctionalInterface
    public interface FatalHandler {
        void onFatal(Error failure);
    }

    private sealed interface PreparationState<P>
        permits PreparationState.Admitted,
            PreparationState.WaitingForSourceResponse,
            PreparationState.Preparing,
            PreparationState.WaitingForLazySourceResponse,
            PreparationState.Ready,
            PreparationState.Cancelled {

        record Admitted<P>() implements PreparationState<P> {}

        record WaitingForSourceResponse<P>(
            OutstandingOperationRegistry.Registration registration
        ) implements PreparationState<P> {}

        record Preparing<P>(
            PreparationOperation<P> operation,
            OutstandingOperationRegistry.Registration registration,
            IReplayContexts.IRequestTransformationContext replayContext
        ) implements PreparationState<P> {}

        record WaitingForLazySourceResponse<P>(
            OutstandingOperationRegistry.Registration registration
        ) implements PreparationState<P> {}

        record Ready<P>(
            RequestPreparationReady<P> preparation
        ) implements PreparationState<P> {}

        record Cancelled<P>(CancellationException cause) implements PreparationState<P> {}
    }

    private sealed interface TargetServerState<R>
        permits TargetServerState.NotStarted,
            TargetServerState.WaitingForPermit,
            TargetServerState.StartingAttempt,
            TargetServerState.AttemptInProgress,
            TargetServerState.AbortingAttempt,
            TargetServerState.WaitingForRetrySourceResponse,
            TargetServerState.WaitingForRetryTime,
            TargetServerState.Finished,
            TargetServerState.Filtered,
            TargetServerState.Cancelled {

        record NotStarted<R>() implements TargetServerState<R> {}

        record WaitingForPermit<R>() implements TargetServerState<R> {}

        record StartingAttempt<R>(
            int attemptNumber,
            TargetAttemptPermitProvider.Permit permit,
            OutstandingOperationRegistry.Registration registration
        ) implements TargetServerState<R> {}

        record AttemptInProgress<R>(
            int attemptNumber,
            TargetAttemptPermitProvider.Permit permit,
            TargetChannelPort.Attempt<R> attempt,
            OutstandingOperationRegistry.Registration registration
        ) implements TargetServerState<R> {}

        record AbortingAttempt<R>(
            int attemptNumber,
            TargetAttemptPermitProvider.Permit permit,
            TargetChannelPort.Attempt<R> attempt,
            OutstandingOperationRegistry.Registration attemptRegistration,
            OutstandingOperationRegistry.Registration abortRegistration
        ) implements TargetServerState<R> {}

        record WaitingForRetrySourceResponse<R>(
            TargetAttemptOutcome.TargetResponseObtained<R> response,
            OutstandingOperationRegistry.Registration registration
        ) implements TargetServerState<R> {}

        record WaitingForRetryTime<R>(
            ScheduledFuture<?> timer,
            OutstandingOperationRegistry.Registration registration
        ) implements TargetServerState<R> {}

        record Finished<R>(
            TargetAttemptOutcome.TargetResponseObtained<R> response
        ) implements TargetServerState<R> {}

        record Filtered<R>(
            HttpRequestTransformationStatus status
        ) implements TargetServerState<R> {}

        record Cancelled<R>(CancellationException cause) implements TargetServerState<R> {}
    }

    private sealed interface RetrySourceState<F>
        permits RetrySourceState.Unresolved,
            RetrySourceState.Complete,
            RetrySourceState.Unavailable {

        record Unresolved<F>() implements RetrySourceState<F> {}

        record Complete<F>(F response) implements RetrySourceState<F> {}

        record Unavailable<F>() implements RetrySourceState<F> {}
    }

    private sealed interface FinalSourceState<F>
        permits FinalSourceState.Unresolved,
            FinalSourceState.Complete,
            FinalSourceState.Incomplete {

        record Unresolved<F>() implements FinalSourceState<F> {}

        record Complete<F>(
            F response,
            SourceResponseCompletionEvidence completionEvidence
        ) implements FinalSourceState<F> {}

        record Incomplete<F>(String reason) implements FinalSourceState<F> {}
    }

    private sealed interface TupleState
        permits TupleState.NotReady,
            TupleState.Writing,
            TupleState.Durable,
            TupleState.Cancelled {

        record NotReady() implements TupleState {}

        record Writing(
            TupleWriter.LogicalWrite write,
            OutstandingOperationRegistry.Registration registration
        ) implements TupleState {}

        record Durable() implements TupleState {}

        record Cancelled(CancellationException cause) implements TupleState {}
    }

    private sealed interface CancellationState
        permits CancellationState.Active,
            CancellationState.Graceful,
            CancellationState.Forced {

        record Active() implements CancellationState {}

        record Graceful(
            CancellationDeadline deadline,
            CancellationException cause
        ) implements CancellationState {}

        record Forced(CancellationException cause) implements CancellationState {}
    }

    private enum MilestoneState {
        NOT_SUBMITTED,
        SUBMITTED,
        ACCEPTED
    }

    private final Instant nominalTargetTime;
    /** Dropped once the tuple has been handed off, with the other payload-bearing fields below. */
    private S sourceRequest;
    private final IReplayContexts.IRequestContext replayContext;
    private final EventLoop eventLoop;
    private final Clock clock;
    private final LongSupplier nanoTime;
    private final RequestPreparer<S, P, F> preparer;
    private final RetryPolicy<P, R, F> retryPolicy;
    private final int maximumResponseRetries;
    private final TargetChannelPort<P, R> targetChannel;
    private final TupleFactory<S, P, R, F, T> tupleFactory;
    private final TupleWriter<T> tupleWriter;
    private final ResourceReleaser<S, P, R, F> resourceReleaser;
    private final ConnectionCallbacks callbacks;
    private final FatalHandler fatalHandler;
    private final Metrics metrics;
    private final OutstandingOperationRegistry operations;
    private List<TargetAttemptOutcome<R>> attemptHistory = new ArrayList<>();

    private PreparationState<P> preparationState = new PreparationState.Admitted<>();
    private TargetServerState<R> targetServerState = new TargetServerState.NotStarted<>();
    private RetrySourceState<F> retrySourceState = new RetrySourceState.Unresolved<>();
    private FinalSourceState<F> finalSourceState = new FinalSourceState.Unresolved<>();
    private TupleState tupleState = new TupleState.NotReady();
    private CancellationState cancellationState = new CancellationState.Active();
    private MilestoneState turnMilestone = MilestoneState.NOT_SUBMITTED;
    private MilestoneState processingMilestone = MilestoneState.NOT_SUBMITTED;
    private MilestoneState cleanupMilestone = MilestoneState.NOT_SUBMITTED;
    private ScheduledFuture<?> gracefulDeadlineTimer;
    private OutstandingOperationRegistry.Registration retryPermitRegistration;
    private OutstandingOperationRegistry.Registration finalSourceWaitRegistration;
    private IReplayContexts.IScheduledContext retryTimerContext;
    private int nextAttemptNumber = 1;
    private long throttledResponseCount;
    private int firstWriteAttempt;
    private int finalWriteAttempt;
    private boolean resourcesReleased;
    private boolean replayContextClosed;
    private IReplayContexts.ITargetRequestContext targetAttemptContext;
    private IReplayContexts.ITupleHandlingContext tupleContext;

    RequestReplayOwner(
        @NonNull Instant nominalTargetTime,
        @NonNull S sourceRequest,
        @NonNull IReplayContexts.IRequestContext replayContext,
        @NonNull EventLoop eventLoop,
        @NonNull Clock clock,
        @NonNull LongSupplier nanoTime,
        @NonNull RequestPreparer<S, P, F> preparer,
        @NonNull RetryPolicy<P, R, F> retryPolicy,
        @NonNull TargetChannelPort<P, R> targetChannel,
        @NonNull TupleFactory<S, P, R, F, T> tupleFactory,
        @NonNull TupleWriter<T> tupleWriter,
        @NonNull ResourceReleaser<S, P, R, F> resourceReleaser,
        @NonNull ConnectionCallbacks callbacks,
        @NonNull FatalHandler fatalHandler,
        @NonNull Metrics metrics,
        int maximumResponseRetries
    ) {
        if (maximumResponseRetries <= 0) {
            throw new IllegalArgumentException("maximumResponseRetries must be positive");
        }
        this.nominalTargetTime = nominalTargetTime;
        this.sourceRequest = sourceRequest;
        this.replayContext = replayContext;
        this.eventLoop = eventLoop;
        this.clock = clock;
        this.nanoTime = nanoTime;
        this.preparer = preparer;
        this.retryPolicy = retryPolicy;
        this.maximumResponseRetries = maximumResponseRetries;
        this.targetChannel = targetChannel;
        this.tupleFactory = tupleFactory;
        this.tupleWriter = tupleWriter;
        this.resourceReleaser = resourceReleaser;
        this.callbacks = callbacks;
        this.fatalHandler = fatalHandler;
        this.metrics = metrics;
        this.operations = new OutstandingOperationRegistry(
            "request " + requestId(),
            replayContext.getLogicalEnclosingScope()
                .getLogicalEnclosingScope()
                .getRecordId(),
            eventLoop,
            clock,
            fatalHandler::onFatal
        );
    }

    ReplayRequestId requestId() {
        return replayContext.getRequestId();
    }

    private ConnectionProcessingId connectionProcessingId() {
        return replayContext.getConnectionProcessingId();
    }

    private PartitionGenerationId partitionGenerationId() {
        return connectionProcessingId().generation();
    }

    OutstandingOperationRegistry operations() {
        return operations;
    }

    boolean finalTargetWriteWasSubmitted() {
        requireOwnerThread();
        return finalWriteAttempt != 0;
    }

    void beginPreparation() {
        requireOwnerThread();
        if (!(preparationState instanceof PreparationState.Admitted<P>)) {
            impossible(
                "begin preparation",
                new IllegalStateException(
                    "preparation is " + preparationState.getClass().getSimpleName()
                )
            );
            return;
        }
        final boolean needsSource;
        try {
            needsSource = preparer.requiresSourceResponse(sourceRequest);
        } catch (Throwable failure) {
            impossible("request preparation source-response requirement", failure);
            return;
        }
        if (!needsSource) {
            startPreparation(null);
        } else if (retrySourceState instanceof RetrySourceState.Unresolved<F>) {
            preparationState = new PreparationState.WaitingForSourceResponse<>(
                operations.register(
                    partitionGenerationId(),
                    connectionProcessingId(),
                    requestId(),
                    OperationType.RETRY_SOURCE_RESPONSE_WAIT,
                    nominalTargetTime,
                    WaitReason.WAITING_FOR_SOURCE_RESPONSE_BEFORE_PREPARATION
                )
            );
        } else {
            startPreparation(retrySourceForPreparation());
        }
    }

    private RetrySourceResponse<F> retrySourceForPreparation() {
        return retrySourceState instanceof RetrySourceState.Complete<F> complete
            ? new CompleteSourceResponseForRetry<>(complete.response())
            : new SourceResponseUnavailableForRetry<>();
    }

    /** @param sourceResponse null when the preparer does not need the source response */
    private void startPreparation(RetrySourceResponse<F> sourceResponse) {
        var registration = operations.register(
            partitionGenerationId(),
            connectionProcessingId(),
            requestId(),
            OperationType.REQUEST_PREPARATION,
            nominalTargetTime,
            WaitReason.PREPARING
        );
        final PreparationOperation<P> operation;
        var transformationContext = replayContext.createTransformationContext();
        try {
            operation = Objects.requireNonNull(
                preparer.begin(
                    requestId(),
                    sourceRequest,
                    transformationContext,
                    sourceResponse,
                    lazySourceResponse()
                ),
                "request preparer returned no operation"
            );
            preparationState = new PreparationState.Preparing<>(
                operation,
                registration,
                transformationContext
            );
        } catch (Throwable failure) {
            transformationContext.close();
            impossible("request preparation submission", failure);
            return;
        }
        final CompletionStage<RequestPreparationResult<P>> completion;
        try {
            completion = Objects.requireNonNull(
                operation.completion(),
                "request preparation returned no completion stage"
            );
        } catch (Throwable failure) {
            transformationContext.close();
            impossible("request preparation completion", failure);
            return;
        }
        completion.whenComplete((result, failure) ->
            postRequired(
                "request preparation result",
                () -> applyPreparationResult(registration, result, unwrap(failure)),
                rejection -> {
                    transformationContext.close();
                    releaseLatePreparation(result);
                }
            )
        );
    }

    void acceptAttemptPermit(TargetAttemptPermitProvider.Permit permit) {
        requireOwnerThread();
        if (!permit.requestId().equals(requestId())) {
            permit.close();
            impossible(
                "attempt permit delivery",
                new IllegalArgumentException("permit belongs to " + permit.requestId())
            );
            return;
        }
        if (cancellationState instanceof CancellationState.Forced) {
            permit.close();
            return;
        }
        if (cancellationState instanceof CancellationState.Graceful graceful) {
            permit.close();
            if (retryPermitRegistration != null) {
                operations.complete(retryPermitRegistration);
                retryPermitRegistration = null;
            }
            finishTargetTurnWithoutAnotherAttempt(graceful.cause());
            return;
        }
        if (!(targetServerState instanceof TargetServerState.NotStarted<R>)
            && !(targetServerState instanceof TargetServerState.WaitingForPermit<R>)) {
            permit.close();
            impossible(
                "attempt permit delivery",
                new IllegalStateException(
                    "target server state is "
                        + targetServerState.getClass().getSimpleName()
                )
            );
            return;
        }
        log.atDebug()
            .setMessage("event=target_permit_delivered request={}")
            .addArgument(this::requestId)
            .log();
        startAttempt(permit);
    }

    void beginFilteredTurn() {
        requireOwnerThread();
        if (!(preparationState instanceof PreparationState.Ready<P> ready)
            || !ready.preparation().transformationStatus().isSkipped()
            || !(targetServerState instanceof TargetServerState.NotStarted<R>)) {
            impossible(
                "filtered target turn",
                new IllegalStateException("request is not ready for a filtered target turn")
            );
            return;
        }
        targetServerState = new TargetServerState.Filtered<>(
            ready.preparation().transformationStatus()
        );
        emitConnectionTurnFinished(ConnectionTurnCompletion.TARGET_WORK_FINISHED);
        tryStartTuple();
    }

    /**
     * Intake reports a complete response to the retry state just before the final state, so either one supplies it.
     * A closed or expired retry window does not resolve it: the final response can still arrive.
     */
    private boolean lazySourceResponseResolved() {
        return retrySourceState instanceof RetrySourceState.Complete<F>
            || !(finalSourceState instanceof FinalSourceState.Unresolved<F>);
    }

    private Supplier<F> lazySourceResponse() {
        if (finalSourceState instanceof FinalSourceState.Complete<F> complete) {
            return complete::response;
        }
        if (retrySourceState instanceof RetrySourceState.Complete<F> complete) {
            return complete::response;
        }
        if (finalSourceState instanceof FinalSourceState.Incomplete<F>) {
            return () -> null;
        }
        return () -> { throw new SourceResponsePendingException(); };
    }

    private void resumePreparationAfterLazySourceResponse() {
        if (preparationState instanceof PreparationState.WaitingForLazySourceResponse<P> waiting) {
            operations.complete(waiting.registration());
            preparationState = new PreparationState.Admitted<>();
            beginPreparation();
        }
    }

    void retrySourceResponseComplete(F response) {
        requireOwnerThread();
        if (!(retrySourceState instanceof RetrySourceState.Unresolved<F>)) {
            impossible(
                "complete retry source response",
                new IllegalStateException("retry source response was already supplied")
            );
            return;
        }
        retrySourceState = new RetrySourceState.Complete<>(response);
        sourceResponseChanged();
    }

    void sourceResponseUnavailableForRetry() {
        requireOwnerThread();
        if (!(retrySourceState instanceof RetrySourceState.Unresolved<F>)) {
            impossible(
                "source response unavailable for retry",
                new IllegalStateException("retry source response was already supplied")
            );
            return;
        }
        retrySourceState = new RetrySourceState.Unavailable<>();
        sourceResponseChanged();
    }

    void finalSourceResponseComplete(
        F response,
        SourceResponseCompletionEvidence completionEvidence
    ) {
        requireOwnerThread();
        if (finalSourceState instanceof FinalSourceState.Unresolved<F>) {
            finalSourceState = new FinalSourceState.Complete<>(response, completionEvidence);
        } else {
            impossible(
                "complete final source response",
                new IllegalStateException("final source response was already supplied")
            );
            return;
        }
        sourceResponseChanged();
    }

    void finalSourceResponseIncomplete(String reason) {
        requireOwnerThread();
        if (!(finalSourceState instanceof FinalSourceState.Unresolved<F>)) {
            impossible(
                "incomplete final source response",
                new IllegalStateException("final source response was already supplied")
            );
            return;
        }
        finalSourceState = new FinalSourceState.Incomplete<>(reason);
        sourceResponseChanged();
    }

    void gracefulCancel(CancellationDeadline deadline, CancellationException cause) {
        requireOwnerThread();
        switch (cancellationState) {
            case CancellationState.Active ignored ->
                cancellationState = new CancellationState.Graceful(deadline, cause);
            case CancellationState.Graceful graceful -> {
                if (graceful.deadline().remainingNanos(nanoTime.getAsLong())
                    <= deadline.remainingNanos(nanoTime.getAsLong())) {
                    return;
                }
                cancellationState = new CancellationState.Graceful(deadline, cause);
            }
            case CancellationState.Forced ignored -> {
                return;
            }
        }
        if (!finalTargetWriteWasSubmitted() && !wasIntentionallyFiltered()) {
            forceCancel(cause);
            return;
        }
        scheduleGracefulDeadline(deadline, cause);
    }

    private boolean wasIntentionallyFiltered() {
        return targetServerState instanceof TargetServerState.Filtered<R>
            || (preparationState instanceof PreparationState.Ready<P> ready
                && ready.preparation().transformationStatus().isSkipped());
    }

    void forceCancel(CancellationException cause) {
        requireOwnerThread();
        if (cancellationState instanceof CancellationState.Forced) {
            return;
        }
        if (tupleState instanceof TupleState.Durable) {
            cancelGracefulDeadline();
            tryEmitProcessingFinished();
            return;
        }
        cancellationState = new CancellationState.Forced(cause);
        cancelGracefulDeadline();
        cancelPreparation(cause);
        cancelTargetWork(cause);
        cancelTuple(cause);
        cancelFinalSourceWait();
        tryEmitCleanup();
    }

    private void applyPreparationResult(
        OutstandingOperationRegistry.Registration registration,
        RequestPreparationResult<P> result,
        Throwable failure
    ) {
        requireOwnerThread();
        var matchingPreparation =
            preparationState instanceof PreparationState.Preparing<P> preparing
                && preparing.registration() == registration
                    ? preparing
                    : null;
        if (failure instanceof SourceResponsePendingException && matchingPreparation != null) {
            matchingPreparation.replayContext().close();
            operations.complete(registration);
            preparationState = new PreparationState.Admitted<>();
            if (cancellationState instanceof CancellationState.Forced forced) {
                preparationState = new PreparationState.Cancelled<>(forced.cause());
                tryEmitCleanup();
            } else if (lazySourceResponseResolved()) {
                beginPreparation();
            } else {
                var wait = operations.register(partitionGenerationId(), connectionProcessingId(), requestId(),
                    OperationType.REQUEST_PREPARATION, nominalTargetTime, WaitReason.WAITING_FOR_FINAL_SOURCE_RESPONSE);
                preparationState = new PreparationState.WaitingForLazySourceResponse<>(wait);
            }
            return;
        }
        if (failure != null) {
            if (matchingPreparation != null) {
                matchingPreparation.replayContext().close();
            }
            impossible("request preparation exceptional completion", failure);
            return;
        }
        if (result == null) {
            if (matchingPreparation != null) {
                matchingPreparation.replayContext().close();
            }
            impossible(
                "request preparation completion",
                new NullPointerException("request preparation completed without a result")
            );
            return;
        }
        if (matchingPreparation == null) {
            releaseLatePreparation(result);
            if (!(preparationState instanceof PreparationState.Cancelled<P>)) {
                impossible(
                    "request preparation completion",
                    new IllegalStateException(
                        "preparation is " + preparationState.getClass().getSimpleName()
                    )
                );
            }
            return;
        }
        matchingPreparation.replayContext().close();
        switch (result) {
            case RequestPreparationReady<P> ready -> {
                if (cancellationState instanceof CancellationState.Forced forced) {
                    preparationState = new PreparationState.Ready<>(ready);
                    operations.complete(registration);
                    closePreparedOnly();
                    preparationState = new PreparationState.Cancelled<>(forced.cause());
                    tryEmitCleanup();
                    return;
                }
                preparationState = new PreparationState.Ready<>(ready);
                deliverRequired(
                    registration,
                    "preparation readiness",
                    () -> callbacks.preparationFinished(requestId(), result),
                    this::tryStartTuple
                );
            }
            case RequestPreparationCancelled<P> cancelled -> {
                preparationState = new PreparationState.Cancelled<>(cancelled.cause());
                operations.complete(registration);
                if (!(cancellationState instanceof CancellationState.Forced)) {
                    impossible(
                        "unexpected preparation cancellation",
                        cancelled.cause()
                    );
                    return;
                }
                tryEmitCleanup();
            }
        }
    }

    private void startAttempt(TargetAttemptPermitProvider.Permit permit) {
        if (!(preparationState instanceof PreparationState.Ready<P> ready)) {
            permit.close();
            impossible(
                "target attempt start",
                new IllegalStateException(
                    "preparation is " + preparationState.getClass().getSimpleName()
                )
            );
            return;
        }
        var transformationStatus = ready.preparation().transformationStatus();
        if (!(transformationStatus.isCompleted() || transformationStatus.isError())) {
            permit.close();
            impossible(
                "target attempt start",
                new IllegalStateException("filtered request received a target-attempt permit")
            );
            return;
        }
        var attemptNumber = nextAttemptNumber++;
        retryPolicy.targetAttemptStarted(attemptNumber);
        var registration = operations.register(
            partitionGenerationId(),
            connectionProcessingId(),
            requestId(),
            OperationType.TARGET_ATTEMPT,
            nominalTargetTime,
            WaitReason.WAITING_FOR_TARGET
        );
        targetServerState = new TargetServerState.StartingAttempt<>(
            attemptNumber,
            permit,
            registration
        );
        log.atDebug()
            .setMessage("event=target_attempt_started request={} attempt={}")
            .addArgument(this::requestId)
            .addArgument(attemptNumber)
            .log();
        var currentTargetAttemptContext = replayContext.createTargetRequestContext();
        targetAttemptContext = currentTargetAttemptContext;
        final TargetChannelPort.Attempt<R> attempt;
        try {
            attempt = Objects.requireNonNull(
                targetChannel.startAttempt(
                    new TargetChannelPort.AttemptInput<>(
                        attemptNumber,
                        ready.preparation().value(),
                        currentTargetAttemptContext,
                        new TargetChannelPort.WriteMilestoneListener() {
                            @Override
                            public void firstTargetWriteSubmitted(int reportedAttempt) {
                                observeFirstWrite(reportedAttempt);
                            }

                            @Override
                            public void finalTargetWriteSubmitted(int reportedAttempt) {
                                observeFinalWrite(reportedAttempt);
                            }
                        }
                    )
                ),
                "target channel returned no attempt"
            );
        } catch (Throwable failure) {
            closeTargetAttemptContext();
            permit.close();
            impossible("target attempt submission", failure);
            return;
        }
        targetServerState = new TargetServerState.AttemptInProgress<>(
            attemptNumber,
            permit,
            attempt,
            registration
        );
        final CompletionStage<TargetAttemptOutcome<R>> outcome;
        try {
            outcome = Objects.requireNonNull(
                attempt.outcome(),
                "target attempt returned no outcome stage"
            );
        } catch (Throwable failure) {
            closeTargetAttemptContext();
            permit.close();
            impossible("target attempt outcome registration", failure);
            return;
        }
        outcome.whenComplete((result, failure) ->
            postRequired(
                "target attempt outcome",
                () -> applyTargetAttemptOutcome(
                    attemptNumber,
                    registration,
                    result,
                    unwrap(failure)
                ),
                rejection -> {
                    currentTargetAttemptContext.close();
                    permit.close();
                }
            )
        );
    }

    private void observeFirstWrite(int attemptNumber) {
        postRequired(
            "first target write",
            () -> {
                validateAttemptMilestone(attemptNumber, "first target write");
                if (firstWriteAttempt == 0) {
                    firstWriteAttempt = attemptNumber;
                    var registration = operations.register(
                        partitionGenerationId(),
                        connectionProcessingId(),
                        requestId(),
                        OperationType.TARGET_WRITE_MILESTONE,
                        nominalTargetTime,
                        WaitReason.WAITING_FOR_RECEIVER
                    );
                    deliverRequired(
                        registration,
                        "first target write",
                        () -> callbacks.firstTargetWriteSubmitted(requestId()),
                        () -> {}
                    );
                } else if (firstWriteAttempt == attemptNumber) {
                    impossible(
                        "first target write",
                        new IllegalStateException(
                            "first target write was submitted more than once"
                        )
                    );
                }
            },
            ignored -> {}
        );
    }

    private void observeFinalWrite(int attemptNumber) {
        postRequired(
            "final target write",
            () -> {
                validateAttemptMilestone(attemptNumber, "final target write");
                if (firstWriteAttempt == 0) {
                    impossible(
                        "final target write",
                        new IllegalStateException(
                            "final target write arrived before first target write"
                        )
                    );
                    return;
                }
                if (finalWriteAttempt == 0) {
                    finalWriteAttempt = attemptNumber;
                    var registration = operations.register(
                        partitionGenerationId(),
                        connectionProcessingId(),
                        requestId(),
                        OperationType.TARGET_WRITE_MILESTONE,
                        nominalTargetTime,
                        WaitReason.WAITING_FOR_RECEIVER
                    );
                    deliverRequired(
                        registration,
                        "final target write",
                        () -> callbacks.finalTargetWriteSubmitted(requestId()),
                        () -> {}
                    );
                } else if (finalWriteAttempt == attemptNumber) {
                    impossible(
                        "final target write",
                        new IllegalStateException(
                            "final target write was submitted more than once"
                        )
                    );
                }
            },
            ignored -> {}
        );
    }

    private void validateAttemptMilestone(int attemptNumber, String operation) {
        var activeAttempt = switch (targetServerState) {
            case TargetServerState.StartingAttempt<R> starting -> starting.attemptNumber();
            case TargetServerState.AttemptInProgress<R> active -> active.attemptNumber();
            case TargetServerState.AbortingAttempt<R> aborting -> aborting.attemptNumber();
            default -> -1;
        };
        if (activeAttempt != attemptNumber) {
            impossible(
                operation,
                new IllegalStateException(
                    "write milestone for attempt "
                        + attemptNumber
                        + " while active attempt is "
                        + activeAttempt
                )
            );
        }
    }

    private void applyTargetAttemptOutcome(
        int attemptNumber,
        OutstandingOperationRegistry.Registration registration,
        TargetAttemptOutcome<R> outcome,
        Throwable failure
    ) {
        requireOwnerThread();
        if (targetServerState instanceof TargetServerState.AbortingAttempt<R> aborting
            && aborting.attemptNumber() == attemptNumber) {
            return;
        }
        if (!(targetServerState instanceof TargetServerState.AttemptInProgress<R> active)
            || active.attemptNumber() != attemptNumber
            || active.registration() != registration) {
            if (targetServerState instanceof TargetServerState.Cancelled<R>) {
                return;
            }
            impossible(
                "target attempt outcome",
                new IllegalStateException("target attempt outcome has no active attempt")
            );
            return;
        }
        if (failure != null) {
            closeTargetAttemptContext();
            active.permit().close();
            impossible("target attempt exceptional completion", failure);
            return;
        }
        if (outcome == null) {
            closeTargetAttemptContext();
            active.permit().close();
            impossible(
                "target attempt completion",
                new NullPointerException("target attempt completed without an outcome")
            );
            return;
        }
        if (outcome instanceof TargetAttemptOutcome.TargetResponseObtained<R>
            && finalWriteAttempt == 0) {
            closeTargetAttemptContext();
            active.permit().close();
            impossible(
                "target response before final write",
                new IllegalStateException(
                    "target response arrived before FinalTargetWriteSubmitted"
                )
            );
            return;
        }
        attemptHistory.add(outcome);
        closeTargetAttemptContext();
        active.permit().close();
        operations.complete(registration);
        log.atDebug()
            .setMessage("event=target_attempt_completed request={} attempt={} outcome={}")
            .addArgument(this::requestId)
            .addArgument(attemptNumber)
            .addArgument(() -> outcome instanceof TargetAttemptOutcome.TargetResponseObtained<?>
                ? "response"
                : "no_response")
            .log();
        switch (outcome) {
            case TargetAttemptOutcome.NoTargetResponseObtained<R> noResponse -> {
                metrics.targetAttemptWithoutResponse(noResponse.diagnostic().kind());
                log.atDebug()
                    .setMessage(
                        "event=target_response_unavailable request={} kind={} completed_attempts={}"
                    )
                    .addArgument(this::requestId)
                    .addArgument(() ->
                        noResponse.diagnostic().kind().name().toLowerCase(Locale.ROOT)
                    )
                    .addArgument(attemptHistory::size)
                    .log();
                scheduleRetry();
            }
            case TargetAttemptOutcome.TargetResponseObtained<R> obtained ->
                evaluateTargetResponse(obtained);
        }
    }

    private void evaluateTargetResponse(
        TargetAttemptOutcome.TargetResponseObtained<R> response
    ) {
        final boolean needsSource;
        try {
            needsSource = retryPolicy.requiresSourceResponse(
                preparedRequestForRetry(),
                response.response()
            );
        } catch (Throwable failure) {
            impossible("retry source-response requirement", failure);
            return;
        }
        if (needsSource && retrySourceState instanceof RetrySourceState.Unresolved<F>) {
            var registration = operations.register(
                partitionGenerationId(),
                connectionProcessingId(),
                requestId(),
                OperationType.RETRY_SOURCE_RESPONSE_WAIT,
                nominalTargetTime,
                WaitReason.WAITING_FOR_RETRY_SOURCE_RESPONSE
            );
            targetServerState = new TargetServerState.WaitingForRetrySourceResponse<>(
                response,
                registration
            );
            return;
        }
        applyRetryDecision(response);
    }

    private void applyRetryDecision(
        TargetAttemptOutcome.TargetResponseObtained<R> response
    ) {
        var source = switch (retrySourceState) {
            case RetrySourceState.Complete<F> complete ->
                new CompleteSourceResponseForRetry<>(complete.response());
            case RetrySourceState.Unavailable<F> ignored ->
                new SourceResponseUnavailableForRetry<F>();
            case RetrySourceState.Unresolved<F> ignored ->
                new SourceResponseUnavailableForRetry<F>();
        };
        final RetryDecision decision;
        try {
            decision = Objects.requireNonNull(
                retryPolicy.decide(
                    preparedRequestForRetry(),
                    response.response(),
                    source
                ),
                "retry policy returned no decision"
            );
        } catch (Throwable failure) {
            impossible("retry decision", failure);
            return;
        }
        log.atDebug()
            .setMessage(
                "event=target_retry_decided request={} decision={} response_attempts={} "
                    + "completed_attempts={}"
            )
            .addArgument(this::requestId)
            .addArgument(() -> switch (decision) {
                case RetryDecision.RetryRequired ignored -> "retry";
                case RetryDecision.ThrottledRetryRequired ignored -> "throttled_retry";
                case RetryDecision.TargetServerAttemptsFinished ignored -> "finish";
            })
            .addArgument(this::responseAttemptCount)
            .addArgument(attemptHistory::size)
            .log();
        switch (decision) {
            case RetryDecision.ThrottledRetryRequired ignored -> {
                throttledResponseCount++;
                scheduleRetry();
            }
            case RetryDecision.RetryRequired ignored -> {
                if (responseAttemptCount() - throttledResponseCount > maximumResponseRetries) {
                    metrics.targetRetriesExhausted();
                    log.atDebug()
                        .setMessage(
                            "event=target_retries_exhausted request={} response_attempts={} "
                                + "maximum_response_retries={}"
                        )
                        .addArgument(this::requestId)
                        .addArgument(this::responseAttemptCount)
                        .addArgument(maximumResponseRetries)
                        .log();
                    targetServerState = new TargetServerState.Finished<>(response);
                    emitConnectionTurnFinished(
                        ConnectionTurnCompletion.TARGET_WORK_FINISHED
                    );
                    tryStartTuple();
                } else {
                    scheduleRetry();
                }
            }
            case RetryDecision.TargetServerAttemptsFinished ignored -> {
                targetServerState = new TargetServerState.Finished<>(response);
                emitConnectionTurnFinished(
                    ConnectionTurnCompletion.TARGET_WORK_FINISHED
                );
                tryStartTuple();
            }
        }
    }

    private long responseAttemptCount() {
        return attemptHistory.stream()
            .filter(TargetAttemptOutcome.TargetResponseObtained.class::isInstance)
            .count();
    }

    private P preparedRequestForRetry() {
        if (!(preparationState instanceof PreparationState.Ready<P> ready)
            || ready.preparation().value() == null) {
            throw new IllegalStateException(
                "retry evaluation requires a prepared request"
            );
        }
        return ready.preparation().value();
    }

    private void scheduleRetry() {
        if (cancellationState instanceof CancellationState.Forced forced) {
            finishTargetTurnWithoutAnotherAttempt(forced.cause());
            return;
        }
        if (cancellationState instanceof CancellationState.Graceful graceful) {
            finishTargetTurnWithoutAnotherAttempt(graceful.cause());
            return;
        }
        final Duration delay;
        try {
            delay = Objects.requireNonNull(
                retryPolicy.retryDelay(attemptHistory.size()),
                "retry policy returned no delay"
            );
            if (delay.isNegative()) {
                throw new IllegalArgumentException("retry delay must not be negative");
            }
        } catch (Throwable failure) {
            impossible("retry delay", failure);
            return;
        }
        var retryDueTime = clock.instant().plus(delay);
        var registration = operations.register(
            partitionGenerationId(),
            connectionProcessingId(),
            requestId(),
            OperationType.RETRY_TIMER,
            retryDueTime,
            WaitReason.WAITING_FOR_RETRY_TIME
        );
        log.atDebug()
            .setMessage(
                "event=target_retry_scheduled request={} delay_ms={} completed_attempts={}"
            )
            .addArgument(this::requestId)
            .addArgument(delay::toMillis)
            .addArgument(attemptHistory::size)
            .log();
        try {
            retryTimerContext = replayContext.createScheduledContext(
                retryDueTime
            );
            var timer = eventLoop.schedule(
                () -> retryTimerFired(registration),
                delay.toNanos(),
                TimeUnit.NANOSECONDS
            );
            targetServerState = new TargetServerState.WaitingForRetryTime<>(
                timer,
                registration
            );
        } catch (Throwable failure) {
            closeRetryTimerContext();
            impossible("retry timer submission", failure);
        }
    }

    private void retryTimerFired(OutstandingOperationRegistry.Registration registration) {
        requireOwnerThread();
        if (!(targetServerState instanceof TargetServerState.WaitingForRetryTime<R> waiting)
            || waiting.registration() != registration) {
            impossible(
                "retry timer",
                new IllegalStateException("retry timer fired from a non-waiting state")
            );
            return;
        }
        closeRetryTimerContext();
        if (cancellationState instanceof CancellationState.Forced forced) {
            operations.complete(registration);
            finishTargetTurnWithoutAnotherAttempt(forced.cause());
            return;
        }
        if (cancellationState instanceof CancellationState.Graceful graceful) {
            operations.complete(registration);
            finishTargetTurnWithoutAnotherAttempt(graceful.cause());
            return;
        }
        targetServerState = new TargetServerState.WaitingForPermit<>();
        operations.complete(registration);
        retryPermitRegistration = operations.register(
            partitionGenerationId(),
            connectionProcessingId(),
            requestId(),
            OperationType.PERMIT_ACQUISITION,
            nominalTargetTime,
            WaitReason.WAITING_FOR_PERMIT
        );
        final CompletionStage<Void> delivery;
        try {
            delivery = Objects.requireNonNull(
                callbacks.requestAttemptPermit(requestId()),
                "connection owner returned no retry-permit delivery"
            );
        } catch (Throwable failure) {
            impossible("retry permit request", failure);
            return;
        }
        delivery.whenComplete((ignored, failure) ->
            postRequired(
                "retry permit delivery",
                () -> {
                    if (failure != null) {
                        impossible("retry permit delivery", unwrap(failure));
                        return;
                    }
                    if (retryPermitRegistration != null) {
                        operations.complete(retryPermitRegistration);
                        retryPermitRegistration = null;
                    }
                },
                ignoredFailure -> {}
            )
        );
    }

    private void finishTargetTurnWithoutAnotherAttempt(CancellationException cause) {
        targetServerState = new TargetServerState.Cancelled<>(cause);
        emitConnectionTurnFinished(
            ConnectionTurnCompletion.CANCELLATION_ENDED_STARTED_TURN
        );
        if (cancellationState instanceof CancellationState.Forced) {
            tryEmitCleanup();
        } else {
            forceCancel(cause);
        }
    }

    private void sourceResponseChanged() {
        if (lazySourceResponseResolved()) {
            resumePreparationAfterLazySourceResponse();
        }
        if (preparationState instanceof PreparationState.WaitingForSourceResponse<P> waiting
            && !(retrySourceState instanceof RetrySourceState.Unresolved<F>)) {
            operations.complete(waiting.registration());
            startPreparation(retrySourceForPreparation());
        }
        if (targetServerState
            instanceof TargetServerState.WaitingForRetrySourceResponse<R> waiting) {
            operations.complete(waiting.registration());
            applyRetryDecision(waiting.response());
        }
        if (finalSourceWaitRegistration != null
            && !(finalSourceState instanceof FinalSourceState.Unresolved<F>)) {
            operations.complete(finalSourceWaitRegistration);
            finalSourceWaitRegistration = null;
        }
        tryStartTuple();
    }

    private void emitConnectionTurnFinished(ConnectionTurnCompletion completion) {
        if (turnMilestone != MilestoneState.NOT_SUBMITTED) {
            impossible(
                "connection-turn completion",
                new IllegalStateException("connection-turn completion was emitted twice")
            );
            return;
        }
        turnMilestone = MilestoneState.SUBMITTED;
        var registration = operations.register(
            partitionGenerationId(),
            connectionProcessingId(),
            requestId(),
            OperationType.REQUIRED_DELIVERY,
            nominalTargetTime,
            WaitReason.WAITING_FOR_RECEIVER
        );
        deliverRequired(
            registration,
            "connection-turn completion",
            () -> callbacks.connectionTurnFinished(requestId(), completion),
            () -> {
                turnMilestone = MilestoneState.ACCEPTED;
                tryEmitProcessingFinished();
                tryEmitCleanup();
            }
        );
    }

    private void tryStartTuple() {
        if (!(tupleState instanceof TupleState.NotReady)
            || !(preparationState instanceof PreparationState.Ready<P> ready)) {
            return;
        }
        final TargetAttemptOutcome.TargetResponseObtained<R> terminalTargetResponse;
        switch (targetServerState) {
            case TargetServerState.Finished<R> finished ->
                terminalTargetResponse = finished.response();
            case TargetServerState.Filtered<R> ignored ->
                terminalTargetResponse = null;
            default -> {
                return;
            }
        }
        final FinalSourceResponse<F> finalResponse;
        switch (finalSourceState) {
            case FinalSourceState.Unresolved<F> ignored -> {
                if (finalSourceWaitRegistration == null) {
                    finalSourceWaitRegistration = operations.register(
                        partitionGenerationId(),
                        connectionProcessingId(),
                        requestId(),
                        OperationType.FINAL_SOURCE_RESPONSE_WAIT,
                        nominalTargetTime,
                        WaitReason.WAITING_FOR_FINAL_SOURCE_RESPONSE
                    );
                }
                return;
            }
            case FinalSourceState.Complete<F> complete ->
                finalResponse = new CompleteFinalSourceResponse<>(
                    complete.response(),
                    complete.completionEvidence()
                );
            case FinalSourceState.Incomplete<F> incomplete ->
                finalResponse = new IncompleteFinalSourceResponse<>(incomplete.reason());
        }
        final T tuple;
        var currentTupleContext = replayContext.createTupleContext();
        tupleContext = currentTupleContext;
        try {
            tuple = Objects.requireNonNull(
                tupleFactory.create(
                    currentTupleContext,
                    new RequestResult<>(
                        requestId(),
                        sourceRequest,
                        ready.preparation().value(),
                        ready.preparation().transformationStatus(),
                        attemptHistory,
                        terminalTargetResponse,
                        finalResponse
                    )
                ),
                "tuple factory returned no tuple"
            );
        } catch (Throwable failure) {
            closeTupleContext();
            impossible("tuple construction", failure);
            return;
        }
        var registration = operations.register(
            partitionGenerationId(),
            connectionProcessingId(),
            requestId(),
            OperationType.TUPLE_DURABILITY,
            nominalTargetTime,
            WaitReason.WAITING_FOR_TUPLE_DURABILITY
        );
        final TupleWriter.LogicalWrite write;
        try {
            write = Objects.requireNonNull(
                tupleWriter.write(
                    new TupleWriter.WriteTuple<>(tupleContext, tuple)
                ),
                "tuple writer returned no logical write"
            );
        } catch (Throwable failure) {
            closeTupleContext();
            impossible("logical tuple write", failure);
            return;
        }
        tupleState = new TupleState.Writing(write, registration);
        final CompletionStage<Void> handedOff;
        try {
            handedOff = Objects.requireNonNull(write.handedOff(), "tuple writer returned no hand-off stage");
        } catch (Throwable failure) {
            closeTupleContext();
            impossible("logical tuple write hand-off", failure);
            return;
        }
        handedOff.whenComplete((ignored, failure) -> {
            if (failure == null) {
                postRequired("tuple hand-off", this::dropPayloadsAfterTupleHandOff, ignoredFailure -> {});
            }
        });
        final CompletionStage<TupleWriteResult> completion;
        try {
            completion = Objects.requireNonNull(
                write.completion(),
                "tuple writer returned no completion stage"
            );
        } catch (Throwable failure) {
            closeTupleContext();
            impossible("logical tuple write completion", failure);
            return;
        }
        completion.whenComplete((result, failure) ->
            postRequired(
                "tuple write result",
                () -> applyTupleResult(registration, result, unwrap(failure)),
                ignored -> currentTupleContext.close()
            )
        );
    }

    private void applyTupleResult(
        OutstandingOperationRegistry.Registration registration,
        TupleWriteResult result,
        Throwable failure
    ) {
        requireOwnerThread();
        if (!(tupleState instanceof TupleState.Writing writing)
            || writing.registration() != registration) {
            impossible(
                "tuple write completion",
                new IllegalStateException("tuple completion arrived before tuple writing")
            );
            return;
        }
        if (failure != null) {
            closeTupleContext();
            impossible("tuple write exceptional completion", failure);
            return;
        }
        if (result == null) {
            closeTupleContext();
            impossible(
                "tuple write completion",
                new NullPointerException("tuple writer completed without a typed result")
            );
            return;
        }
        switch (result) {
            case TupleWriter.TupleDurable ignored -> {
                closeTupleContext();
                tupleState = new TupleState.Durable();
                releaseRequestResources();
                operations.complete(registration);
                tryEmitProcessingFinished();
                tryEmitCleanup();
            }
            case TupleWriteCancelled cancelled -> {
                closeTupleContext();
                tupleState = new TupleState.Cancelled(cancelled.cause());
                if (!(cancellationState instanceof CancellationState.Forced)) {
                    impossible("unexpected tuple cancellation", cancelled.cause());
                    return;
                }
                releaseRequestResources();
                operations.complete(registration);
                tryEmitCleanup();
            }
        }
    }

    private void tryEmitProcessingFinished() {
        if (!(tupleState instanceof TupleState.Durable)
            || turnMilestone != MilestoneState.ACCEPTED
            || processingMilestone != MilestoneState.NOT_SUBMITTED
            || cancellationState instanceof CancellationState.Forced) {
            return;
        }
        processingMilestone = MilestoneState.SUBMITTED;
        var registration = operations.register(
            partitionGenerationId(),
            connectionProcessingId(),
            requestId(),
            OperationType.REQUIRED_DELIVERY,
            nominalTargetTime,
            WaitReason.WAITING_FOR_RECEIVER
        );
        deliverRequired(
            registration,
            "request-processing completion",
            () -> callbacks.requestProcessingFinished(requestId()),
            () -> {
                processingMilestone = MilestoneState.ACCEPTED;
                cancelGracefulDeadline();
                closeReplayContext();
            }
        );
    }

    private void cancelPreparation(CancellationException cause) {
        switch (preparationState) {
            case PreparationState.Admitted<P> ignored ->
                preparationState = new PreparationState.Cancelled<>(cause);
            case PreparationState.WaitingForSourceResponse<P> waiting -> {
                operations.complete(waiting.registration());
                preparationState = new PreparationState.Cancelled<>(cause);
            }
            case PreparationState.Preparing<P> preparing -> {
                try {
                    preparing.operation().cancel(cause);
                } catch (Throwable failure) {
                    impossible("request preparation cancellation", failure);
                }
            }
            case PreparationState.WaitingForLazySourceResponse<P> waiting -> {
                operations.complete(waiting.registration());
                preparationState = new PreparationState.Cancelled<>(cause);
            }
            case PreparationState.Ready<P> ignored -> {}
            case PreparationState.Cancelled<P> ignored -> {}
        }
    }

    private void cancelTargetWork(CancellationException cause) {
        switch (targetServerState) {
            case TargetServerState.NotStarted<R> ignored ->
                targetServerState = new TargetServerState.Cancelled<>(cause);
            case TargetServerState.WaitingForPermit<R> ignored -> {
                callbacks.cancelAttemptPermit(requestId(), cause);
                targetServerState = new TargetServerState.Cancelled<>(cause);
                if (retryPermitRegistration != null) {
                    operations.complete(retryPermitRegistration);
                    retryPermitRegistration = null;
                }
                emitConnectionTurnFinished(
                    ConnectionTurnCompletion.CANCELLATION_ENDED_STARTED_TURN
                );
            }
            case TargetServerState.StartingAttempt<R> starting -> {
                closeTargetAttemptContext();
                starting.permit().close();
                operations.complete(starting.registration());
                targetServerState = new TargetServerState.Cancelled<>(cause);
                emitConnectionTurnFinished(
                    ConnectionTurnCompletion.CANCELLATION_ENDED_STARTED_TURN
                );
            }
            case TargetServerState.AttemptInProgress<R> active ->
                abortAttempt(active, cause);
            case TargetServerState.AbortingAttempt<R> ignored -> {}
            case TargetServerState.WaitingForRetrySourceResponse<R> waiting -> {
                operations.complete(waiting.registration());
                targetServerState = new TargetServerState.Cancelled<>(cause);
                emitConnectionTurnFinished(
                    ConnectionTurnCompletion.CANCELLATION_ENDED_STARTED_TURN
                );
            }
            case TargetServerState.WaitingForRetryTime<R> waiting -> {
                waiting.timer().cancel(false);
                closeRetryTimerContext();
                operations.complete(waiting.registration());
                targetServerState = new TargetServerState.Cancelled<>(cause);
                emitConnectionTurnFinished(
                    ConnectionTurnCompletion.CANCELLATION_ENDED_STARTED_TURN
                );
            }
            case TargetServerState.Finished<R> ignored -> {}
            case TargetServerState.Filtered<R> ignored -> {}
            case TargetServerState.Cancelled<R> ignored -> {}
        }
    }

    private void abortAttempt(
        TargetServerState.AttemptInProgress<R> active,
        CancellationException cause
    ) {
        var abortRegistration = operations.register(
            partitionGenerationId(),
            connectionProcessingId(),
            requestId(),
            OperationType.CANCELLATION_CLEANUP,
            nominalTargetTime,
            WaitReason.WAITING_FOR_CHANNEL_TEARDOWN
        );
        targetServerState = new TargetServerState.AbortingAttempt<>(
            active.attemptNumber(),
            active.permit(),
            active.attempt(),
            active.registration(),
            abortRegistration
        );
        final CompletionStage<Void> abort;
        try {
            abort = Objects.requireNonNull(
                active.attempt().abort(cause),
                "target attempt abort returned no completion stage"
            );
        } catch (Throwable failure) {
            closeTargetAttemptContext();
            active.permit().close();
            impossible("target attempt abort", failure);
            return;
        }
        var currentTargetAttemptContext = targetAttemptContext;
        abort.whenComplete((ignored, failure) ->
            postRequired(
                "target attempt abort completion",
                () -> finishAbortedAttempt(active.attemptNumber(), cause, unwrap(failure)),
                rejection -> {
                    if (currentTargetAttemptContext != null) {
                        currentTargetAttemptContext.close();
                    }
                    active.permit().close();
                }
            )
        );
    }

    private void finishAbortedAttempt(
        int attemptNumber,
        CancellationException cause,
        Throwable failure
    ) {
        if (!(targetServerState instanceof TargetServerState.AbortingAttempt<R> aborting)
            || aborting.attemptNumber() != attemptNumber) {
            impossible(
                "target attempt abort completion",
                new IllegalStateException("abort completion has no active aborted attempt")
            );
            return;
        }
        if (failure != null) {
            closeTargetAttemptContext();
            aborting.permit().close();
            impossible("target channel teardown", failure);
            return;
        }
        closeTargetAttemptContext();
        aborting.permit().close();
        operations.complete(aborting.attemptRegistration());
        operations.complete(aborting.abortRegistration());
        targetServerState = new TargetServerState.Cancelled<>(cause);
        emitConnectionTurnFinished(
            ConnectionTurnCompletion.CANCELLATION_ENDED_STARTED_TURN
        );
        tryEmitCleanup();
    }

    private void cancelTuple(CancellationException cause) {
        switch (tupleState) {
            case TupleState.NotReady ignored ->
                tupleState = new TupleState.Cancelled(cause);
            case TupleState.Writing writing -> writing.write().cancel(cause);
            case TupleState.Durable ignored -> {}
            case TupleState.Cancelled ignored -> {}
        }
    }

    private void cancelFinalSourceWait() {
        if (finalSourceWaitRegistration != null) {
            operations.complete(finalSourceWaitRegistration);
            finalSourceWaitRegistration = null;
        }
    }

    private void closeTargetAttemptContext() {
        if (targetAttemptContext != null) {
            targetAttemptContext.close();
            targetAttemptContext = null;
        }
    }

    private void closeTupleContext() {
        if (tupleContext != null) {
            tupleContext.close();
            tupleContext = null;
        }
    }

    private void closeRetryTimerContext() {
        if (retryTimerContext != null) {
            retryTimerContext.close();
            retryTimerContext = null;
        }
    }

    private void closeReplayContext() {
        if (!replayContextClosed) {
            replayContextClosed = true;
            replayContext.close();
        }
    }

    private void tryEmitCleanup() {
        if (!(cancellationState instanceof CancellationState.Forced forced)
            || cleanupMilestone != MilestoneState.NOT_SUBMITTED
            || preparationState instanceof PreparationState.Preparing<P>
            || targetServerState instanceof TargetServerState.StartingAttempt<R>
            || targetServerState instanceof TargetServerState.AttemptInProgress<R>
            || targetServerState instanceof TargetServerState.AbortingAttempt<R>
            || targetServerState instanceof TargetServerState.WaitingForPermit<R>
            || targetServerState instanceof TargetServerState.WaitingForRetrySourceResponse<R>
            || targetServerState instanceof TargetServerState.WaitingForRetryTime<R>
            || tupleState instanceof TupleState.Writing
            || turnMilestone == MilestoneState.SUBMITTED) {
            return;
        }
        releaseRequestResources();
        cleanupMilestone = MilestoneState.SUBMITTED;
        var registration = operations.register(
            partitionGenerationId(),
            connectionProcessingId(),
            requestId(),
            OperationType.REQUIRED_DELIVERY,
            nominalTargetTime,
            WaitReason.WAITING_FOR_RECEIVER
        );
        deliverRequired(
            registration,
            "request cleanup",
            () -> callbacks.requestCleanupFinished(requestId(), forced.cause()),
            () -> {
                cleanupMilestone = MilestoneState.ACCEPTED;
                closeReplayContext();
            }
        );
    }

    private void scheduleGracefulDeadline(
        CancellationDeadline deadline,
        CancellationException cause
    ) {
        cancelGracefulDeadline();
        try {
            gracefulDeadlineTimer = eventLoop.schedule(
                () -> forceCancel(cause),
                deadline.remainingNanos(nanoTime.getAsLong()),
                TimeUnit.NANOSECONDS
            );
        } catch (Throwable failure) {
            impossible("graceful cancellation deadline", failure);
        }
    }

    private void cancelGracefulDeadline() {
        if (gracefulDeadlineTimer != null) {
            gracefulDeadlineTimer.cancel(false);
            gracefulDeadlineTimer = null;
        }
    }

    private void deliverRequired(
        OutstandingOperationRegistry.Registration registration,
        String operation,
        RequiredSubmission submission,
        Runnable afterAcceptance
    ) {
        final CompletionStage<Void> acceptance;
        try {
            acceptance = Objects.requireNonNull(
                submission.submit(),
                operation + " returned no receiver completion"
            );
        } catch (Throwable failure) {
            impossible(operation + " submission", failure);
            return;
        }
        acceptance.whenComplete((ignored, failure) ->
            postRequired(
                operation + " receiver completion",
                () -> {
                    if (failure != null) {
                        impossible(operation + " receiver completion", unwrap(failure));
                        return;
                    }
                    afterAcceptance.run();
                    operations.complete(registration);
                },
                ignoredFailure -> {}
            )
        );
    }

    private void releaseLatePreparation(RequestPreparationResult<P> result) {
        if (result instanceof RequestPreparationReady<P> ready && ready.value() != null) {
            try {
                resourceReleaser.releasePreparedRequest(ready.value());
            } catch (Throwable failure) {
                reportFatal("late prepared-request release", failure);
            }
        }
    }

    private void closePreparedOnly() {
        if (preparationState instanceof PreparationState.Ready<P> ready
            && ready.preparation().value() != null) {
            try {
                resourceReleaser.releasePreparedRequest(ready.preparation().value());
            } catch (Throwable failure) {
                reportFatal("prepared-request release", failure);
            }
        }
    }

    /**
     * The tuple no longer needs anything this request holds, though it may not be durable yet. Releasing
     * here rather than at durability keeps a request awaiting upload to its ids and futures.
     */
    private void dropPayloadsAfterTupleHandOff() {
        requireOwnerThread();
        releaseRequestResources();
        sourceRequest = null;
        attemptHistory = new ArrayList<>();
        if (retrySourceState instanceof RetrySourceState.Complete<F>) {
            retrySourceState = new RetrySourceState.Unavailable<>();
        }
        if (finalSourceState instanceof FinalSourceState.Complete<F>) {
            finalSourceState = new FinalSourceState.Incomplete<>("released after tuple hand-off");
        }
    }

    private void releaseRequestResources() {
        if (resourcesReleased) {
            return;
        }
        resourcesReleased = true;
        try {
            resourceReleaser.releaseSourceRequest(sourceRequest);
            if (preparationState instanceof PreparationState.Ready<P> ready
                && ready.preparation().value() != null) {
                resourceReleaser.releasePreparedRequest(ready.preparation().value());
            }
            for (var outcome : attemptHistory) {
                if (outcome
                    instanceof TargetAttemptOutcome.TargetResponseObtained<R> obtained) {
                    resourceReleaser.releaseTargetResponse(obtained.response());
                }
            }
            if (finalSourceState instanceof FinalSourceState.Complete<F> complete) {
                resourceReleaser.releaseSourceResponse(complete.response());
            }
        } catch (Throwable failure) {
            reportFatal("request resource release", failure);
        }
    }

    private void postRequired(
        String operation,
        Runnable transition,
        Consumer<Throwable> rejectionCleanup
    ) {
        if (eventLoop.inEventLoop()) {
            runTransition(operation, transition);
            return;
        }
        try {
            eventLoop.execute(() -> runTransition(operation, transition));
        } catch (Throwable failure) {
            try {
                rejectionCleanup.accept(failure);
            } catch (Throwable cleanupFailure) {
                failure.addSuppressed(cleanupFailure);
            }
            reportFatal("required event-loop submission " + operation, failure);
        }
    }

    private void runTransition(String operation, Runnable transition) {
        try {
            requireOwnerThread();
            transition.run();
        } catch (Throwable failure) {
            impossible(operation, failure);
        }
    }

    private void requireOwnerThread() {
        if (!eventLoop.inEventLoop()) {
            throw new IllegalStateException(
                "request owner for " + requestId() + " accessed outside its event loop"
            );
        }
    }

    private void impossible(String operation, Throwable cause) {
        reportFatal("impossible transition during " + operation, cause);
    }

    private void reportFatal(String operation, Throwable cause) {
        fatalHandler.onFatal(new Error(
            "Request-owner failure for " + requestId() + ": " + operation,
            cause
        ));
    }

    private static Throwable unwrap(Throwable failure) {
        var current = failure;
        while (current != null
            && (current instanceof java.util.concurrent.CompletionException
                || current instanceof java.util.concurrent.ExecutionException)
            && current.getCause() != null) {
            current = current.getCause();
        }
        return current;
    }

    @FunctionalInterface
    private interface RequiredSubmission {
        CompletionStage<Void> submit();
    }
}
