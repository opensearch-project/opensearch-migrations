import {
    ARGO_MIGRATION_CONFIG_PRE_ENRICH, DEPLOYMENT_DEFAULTS_CONFIG, SNAPSHOT_SEQUENCE_PLAN,
} from "@opensearch-migrations/schemas";
import {z} from "zod";
import {mkdir, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {Console} from "node:console";
import {MigrationConfigTransformer} from "./migrationConfigTransformer";
import {MigrationInitializer} from "./migrationInitializer";
import {expandBackfillPolicies, repeatRoundLabel} from "./expandBackfillPolicies";
import {crdName} from "./crdNaming";

const REQUEST = z.object({
    sequencePlan: SNAPSHOT_SEQUENCE_PLAN,
    round: z.number().int().positive(),
});
const MATERIALIZATION_CONFIG = z.object({
    userConfig: z.unknown(),
    deploymentDefaults: DEPLOYMENT_DEFAULTS_CONFIG,
});

/** Reuse the transformer on a two-snapshot window, then bootstrap only the requested round. */
export async function materializeBackfillRound(input: z.infer<typeof REQUEST>) {
    const {sequencePlan, round} = input;
    if (!sequencePlan.repeat || !sequencePlan.materializationConfig || round > sequencePlan.repeat.maxRuns) {
        throw new Error("The requested round is outside this repeated backfill policy");
    }
    const {userConfig: rawUserConfig, deploymentDefaults} = MATERIALIZATION_CONFIG.parse(
        JSON.parse(sequencePlan.materializationConfig),
    );
    const transformer = new MigrationConfigTransformer(deploymentDefaults);
    const userConfig = transformer.validateUnexpandedInput(rawUserConfig);
    const migration = userConfig.snapshotMigrationConfigs.find(
        item => item.repeat && crdName(item.fromSource, item.toTarget) === sequencePlan.name,
    );
    if (!migration) throw new Error("The repeated backfill configuration is missing");
    const window = expandBackfillPolicies({
        ...userConfig, snapshotMigrationConfigs: [migration],
    }, round);
    const transformed = transformer.validateOutput(await transformer.transform(window));
    const label = repeatRoundLabel(migration.fromSnapshot, round);
    const currentMigration = transformed.snapshotMigrations.find(
        item => item.sequenceName === sequencePlan.name && item.label === label,
    );
    const source = transformed.snapshots.find(item => item.sourceConfig.label === migration.fromSource);
    const snapshot = source?.createSnapshotConfig.find(item => item.label === label);
    if (!currentMigration || !source || !snapshot) {
        throw new Error(`Backfill round ${round} did not produce its snapshot and migration`);
    }
    const config = ARGO_MIGRATION_CONFIG_PRE_ENRICH.parse({
        requireBeginApproval: false,
        snapshots: [{...source, createSnapshotConfig: [snapshot]}],
        snapshotMigrations: [currentMigration],
    });
    return {
        config,
        step: {migrationIndex: 0, snapshotCreation: {sourceIndex: 0, snapshotIndex: 0}},
        userConfig: rawUserConfig,
    };
}

export async function main() {
    // Keep validation diagnostics off stdout, which carries the materialized JSON.
    global.console = new Console({stdout: process.stderr, stderr: process.stderr});
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    const request = REQUEST.extend({
        workflowName: z.string().min(1).optional(),
        runNumber: z.number().int().nonnegative().optional(),
    }).parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    const result = await materializeBackfillRound(request);
    const outputDir = process.argv[2] === "--output-dir" ? process.argv[3] : undefined;
    if (outputDir) {
        const {workflowName, runNumber} = request;
        if (workflowName === undefined || runNumber === undefined) {
            throw new Error("Writing a backfill round requires workflowName and runNumber");
        }
        await mkdir(outputDir, {recursive: true});
        await new MigrationInitializer().generateBackfillRoundOutputFiles(
            result.config, outputDir, workflowName, runNumber, result.userConfig,
        );
        await writeFile(join(outputDir, "round.json"), JSON.stringify({step: result.step}));
    } else {
        process.stdout.write(JSON.stringify({config: result.config, step: result.step}));
    }
}
