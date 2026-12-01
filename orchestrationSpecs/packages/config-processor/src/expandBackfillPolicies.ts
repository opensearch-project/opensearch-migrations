import type {NormalizedUserConfig} from "./migrationConfigTransformer";

/** Materialize only the current snapshot and its predecessor through the ordinary sequence transformer. */
export function expandBackfillPolicies(config: NormalizedUserConfig, round = 1): NormalizedUserConfig {
    const sourceClusters = {...config.sourceClusters};
    const snapshotMigrationConfigs = config.snapshotMigrationConfigs.map(migration => {
        const backfill = migration.backfill;
        if (!backfill) return migration;
        const {snapshot, repeat: _repeat, ...migrationOptions} = backfill;
        const source = sourceClusters[migration.fromSource];
        if (!source?.snapshotInfo) {
            throw new Error(`Repeated backfill source '${migration.fromSource}' has no snapshot repository`);
        }
        const labels = (round === 1 ? [1] : [round - 1, round]).map(number => `backfill-${number}`);
        sourceClusters[migration.fromSource] = {
            ...source,
            snapshotInfo: {
                ...source.snapshotInfo,
                snapshots: Object.fromEntries(labels.map(label => [label, {
                    repoName: snapshot.repoName,
                    config: {createSnapshotConfig: snapshot.createSnapshotConfig},
                }])),
            },
        };
        return {
            ...migration,
            snapshotSequence: labels,
            perSnapshotConfig: Object.fromEntries(labels.map(label => [label, [migrationOptions]])),
        };
    });
    return {...config, sourceClusters, snapshotMigrationConfigs};
}
