import {MigrationConfigTransformer} from "../src/migrationConfigTransformer";
import {buildResolvedMigrationResources, dryRunResourcePolicy} from "../src/resolvedMigrationResources";

const CHAIN = ["first", "second", "third"] as const;

function chainEntry(fromSnapshot: string, previousSnapshot?: string): Record<string, any> {
    return {
        fromSource: "source",
        toTarget: "target",
        fromSnapshot,
        ...(previousSnapshot ? {previousSnapshot} : {}),
        slice: "main",
        metadataMigrationConfig: {},
        documentBackfillConfig: {skipApproval: false, failedDocumentStream: {type: "disabled"}},
    };
}

function chainEntries(order: readonly string[] = CHAIN): Record<string, any>[] {
    return order.map((name, index) => chainEntry(name, index === 0 ? undefined : order[index - 1]));
}

function sequenceConfig(entries: Record<string, any>[] = chainEntries()): Record<string, any> {
    return {
        skipApprovals: true,
        sourceClusters: {
            source: {
                endpoint: "http://source:9200",
                version: "ES 7.10",
                snapshotInfo: {
                    repos: {repo: {repoPathUri: "s3://snapshots/sequence", awsRegion: "us-east-1"}},
                    // Deliberately different from sequence order.
                    snapshots: Object.fromEntries(["third", "first", "second"].map(name =>
                        [name, {repoName: "repo", config: {createSnapshotConfig: {}}}])),
                },
            },
        },
        targetClusters: {target: {endpoint: "http://target:9200"}},
        snapshotMigrationConfigs: entries,
    };
}

const process = (config: unknown) => new MigrationConfigTransformer().processFromObject(config);

describe("successive snapshot backfill plans", () => {
    it("takes each snapshot only after the preceding full backfill, with one RFS run per snapshot", async () => {
        const output = await process(sequenceConfig());
        expect(output.snapshotSequences).toHaveLength(1);
        const plan = output.snapshotSequences![0];
        expect(plan.name).toBe("source-target");
        const migrations = plan.steps.map(step => output.snapshotMigrations[step.migrationIndex]);
        expect(migrations.map(m => [m.label, !!m.delta])).toEqual([
            ["first", false],
            ["second", true],
            ["third", true],
        ]);
        expect(plan.steps.filter(step => step.snapshotCreation).map(step => {
            const reference = step.snapshotCreation!;
            return output.snapshots[reference.sourceIndex].createSnapshotConfig[reference.snapshotIndex].label;
        })).toEqual(["first", "second", "third"]);
        expect(new Set(migrations.map(m => m.workloadIdentityChecksum)).size).toBe(3);
        expect(new Set(migrations.map(m => m.resourceName)).size).toBe(3);
        for (const migration of migrations) {
            expect(migration.sequenceName).toBe(plan.name);
            expect(migration.documentBackfillConfig?.serverGeneratedIds).toBe("NEVER");
            expect(migration.documentBackfillConfig?.skipApproval).toBe(false);
        }
        expect(migrations[1].delta?.previousSnapshotNameResolution)
            .toEqual({dataSnapshotResourceName: "source-first"});
        expect(migrations[1].previousMigrationResourceName).toBe(migrations[0].resourceName);
        expect(migrations[2].delta?.previousSnapshotNameResolution)
            .toEqual({dataSnapshotResourceName: "source-second"});
        expect(migrations[2].previousMigrationResourceName).toBe(migrations[1].resourceName);
    });

    it("orders the sequence by previousSnapshot regardless of entry order", async () => {
        const ordered = await process(sequenceConfig());
        const [first, second, third] = chainEntries();
        const shuffled = await process(sequenceConfig([third, first, second]));
        expect(shuffled.snapshotMigrations).toEqual(ordered.snapshotMigrations);
        expect(shuffled.snapshotSequences).toEqual(ordered.snapshotSequences);
        expect(shuffled.snapshots).toEqual(ordered.snapshots);
    });

    it("supports external snapshots, including applying an earlier snapshot after a later one", async () => {
        const config = sequenceConfig(chainEntries(["third", "second", "first"]));
        config.sourceClusters.source.snapshotInfo.snapshots = Object.fromEntries(CHAIN.map(name =>
            [name, {repoName: "repo", config: {externallyManagedSnapshotName: `${name}-external`}}]));
        const output = await process(config);
        expect(output.snapshots).toEqual([]);
        expect(output.snapshotSequences![0].steps.every(step => !step.snapshotCreation)).toBe(true);
        const second = output.snapshotMigrations.find(m => m.label === "second");
        expect(second?.delta?.previousSnapshotNameResolution).toEqual({externalSnapshotName: "third-external"});
    });

    it("preserves durable migration identities when a successor is appended", async () => {
        const all = await process(sequenceConfig());
        const prefix = await process(sequenceConfig(chainEntries(["first", "second"])));
        expect(all.snapshotMigrations.slice(0, 2)).toEqual(prefix.snapshotMigrations);
    });

    it.each(["staticCollectionRouting", "regexCollectionRouting"] as const)(
        "rejects changes to %s between snapshots before deploying", async key => {
            const config = sequenceConfig(chainEntries().map(entry => ({
                ...entry,
                [key]: [{sourceIndex: "orders", collection: entry.fromSnapshot === "third" ? "new" : "original"}],
            })));
            config.targetClusters = {target: {
                endpoint: "https://123456789012.aoss.us-east-1.on.aws",
                collectionRouted: true,
                authConfig: {sigv4: {region: "us-east-1", service: "aoss"}},
            }};
            await expect(process(config)).rejects.toThrow(/same collection routing/);
        },
    );

    it("records reset dependencies and makes the previous snapshot immutable", async () => {
        const output = await process(sequenceConfig());
        const resources = buildResolvedMigrationResources(output).resources;
        const delta = resources.find(r => r.name === "source-target-second-main")!;
        const snapshot = resources.find(r => r.name === "source-second")!;
        expect(snapshot.parameters.dependsOn).toEqual(["source-target-first-main"]);
        expect(delta.parameters.dependsOn).toEqual([
            "source-second", "source-first", "source-target-first-main",
        ]);
        expect(delta.parameters.previousMigrationResourceName).toBe("source-target-first-main");
        expect(dryRunResourcePolicy(delta, {
            ...delta,
            parameters: {...delta.parameters, previousDataSnapshotResourceName: "source-third"},
        }).allowed).toBe(false);
    });

    it("leaves independent snapshots unchanged when no previousSnapshot is declared", async () => {
        const output = await process(sequenceConfig(CHAIN.map(name => chainEntry(name))));
        expect(output.snapshotSequences).toBeUndefined();
        expect(output.snapshotMigrations).toHaveLength(3);
        for (const migration of output.snapshotMigrations) {
            expect(migration.delta).toBeUndefined();
            expect(migration.sequenceName).toBeUndefined();
        }
        for (const resource of buildResolvedMigrationResources(output).resources.filter(r => r.kind === "SnapshotMigration")) {
            // Written empty, as the API server stores them and the workflow re-applies them.
            expect(resource.parameters).toMatchObject({
                previousDataSnapshotResourceName: "",
                previousExternalSnapshotName: "",
                previousMigrationResourceName: "",
            });
            // A migration recorded before these fields existed has none of them; that equals the CRD default.
            const {previousDataSnapshotResourceName, previousExternalSnapshotName, previousMigrationResourceName,
                ...recordedBefore} = resource.parameters as Record<string, unknown>;
            void [previousDataSnapshotResourceName, previousExternalSnapshotName, previousMigrationResourceName];
            expect(dryRunResourcePolicy({...resource, parameters: recordedBefore}, resource).allowed).toBe(true);
            expect(dryRunResourcePolicy(resource, {...resource, parameters: recordedBefore}).allowed).toBe(true);
        }
    });

    it.each([
        ["an unknown predecessor", () => {
            const entries = chainEntries();
            entries[2].previousSnapshot = "absent";
            return entries;
        }, /previousSnapshot.*absent|absent/],
        ["a predecessor in another slice", () => {
            const entries = chainEntries();
            entries[1].slice = "other";
            return entries;
        }, /slice/],
        ["two heads", () => [chainEntry("first"), chainEntry("second"), chainEntry("third", "second")], /one|head|first/],
        ["a branch", () => [chainEntry("first"), chainEntry("second", "first"), chainEntry("third", "first")], /cannot branch/],
        ["a cycle", () => [chainEntry("first"), chainEntry("second", "third"), chainEntry("third", "second")], /cycle/],
        ["a cycle with no first migration", () => [chainEntry("first", "second"), chainEntry("second", "first")],
            /no first migration/],
        ["a member without a document backfill", () => {
            const entries = chainEntries();
            delete entries[1].documentBackfillConfig;
            return entries;
        }, /documentBackfillConfig|document backfill/],
    ])("rejects %s before deploying", async (_description, entries, message) => {
        await expect(process(sequenceConfig(entries()))).rejects.toThrow(message);
    });

    it("reports chain errors at the entry fields", () => {
        const entries = chainEntries();
        entries[2].previousSnapshot = "absent";
        let error: any;
        try {
            new MigrationConfigTransformer().validateInput(sequenceConfig(entries));
        } catch (e) {
            error = e;
        }
        expect(error).toBeDefined();
        const paths = (error.errors ?? error.issues ?? []).map((issue: any) => (issue.path ?? []).join("."));
        expect(paths).toContain("snapshotMigrationConfigs.2.previousSnapshot");
    });

    it("reports a chain with no first migration as a validation issue", () => {
        let error: any;
        try {
            new MigrationConfigTransformer().validateInput(
                sequenceConfig([chainEntry("first", "second"), chainEntry("second", "first")]));
        } catch (e) {
            error = e;
        }
        expect(error).toBeDefined();
        const paths = (error.errors ?? error.issues ?? []).map((issue: any) => (issue.path ?? []).join("."));
        expect(paths).toContain("snapshotMigrationConfigs.0.previousSnapshot");
    });

    it("reports a source without Elasticsearch/OpenSearch snapshots at the entry's source", () => {
        const config = sequenceConfig(chainEntries(["first", "second"]));
        config.sourceClusters.source = {
            endpoint: "http://source:8983",
            version: "SOLR 9.7.0",
            snapshotInfo: {
                repos: {repo: {repoPathUri: "s3://snapshots/sequence", awsRegion: "us-east-1"}},
                backups: Object.fromEntries(["first", "second"].map(name =>
                    [name, {repoName: "repo", externalBackupName: name}])),
            },
        };
        let error: any;
        try {
            new MigrationConfigTransformer().validateInput(config);
        } catch (e) {
            error = e;
        }
        expect(error).toBeDefined();
        const issues = (error.errors ?? error.issues ?? [])
            .filter((issue: any) => /require Elasticsearch\/OpenSearch snapshots/.test(issue.message ?? ""));
        // The first entry has no previousSnapshot, so the issue must not point at that field.
        expect(issues.map((issue: any) => (issue.path ?? []).join("."))).toEqual(
            ["snapshotMigrationConfigs.0.fromSource", "snapshotMigrationConfigs.1.fromSource"]);
    });

    it("rejects concurrent migration configurations using the sequence's source or target", async () => {
        const entries = [...chainEntries(), {...chainEntry("first"), slice: "other"}];
        await expect(process(sequenceConfig(entries))).rejects.toThrow(/sequence|Sequence/);
    });

    it("rejects repeat combined with previousSnapshot", async () => {
        const entries = chainEntries(["first", "second"]);
        entries[1].repeat = {maxRuns: 2};
        await expect(process(sequenceConfig(entries))).rejects.toThrow(/repeat.*previousSnapshot|previousSnapshot.*repeat/);
    });

    it.each(["none", "first", "third"])("allows replay only after the final snapshot (dependency=%s)", async dependency => {
        const config = {
            ...sequenceConfig(),
            traffic: {
                kafkaClusters: {default: {autoCreate: {}, topics: {capture: {}}}},
                proxies: {capture: {source: "source", kafka: "default", kafkaTopic: "capture", proxyConfig: {listenPort: 9200}}},
                replayers: {replay: {
                    fromCapturedTraffic: "capture",
                    toTarget: "target",
                    dependsOnSnapshotMigrations: dependency === "none" ? [] : [{source: "source", snapshot: dependency}],
                }},
            },
        };
        if (dependency !== "third") {
            await expect(process(config)).rejects.toThrow(/must depend on its final snapshot/);
            return;
        }
        const output = await process(config);
        const finalPhase = output.snapshotMigrations.find(m => m.label === "third")!;
        expect(output.trafficReplays?.[0].dependsOnSnapshotMigrations)
            .toEqual(expect.arrayContaining([expect.objectContaining({
                resourceName: finalPhase.resourceName,
                configChecksum: finalPhase.checksumForReplayer,
            })]));
    });

    it.each([
        {serverGeneratedIds: "ALWAYS"},
        {enableSourcelessMigrations: true},
        {docTransformerConfig: '{"rename": {}}'},
        {indexAllowlist: ["different-index"]},
    ])("rejects incompatible successor document options: %j", async documentBackfillConfig => {
        const entries = chainEntries();
        entries[1].documentBackfillConfig = {...entries[1].documentBackfillConfig, ...documentBackfillConfig};
        await expect(process(sequenceConfig(entries))).rejects.toThrow();
    });
});
