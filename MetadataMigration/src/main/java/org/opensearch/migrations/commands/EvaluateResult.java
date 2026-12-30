package org.opensearch.migrations.commands;

import java.util.List;

import org.opensearch.migrations.cli.Clusters;
import org.opensearch.migrations.cli.Items;
import org.opensearch.migrations.cli.Transformers;

import lombok.Builder;
import lombok.Getter;

@Builder
public class EvaluateResult implements MigrationItemResult {
    @Getter
    private final Clusters clusters;
    @Getter
    private final Items items;
    @Getter
    private final String errorMessage;
    private final int exitCode;
    @Getter
    private final Transformers transformations;
    @Getter
    @Builder.Default
    private final List<String> warnings = List.of();

    @Override
    public int getExitCode() {
        return Math.max(exitCode, collectErrors().size());
    }
}
