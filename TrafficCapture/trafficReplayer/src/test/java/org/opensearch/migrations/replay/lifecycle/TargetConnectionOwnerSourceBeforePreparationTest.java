/*
 * SPDX-License-Identifier: Apache-2.0
 *
 * The OpenSearch Contributors require contributions made to
 * this file be licensed under the Apache-2.0 license or a
 * compatible open source license.
 */
package org.opensearch.migrations.replay.lifecycle;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.concurrent.CancellationException;

import org.opensearch.migrations.replay.identity.CancellationDeadline;
import org.opensearch.migrations.replay.identity.CancellationGrace;
import org.opensearch.migrations.replay.lifecycle.OutstandingOperationRegistry.WaitReason;

import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

import static org.opensearch.migrations.replay.lifecycle.TargetConnectionOwnerTestSupport.CONNECTION;
import static org.opensearch.migrations.replay.lifecycle.TargetConnectionOwnerTestSupport.GENERATION;
import static org.opensearch.migrations.replay.lifecycle.TargetConnectionOwnerTestSupport.request;

class TargetConnectionOwnerSourceBeforePreparationTest {
    private static boolean waitingBeforePreparation(TargetConnectionOwnerTestSupport.Fixture fixture) {
        return fixture.owner.activitySnapshot().stream().anyMatch(snapshot ->
            snapshot.waitReason() == WaitReason.WAITING_FOR_SOURCE_RESPONSE_BEFORE_PREPARATION
        );
    }

    @Test
    void selectedRequestWaitsForItsSourceResponseBeforePreparation() {
        var fixture = new TargetConnectionOwnerTestSupport.Fixture();
        fixture.preparer.sourceRequestsNeedingResponse.add("source-1");
        fixture.admit(1, Instant.EPOCH);
        fixture.eventLoop.runUntilIdle();

        Assertions.assertTrue(fixture.preparer.begun.isEmpty());
        Assertions.assertTrue(waitingBeforePreparation(fixture));

        fixture.completeSource(1, "source-response-1");
        fixture.eventLoop.runUntilIdle();

        Assertions.assertEquals(List.of(request(1)), fixture.preparer.begun);
        Assertions.assertEquals(
            new RequestReplayOwner.CompleteSourceResponseForRetry<>("source-response-1"),
            fixture.preparer.sourceResponses.get(request(1))
        );
        Assertions.assertFalse(waitingBeforePreparation(fixture));
        Assertions.assertTrue(fixture.fatalFailures.isEmpty());
    }

    @Test
    void laterRequestOnTheConnectionStaysBehindAWaitingRequest() {
        var fixture = new TargetConnectionOwnerTestSupport.Fixture();
        fixture.preparer.sourceRequestsNeedingResponse.add("source-1");
        fixture.admit(1, Instant.EPOCH);
        fixture.admit(2, Instant.EPOCH);
        fixture.eventLoop.runUntilIdle();
        fixture.preparer.ready(2);
        fixture.eventLoop.runUntilIdle();

        Assertions.assertEquals(List.of(request(2)), fixture.preparer.begun);
        Assertions.assertTrue(fixture.targetChannel.attempts.isEmpty());
        Assertions.assertEquals(0, fixture.activePermits.get());

        fixture.completeSource(1, "source-response-1");
        fixture.eventLoop.runUntilIdle();
        fixture.preparer.ready(1);
        fixture.eventLoop.runUntilIdle();

        Assertions.assertEquals(List.of(request(2), request(1)), fixture.preparer.begun);
        Assertions.assertEquals(1, fixture.targetChannel.attempts.size());
        Assertions.assertTrue(fixture.fatalFailures.isEmpty());
    }

    @Test
    void sourceResponseThatArrivesBeforePreparationSkipsTheWait() {
        var fixture = new TargetConnectionOwnerTestSupport.Fixture();
        fixture.preparer.sourceRequestsNeedingResponse.add("source-3");
        fixture.admit(3, Instant.EPOCH.plusSeconds(10));
        fixture.eventLoop.runUntilIdle();
        fixture.completeSource(3, "early-response");
        fixture.eventLoop.runUntilIdle();

        Assertions.assertTrue(fixture.preparer.begun.isEmpty());
        Assertions.assertFalse(waitingBeforePreparation(fixture));

        fixture.eventLoop.advance(Duration.ofSeconds(9));

        Assertions.assertEquals(List.of(request(3)), fixture.preparer.begun);
        Assertions.assertEquals(List.of(Instant.EPOCH.plusSeconds(9)), fixture.preparer.beginTimes);
        Assertions.assertEquals(
            new RequestReplayOwner.CompleteSourceResponseForRetry<>("early-response"),
            fixture.preparer.sourceResponses.get(request(3))
        );
        Assertions.assertFalse(waitingBeforePreparation(fixture));
    }

    @Test
    void unavailableSourceResponseLetsPreparationContinueWithoutIt() {
        var fixture = new TargetConnectionOwnerTestSupport.Fixture();
        fixture.preparer.sourceRequestsNeedingResponse.add("source-4");
        fixture.admit(4, Instant.EPOCH);
        fixture.eventLoop.runUntilIdle();
        fixture.unavailableForRetry(4);
        fixture.eventLoop.runUntilIdle();

        Assertions.assertEquals(List.of(request(4)), fixture.preparer.begun);
        Assertions.assertInstanceOf(
            RequestReplayOwner.SourceResponseUnavailableForRetry.class,
            fixture.preparer.sourceResponses.get(request(4))
        );
        Assertions.assertFalse(waitingBeforePreparation(fixture));
    }

    @Test
    void forceCancellationWhileWaitingReleasesTheWaitWithoutATurn() {
        var fixture = new TargetConnectionOwnerTestSupport.Fixture();
        fixture.preparer.sourceRequestsNeedingResponse.add("source-5");
        fixture.admit(5, Instant.EPOCH);
        fixture.eventLoop.runUntilIdle();
        Assertions.assertTrue(waitingBeforePreparation(fixture));

        fixture.owner.submit(new TargetConnectionOwner.ForceConnectionCancellation<>(
            CONNECTION,
            GENERATION,
            new CancellationException("force while waiting for the source response")
        ));
        fixture.eventLoop.runUntilIdle();

        Assertions.assertFalse(waitingBeforePreparation(fixture));
        Assertions.assertTrue(fixture.preparer.begun.isEmpty());
        Assertions.assertEquals(List.of("cleanup-finished"), fixture.lifecycleEvents);
        Assertions.assertTrue(fixture.fatalFailures.isEmpty());
    }

    @Test
    void gracefulRevocationWhileWaitingCancelsTheUnstartedRequest() {
        var fixture = new TargetConnectionOwnerTestSupport.Fixture();
        fixture.preparer.sourceRequestsNeedingResponse.add("source-7");
        fixture.admit(7, Instant.EPOCH);
        fixture.eventLoop.runUntilIdle();
        Assertions.assertTrue(waitingBeforePreparation(fixture));

        fixture.owner.submit(new TargetConnectionOwner.GracefulConnectionCancellation<>(
            CONNECTION,
            GENERATION,
            new CancellationGrace.Revocation(new CancellationDeadline(Duration.ofSeconds(5).toNanos())),
            new CancellationException("graceful revocation while waiting for the source response")
        ));
        fixture.eventLoop.runUntilIdle();

        Assertions.assertFalse(waitingBeforePreparation(fixture));
        Assertions.assertTrue(fixture.preparer.begun.isEmpty());
        Assertions.assertEquals(List.of("cleanup-finished"), fixture.lifecycleEvents);
        Assertions.assertTrue(fixture.fatalFailures.isEmpty());
    }

    @Test
    void unselectedRequestPreparesWithoutWaitingOrASourceResponse() {
        var fixture = new TargetConnectionOwnerTestSupport.Fixture();
        fixture.admit(6, Instant.EPOCH);
        fixture.eventLoop.runUntilIdle();

        Assertions.assertEquals(List.of(request(6)), fixture.preparer.begun);
        Assertions.assertTrue(fixture.preparer.sourceResponses.isEmpty());
        Assertions.assertFalse(waitingBeforePreparation(fixture));
    }
}
