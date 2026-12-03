import {describe, expect, it} from "@jest/globals";
import {promises as fs} from "fs";
import * as os from "os";
import * as path from "path";
import {OVERALL_MIGRATION_CONFIG} from "@opensearch-migrations/schemas";
import {z} from "zod";
import {
    buildLooseResolvedMigrationResources,
    buildResolvedMigrationResources,
    dryRunResourcePolicy,
    MigrationConfigTransformer,
    MigrationInitializer,
    ResolvedMigrationResource,
} from "../src";
import {main as resolveMigrationResourcesMain} from "../src/resolveMigrationResources";


// The sample authors the legacy nested form (slices keyed by name), which the
// schema normalizes on parse; reach the authored backfill block for mutation.
function sampleBackfillConfig(config: ReturnType<typeof sampleConfig>) {
    const [migration] = config.snapshotMigrationConfigs! as Array<Record<string, any>>;
    return migration.slices["slice-0"].documentBackfillConfig as Record<string, unknown>;
}

function sampleConfig(): z.infer<typeof OVERALL_MIGRATION_CONFIG> {
    return {
        sourceClusters: {
            source: {
                endpoint: "https://source.example.com",
                allowInsecure: true,
                version: "ES 7.10.2",
                snapshotInfo: {
                    repos: {
                        default: {
                            awsRegion: "us-east-2",
                            repoPathUri: "s3://bucket/path",
                        },
                    },
                    snapshots: {
                        snap1: {
                            repoName: "default",
                            config: {
                                createSnapshotConfig: {
                                    snapshotPrefix: "snap1",
                                    compressionEnabled: true,
                                },
                            },
                        },
                    },
                },
            },
        },
        targetClusters: {
            target: {
                endpoint: "https://target.example.com",
                allowInsecure: true,
            },
        },
        traffic: {
            kafkaClusters: {
                default: {
                    autoCreate: {},
                    topics: {"source-proxy": {}},
                },
            },
            proxies: {
                "source-proxy": {
                    source: "source",
                    kafka: "default",
                    kafkaTopic: "source-proxy",
                    proxyConfig: {
                        listenPort: 9200,
                    },
                },
            },
            replayers: {
                replay: {
                    fromCapturedTraffic: "source-proxy",
                    toTarget: "target",
                    replayerConfig: {
                        speedupFactor: 5,
                        tupleMaxFileSizeMb: 128,
                    },
                },
            },
        },
        snapshotMigrationConfigs: [{
            fromSource: "source",
            toTarget: "target",
                fromSnapshot: "snap1",
                slices: {
                    "slice-0": {
                    metadataMigrationConfig: {},
                    documentBackfillConfig: {
                        failedDocumentStream: {type: "disabled"},
                        maxConnections: 8,
                    },
                    },
                },
            },],
    } as any;
}

async function transformAndResolve(config: z.infer<typeof OVERALL_MIGRATION_CONFIG>) {
    const workflowConfig = await new MigrationConfigTransformer().processFromObject(config);
    const resolvedMigrationResources = buildResolvedMigrationResources(workflowConfig, "workflow-a");
    const resource = (kind: string, name: string) => {
        const match = resolvedMigrationResources.resources.find((r) => r.kind === kind && r.name === name);
        if (!match) {
            throw new Error(`Resource ${kind}/${name} not found`);
        }
        return match;
    };
    const singleResource = (kind: string) => {
        const matches = resolvedMigrationResources.resources.filter((r) => r.kind === kind);
        if (matches.length !== 1) {
            throw new Error(`Expected one ${kind} resource, found ${matches.length}`);
        }
        return matches[0];
    };
    return {workflowConfig, resolvedMigrationResources, resource, singleResource,};
}

describe("resolved migration resources", () => {
    it.each([
        [{}, "http://otel-collector-local:4317"],
        [{otelMetricsCollectorEndpoint: "http://custom:4317"}, "http://custom:4317"],
        [{otelMetricsExportEnabled: false}, ""],
    ] as const)("routes tiered worker metrics with options %j", async (options, expected) => {
        const config = sampleConfig();
        Object.assign(sampleBackfillConfig(config),
            {memoryScaling: {maxMemory: "32Gi"}}, options);
        const {singleResource} = await transformAndResolve(config);
        expect(singleResource("SnapshotMigration").parameters.documentBackfillOtelMetricsCollectorEndpoint)
            .toBe(expected);
    });

    it("extracts resolved resource parameters from transformed workflow config", async () => {
        const workflowConfig = await new MigrationConfigTransformer().processFromObject(sampleConfig());
        const resolvedMigrationResources = buildResolvedMigrationResources(workflowConfig, "workflow-a");

        expect(resolvedMigrationResources.workflowName).toBe("workflow-a");
        expect(resolvedMigrationResources.resources).toMatchSnapshot();
        expect(resolvedMigrationResources.resources.every((resource) =>
            resource.parameterPolicies === undefined
        )).toBe(true,);
    });

    it("makes source, target, and Kafka identity checksum changes visible in resolved CR specs", async () => {
        const sourceBefore = await transformAndResolve(sampleConfig());
        const sourceConfigAfter = sampleConfig();
        sourceConfigAfter.sourceClusters.source.endpoint = "https://source-b.example.com";
        const sourceAfter = await transformAndResolve(sourceConfigAfter);

        expect(sourceBefore.workflowConfig.proxies[0].configChecksum)
            .not.toBe(sourceAfter.workflowConfig.proxies[0].configChecksum,);
        expect(sourceBefore.resource("CaptureProxy", "source-proxy").parameters.sourceEndpoint)
            .toBe("https://source.example.com",);
        expect(sourceAfter.resource("CaptureProxy", "source-proxy").parameters.sourceEndpoint)
            .toBe("https://source-b.example.com",);

        const targetBefore = await transformAndResolve(sampleConfig());
        const targetConfigAfter = sampleConfig();
        targetConfigAfter.targetClusters.target.endpoint = "https://target-b.example.com";
        const targetAfter = await transformAndResolve(targetConfigAfter);

        expect(targetBefore.workflowConfig.snapshotMigrations[0].configChecksum)
            .not.toBe(targetAfter.workflowConfig.snapshotMigrations[0].configChecksum,);
        expect(targetBefore.workflowConfig.trafficReplays[0].configChecksum)
            .not.toBe(targetAfter.workflowConfig.trafficReplays[0].configChecksum,);
        expect(targetBefore.singleResource("SnapshotMigration").parameters.targetEndpoint)
            .toBe("https://target.example.com",);
        expect(targetAfter.singleResource("SnapshotMigration").parameters.targetEndpoint)
            .toBe("https://target-b.example.com",);
        expect(targetBefore.resource("TrafficReplay", "replay").parameters.targetEndpoint)
            .toBe("https://target.example.com",);
        expect(targetAfter.resource("TrafficReplay", "replay").parameters.targetEndpoint)
            .toBe("https://target-b.example.com",);

        const kafkaConfigBefore = sampleConfig();
        kafkaConfigBefore.traffic = {
            ...kafkaConfigBefore.traffic,
            kafkaClusters: {
            default: {
                existing: {kafkaConnection: "broker-a:9092"},
                topics: {"source-proxy": {}},
            },
            },
        } as any;
        const kafkaBefore = await transformAndResolve(kafkaConfigBefore);
        const kafkaConfigAfter = sampleConfig();
        kafkaConfigAfter.traffic = {
            ...kafkaConfigAfter.traffic,
            kafkaClusters: {
            default: {
                existing: {kafkaConnection: "broker-b:9092"},
                topics: {"source-proxy": {}},
            },
            },
        } as any;
        const kafkaAfter = await transformAndResolve(kafkaConfigAfter);

        expect(kafkaBefore.workflowConfig.proxies[0].topicConfigChecksum)
            .not.toBe(kafkaAfter.workflowConfig.proxies[0].topicConfigChecksum,);
        expect(kafkaBefore.workflowConfig.trafficReplays[0].fromCapturedTrafficConfigChecksum)
            .not.toBe(kafkaAfter.workflowConfig.trafficReplays[0].fromCapturedTrafficConfigChecksum,);
        expect(kafkaBefore.resource("CapturedTraffic", "source-proxy-topic").parameters.kafkaBrokers)
            .toBe("broker-a:9092",);
        expect(kafkaAfter.resource("CapturedTraffic", "source-proxy-topic").parameters.kafkaBrokers)
            .toBe("broker-b:9092",);
    });

    it("isolates replay speed changes from snapshot resources", async () => {
        const before = await transformAndResolve(sampleConfig());
        const afterConfig = sampleConfig();
        afterConfig.traffic!.replayers!.replay.replayerConfig!.speedupFactor = 12;
        const after = await transformAndResolve(afterConfig);

        expect(after.workflowConfig.trafficReplays[0].configChecksum)
            .not.toBe(before.workflowConfig.trafficReplays[0].configChecksum,);
        expect(after.workflowConfig.snapshots[0].createSnapshotConfig[0].configChecksum)
            .toBe(before.workflowConfig.snapshots[0].createSnapshotConfig[0].configChecksum,);
        expect(after.workflowConfig.snapshotMigrations[0].configChecksum)
            .toBe(before.workflowConfig.snapshotMigrations[0].configChecksum,);
        expect(after.singleResource("DataSnapshot").parameters)
            .toEqual(before.singleResource("DataSnapshot").parameters,);
        expect(after.singleResource("SnapshotMigration").parameters)
            .toEqual(before.singleResource("SnapshotMigration").parameters,);
    });

    it("isolates source auth changes to DataSnapshot resources", async () => {
        const withoutAuth = await transformAndResolve(sampleConfig());

        const beforeConfig = sampleConfig();
        beforeConfig.sourceClusters.source.authConfig = {
            basic: {secretName: "source-credentials-a"},
        };
        const before = await transformAndResolve(beforeConfig);

        const afterConfig = sampleConfig();
        afterConfig.sourceClusters.source.authConfig = {
            basic: {secretName: "source-credentials-b"},
        };
        const after = await transformAndResolve(afterConfig);

        expect(after.workflowConfig.proxies[0].configChecksum)
            .toBe(before.workflowConfig.proxies[0].configChecksum);
        expect(after.workflowConfig.proxies[0].checksumForSnapshot)
            .toBe(before.workflowConfig.proxies[0].checksumForSnapshot,);
        expect(after.workflowConfig.proxies[0].checksumForReplayer)
            .toBe(before.workflowConfig.proxies[0].checksumForReplayer,);
        expect(after.workflowConfig.proxies[0].configChecksum)
            .toBe(withoutAuth.workflowConfig.proxies[0].configChecksum,);
        expect(after.workflowConfig.proxies[0].checksumForSnapshot)
            .toBe(withoutAuth.workflowConfig.proxies[0].checksumForSnapshot,);
        expect(after.workflowConfig.proxies[0].checksumForReplayer)
            .toBe(withoutAuth.workflowConfig.proxies[0].checksumForReplayer,);
        expect(after.resource("CaptureProxy", "source-proxy").parameters)
            .not.toHaveProperty("sourceAuthBasicSecretName",);

        expect(after.workflowConfig.snapshots[0].createSnapshotConfig[0].configChecksum)
            .not.toBe(before.workflowConfig.snapshots[0].createSnapshotConfig[0].configChecksum,);
        expect(after.workflowConfig.snapshots[0].createSnapshotConfig[0].configChecksum)
            .not.toBe(withoutAuth.workflowConfig.snapshots[0].createSnapshotConfig[0].configChecksum,);
        expect(after.singleResource("DataSnapshot").parameters.sourceAuthBasicSecretName)
            .toBe("source-credentials-b");
        expect(after.singleResource("SnapshotMigration").parameters)
            .not.toHaveProperty("sourceAuthBasicSecretName");
    });

    it("does not invalidate an external-snapshot migration when source auth changes", async () => {
        const externalSnapshotConfig = (secretName: string) => {
            const config = sampleConfig();
            config.sourceClusters.source.authConfig = {basic: {secretName}};
            config.sourceClusters.source.snapshotInfo = {
                repos: {
                    default: {
                        awsRegion: "us-east-2",
                        repoPathUri: "s3://bucket/path",
                    },
                },
                snapshots: {
                    snap1: {
                        repoName: "default",
                        config: {externallyManagedSnapshotName: "existing-snapshot"},
                    },
                },
            } as any;
            return config;
        };

        const before = await transformAndResolve(externalSnapshotConfig("source-credentials-a"));
        const after = await transformAndResolve(externalSnapshotConfig("source-credentials-b"));
        const beforeMigration = before.workflowConfig.snapshotMigrations[0];
        const afterMigration = after.workflowConfig.snapshotMigrations[0];

        expect(before.resolvedMigrationResources.resources)
            .not.toContainEqual(expect.objectContaining({kind: "DataSnapshot"}),);
        expect(afterMigration.configChecksum).toBe(beforeMigration.configChecksum);
        expect(afterMigration.workloadIdentityChecksum).toBe(beforeMigration.workloadIdentityChecksum);
        expect(after.singleResource("SnapshotMigration").parameters)
            .not.toHaveProperty("sourceAuthBasicSecretName");
    });

    it("emits empty-string defaults for default-less fields so resolved params match the applied CR spec", async () => {
        // The apply manifests always write these default-less string fields with "" (expr.dig(..., "")).
        // The resolved parameters must emit the same keys so MigrationRun history / the dry-run preview
        // match the spec actually applied to the live CR, rather than silently omitting them.
        const {singleResource} = await transformAndResolve(sampleConfig());

        const dataSnapshot = singleResource("DataSnapshot");
        expect(dataSnapshot.parameters.otelTraceCollectorEndpoint).toBe("");
        expect(dataSnapshot.parameters.solrTopology).toBe("");

        const snapshotMigration = singleResource("SnapshotMigration");
        expect(snapshotMigration.parameters.metadataMigrationOtelTraceCollectorEndpoint).toBe("");
        expect(snapshotMigration.parameters.metadataMigrationTransformerConfig).toBe("");
        expect(snapshotMigration.parameters.metadataMigrationTransformerConfigFile).toBe("");
        expect(snapshotMigration.parameters.metadataMigrationCollectionRouting).toBe("");
        expect(snapshotMigration.parameters.documentBackfillCollectionRouting).toBe("");
    });

    it("omits capture proxy workflow-only file source fields from generated custom resources", async () => {
        const config = sampleConfig();
        config.traffic!.proxies!["source-proxy"].proxyConfig.tls = {
            mode: "existingSecret",
            secretName: "proxy-tls",
            clientAuth: {
                trustedClientCaFile: {
                    configMap: "trusted-client-roots",
                    path: "ca.crt",
                },
                consoleClientSecretName: "proxy-client-cert",
            },
        };

        const workflowConfig = await new MigrationConfigTransformer().processFromObject(config);
        const transformedProxyConfig = workflowConfig.proxies![0].proxyConfig;
        expect(transformedProxyConfig.tls).toEqual(expect.objectContaining({
            clientAuth: expect.objectContaining({
                consoleClientSecretName: "proxy-client-cert",
            }),
        }),);
        expect(transformedProxyConfig.fileSourceVolumes).toHaveLength(1);
        expect(transformedProxyConfig.fileSourceVolumeMounts).toHaveLength(1);
        expect(transformedProxyConfig.sslTrustCertFile).toMatch(/\/ca\.crt$/);

        const resolvedMigrationResources = buildResolvedMigrationResources(workflowConfig, "workflow-a");
        const proxyResource = resolvedMigrationResources.resources.find(
            (resource) =>
            resource.kind === "CaptureProxy" && resource.name === "source-proxy",);

        expect(proxyResource?.annotations).toEqual(expect.objectContaining({
            "migrations.opensearch.org/workflow-only-fields":
                "fileSourceVolumes,fileSourceVolumeMounts,sslTrustCertFile,requireClientAuth",
            "migrations.opensearch.org/workflow-only-hash": expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
            "migrations.opensearch.org/file-source-refs": JSON.stringify([{
                configMap: {name: "trusted-client-roots"},
                paths: ["ca.crt"],
            },]),
        }),);
        // clientAuth stays inside spec.tls (gated subtree); flat resolved bridge
        // fields and console-only client material are stripped from the custom resource.
        expect(proxyResource?.parameters).toEqual(expect.objectContaining({
            dependsOn: ["source-proxy-topic"],
            tls: {
                mode: "existingSecret",
                secretName: "proxy-tls",
                clientAuth: {
                    trustedClientCaFile: {
                        configMap: "trusted-client-roots",
                        path: "ca.crt",
                    },
                },
            },
        }),);
        expect((proxyResource?.parameters.tls as any).clientAuth.consoleClientSecretName).toBeUndefined();
        expect(proxyResource?.parameters).not.toHaveProperty("fileSourceVolumes");
        expect(proxyResource?.parameters).not.toHaveProperty("fileSourceVolumeMounts");
        expect(proxyResource?.parameters).not.toHaveProperty("sslTrustCertFile");
        expect(proxyResource?.parameters).not.toHaveProperty("sslTrustCertPem");
        expect(proxyResource?.parameters).not.toHaveProperty("sslTrustCertPemEnvVar");
        expect(proxyResource?.parameters).not.toHaveProperty("requireClientAuth");

        const bundle = await new MigrationInitializer().generateMigrationBundle(
            config,
            "workflow-a",
            {runNumber: 1700000000000,}
        );
        const proxyCr = bundle.customMigrationResources.items.find((resource: any) =>
            resource.kind === "CaptureProxy" && resource.metadata.name === "source-proxy",);
        expect(proxyCr.metadata.annotations).toEqual(proxyResource?.annotations);
        expect(proxyCr.spec).toEqual(proxyResource?.parameters);
    });

    it("includes policy metadata only when debug metadata is requested", async () => {
        const workflowConfig = await new MigrationConfigTransformer().processFromObject(sampleConfig());
        const resolvedMigrationResources = buildResolvedMigrationResources(
            workflowConfig,
            "workflow-a",
            {includeParameterPolicies: true,}
        );

        const replay = resolvedMigrationResources.resources.find(
            (resource) =>
            resource.kind === "TrafficReplay" && resource.name === "replay",);
        expect(replay?.parameterPolicies).toEqual(expect.arrayContaining([
            expect.objectContaining({
                specPath: ["speedupFactor"],
                changeRestriction: "safe",
            }),
            expect.objectContaining({
                specPath: ["tupleMaxFileSizeMb"],
                changeRestriction: "gated",
            }),
        ]),);
    });

    it("includes parameter provenance when resolving from user config", async () => {
        const config = sampleConfig();
        const workflowConfig = await new MigrationConfigTransformer().processFromObject(config);
        const resolvedMigrationResources = buildResolvedMigrationResources(
            workflowConfig,
            "workflow-a",
            {includeParameterProvenance: true, sourceConfig: config,}
        );

        const proxy = resolvedMigrationResources.resources.find(
            (resource) =>
            resource.kind === "CaptureProxy" && resource.name === "source-proxy",);
        expect(proxy?.parameterProvenance?.listenPort).toEqual(expect.objectContaining({
            presence: "authored",
            sourcePath: ["traffic", "proxies", "source-proxy", "proxyConfig", "listenPort"],
            value: 9200,
        }),);
        expect(proxy?.parameterProvenance?.dependsOn).toEqual(expect.objectContaining({
            presence: "generated",
            value: ["source-proxy-topic"],
        }),);

        const topic = resolvedMigrationResources.resources.find(
            (resource) =>
            resource.kind === "CapturedTraffic" && resource.name === "source-proxy-topic",);
        expect(topic?.displayFields).toEqual(expect.arrayContaining([
            "topicName",
            "partitions",
            "replicas"
        ]));
        expect(topic?.parameterProvenance?.topicName).toEqual(expect.objectContaining({
            presence: "authored",
            sourcePath: ["traffic", "proxies", "source-proxy", "kafkaTopic"],
            value: "source-proxy",
        }),);
        expect(topic?.parameterProvenance?.kafkaClusterName).toEqual(expect.objectContaining({
            presence: "authored",
            sourcePath: ["traffic", "proxies", "source-proxy", "kafka"],
            value: "default",
        }),);

        const replay = resolvedMigrationResources.resources.find(
            (resource) =>
            resource.kind === "TrafficReplay" && resource.name === "replay",);
        expect(replay?.parameterProvenance?.speedupFactor).toEqual(expect.objectContaining({
            presence: "authored",
            sourcePath: ["traffic", "replayers", "replay", "replayerConfig", "speedupFactor"],
            value: 5,
        }),);
        expect(replay?.parameterProvenance?.dependsOn).toEqual(expect.objectContaining({
            presence: "generated",
        }),);
    });

    it("does not synthesize a Kafka cluster for a missing reference", async () => {
        const config = sampleConfig();
        (config as any).traffic.kafkaClusters = {
            kafka: {autoCreate: {}},
        };
        delete (config as any).traffic.proxies["source-proxy"].kafka;

        const resolved = await buildLooseResolvedMigrationResources(config, "workflow-a");
        const kafkaClusters = resolved.resources.filter((resource) => resource.kind === "KafkaCluster");
        const topic = resolved.resources.find(
            (resource) =>
            resource.kind === "CapturedTraffic" && resource.name === "source-proxy-topic",);

        expect(resolved.projectionComplete).toBe(false);
        expect(kafkaClusters.map((resource) => resource.name)).toEqual(["kafka"]);
        expect(topic?.parameters.kafkaClusterName).toBe("");
        expect(topic?.diagnostics).toEqual(expect.arrayContaining([
            expect.objectContaining({
                path: ["traffic", "proxies", "source-proxy", "kafka"],
            }),
        ]));
    });

    it("dry-runs VAP-style decisions for safe, gated, impossible, and invariant changes", () => {
        const replayBefore: ResolvedMigrationResource = {
            apiVersion: "migrations.opensearch.org/v1alpha1",
            kind: "TrafficReplay",
            name: "replay",
            parameters: {speedupFactor: 4, tupleMaxFileSizeMb: 128},
            parameterPolicies: [],
        };
        const replayAfter: ResolvedMigrationResource = {
            ...replayBefore,
            parameters: {speedupFactor: 5, tupleMaxFileSizeMb: 256},
        };

        const unapprovedReplay = dryRunResourcePolicy(replayBefore, replayAfter);
        expect(unapprovedReplay.allowed).toBe(false);
        expect(unapprovedReplay.changes).toContainEqual(expect.objectContaining({
            path: "speedupFactor",
            result: "allowed",
        }),);
        expect(unapprovedReplay.changes).toContainEqual(expect.objectContaining({
            path: "tupleMaxFileSizeMb",
            result: "approval-required",
        }),);

        expect(dryRunResourcePolicy(replayBefore, replayAfter, {approved: true}).allowed).toBe(true);

        const kafkaBefore: ResolvedMigrationResource = {
            apiVersion: "migrations.opensearch.org/v1alpha1",
            kind: "KafkaCluster",
            name: "default",
            parameters: {auth: {type: "scram-sha-512"}},
            parameterPolicies: [],
        };
        const kafkaAfter = {
            ...kafkaBefore,
            parameters: {auth: {type: "none"}},
        };
        expect(dryRunResourcePolicy(kafkaBefore, kafkaAfter).changes).toContainEqual(expect.objectContaining({
            path: "auth.type",
            result: "blocked",
        }),);

        const trafficBefore: ResolvedMigrationResource = {
            apiVersion: "migrations.opensearch.org/v1alpha1",
            kind: "CapturedTraffic",
            name: "topic",
            parameters: {partitions: 3},
            parameterPolicies: [],
        };
        const trafficAfter = {
            ...trafficBefore,
            parameters: {partitions: 2},
        };
        expect(dryRunResourcePolicy(trafficBefore, trafficAfter, {approved: true}).changes).toContainEqual(expect.objectContaining({
            path: "partitions",
            result: "blocked",
            message: "partitions cannot decrease.",
        }),);
    });

    it("treats projected objects as equal regardless of key order", () => {
        const proxyBefore: ResolvedMigrationResource = {
            apiVersion: "migrations.opensearch.org/v1alpha1",
            kind: "CaptureProxy",
            name: "p2",
            parameters: {
                tls: {
                    dnsNames: ["p2", "p2.ma"],
                    issuerRef: {
                        group: "cert-manager.io",
                        kind: "ClusterIssuer",
                        name: "migrations-ca",
                    },
                    mode: "certManager",
                },
            },
        };
        const proxyAfter: ResolvedMigrationResource = {
            ...proxyBefore,
            parameters: {
                tls: {
                    mode: "certManager",
                    issuerRef: {
                        name: "migrations-ca",
                        kind: "ClusterIssuer",
                        group: "cert-manager.io",
                    },
                    dnsNames: ["p2", "p2.ma"],
                },
            },
        };

        expect(dryRunResourcePolicy(proxyBefore, proxyAfter).changes).toEqual([]);
    });

    it("dry-runs RFS maxConnections as gated only on increase and initialLeaseDuration as safe", () => {
        const before: ResolvedMigrationResource = {
            apiVersion: "migrations.opensearch.org/v1alpha1",
            kind: "SnapshotMigration",
            name: "migration",
            parameters: {documentBackfillMaxConnections: 10, documentBackfillInitialLeaseDuration: "PT1H"},
            parameterPolicies: [],
        };
        const withParameters = (parameters: Record<string, unknown>) =>
            ({...before, parameters: {...before.parameters, ...parameters}});

        expect(dryRunResourcePolicy(before, withParameters({documentBackfillMaxConnections: 5})).allowed).toBe(true);
        expect(dryRunResourcePolicy(before, withParameters({documentBackfillInitialLeaseDuration: "PT2H"})).allowed)
            .toBe(true);
        const raised = dryRunResourcePolicy(before, withParameters({documentBackfillMaxConnections: 20}));
        expect(raised.changes).toContainEqual(expect.objectContaining({
            path: "documentBackfillMaxConnections",
            result: "approval-required",
        }));
        expect(dryRunResourcePolicy(before, withParameters({documentBackfillMaxConnections: 20}), {approved: true})
            .allowed).toBe(true);
    });

    it("does not report legacy source auth fields as CaptureProxy or SnapshotMigration blockers", () => {
        for (const kind of ["CaptureProxy", "SnapshotMigration"]) {
            const before: ResolvedMigrationResource = {
                apiVersion: "migrations.opensearch.org/v1alpha1",
                kind,
                name: "resource",
                parameters: {sourceAuthType: "basic", sourceAuthBasicSecretName: "credentials-a",},
            };
            const after: ResolvedMigrationResource = {
                ...before,
                parameters: {sourceAuthType: "basic", sourceAuthBasicSecretName: "credentials-b",},
            };

            expect(dryRunResourcePolicy(before, after)).toEqual({
                kind,
                name: "resource",
                allowed: true,
                changes: [],
            });
        }
    });

    it("writes resolvedMigrationResources.json next to workflow outputs for local inspection", async () => {
        const initializer = new MigrationInitializer();
        const workflowConfig = await new MigrationConfigTransformer().processFromObject(sampleConfig());
        const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), "resolved-migration-resources-test-"));

        await initializer.generateOutputFiles(workflowConfig, outputDir, sampleConfig(), "workflow-a", {runNumber: 1700000000000,});

        const resolvedMigrationResources = JSON.parse(
            await fs.readFile(path.join(outputDir, "resolvedMigrationResources.json"), "utf8"),
        );
        expect(resolvedMigrationResources.workflowName).toBe("workflow-a");
        expect(resolvedMigrationResources.resources).toEqual(expect.arrayContaining([
            expect.objectContaining({
                kind: "TrafficReplay",
                name: "replay",
                parameters: expect.objectContaining({speedupFactor: 5}),
            }),
        ]),);
        expect(resolvedMigrationResources.resources.every((resource: any) =>
            resource.parameterPolicies === undefined
        ),).toBe(true);

        const preflightResources = JSON.parse(
            await fs.readFile(
                path.join(outputDir, "submissionPreflightResources.json"),
                "utf8"),
        );
        const policyCandidates = preflightResources.filter(
            (candidate: any) => candidate.policyResource
        );
        expect(policyCandidates.length).toBeGreaterThan(0);
        for (const candidate of policyCandidates) {
            expect(candidate.manifest.spec).toEqual(
                candidate.policyResource.parameters
            );
        }
    });

    it("builds resolved migration resources from a transformed workflow config file", async () => {
        const workflowConfig = await new MigrationConfigTransformer().processFromObject(sampleConfig());
        const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), "resolved-migration-resources-cli-test-"));
        const inputFile = path.join(outputDir, "workflowMigration.config.yaml");
        const outputFile = path.join(outputDir, "resolvedMigrationResources.json");
        await fs.writeFile(inputFile, JSON.stringify(workflowConfig, null, 2));

        await resolveMigrationResourcesMain([
            "--transformed-config", inputFile,
            "--workflow-name", "workflow-from-cli",
            "--output", outputFile,
        ]);

        const resolvedMigrationResources = JSON.parse(await fs.readFile(outputFile, "utf8"));
        expect(resolvedMigrationResources.workflowName).toBe("workflow-from-cli");
        expect(resolvedMigrationResources.resources).toContainEqual(expect.objectContaining({
            kind: "TrafficReplay",
            name: "replay",
            parameters: expect.objectContaining({speedupFactor: 5}),
        }),);
        expect(resolvedMigrationResources.resources.every((resource: any) =>
            resource.parameterPolicies === undefined
        ),).toBe(true);
    });

    it("can include parameter policies from the command line for debugging", async () => {
        const workflowConfig = await new MigrationConfigTransformer().processFromObject(sampleConfig());
        const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), "resolved-migration-resources-cli-test-"));
        const inputFile = path.join(outputDir, "workflowMigration.config.yaml");
        const outputFile = path.join(outputDir, "resolvedMigrationResources.json");
        await fs.writeFile(inputFile, JSON.stringify(workflowConfig, null, 2));

        await resolveMigrationResourcesMain([
            "--transformed-config", inputFile,
            "--workflow-name", "workflow-from-cli",
            "--include-parameter-policies",
            "--output", outputFile,
        ]);

        const resolvedMigrationResources = JSON.parse(await fs.readFile(outputFile, "utf8"));
        const replay = resolvedMigrationResources.resources.find((resource: any) =>
            resource.kind === "TrafficReplay" && resource.name === "replay",);
        expect(replay.parameterPolicies).toEqual(expect.arrayContaining([
            expect.objectContaining({
                specPath: ["tupleMaxFileSizeMb"],
                changeRestriction: "gated",
            }),
        ]),);
    });

    it("loosely projects incomplete user config for the manage resource view", async () => {
        const config = sampleConfig();
        delete (config.sourceClusters.source as any).endpoint;
        delete (config.traffic!.proxies!["source-proxy"] as any).proxyConfig;

        const resolved = await buildLooseResolvedMigrationResources(config, "workflow-a");

        expect(resolved.projectionMode).toBe("loose");
        expect(resolved.projectionComplete).toBe(false);
        expect(resolved.validation?.valid).toBe(false);
        expect(resolved.resources).toContainEqual(expect.objectContaining({
            kind: "CaptureProxy",
            name: "source-proxy",
            parameters: {dependsOn: ["source-proxy-topic"]},
            diagnostics: expect.arrayContaining([
                expect.objectContaining({
                    path: ["traffic", "proxies", "source-proxy", "proxyConfig"],
                }),
            ]),
        }),);
        expect(resolved.resources).toContainEqual(expect.objectContaining({
            kind: "CapturedTraffic",
            name: "source-proxy-topic",
            parameters: expect.objectContaining({
                kafkaClusterName: "default",
                topicName: "source-proxy",
            }),
        }),);
        expect(resolved.consoleResources?.sources).toContainEqual(expect.objectContaining({
            refName: "source",
            diagnostics: expect.arrayContaining([
                expect.objectContaining({
                    path: ["sourceClusters", "source", "endpoint"],
                }),
            ]),
        }),);
    });

    it("loosely projects valid user config with virtual resource provenance", async () => {
        const resolved = await buildLooseResolvedMigrationResources(sampleConfig(), "workflow-a");

        expect(resolved.projectionMode).toBe("loose");
        expect(resolved.projectionComplete).toBe(true);
        expect(resolved.resources.find(
                (resource) =>
            resource.kind === "CapturedTraffic" && resource.name === "source-proxy-topic",
        )?.parameterProvenance?.topicName,).toEqual(expect.objectContaining({
            presence: "authored",
            value: "source-proxy",
        }),);
        expect(resolved.consoleResources?.sources).toContainEqual(expect.objectContaining({
            refName: "source",
            parameterProvenance: expect.objectContaining({
                endpoint: expect.objectContaining({
                    presence: "authored",
                    sourcePath: ["sourceClusters", "source", "endpoint"],
                    value: "https://source.example.com",
                }),
                no_auth: expect.objectContaining({
                    presence: "defaulted",
                }),
            }),
        }),);
    });

    it("loosely projects config-only snapshot migrations for the manage resource view", async () => {
        const config = sampleConfig();
        ((config.sourceClusters.source.snapshotInfo as any).snapshots as any) = {};

        const resolved = await buildLooseResolvedMigrationResources(config, "workflow-a");

        expect(resolved.resources).toContainEqual(expect.objectContaining({
            kind: "SnapshotMigration",
            name: "source-target-snap1-slice-0",
            parameters: expect.objectContaining({
                sourceLabel: "source",
                targetLabel: "target",
                snapshotLabel: "snap1",
                migrationLabel: "slice-0",
            }),
            parameterProvenance: expect.objectContaining({
                migrationLabel: expect.objectContaining({
                    sourcePath: ["snapshotMigrationConfigs", "0", "slice"],
                }),
            }),
        }),);
    });

    it("names a partially authored snapshot migration with the same labels it carries", async () => {
        const config = sampleConfig();
        (config.snapshotMigrationConfigs as any) = [{
            fromSnapshot: "",
            fromSource: "",
            metadataMigrationConfig: {},
            slice: "s1",
            toTarget: "",
        }];

        const resolved = await buildLooseResolvedMigrationResources(config, "workflow-a");

        // Manage identifies snapshot migrations by the full four-part tuple, so
        // substituted labels have to reach the parameters, not just the name.
        const migration = resolved.resources.find(resource => resource.kind === "SnapshotMigration");
        expect(migration?.name).toBe("source-0-target-0-snapshot-0-s1");
        expect(migration?.parameters).toEqual(expect.objectContaining({
            migrationLabel: "s1",
            snapshotLabel: "snapshot-0",
            sourceLabel: "source-0",
            targetLabel: "target-0",
        }));
        expect(migration?.parameters.dependsOn).toEqual([]);
    });

    it("returns best-effort resources from the loose CLI without exiting on validation errors", async () => {
        const config = sampleConfig();
        delete (config.traffic!.proxies!["source-proxy"] as any).proxyConfig;
        const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), "resolved-migration-resources-loose-cli-test-"));
        const inputFile = path.join(outputDir, "workflowMigration.config.yaml");
        const outputFile = path.join(outputDir, "resolvedMigrationResources.json");
        await fs.writeFile(inputFile, JSON.stringify(config, null, 2));

        await resolveMigrationResourcesMain([
            "--user-config", inputFile,
            "--workflow-name", "workflow-from-cli",
            "--validation-mode", "loose",
            "--output", outputFile,
        ]);

        const resolved = JSON.parse(await fs.readFile(outputFile, "utf8"));
        expect(resolved.validation.valid).toBe(false);
        expect(resolved.resources).toContainEqual(expect.objectContaining({
            kind: "CaptureProxy",
            name: "source-proxy",
            diagnostics: expect.arrayContaining([
                expect.objectContaining({path: ["traffic", "proxies", "source-proxy", "proxyConfig"],}),
            ]),
        }),);
        expect(resolved.resources.find((resource: any) =>
            resource.kind === "CapturedTraffic" && resource.name === "source-proxy-topic",
        ).parameterProvenance.topicName,).toEqual(expect.objectContaining({
            presence: "authored",
            value: "source-proxy",
        }),);
    });
});

describe("memory tier transitions on a running SnapshotMigration", () => {
    const migration = (tiers: string[]) => ({kind: "SnapshotMigration", name: "active",
        parameters: {documentBackfillMemoryScalingTierTable: tiers}});

    it("resolves an omitted block and an explicit base ceiling to the same workflow config", async () => {
        const config = sampleConfig();
        const backfill = sampleBackfillConfig(config);
        Object.assign(backfill, {resources: {requests: {memory: "2Gi"}, limits: {memory: "4Gi"}}});
        const before = await transformAndResolve(config);
        Object.assign(backfill, {memoryScaling: {maxMemory: "4096Mi"}});
        const after = await transformAndResolve(config);
        expect(after.workflowConfig.snapshotMigrations).toEqual(before.workflowConfig.snapshotMigrations);
    });

    it("retains the workload identity when enabling tiers through the user configuration", async () => {
        const config = sampleConfig();
        const before = await transformAndResolve(config);
        Object.assign(sampleBackfillConfig(config),
            {memoryScaling: {maxMemory: "32Gi"}});
        const after = await transformAndResolve(config);
        const original = before.workflowConfig.snapshotMigrations[0];
        const updated = after.workflowConfig.snapshotMigrations[0];
        expect(updated.workloadIdentityChecksum).toBe(original.workloadIdentityChecksum);
        expect(updated.configChecksum).not.toBe(original.configChecksum);
        expect(dryRunResourcePolicy(before.singleResource("SnapshotMigration"),
            after.singleResource("SnapshotMigration")).allowed).toBe(true);
    });

    it("allows an equivalent ceiling or a higher tier", () => {
        const fixed = migration(["4Gi"]);
        const equivalent = migration(["4096Mi"]);
        const expanded = migration(["4Gi", "6Gi"]);
        expect(dryRunResourcePolicy(fixed, equivalent).allowed).toBe(true);
        expect(dryRunResourcePolicy(equivalent, expanded).allowed).toBe(true);
    });

    it("rejects lowering or removing the ceiling even with approval", () => {
        const active = migration(["4Gi", "8Gi"]);
        for (const next of [migration(["4Gi", "8000Mi"]), migration([])]) {
            expect(dryRunResourcePolicy(active, next, {approved: true}).allowed).toBe(false);
        }
    });
});
