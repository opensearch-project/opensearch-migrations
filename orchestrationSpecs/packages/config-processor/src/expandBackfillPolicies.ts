import {snapshotLagDurationSeconds, RESOLVED_BACKFILL_REPEAT_POLICY} from "@opensearch-migrations/schemas";
import {z} from "zod";
import type {NormalizedUserConfig} from "./migrationConfigTransformer";
import {crdName} from "./crdNaming";

/** A repeat entry after expansion: its rounds are ordinary entries chained by previousSnapshot. */
export type RepeatSequence = {
    name: string;
    fromSource: string;
    toTarget: string;
    templateSnapshot: string;
    policy: z.infer<typeof RESOLVED_BACKFILL_REPEAT_POLICY>;
};

export type ExpandedUserConfig = NormalizedUserConfig & {repeatSequences?: RepeatSequence[]};

export function repeatRoundLabel(templateSnapshot: string, round: number): string {
    return `${templateSnapshot}-${round}`;
}

/**
 * Materialize one round window of every repeat entry: the template snapshot definition is replaced by the
 * window's generated definitions, and the repeat entry by one ordinary entry per round. Round 1 is a single
 * full backfill; a later round also carries its predecessor so the delta can name the previous snapshot.
 */
export function expandBackfillPolicies(config: NormalizedUserConfig, round = 1): ExpandedUserConfig {
    if (!config.snapshotMigrationConfigs.some(migration => migration.repeat)) {
        return config;
    }
    const sourceClusters = {...config.sourceClusters};
    const repeatSequences: RepeatSequence[] = [];
    const snapshotMigrationConfigs = config.snapshotMigrationConfigs.flatMap(migration => {
        const {repeat, ...entry} = migration;
        if (!repeat) return [migration];
        const source = sourceClusters[migration.fromSource];
        const template = source?.snapshotInfo?.snapshots[migration.fromSnapshot];
        if (!source?.snapshotInfo || !template) {
            throw new Error(`Repeated backfill snapshot '${migration.fromSnapshot}' is not defined in source '${migration.fromSource}'`);
        }
        const labels = (round === 1 ? [1] : [round - 1, round])
            .map(number => repeatRoundLabel(migration.fromSnapshot, number));
        const {[migration.fromSnapshot]: _template, ...otherSnapshots} = source.snapshotInfo.snapshots;
        sourceClusters[migration.fromSource] = {
            ...source,
            snapshotInfo: {
                ...source.snapshotInfo,
                snapshots: {
                    ...otherSnapshots,
                    ...Object.fromEntries(labels.map(label => [label, template])),
                },
            },
        };
        repeatSequences.push({
            name: crdName(migration.fromSource, migration.toTarget),
            fromSource: migration.fromSource,
            toTarget: migration.toTarget,
            templateSnapshot: migration.fromSnapshot,
            policy: {
                maxRuns: repeat.maxRuns,
                ...(repeat.until ? {snapshotLagTargetSeconds: snapshotLagDurationSeconds(repeat.until.snapshotLag)} : {}),
            },
        });
        return labels.map((label, index) => ({
            ...entry,
            fromSnapshot: label,
            ...(index > 0 ? {previousSnapshot: labels[index - 1]} : {}),
        }));
    });

    // A replay waits for every round of its target's repeated backfill, so an explicit dependency on the
    // template snapshot is redundant and would name no migration.
    const traffic = config.traffic && {
        ...config.traffic,
        replayers: Object.fromEntries(Object.entries(config.traffic.replayers ?? {}).map(([name, replayer]) => [
            name,
            replayer.dependsOnSnapshotMigrations === undefined ? replayer : {
                ...replayer,
                dependsOnSnapshotMigrations: replayer.dependsOnSnapshotMigrations.filter(dependency =>
                    !repeatSequences.some(sequence =>
                        sequence.toTarget === replayer.toTarget &&
                        sequence.fromSource === dependency.source &&
                        sequence.templateSnapshot === dependency.snapshot)),
            },
        ])),
    };
    return {...config, sourceClusters, snapshotMigrationConfigs, ...(traffic ? {traffic} : {}), repeatSequences};
}
