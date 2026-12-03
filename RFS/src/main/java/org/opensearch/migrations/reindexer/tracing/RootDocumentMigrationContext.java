package org.opensearch.migrations.reindexer.tracing;

import java.util.function.IntConsumer;

import org.opensearch.migrations.bulkload.tracing.BaseRootRfsContext;
import org.opensearch.migrations.bulkload.tracing.RootWorkCoordinationContext;
import org.opensearch.migrations.tracing.IContextTracker;

import io.opentelemetry.api.OpenTelemetry;
import io.opentelemetry.api.common.Attributes;
import lombok.Getter;

public class RootDocumentMigrationContext extends BaseRootRfsContext implements IRootDocumentMigrationContext {
    public static final String SCOPE_NAME = "documentMigration";

    @Getter
    private final RootWorkCoordinationContext workCoordinationContext;
    public final DocumentMigrationContexts.DocumentReindexContext.MetricInstruments documentReindexInstruments;
    public final DocumentMigrationContexts.ShardSetupAttemptContext.MetricInstruments shardSetupMetrics;
    public final DocumentMigrationContexts.AddShardWorkItemContext.MetricInstruments addShardWorkItemMetrics;
    public final PipelineInstruments pipelineInstruments;

    public RootDocumentMigrationContext(
        OpenTelemetry sdk,
        IContextTracker contextTracker
    ) {
        super(SCOPE_NAME, sdk, contextTracker);
        var meter = this.getMeterProvider().get(SCOPE_NAME);
        workCoordinationContext = new RootWorkCoordinationContext(sdk, contextTracker, this);
        documentReindexInstruments = DocumentMigrationContexts.DocumentReindexContext.makeMetrics(meter);
        shardSetupMetrics = DocumentMigrationContexts.ShardSetupAttemptContext.makeMetrics(meter);
        addShardWorkItemMetrics = DocumentMigrationContexts.AddShardWorkItemContext.makeMetrics(meter);
        pipelineInstruments = new PipelineInstruments(meter);
    }

    /** Records an applied escalation against the destination memory tier. */
    public IntConsumer makeEscalationRecorder() {
        return makeTierCounter("workItemsEscalated");
    }

    /** Records a released lease against the memory tier where it will be retried. */
    public IntConsumer makeDirtyLeaseReleaseRecorder() {
        return makeTierCounter("dirtyLeasesReleased");
    }

    private IntConsumer makeTierCounter(String metricName) {
        var counter = getMeterProvider().get(SCOPE_NAME).counterBuilder(metricName)
            .setUnit("count").build();
        return tier -> counter.add(1, Attributes.of(MEMORY_TIER, Integer.toString(tier)));
    }

    @Override
    public IDocumentMigrationContexts.IShardSetupAttemptContext createDocsMigrationSetupContext() {
        return new DocumentMigrationContexts.ShardSetupAttemptContext(this);
    }

    @Override
    public IDocumentMigrationContexts.IDocumentReindexContext createReindexContext() {
        return new DocumentMigrationContexts.DocumentReindexContext(this);
    }

}
