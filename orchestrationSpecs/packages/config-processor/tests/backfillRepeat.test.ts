import {MigrationConfigTransformer} from "../src/migrationConfigTransformer";
import {MigrationInitializer} from "../src/migrationInitializer";
import {evaluateBackfillRepeat, evaluateBackfillRepeatRequest} from "../src/evaluateBackfillRepeat";
import {materializeBackfillRound} from "../src/materializeBackfillRound";
import {USER_CREATE_SNAPSHOT_OPTIONS, USER_METADATA_OPTIONS, USER_RFS_OPTIONS} from "@opensearch-migrations/schemas";
import * as fs from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {parse} from "yaml";
import {z} from "zod";
import {expectTypeOf} from "expect-type";

function policyConfig(maxRuns = 3, snapshotLag?: string) {
    return {
        skipApprovals: true,
        sourceClusters: {
            source: {
                endpoint: "http://source:9200",
                version: "ES 7.10",
                snapshotInfo: {
                    repos: {repo: {repoPathUri: "s3://snapshots/repeat", awsRegion: "us-east-1"}},
                },
            },
        },
        targetClusters: {target: {endpoint: "http://target:9200"}},
        snapshotMigrationConfigs: [{
            fromSource: "source",
            toTarget: "target",
            backfill: {
                snapshot: {repoName: "repo", createSnapshotConfig: {indexAllowlist: ["orders"]}},
                metadataMigrationConfig: {},
                documentBackfillConfig: {indexAllowlist: ["orders"], failedDocumentStream: {type: "disabled"}},
                repeat: {maxRuns, ...(snapshotLag ? {until: {snapshotLag}} : {})},
            },
        }],
    };
}

async function rounds(config: unknown) {
    const initial = await new MigrationConfigTransformer().processFromObject(config);
    return Promise.all([1, 2, 3].map(round =>
        materializeBackfillRound({sequencePlan: initial.snapshotSequences![0], round})));
}

describe("declarative repeated backfills", () => {
    it("submits the baseline and materializes each successor from one set of options", async () => {
        const example = await fs.readFile(join(__dirname, "../../../examples/successive-snapshots.yaml"), "utf8");
        const output = await new MigrationConfigTransformer().processFromObject(parse(example));
        expect(output.snapshots[0].createSnapshotConfig.map(snapshot => snapshot.label))
            .toEqual(["backfill-1"]);
        const plan = output.snapshotSequences![0];
        expect(plan.repeat).toEqual({maxRuns: 3, snapshotLagTargetSeconds: 120});
        expect(JSON.parse(plan.materializationConfig!))
            .toEqual({userConfig: parse(example), deploymentDefaults: {}});
        const materialized = await rounds(parse(example));
        expect(materialized[0].config.snapshotMigrations).toEqual(output.snapshotMigrations);
        expect(materialized[0].config.snapshots).toEqual(output.snapshots);
        expect(materialized.map(round => !!round.config.snapshotMigrations[0].delta))
            .toEqual([false, true, true]);
    });

    it.each([undefined, {}])("requires an explicit failed-document choice for repeated backfills: %p", async options => {
        const config = policyConfig();
        const migration = config.snapshotMigrationConfigs[0];
        await expect(new MigrationConfigTransformer().processFromObject({
            ...config,
            snapshotMigrationConfigs: [{
                ...migration,
                backfill: {...migration.backfill, documentBackfillConfig: options},
            }],
        })).rejects.toThrow(/documentBackfillConfig/);
    });

    it("validates collection routing on the reusable backfill configuration", async () => {
        const config = policyConfig();
        await expect(new MigrationConfigTransformer().processFromObject({
            ...config,
            targetClusters: {target: {
                endpoint: "https://123456789012.aoss.us-east-1.on.aws",
                collectionRouted: true,
                authConfig: {sigv4: {region: "us-east-1", service: "aoss"}},
            }},
        })).rejects.toThrow(/backfill needs at least one/);
        await expect(new MigrationConfigTransformer().processFromObject({
            ...config,
            snapshotMigrationConfigs: [{
                ...config.snapshotMigrationConfigs[0],
                backfill: {
                    ...config.snapshotMigrationConfigs[0].backfill,
                    staticCollectionRouting: [{sourceIndex: "orders", collection: "orders-search"}],
                },
            }],
        })).rejects.toThrow(/backfill sets collection routing.*not collectionRouted/);
    });

    it("preserves resource identities and checksums for omitted versus empty snapshot options", async () => {
        const config = policyConfig();
        const migration = config.snapshotMigrationConfigs[0];
        const transformer = new MigrationConfigTransformer();
        const [omitted, explicit] = await Promise.all([undefined, {}].map(createSnapshotConfig =>
            transformer.processFromObject({
                ...config,
                snapshotMigrationConfigs: [{
                    ...migration,
                    backfill: {
                        ...migration.backfill,
                        snapshot: {repoName: migration.backfill.snapshot.repoName, createSnapshotConfig},
                    },
                }],
            })));
        const withoutSavedInput = (output: typeof omitted) => ({
            ...output,
            snapshotSequences: output.snapshotSequences?.map(({materializationConfig: _, ...plan}) => plan),
        });
        expect(withoutSavedInput(explicit)).toEqual(withoutSavedInput(omitted));
    });

    it("automatically runs a target's replay after its backfill policy, without a generated snapshot reference", async () => {
        const output = await new MigrationConfigTransformer().processFromObject({
            ...policyConfig(3, "2m"),
            traffic: {
                proxies: {capture: {source: "source", proxyConfig: {listenPort: 9200}}},
                s3Sources: {archive: {
                    s3Uri: "s3://captured/archive.proto.gz", awsRegion: "us-east-1", sourceLabel: "old-source",
                }},
                replayers: {replay: {fromCapturedTraffic: "capture", toTarget: "target"}},
            },
        });
        expect(output.snapshotSequences![0].replayIndices).toEqual([0]);
        expect(output.trafficReplays[0].snapshotSequenceName).toBe(output.snapshotSequences![0].name);
        expect(output.trafficReplays[0].dependsOn).toEqual(expect.arrayContaining(
            output.snapshotMigrations.map(migration => migration.resourceName),
        ));
        // Revalidating the original options reproduces topic defaults, generated TLS and checksum field order.
        const {config} = await materializeBackfillRound({sequencePlan: output.snapshotSequences![0], round: 1});
        expect(config.snapshots).toEqual(output.snapshots);
        expect(config.snapshotMigrations).toEqual(output.snapshotMigrations);
    });

    it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects invalid run budgets: %s", async maxRuns => {
        await expect(new MigrationConfigTransformer().processFromObject(policyConfig(maxRuns))).rejects.toThrow();
    });

    it.each(["0s", "-1m", "two minutes", "2", "Infinity", "9007199254740992d"])(
        "rejects invalid lag thresholds: %s", async lag => {
            await expect(new MigrationConfigTransformer().processFromObject(policyConfig(3, lag))).rejects.toThrow();
        },
    );

    it("rejects combining a policy with manually named snapshots or per-snapshot settings", async () => {
        const config = policyConfig();
        await expect(new MigrationConfigTransformer().processFromObject({
            ...config,
            snapshotMigrationConfigs: [{
                ...config.snapshotMigrationConfigs[0], perSnapshotConfig: {},
            }],
        })).rejects.toThrow(/backfill|perSnapshotConfig/);
        await expect(new MigrationConfigTransformer().processFromObject({
            ...config,
            sourceClusters: {source: {
                ...config.sourceClusters.source,
                snapshotInfo: {
                    ...config.sourceClusters.source.snapshotInfo,
                    snapshots: {named: {repoName: "repo", config: {createSnapshotConfig: {}}}},
                },
            }},
        })).rejects.toThrow(/snapshot|backfill/);
    });

    it("retains source authentication and repository validation for generated snapshots", async () => {
        const config = policyConfig();
        await expect(new MigrationConfigTransformer().processFromObject({
            ...config,
            sourceClusters: {source: {
                ...config.sourceClusters.source, endpoint: "https://source.us-east-1.es.amazonaws.com",
            }},
        })).rejects.toThrow(/SigV4/);
        config.snapshotMigrationConfigs[0].backfill.snapshot.repoName = "missing";
        await expect(new MigrationConfigTransformer().processFromObject(config)).rejects.toThrow(/repo/);
    });
});

describe("repeated backfill initialization", () => {
    const runOptions = {runNumber: 1, timestamp: new Date("2026-09-29T12:00:00Z")};

    it.each([
        {version: "ES 7.10", maxRuns: 3, serialize: undefined, keys: ["snapshot-legacy-source"]},
        {version: "OS 2.19", maxRuns: 1000, serialize: undefined, keys: ["snapshot-modern-source-backfill"]},
        {version: "ES 7.10", maxRuns: 3, serialize: false, keys: ["snapshot-modern-source-backfill"]},
        {version: "OS 2.19", maxRuns: 4, serialize: true, keys: ["snapshot-legacy-source"]},
    ])("initializes $maxRuns runs for $version (serialize=$serialize)", async ({version, maxRuns, serialize, keys}) => {
        const config = policyConfig(maxRuns);
        const source = config.sourceClusters.source;
        const bundle = await new MigrationInitializer().generateMigrationBundle({
            ...config,
            sourceClusters: {source: {
                ...source,
                version,
                snapshotInfo: {...source.snapshotInfo, serializeSnapshotCreation: serialize},
            }},
        }, "policy-test", runOptions);

        expect(bundle.concurrencyConfigMaps.items[0].data)
            .toEqual(Object.fromEntries(keys.map(key => [key, "1"])));
    });

    it("keeps submission size and resource count independent of the repeat budget", async () => {
        const initializer = new MigrationInitializer();
        const small = await initializer.generateMigrationBundle(policyConfig(2), "policy-test", runOptions);
        expect(small.workflows.snapshotSequences![0].steps).toHaveLength(1);
        for (const maxRuns of [1, 1000, Number.MAX_SAFE_INTEGER]) {
            const large = await initializer.generateMigrationBundle(policyConfig(maxRuns), "policy-test", runOptions);
            // The only growth is the decimal representation of the budget in the policy and its saved input.
            const normalizeBudget = (value: unknown) => JSON.stringify(value)
                .replace(/maxRuns\\?":\d+/g, match => match.replace(/\d+$/, "2"));
            expect(normalizeBudget(large)).toEqual(JSON.stringify(small));
        }
    });

    it("bootstraps only the current round and preserves existing resources and approval gates on retry", async () => {
        const initial = await new MigrationConfigTransformer().processFromObject(policyConfig(1000));
        const {config} = await materializeBackfillRound({sequencePlan: initial.snapshotSequences![0], round: 1000});
        const outputDir = await fs.mkdtemp(join(tmpdir(), "backfill-round-"));
        try {
            await new MigrationInitializer().generateBackfillRoundOutputFiles(config, outputDir, "policy-test", 1);
            const resourceDir = join(outputDir, "resources");
            const manifests = await Promise.all((await fs.readdir(resourceDir)).map(async name =>
                parse(await fs.readFile(join(resourceDir, name), "utf8"))));
            expect(manifests.some(resource => resource.kind === "MigrationRun")).toBe(false);
            expect(manifests.filter(resource => resource.kind === "DataSnapshot").map(resource => resource.metadata.name))
                .toEqual(["source-backfill-1000"]);
            expect(manifests.filter(resource => resource.kind === "SnapshotMigration")).toHaveLength(1);
            expect(manifests.find(resource => resource.kind === "ConfigMap").data)
                .toEqual({"snapshot-legacy-source": "1"});
            const handler = await fs.readFile(join(outputDir, "handleK8sResources.sh"), "utf8");
            expect(handler).not.toContain("kubectl delete");
            expect(handler).toContain("AlreadyExists");
            const gatePatches = [...handler.matchAll(/kubectl patch approvalgates\.\S+ --type=merge -p '([^']+)'/g)];
            expect(gatePatches).toHaveLength(manifests.filter(resource => resource.kind === "ApprovalGate").length);
            for (const [, patch] of gatePatches) {
                expect(JSON.parse(patch)).toEqual({metadata: {labels: expect.objectContaining({
                    "migrations.opensearch.org/workflow": "policy-test",
                    "migrations.opensearch.org/workflow-name": "policy-test",
                    "migrations.opensearch.org/run-number": "1",
                })}});
            }
        } finally {
            await fs.rm(outputDir, {recursive: true, force: true});
        }
    });
});

describe("lazy round compatibility", () => {
    it("retains snapshot types through normalization and requires valid saved user options", async () => {
        const transformer = new MigrationConfigTransformer();
        const normalized = transformer.validateInput(policyConfig());
        type Snapshot = NonNullable<typeof normalized.sourceClusters[string]["snapshotInfo"]>["snapshots"][string];
        expectTypeOf<Snapshot["repoName"]>().toEqualTypeOf<string>();
        // @ts-expect-error - the heterogeneous ES/Solr map must not fall back to any
        type InvalidSnapshotField = Snapshot["notASnapshotField"];
        const initial = await transformer.processFromObject(policyConfig());
        const plan = initial.snapshotSequences![0];
        await expect(materializeBackfillRound({
            sequencePlan: {...plan, materializationConfig: JSON.stringify({
                userConfig: {}, deploymentDefaults: {},
            })},
            round: 1,
        })).rejects.toThrow(/sourceClusters|targetClusters|snapshotMigrationConfigs/);
    });

    it("forwards every option through the same transformer as an explicit sequence", async () => {
        const telemetry = {
            otelTraceExportEnabled: true, otelTraceCollectorEndpoint: "http://trace:4317",
            otelMetricsExportEnabled: true, otelMetricsCollectorEndpoint: "http://metrics:4317",
        };
        const java = {jvmArgs: "-Xmx1g", loggingConfigurationOverrideConfigMap: "custom-logs"};
        const resources = {requests: {cpu: "1000m", memory: "2Gi"}, limits: {cpu: "2000m", memory: "4Gi"}};
        const snapshot = {
            ...telemetry, ...java, snapshotPrefix: "successive", indexAllowlist: ["orders"],
            maxSnapshotRateMbPerNode: 15, compressionEnabled: true, includeGlobalState: false,
            skipRepositoryVerification: true,
        } satisfies z.input<typeof USER_CREATE_SNAPSHOT_OPTIONS>;
        const metadata = {
            ...telemetry, ...java, resources, logLevels: {root: "debug"},
            skipEvaluateApproval: false, skipMigrateApproval: false,
            componentTemplateAllowlist: ["components"], indexAllowlist: ["orders"],
            indexTemplateAllowlist: ["templates"], allowLooseVersionMatching: false,
            clusterAwarenessAttributes: 2, output: "JSON",
            transformerConfigBase64: "", transformerConfig: "", transformerConfigFile: "", metadataTransforms: [],
            enableSourcelessMigrations: false, useRecoverySource: false,
        } satisfies z.input<typeof USER_METADATA_OPTIONS>;
        const documents = {
            ...telemetry, ...java, resources, logLevels: {root: "debug", bulkRequestTrace: "off", failedRequests: "error"},
            podReplicas: 3, minPodReplicas: 1, skipApproval: false, useTargetClusterForWorkCoordination: true,
            indexAllowlist: ["orders"], allowLooseVersionMatching: false,
            docTransformerConfigBase64: "", docTransformerConfig: "", docTransformerConfigFile: "", documentTransforms: [],
            documentsPerBulkRequest: 500, documentsSizePerBulkRequest: 10000, bulkRequestTraceMaxBytes: 2000,
            maxDocumentSizeBytes: 3000, initialLeaseDuration: "PT2H", maxLeaseDuration: "P2D",
            bulkResponseTimeout: "PT400S", maxConnections: 3, maxShardSizeBytes: 1024,
            serverGeneratedIds: "NEVER", emitDocType: "OFF", allowedDocExceptionTypes: ["version_conflict_engine_exception"],
            coordinatorRetryMaxRetries: 4, coordinatorRetryInitialDelayMs: 200, coordinatorRetryMaxDelayMs: 4000,
            enableSourcelessMigrations: false, useRecoverySource: false, positionGapStopword: "the",
            failedDocumentStream: {type: "s3", bucket: "failures", prefix: "rounds/", maxBufferBytes: 10000},
        } satisfies z.input<typeof USER_RFS_OPTIONS>;
        // A schema option added without a representative value fails here, instead of silently losing coverage.
        for (const [shape, values] of [
            [USER_CREATE_SNAPSHOT_OPTIONS.shape, snapshot],
            [USER_METADATA_OPTIONS.shape, metadata],
            [USER_RFS_OPTIONS.in.shape, documents],
        ] as const) {
            expect(Object.keys(values).sort()).toEqual(Object.keys(shape).sort());
        }
        const base = policyConfig();
        const routing = {
            staticCollectionRouting: [{sourceIndex: "orders", collection: "orders-search"}],
            regexCollectionRouting: [{sourceIndex: "(.+)-archive", collection: "$1-search"}],
        };
        const options = {metadataMigrationConfig: metadata, documentBackfillConfig: documents, ...routing};
        const repeated = {
            ...base, skipApprovals: false,
            targetClusters: {target: {
                endpoint: "https://123456789012.aoss.us-east-1.on.aws", collectionRouted: true,
                authConfig: {sigv4: {region: "us-east-1", service: "aoss"}},
            }},
            snapshotMigrationConfigs: [{
                ...base.snapshotMigrationConfigs[0],
                backfill: {...base.snapshotMigrationConfigs[0].backfill,
                    snapshot: {repoName: "repo", createSnapshotConfig: snapshot}, ...options},
            }],
        };
        const labels = ["backfill-1", "backfill-2", "backfill-3"];
        const explicit = await new MigrationConfigTransformer().processFromObject({
            ...repeated,
            sourceClusters: {source: {...base.sourceClusters.source, snapshotInfo: {
                ...base.sourceClusters.source.snapshotInfo,
                snapshots: Object.fromEntries(labels.map(label =>
                    [label, {repoName: "repo", config: {createSnapshotConfig: snapshot}}])),
            }}},
            snapshotMigrationConfigs: [{
                fromSource: "source", toTarget: "target", snapshotSequence: labels,
                perSnapshotConfig: Object.fromEntries(labels.map(label => [label, [options]])),
            }],
        });
        const materialized = await rounds(repeated);
        for (const [index, {config}] of materialized.entries()) {
            expect(config.snapshots).toEqual([{
                ...explicit.snapshots[0],
                createSnapshotConfig: [explicit.snapshots[0].createSnapshotConfig[index]],
            }]);
            expect(config.snapshotMigrations).toEqual([explicit.snapshotMigrations[index]]);
            const migration = config.snapshotMigrations[0];
            expect(migration.documentBackfillConfig).toMatchObject({
                disableFailedDocumentStream: false, failedDocumentStreamS3Bucket: "failures",
                failedDocumentStreamS3Prefix: "rounds/", failedDocumentStreamS3Region: "us-east-1",
            });
            expect(migration.documentBackfillConfig).not.toHaveProperty("failedDocumentStream");
            expect(JSON.parse(migration.documentBackfillConfig!.collectionRouting!)).toEqual(routing);
            expect(JSON.parse(migration.metadataMigrationConfig!.collectionRouting!)).toEqual(routing);
        }
    });

    it("retains proxy prerequisites while bootstrapping no unrelated infrastructure", async () => {
        const materialized = await rounds({
            ...policyConfig(),
            traffic: {proxies: {capture: {source: "source", proxyConfig: {listenPort: 9200}}}, replayers: {}},
        });
        for (const {config} of materialized) {
            expect(config.proxies).toEqual([]);
            expect(config.kafkaClusters).toBeUndefined();
            expect(config.snapshots[0].createSnapshotConfig[0].dependsOnProxySetups)
                .toEqual([expect.objectContaining({name: "capture", configChecksum: expect.any(String)})]);
        }
    });

    it.each([
        {repoPathUri: "s3://snapshots/repeat", endpoint: "localstack://127.0.0.1:4566"},
        {repoPathUri: "gs://snapshots/repeat", endpoint: "http://gcs:4443"},
        {repoPathUri: "azure://storageaccount/snapshots", endpoint: "http://azure:10000"},
    ])("retains repository, auth, file sources and deployment defaults for $repoPathUri", async repo => {
        const config = policyConfig();
        const backfill = config.snapshotMigrationConfigs[0].backfill;
        const initial = await new MigrationConfigTransformer({defaultS3Region: "us-west-2"}).processFromObject({
            ...config,
            sourceClusters: {source: {...config.sourceClusters.source,
                authConfig: {basic: {secretName: "source-auth"}}, snapshotInfo: {repos: {repo}},
            }},
            snapshotMigrationConfigs: [{...config.snapshotMigrationConfigs[0], backfill: {...backfill,
                documentBackfillConfig: {...backfill.documentBackfillConfig,
                    failedDocumentStream: {type: "s3", bucket: "failures"},
                },
                metadataMigrationConfig: {metadataTransforms: [{
                    entryPoint: {javascriptFile: {configMap: "metadata-transform", path: "transform.js"}},
                }]},
            }}],
        });
        const {config: later} = await materializeBackfillRound({sequencePlan: initial.snapshotSequences![0], round: 2});
        const first = initial.snapshotMigrations[0];
        const next = later.snapshotMigrations[0];
        expect(next.sourceAuth).toEqual(first.sourceAuth);
        expect(next.documentBackfillConfig).toEqual(first.documentBackfillConfig);
        expect(next.documentBackfillConfig?.failedDocumentStreamS3Region).toBe("us-west-2");
        expect(next.metadataMigrationConfig).toEqual(first.metadataMigrationConfig);
        expect(next.metadataMigrationConfig?.fileSourceVolumes).toHaveLength(1);
        expect(next.snapshotConfig.repoConfig).toEqual(first.snapshotConfig.repoConfig);
        expect(later.snapshots[0].createSnapshotConfig[0].repo)
            .toEqual(initial.snapshots[0].createSnapshotConfig[0].repo);
    });
});

const started = Date.parse("2026-09-29T12:00:00Z");
const completed = "2026-09-29T12:02:00Z";

describe("backfill repeat decisions", () => {
    const completedRound = () => ({
        policy: {maxRuns: 3}, run: 1, resourceUid: "migration-uid", configChecksum: "checksum",
        migration: {
            metadata: {uid: "migration-uid", resourceVersion: "42"},
            spec: {dataSnapshotResourceName: "source-backfill-1"},
            status: {
                configChecksum: "checksum", sequenceCompletionChecksum: "checksum",
                documentBackfill: {phase: "Completed", updatedAt: completed},
            },
        },
        snapshot: {
            metadata: {name: "source-backfill-1"},
            status: {phase: "Completed", snapshotStartTimeMillis: started},
        },
    });

    it("counts the initial backfill and stops exactly at the run limit", () => {
        expect(evaluateBackfillRepeat({maxRuns: 3}, 1, started, completed).action).toBe("continue");
        expect(evaluateBackfillRepeat({maxRuns: 3}, 3, started, completed))
            .toMatchObject({action: "stop", reason: "runLimitReached", run: 3, snapshotLagSeconds: 120});
    });

    it("stops early on a lag target, including an exactly equal lag", () => {
        expect(evaluateBackfillRepeat({maxRuns: 3, snapshotLagTargetSeconds: 120}, 1, started, completed))
            .toMatchObject({action: "stop", reason: "lagTargetMet", run: 1});
        expect(evaluateBackfillRepeat({maxRuns: 3, snapshotLagTargetSeconds: 119}, 1, started, completed).action)
            .toBe("continue");
    });

    it("reports an unmet target when the last allowed round finishes", () => {
        expect(evaluateBackfillRepeat({maxRuns: 3, snapshotLagTargetSeconds: 119}, 3, started, completed))
            .toMatchObject({action: "fail", reason: "lagTargetNotMet"});
    });

    it("uses persisted timestamps, independent of approval delays and the current clock", () => {
        const before = evaluateBackfillRepeat({maxRuns: 3, snapshotLagTargetSeconds: 120}, 1, started, completed);
        jest.useFakeTimers().setSystemTime(new Date("2027-01-01"));
        try {
            expect(evaluateBackfillRepeat({maxRuns: 3, snapshotLagTargetSeconds: 120}, 1, started, completed, before))
                .toEqual(before);
            expect(evaluateBackfillRepeat({maxRuns: 3, snapshotLagTargetSeconds: 120}, 1, started,
                "2027-01-01T00:00:00Z", before)).toEqual(before);
        } finally {
            jest.useRealTimers();
        }
    });

    it("requires successful backfill and approval, and protects its status patch against a concurrent reset", () => {
        const request = completedRound();
        const result = evaluateBackfillRepeatRequest(request);
        expect(result.patch.slice(0, 2)).toEqual([
            {op: "test", path: "/metadata/uid", value: "migration-uid"},
            {op: "test", path: "/metadata/resourceVersion", value: "42"},
        ]);
        expect(() => evaluateBackfillRepeatRequest({...request, resourceUid: "reset-uid"})).toThrow();
        request.migration.status.sequenceCompletionChecksum = "";
        expect(() => evaluateBackfillRepeatRequest(request)).toThrow();
        request.migration.status.sequenceCompletionChecksum = "checksum";
        request.migration.status.documentBackfill.phase = "CompletedWithErrors";
        expect(() => evaluateBackfillRepeatRequest(request)).toThrow();
    });

    it("allows increasing the run limit, but rejects changing the lag target or reducing a started budget", () => {
        const previous = evaluateBackfillRepeat({maxRuns: 1}, 1, started, completed);
        expect(evaluateBackfillRepeat({maxRuns: 3}, 1, started, completed, previous).action).toBe("continue");
        expect(() => evaluateBackfillRepeat({maxRuns: 1, snapshotLagTargetSeconds: 120}, 1, started, completed, previous))
            .toThrow(/reset/i);
        const larger = evaluateBackfillRepeat({maxRuns: 3}, 1, started, completed);
        expect(() => evaluateBackfillRepeat({maxRuns: 2}, 1, started, completed, larger)).toThrow(/reset/i);
    });

    it.each<[number, string]>([
        [0, completed],
        [Number.NaN, completed],
        [started, "not-a-timestamp"],
        [started + 180_000, completed],
    ])("fails closed on missing or inconsistent timing data", (start, finish) => {
        const request = completedRound();
        request.snapshot.status.snapshotStartTimeMillis = start;
        request.migration.status.documentBackfill.updatedAt = finish;
        expect(() => evaluateBackfillRepeatRequest(request)).toThrow();
    });
});
