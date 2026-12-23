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
import {buildLooseResolvedMigrationResources, buildResolvedMigrationResources} from "../src/resolvedMigrationResources";
import {buildConsoleResources} from "../src/consoleResources";

function policyConfig(maxRuns = 3, snapshotLag?: string): Record<string, any> {
    return {
        skipApprovals: true,
        sourceClusters: {
            source: {
                endpoint: "http://source:9200",
                version: "ES 7.10",
                snapshotInfo: {
                    repos: {repo: {repoPathUri: "s3://snapshots/repeat", awsRegion: "us-east-1"}},
                    snapshots: {
                        orders: {repoName: "repo", config: {createSnapshotConfig: {indexAllowlist: ["orders"]}}},
                    },
                },
            },
        },
        targetClusters: {target: {endpoint: "http://target:9200"}},
        snapshotMigrationConfigs: [{
            fromSource: "source",
            toTarget: "target",
            fromSnapshot: "orders",
            slice: "main",
            metadataMigrationConfig: {},
            documentBackfillConfig: {indexAllowlist: ["orders"], failedDocumentStream: {type: "disabled"}},
            repeat: {maxRuns, ...(snapshotLag ? {until: {snapshotLag}} : {})},
        }],
    };
}

const process = (config: unknown, defaults = {}) =>
    new MigrationConfigTransformer(defaults).processFromObject(config);

function withEntry(config: Record<string, any>, changes: Record<string, unknown>) {
    return {...config, snapshotMigrationConfigs: [{...config.snapshotMigrationConfigs[0], ...changes}]};
}

function withSnapshots(config: Record<string, any>, snapshots: Record<string, unknown>) {
    const source = config.sourceClusters.source;
    return {
        ...config,
        sourceClusters: {source: {...source, snapshotInfo: {...source.snapshotInfo, snapshots}}},
    };
}

function withProxy(config: Record<string, any>, replayers: Record<string, unknown> = {}) {
    return {
        ...config,
        traffic: {
            kafkaClusters: {default: {autoCreate: {}, topics: {capture: {}}}},
            proxies: {capture: {source: "source", kafka: "default", kafkaTopic: "capture", proxyConfig: {listenPort: 9200}}},
            replayers,
        },
    };
}

async function rounds(config: unknown) {
    const initial = await process(config);
    return Promise.all([1, 2, 3].map(round =>
        materializeBackfillRound({sequencePlan: initial.snapshotSequences![0], round})));
}

describe("declarative repeated backfills", () => {
    it("submits the first round and materializes each successor from one set of options", async () => {
        const example = await fs.readFile(join(__dirname, "../../../examples/successive-snapshots.yaml"), "utf8");
        const output = await process(parse(example));
        expect(output.snapshots[0].createSnapshotConfig.map(snapshot => snapshot.label))
            .toEqual(["orders-1"]);
        const plan = output.snapshotSequences![0];
        expect(plan.name).toBe("source-target");
        expect(plan.repeat).toEqual({maxRuns: 3, snapshotLagTargetSeconds: 120});
        expect(JSON.parse(plan.materializationConfig!))
            .toEqual({userConfig: parse(example), deploymentDefaults: {}});
        expect(output.snapshotMigrations.map(m => m.resourceName)).toEqual(["source-target-orders-1-main"]);
        const materialized = await rounds(parse(example));
        expect(materialized[0].config.snapshotMigrations).toEqual(output.snapshotMigrations);
        expect(materialized[0].config.snapshots).toEqual(output.snapshots);
        expect(materialized.map(round => round.config.snapshotMigrations[0].label))
            .toEqual(["orders-1", "orders-2", "orders-3"]);
        expect(materialized.map(round => !!round.config.snapshotMigrations[0].delta))
            .toEqual([false, true, true]);
        expect(materialized[2].config.snapshotMigrations[0]).toMatchObject({
            sequenceName: "source-target",
            previousMigrationResourceName: "source-target-orders-2-main",
            delta: {previousSnapshotNameResolution: {dataSnapshotResourceName: "source-orders-2"}},
        });
    });

    it.each([
        ["backfill", {backfill: {}}],
        ["snapshotSequence", {snapshotSequence: ["first", "second"], perSnapshotConfig: {}}],
    ])("rejects the retired %s shape with an unknown-key error", async (key, retired) => {
        const {fromSnapshot: _snapshot, slice: _slice, repeat: _repeat, ...rest} = policyConfig().snapshotMigrationConfigs[0];
        const config = {...policyConfig(), snapshotMigrationConfigs: [{...rest, ...retired}]};
        await expect(process(config)).rejects.toThrow(new RegExp(`Unrecognized key '${key}'`));
    });

    it("requires a document backfill for repeated backfills", async () => {
        const config = policyConfig();
        const {documentBackfillConfig: _documents, ...entry} = config.snapshotMigrationConfigs[0];
        await expect(process({...config, snapshotMigrationConfigs: [entry]})).rejects.toThrow(/documentBackfillConfig/);
    });

    it("rejects document options that cannot be applied as deltas", async () => {
        const config = policyConfig();
        await expect(process(withEntry(config, {documentBackfillConfig: {
            ...config.snapshotMigrationConfigs[0].documentBackfillConfig, serverGeneratedIds: "ALWAYS",
        }}))).rejects.toThrow(/preserved document IDs/);
    });

    it("requires a template snapshot created by the workflow", async () => {
        await expect(process(withSnapshots(policyConfig(), {
            orders: {repoName: "repo", config: {externallyManagedSnapshotName: "orders-external"}},
        }))).rejects.toThrow(/createSnapshotConfig/);
    });

    it("rejects other migrations of the template snapshot and labels that collide with round labels", async () => {
        const config = policyConfig();
        await expect(process({
            ...config,
            targetClusters: {...config.targetClusters, other: {endpoint: "http://other:9200"}},
            snapshotMigrationConfigs: [
                ...config.snapshotMigrationConfigs,
                {fromSource: "source", toTarget: "other", fromSnapshot: "orders", slice: "main", metadataMigrationConfig: {}},
            ],
        })).rejects.toThrow();
        const snapshots = config.sourceClusters.source.snapshotInfo.snapshots;
        let error: any;
        try {
            new MigrationConfigTransformer().validateInput(withSnapshots(config, {
                ...snapshots, "orders-2": snapshots.orders, "orders-archive": snapshots.orders,
            }));
        } catch (e) {
            error = e;
        }
        expect(error?.message).toMatch(/orders-2/);
        expect(error?.message).not.toMatch(/orders-archive/);
        const paths = (error.errors ?? []).map((issue: any) => (issue.path ?? []).join("."));
        expect(paths).toContain("sourceClusters.source.snapshotInfo.snapshots.orders-2");
    });

    it("validates collection routing on the repeated entry", async () => {
        const config = {
            ...policyConfig(),
            targetClusters: {target: {
                endpoint: "https://123456789012.aoss.us-east-1.on.aws",
                collectionRouted: true,
                authConfig: {sigv4: {region: "us-east-1", service: "aoss"}},
            }},
        };
        await expect(process(config)).rejects.toThrow();
        await expect(process(withEntry(policyConfig(), {
            staticCollectionRouting: [{sourceIndex: "orders", collection: "orders-search"}],
        }))).rejects.toThrow();
    });

    it("automatically runs a target's replay after its repeated backfill, ignoring a template reference", async () => {
        for (const dependsOnSnapshotMigrations of [undefined, [{source: "source", snapshot: "orders"}]]) {
            const output = await process(withProxy(policyConfig(3, "2m"), {replay: {
                fromCapturedTraffic: "capture", toTarget: "target",
                ...(dependsOnSnapshotMigrations ? {dependsOnSnapshotMigrations} : {}),
            }}));
            expect(output.snapshotSequences![0].replayIndices).toEqual([0]);
            expect(output.trafficReplays[0].snapshotSequenceName).toBe(output.snapshotSequences![0].name);
            expect(output.trafficReplays[0].dependsOn).toEqual(expect.arrayContaining(
                output.snapshotMigrations.map(migration => migration.resourceName),
            ));
            const {config} = await materializeBackfillRound({sequencePlan: output.snapshotSequences![0], round: 1});
            expect(config.snapshots).toEqual(output.snapshots);
            expect(config.snapshotMigrations).toEqual(output.snapshotMigrations);
        }
    });

    it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects invalid run budgets: %s", async maxRuns => {
        await expect(process(policyConfig(maxRuns))).rejects.toThrow();
    });

    it.each(["0s", "-1m", "two minutes", "2", "Infinity", "9007199254740992d"])(
        "rejects invalid lag thresholds: %s", async lag => {
            await expect(process(policyConfig(3, lag))).rejects.toThrow();
        },
    );

    it("rejects a second migration sharing the repeated backfill's source or target", async () => {
        const config = policyConfig();
        await expect(process(withSnapshots({
            ...config,
            snapshotMigrationConfigs: [
                ...config.snapshotMigrationConfigs,
                {fromSource: "source", toTarget: "target", fromSnapshot: "other", slice: "other", metadataMigrationConfig: {}},
            ],
        }, {
            ...config.sourceClusters.source.snapshotInfo.snapshots,
            other: {repoName: "repo", config: {createSnapshotConfig: {}}},
        }))).rejects.toThrow(/sequence|Sequence/);
    });

    it("retains source authentication and repository validation for generated snapshots", async () => {
        const config = policyConfig();
        await expect(process({
            ...config,
            sourceClusters: {source: {
                ...config.sourceClusters.source, endpoint: "https://source.us-east-1.es.amazonaws.com",
            }},
        })).rejects.toThrow(/SigV4/);
        config.sourceClusters.source.snapshotInfo.snapshots.orders.repoName = "missing";
        await expect(process(config)).rejects.toThrow(/repo/);
    });

    it("resolves round resources to the authored entry without loose-mode placeholders", async () => {
        const output = await process(policyConfig());
        const resolved = buildResolvedMigrationResources(output, "policy-test", {
            includeParameterProvenance: true, sourceConfig: policyConfig(),
        });
        const migration = resolved.resources.find(resource => resource.kind === "SnapshotMigration")!;
        expect(migration.name).toBe("source-target-orders-1-main");
        expect(migration.parameterProvenance?.documentBackfillIndexAllowlist).toEqual(expect.objectContaining({
            presence: "authored",
            sourcePath: ["snapshotMigrationConfigs", "0", "documentBackfillConfig", "indexAllowlist"],
        }));
        const loose = await buildLooseResolvedMigrationResources(policyConfig(), "policy-test");
        expect(loose.resources.filter(resource => resource.kind === "SnapshotMigration").map(r => r.name))
            .toEqual(["source-target-orders-1-main"]);
    });

    it("lists the authored snapshot definition in the console resources, not the generated first round", async () => {
        const resolved = await new MigrationConfigTransformer().resolveForConsoleResources(policyConfig());
        expect(resolved.workflowConfig.snapshotMigrations.map(migration => migration.resourceName))
            .toEqual(["source-target-orders-1-main"]);
        const resources = buildConsoleResources(resolved.workflowConfig, "policy-test", "config", resolved.userConfig);
        const source = resources.sources.find(candidate => candidate.refName === "source")!;
        expect(source.repositories?.flatMap(repository => repository.snapshots)).toEqual([{
            refName: "orders",
            generated: true,
            editPath: ["sourceClusters", "source", "snapshotInfo", "snapshots", "orders"],
        }]);

        // A config without a repeat entry keeps handing back the one object it always did.
        const ordinary = withEntry(policyConfig(), {repeat: undefined});
        const plain = await new MigrationConfigTransformer().resolveForConsoleResources(ordinary);
        expect(plain.userConfig.sourceClusters.source.snapshotInfo?.snapshots).toHaveProperty("orders");
    });
});

describe("repeated backfill initialization", () => {
    const runOptions = {runNumber: 1, timestamp: new Date("2026-09-29T12:00:00Z")};

    it.each([
        {version: "ES 7.10", maxRuns: 3, serialize: undefined, keys: ["snapshot-legacy-source"]},
        {version: "OS 2.19", maxRuns: 1000, serialize: undefined, keys: ["snapshot-modern-source-orders"]},
        {version: "ES 7.10", maxRuns: 3, serialize: false, keys: ["snapshot-modern-source-orders"]},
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
        const initial = await process(policyConfig(1000));
        const {config, userConfig} = await materializeBackfillRound({sequencePlan: initial.snapshotSequences![0], round: 1000});
        const outputDir = await fs.mkdtemp(join(tmpdir(), "backfill-round-"));
        try {
            await new MigrationInitializer().generateBackfillRoundOutputFiles(config, outputDir, "policy-test", 1, userConfig);
            const resourceDir = join(outputDir, "resources");
            const manifests = await Promise.all((await fs.readdir(resourceDir)).map(async name =>
                parse(await fs.readFile(join(resourceDir, name), "utf8"))));
            expect(manifests.some(resource => resource.kind === "MigrationRun")).toBe(false);
            expect(manifests.filter(resource => resource.kind === "DataSnapshot").map(resource => resource.metadata.name))
                .toEqual(["source-orders-1000"]);
            expect(manifests.filter(resource => resource.kind === "SnapshotMigration").map(resource => resource.metadata.name))
                .toEqual(["source-target-orders-1000-main"]);
            expect(manifests.find(resource => resource.kind === "ConfigMap").data)
                .toEqual({"snapshot-legacy-source": "1"});
            const handler = await fs.readFile(join(outputDir, "handleK8sResources.sh"), "utf8");
            expect(handler).not.toContain("kubectl delete");
            expect(handler).toContain("AlreadyExists");
            expect(handler).not.toMatch(/^\s*kubectl (create|apply|patch|delete)/m);
            const gatePatches = [...handler.matchAll(/run_kubectl patch approvalgates\.\S+ --type=merge -p '([^']+)'/g)];
            expect(gatePatches).toHaveLength(manifests.filter(resource => resource.kind === "ApprovalGate").length);
            for (const [, patch] of gatePatches) {
                expect(JSON.parse(patch)).toEqual({metadata: {labels: expect.objectContaining({
                    "migrations.opensearch.org/workflow": "policy-test",
                    "migrations.opensearch.org/workflow-name": "policy-test",
                    "migrations.opensearch.org/run-number": "1",
                })}});
            }
            expect(handler).toMatch(/run_kubectl patch configmap/);
        } finally {
            await fs.rm(outputDir, {recursive: true, force: true});
        }
    });
});

describe("lazy round compatibility", () => {
    it("requires valid saved user options", async () => {
        const initial = await process(policyConfig());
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
        // memoryScaling requires equal memory request and limit.
        const documentResources = {requests: {cpu: "1000m", memory: "4Gi"}, limits: {cpu: "2000m", memory: "4Gi"}};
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
            ...telemetry, ...java, resources: documentResources, logLevels: {root: "debug", bulkRequestTrace: "off", failedRequests: "error"},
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
            memoryScaling: {growthFactor: 2, maxMemory: "8Gi"}, maxTotalPods: 6,
        } satisfies z.input<typeof USER_RFS_OPTIONS>;
        // A schema option added without a representative value fails here, instead of silently losing coverage.
        for (const [shape, values] of [
            [USER_CREATE_SNAPSHOT_OPTIONS.shape, snapshot],
            [USER_METADATA_OPTIONS.shape, metadata],
            [USER_RFS_OPTIONS.in.shape, documents],
        ] as const) {
            expect(Object.keys(values).sort()).toEqual(Object.keys(shape).sort());
        }
        const routing = {
            staticCollectionRouting: [{sourceIndex: "orders", collection: "orders-search"}],
            regexCollectionRouting: [{sourceIndex: "(.+)-archive", collection: "$1-search"}],
        };
        const options = {metadataMigrationConfig: metadata, documentBackfillConfig: documents, ...routing};
        const base = policyConfig();
        const target = {target: {
            endpoint: "https://123456789012.aoss.us-east-1.on.aws", collectionRouted: true,
            authConfig: {sigv4: {region: "us-east-1", service: "aoss"}},
        }};
        const repeated = withSnapshots({
            ...withEntry(base, options), skipApprovals: false, targetClusters: target,
        }, {orders: {repoName: "repo", config: {createSnapshotConfig: snapshot}}});
        const labels = ["orders-1", "orders-2", "orders-3"];
        const explicit = await process(withSnapshots({
            ...repeated,
            snapshotMigrationConfigs: labels.map((label, index) => ({
                fromSource: "source", toTarget: "target", fromSnapshot: label, slice: "main",
                ...(index > 0 ? {previousSnapshot: labels[index - 1]} : {}),
                ...options,
            })),
        }, Object.fromEntries(labels.map(label => [label, {repoName: "repo", config: {createSnapshotConfig: snapshot}}]))));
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
        const materialized = await rounds(withProxy(policyConfig()));
        for (const {config} of materialized) {
            expect(config.proxies).toEqual([]);
            expect(config.kafkaClusters).toBeUndefined();
            expect(config.snapshots[0].createSnapshotConfig[0].dependsOnProxySetups)
                .toEqual([expect.objectContaining({name: "capture", configChecksum: expect.any(String)})]);
        }
    });

    it.each([
        {repoPathUri: "s3://snapshots/repeat", awsRegion: "us-east-1", endpoint: "localstack://127.0.0.1:4566"},
        {repoPathUri: "gs://snapshots/repeat", endpoint: "http://gcs:4443"},
        {repoPathUri: "azure://storageaccount/snapshots", endpoint: "http://azure:10000"},
    ])("retains repository, auth, file sources and deployment defaults for $repoPathUri", async repo => {
        const config = policyConfig();
        const entry = config.snapshotMigrationConfigs[0];
        const initial = await process({
            ...withEntry(config, {
                documentBackfillConfig: {...entry.documentBackfillConfig,
                    failedDocumentStream: {type: "s3", bucket: "failures"},
                },
                metadataMigrationConfig: {metadataTransforms: [{
                    entryPoint: {javascriptFile: {configMap: "metadata-transform", path: "transform.js"}},
                }]},
            }),
            sourceClusters: {source: {...config.sourceClusters.source,
                authConfig: {basic: {secretName: "source-auth"}},
                snapshotInfo: {...config.sourceClusters.source.snapshotInfo, repos: {repo}},
            }},
        }, {defaultS3Region: "us-west-2"});
        const {config: later} = await materializeBackfillRound({sequencePlan: initial.snapshotSequences![0], round: 2});
        const first = initial.snapshotMigrations[0];
        const next = later.snapshotMigrations[0];
        expect(next.sourceAuth).toEqual(first.sourceAuth);
        expect(next.documentBackfillConfig).toEqual(first.documentBackfillConfig);
        // The failed-document bucket falls back to the repository region, then to the deployment default.
        expect(next.documentBackfillConfig?.failedDocumentStreamS3Region).toBe(
            "awsRegion" in repo ? repo.awsRegion : "us-west-2");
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
            spec: {dataSnapshotResourceName: "source-orders-1"},
            status: {
                configChecksum: "checksum", sequenceCompletionChecksum: "checksum",
                documentBackfill: {phase: "Completed", updatedAt: completed},
            },
        },
        snapshot: {
            metadata: {name: "source-orders-1"},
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
