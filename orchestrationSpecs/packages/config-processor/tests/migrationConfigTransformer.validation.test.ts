import { MigrationConfigTransformer, normalizeUserConfig } from "../src/migrationConfigTransformer";
import { OVERALL_MIGRATION_CONFIG } from "@opensearch-migrations/schemas";
import { crdName } from "../src/crdNaming";

describe("MigrationConfigTransformer validation", () => {
    let transformer: MigrationConfigTransformer;

    beforeEach(() => {
        transformer = new MigrationConfigTransformer();
    });

    const baseConfig = {
        skipApprovals: false,
        sourceClusters: {
            source1: {
                endpoint: "https://elasticsearch-master-headless:9200",
                allowInsecure: true,
                version: "ES 7.10",
                authConfig: {
                    basic: {
                        secretName: "source1-creds",
                },
                },
                snapshotInfo: {
                    repos: {
                        default: {
                            awsRegion: "us-east-2",
                            endpoint: "http://localhost:4566",
                            repoPathUri: "s3://test-bucket",
                    },
                    },
                    snapshots: {
                        snap1: {
                            config: {
                                createSnapshotConfig: {},
                            },
                            repoName: "default",
                        },
                    },
                },
            },
        },
        targetClusters: {
            target1: {
                endpoint: "https://opensearch-cluster-master-headless:9200",
                allowInsecure: true,
                authConfig: {
                    basic: {
                        secretName: "target1-creds",
                    },
                },
            },
        },
        snapshotMigrationConfigs: [
            {
                fromSource: "source1",
                toTarget: "target1",
                fromSnapshot: "snap1",
                slices: {
                    "slice-0": {
                        skipApprovals: false,
                        metadataMigrationConfig: {
                            skipEvaluateApproval: true,
                            skipMigrateApproval: true,
                        },
                    },
                },
                },
        ],
        traffic: {
            kafkaClusters: {
                default: {
                    autoCreate: {},
                    topics: {proxy1: {}},
                },
            },
            proxies: {
                proxy1: {
                    source: "source1",
                    kafka: "default",
                    kafkaTopic: "proxy1",
                    proxyConfig: {listenPort: 9201 },
                },
            },
            replayers: {
                replay1: {
                    fromCapturedTraffic: "proxy1",
                    toTarget: "target1",
                },
            },
        },
    };

    const cloneBaseConfig = () => JSON.parse(JSON.stringify(baseConfig));

    it("should omit version from transformed target identities while retaining source version", async () => {
        const result = await transformer.processFromObject(cloneBaseConfig());
        const snapshotMigration = result.snapshotMigrations![0];
        const trafficReplay = result.trafficReplays![0];

        expect(snapshotMigration.sourceConnectionIdentity).toEqual(expect.objectContaining({
            version: "ES 7.10",
        }));
        expect(snapshotMigration.targetConnectionIdentity).not.toHaveProperty("version");
        expect(trafficReplay.targetConnectionIdentity).not.toHaveProperty("version");
        expect(snapshotMigration.targetConnectionIdentity).toEqual(expect.objectContaining({
            solrContextPath: "",
        }));
    });

    it("should lower the user-facing failed-document stream object to internal RFS options", async () => {
        const config = cloneBaseConfig();
        config.snapshotMigrationConfigs[0].slices["slice-0"] = {
            documentBackfillConfig: {
                failedDocumentStream: {
                    type: "s3",
                    bucket: "failed-documents",
                    prefix: "migration-a/",
                    region: "us-west-2",
                    endpoint: "https://s3.us-west-2.amazonaws.com",
                    maxBufferBytes: 123456,
                },
            },
        };

        const result = await transformer.processFromObject(config);
        const documentBackfillConfig = result.snapshotMigrations![0].documentBackfillConfig!;

        expect(documentBackfillConfig).toEqual(expect.objectContaining({
            failedDocumentStreamS3Bucket: "failed-documents",
            failedDocumentStreamS3Prefix: "migration-a/",
            failedDocumentStreamS3Region: "us-west-2",
            failedDocumentStreamS3Endpoint: "https://s3.us-west-2.amazonaws.com",
            failedDocumentStreamMaxBufferBytes: 123456,
            disableFailedDocumentStream: false,
        }));
        expect(documentBackfillConfig).not.toHaveProperty("failedDocumentStream");
    });

    it("should reject rogue key at top level", () => {
        const configWithRogueKey = {
            ...baseConfig,
            rogueTopLevel: "should fail",
        };

        expect(() => {
            transformer.validateInput(configWithRogueKey);
        }).toThrow(/Unrecognized key 'rogueTopLevel' at: rogueTopLevel/);
    });

    it("should reject rogue key in union (authConfig.basic)", () => {
        const configWithRogueInUnion = {
            ...baseConfig,
            sourceClusters: {
                ...baseConfig.sourceClusters,
                source1: {
                    ...baseConfig.sourceClusters.source1,
                    authConfig: {
                        basic: {
                            secretName: "source1-creds",
                            rogueInUnion: "should fail",
                        },
                    },
                },
            },
        };

        expect(() => {
            transformer.validateInput(configWithRogueInUnion);
        }).toThrow(/Unrecognized key 'rogueInUnion' at: sourceClusters\.source1\.authConfig\.basic\.rogueInUnion/);
    });

    it.each([
        ["OS 2.19", "snapshots", "backups"],
        ["SOLR 9.7.0", "backups", "snapshots"],
    ])(
        "reports the version-specific snapshotInfo collection through CLI validation for %s",
        (version, expectedCollection, irrelevantCollection) => {
            const config = cloneBaseConfig() as any;
            config.sourceClusters.source1.version = version;
            config.sourceClusters.source1.snapshotInfo = {
                repos: config.sourceClusters.source1.snapshotInfo.repos,
            };

            expect(() => transformer.validateInput(config)).toThrow(
                new RegExp(
                    `expected record, received undefined at: `
                    + `sourceClusters\\.source1\\.snapshotInfo\\.${expectedCollection}`,
                ),
            );
            try {
                transformer.validateInput(config);
                throw new Error("Expected snapshotInfo validation to fail");
            } catch (error) {
                expect(String(error)).not.toContain(
                    `snapshotInfo.${irrelevantCollection}`,
                );
                expect(String(error)).not.toMatch(/snapshotInfo(?:\\b|:).*Invalid input/);
            }
        },
    );

    it.each([
        { globalValue: undefined, innerValue: undefined, expectedValue: false, expectedBeginValue: false, },
        { globalValue: undefined, innerValue: false, expectedValue: false, expectedBeginValue: false, },
        { globalValue: undefined, innerValue: true, expectedValue: true, expectedBeginValue: true, },
        { globalValue: false, innerValue: undefined, expectedValue: false, expectedBeginValue: false, },
        { globalValue: false, innerValue: false, expectedValue: false, expectedBeginValue: false, },
        { globalValue: false, innerValue: true, expectedValue: true, expectedBeginValue: true, },
        { globalValue: true, innerValue: undefined, expectedValue: true, expectedBeginValue: false, },
        { globalValue: true, innerValue: false, expectedValue: false, expectedBeginValue: false, },
        { globalValue: true, innerValue: true, expectedValue: true, expectedBeginValue: true, },
    ])(
        "should resolve global=$globalValue and inner=$innerValue to skip=$expectedValue and begin=$expectedBeginValue",
        async ({ globalValue, innerValue, expectedValue, expectedBeginValue }) => {
            const config = cloneBaseConfig();

            if (globalValue === undefined) {
                delete config.skipApprovals;
            } else {
                config.skipApprovals = globalValue;
            }
            if (innerValue === undefined) {
                delete config.requireBeginApproval;
                delete config.traffic.proxies.proxy1.skipApproval;
            } else {
                config.requireBeginApproval = innerValue;
                config.traffic.proxies.proxy1.skipApproval = innerValue;
            }

            delete config.snapshotMigrationConfigs[0].slices["slice-0"].skipApprovals;
            config.snapshotMigrationConfigs[0].slices["slice-0"] = {
                metadataMigrationConfig: innerValue === undefined ? {} : {
                    skipEvaluateApproval: innerValue,
                    skipMigrateApproval: innerValue,
                },
                documentBackfillConfig: innerValue === undefined ? {
                    failedDocumentStream: {type: "disabled"},
                } : {
                    failedDocumentStream: {type: "disabled"},
                    skipApproval: innerValue,
                },
            };

            const result = await transformer.processFromObject(config);
            const migration = result.snapshotMigrations?.[0] as any;

            expect(result.requireBeginApproval).toBe(expectedBeginValue);
            expect(result.proxies?.[0]?.skipApproval).toBe(expectedValue);
            expect(migration?.metadataMigrationConfig?.skipEvaluateApproval).toBe(expectedValue);
            expect(migration?.metadataMigrationConfig?.skipMigrateApproval).toBe(expectedValue);
            expect(migration?.documentBackfillConfig?.skipApproval).toBe(expectedValue);
        },
    );

    it("should let per-migration skipApprovals override global skipApprovals for snapshot gates", async () => {
        const config = cloneBaseConfig();
        config.skipApprovals = true;
        config.snapshotMigrationConfigs[0].slices["slice-0"].skipApprovals = false;
        config.snapshotMigrationConfigs[0].slices["slice-0"] = {
            skipApprovals: false,
            metadataMigrationConfig: {},
            documentBackfillConfig: {failedDocumentStream: {type: "disabled"}},
        };

        const result = await transformer.processFromObject(config);
        const migration = result.snapshotMigrations?.[0] as any;

        expect(migration?.metadataMigrationConfig?.skipEvaluateApproval).toBe(false);
        expect(migration?.metadataMigrationConfig?.skipMigrateApproval).toBe(false);
        expect(migration?.documentBackfillConfig?.skipApproval).toBe(false);
    });

    it("should materialize component log-level defaults before building workflows", async () => {
        const config = cloneBaseConfig();
        config.snapshotMigrationConfigs[0].slices["slice-0"] = {
            metadataMigrationConfig: {},
            documentBackfillConfig: {failedDocumentStream: {type: "disabled"}},
        };

        const result = await transformer.processFromObject(config);
        const migration = result.snapshotMigrations[0];

        expect(result.proxies[0].proxyConfig.logLevels).toEqual({root: "info"});
        expect(result.trafficReplays[0].replayerConfig.logLevels).toEqual({root: "info"});
        expect(migration.metadataMigrationConfig?.logLevels).toEqual({root: "info"});
        expect(migration.documentBackfillConfig?.logLevels).toEqual({
            root: "info",
            bulkRequestTrace: "off",
            failedRequests: "warn",
        });
    });

    it("should preserve configured log levels while materializing missing defaults", async () => {
        const config = cloneBaseConfig();
        config.traffic.proxies.proxy1.proxyConfig.logLevels = {root: "debug"};
        config.traffic.replayers.replay1.replayerConfig = {
            logLevels: {root: "trace"},
        };
        config.snapshotMigrationConfigs[0].slices["slice-0"] = {
            metadataMigrationConfig: {
                logLevels: {root: "warn"},
            },
            documentBackfillConfig: {
                failedDocumentStream: {type: "disabled"},
                logLevels: {root: "error"},
            },
        };

        const result = await transformer.processFromObject(config);
        const migration = result.snapshotMigrations[0];

        expect(result.proxies[0].proxyConfig.logLevels).toEqual({root: "debug"});
        expect(result.trafficReplays[0].replayerConfig.logLevels).toEqual({root: "trace"});
        expect(migration.metadataMigrationConfig?.logLevels).toEqual({root: "warn"});
        expect(migration.documentBackfillConfig?.logLevels).toEqual({
            root: "error",
            bulkRequestTrace: "off",
            failedRequests: "warn",
        });
    });

    it("should let per-gate skip flags override broader skipApprovals", async () => {
        const config = cloneBaseConfig();
        config.skipApprovals = true;
        delete config.snapshotMigrationConfigs[0].slices["slice-0"].skipApprovals;
        config.snapshotMigrationConfigs[0].slices["slice-0"] = {
            metadataMigrationConfig: {
                skipEvaluateApproval: false,
            },
            documentBackfillConfig: {
                failedDocumentStream: {type: "disabled"},
                skipApproval: false,
            },
        };

        const result = await transformer.processFromObject(config);
        const migration = result.snapshotMigrations?.[0] as any;

        expect(migration?.metadataMigrationConfig?.skipEvaluateApproval).toBe(false);
        expect(migration?.metadataMigrationConfig?.skipMigrateApproval).toBe(true);
        expect(migration?.documentBackfillConfig?.skipApproval).toBe(false);
    });

    it('should pass collectionRouting to both metadata and backfill as JSON for a collection-routed target', async () => {
        const config = cloneBaseConfig() as any;
        // A replayer on a collection-routed target would need a request transform
        delete config.traffic;
        config.targetClusters.target1 = {
            endpoint: "https://123456789012.aoss.us-east-1.on.aws",
            authConfig: {sigv4: {region: "us-east-1", service: "aoss"}},
            collectionRouted: true
        };
        const collectionRouting = {
            staticCollectionRouting: [{sourceIndex: "shared-config", collection: "common"}],
            regexCollectionRouting: [{sourceIndex: "(.+)[-_]\\d{4}", collection: "$1"}]
        };
        config.snapshotMigrationConfigs[0].slices["slice-0"] = {
            ...collectionRouting,
            metadataMigrationConfig: {},
            documentBackfillConfig: {failedDocumentStream: {type: "disabled"}}
        };

        const result = await transformer.processFromObject(config);
        const migration = result.snapshotMigrations?.[0] as any;

        expect(JSON.parse(migration.metadataMigrationConfig.collectionRouting)).toEqual(collectionRouting);
        expect(JSON.parse(migration.documentBackfillConfig.collectionRouting)).toEqual(collectionRouting);
        expect(migration.targetConfig.collectionRouted).toBe(true);
    });

    it('should pass a replayer with a request transform through for a collection-routed target', async () => {
        const config = cloneBaseConfig() as any;
        config.targetClusters.target1 = {
            endpoint: "https://123456789012.aoss.us-east-1.on.aws",
            authConfig: {sigv4: {region: "us-east-1", service: "aoss"}},
            collectionRouted: true
        };
        config.snapshotMigrationConfigs[0].slices["slice-0"] = {
            staticCollectionRouting: [{sourceIndex: "shared-config", collection: "common"}],
            metadataMigrationConfig: {},
            documentBackfillConfig: {failedDocumentStream: {type: "disabled"}}
        };
        config.traffic.replayers.replay1.replayerConfig = {
            requestTransforms: {entryPoint: {javascript: "(m) => m"}}
        };

        const result = await transformer.processFromObject(config);
        const replay = result.trafficReplays?.[0] as any;

        expect(replay.replayerConfig.transformerConfig).toEqual(expect.any(String));
        expect(replay.toTarget.authConfig.sigv4.service).toBe("aoss");
    });

    it('should pass the replayer request filter config through to the replayer process options', async () => {
        const config = cloneBaseConfig() as any;
        config.targetClusters.target1 = {
            endpoint: "https://search-domain.us-east-1.es.amazonaws.com",
            authConfig: {sigv4: {region: "us-east-1", service: "es"}},
        };
        const requestFilterConfig = JSON.stringify({
            JsonJMESPathPredicateProvider: {script: "method != 'DELETE'"}
        });
        config.traffic.replayers.replay1.replayerConfig = {requestFilterConfig};

        const result = await transformer.processFromObject(config);
        const replay = result.trafficReplays?.[0] as any;

        expect(replay.replayerConfig.requestFilterConfig).toBe(requestFilterConfig);
        expect(replay.toTarget.authConfig.sigv4.service).toBe("es");
    });

    it('should leave the request filter unset so the replayer applies its SigV4 default', async () => {
        const config = cloneBaseConfig() as any;
        config.targetClusters.target1 = {
            endpoint: "https://search-domain.us-east-1.es.amazonaws.com",
            authConfig: {sigv4: {region: "us-east-1", service: "es"}},
        };

        const result = await transformer.processFromObject(config);
        const replay = result.trafficReplays?.[0] as any;

        expect(replay.replayerConfig).not.toHaveProperty("requestFilterConfig");
    });

    it('should pass only the routing lists that are set', async () => {
        const config = cloneBaseConfig() as any;
        delete config.traffic;
        config.targetClusters.target1 = {
            endpoint: "https://123456789012.aoss.us-east-1.on.aws",
            authConfig: {sigv4: {region: "us-east-1", service: "aoss"}},
            collectionRouted: true
        };
        const regexCollectionRouting = [{sourceIndex: "(vectors)_.*", collection: "tenant-$1"}];
        config.snapshotMigrationConfigs[0].slices["slice-0"] = {
            regexCollectionRouting,
            metadataMigrationConfig: {}
        };

        const result = await transformer.processFromObject(config);
        const migration = result.snapshotMigrations?.[0] as any;

        expect(JSON.parse(migration.metadataMigrationConfig.collectionRouting)).toEqual({regexCollectionRouting});
    });

    it('should reject the old single collectionRouting list', async () => {
        const config = cloneBaseConfig() as any;
        delete config.traffic;
        config.targetClusters.target1 = {
            endpoint: "https://123456789012.aoss.us-east-1.on.aws",
            authConfig: {sigv4: {region: "us-east-1", service: "aoss"}},
            collectionRouted: true
        };
        config.snapshotMigrationConfigs[0].slices["slice-0"] = {
            collectionRouting: [{sourceIndex: "regex:(.+)-\\d{4}", collection: "$1"}],
            metadataMigrationConfig: {}
        };

        // The routed-target rule points users of the old field at the new ones
        await expect(transformer.processFromObject(config)).rejects.toThrow(
            /needs at least one staticCollectionRouting or regexCollectionRouting entry/);
    });

    it('should leave collectionRouting out for other targets', async () => {
        const config = cloneBaseConfig();
        config.snapshotMigrationConfigs[0].slices["slice-0"] = {
            metadataMigrationConfig: {},
            documentBackfillConfig: {failedDocumentStream: {type: "disabled"}}
        };
        const result = await transformer.processFromObject(config);
        const migration = result.snapshotMigrations?.[0] as any;

        expect(migration.metadataMigrationConfig).not.toHaveProperty('collectionRouting');
        expect(migration.documentBackfillConfig).not.toHaveProperty('collectionRouting');
    });

    it('should carry metadata memory overrides from user input into populated workflow resources', async () => {
        const config = cloneBaseConfig();
        const inputResources = {
            requests: {
                memory: "3Gi"
            },
            limits: {
                memory: "4Gi"
            }
        };
        const expectedResources = {
            requests: {
                cpu: "500m",
                memory: "3Gi"
            },
            limits: {
                cpu: "500m",
                memory: "4Gi"
            }
        };
        config.snapshotMigrationConfigs[0].slices["slice-0"] = {
            metadataMigrationConfig: {
                resources: inputResources
            }
        };

        expect(
            config.snapshotMigrationConfigs[0].slices["slice-0"].metadataMigrationConfig.resources
        ).toEqual(inputResources);

        const normalized = normalizeUserConfig(OVERALL_MIGRATION_CONFIG.parse(config));
        expect(
            normalized.snapshotMigrationConfigs[0].metadataMigrationConfig!.resources
        ).toEqual(expectedResources);

        const result = await transformer.processFromObject(config);
        const metadataConfig = result.snapshotMigrations?.[0]?.metadataMigrationConfig as any;

        expect(metadataConfig?.resources).toEqual(expectedResources);
    });

    it('should reject rogue key in nested object (snapshotInfo)', () => {
        const configWithRogueInNested = {
            ...baseConfig,
            sourceClusters: {
                ...baseConfig.sourceClusters,
                source1: {
                    ...baseConfig.sourceClusters.source1,
                    snapshotInfo: {
                        ...baseConfig.sourceClusters.source1.snapshotInfo,
                        rogueInNested: "should fail",
                    },
                },
            },
        };

        expect(() => {
            transformer.validateInput(configWithRogueInNested);
        }).toThrow(/Unrecognized key 'rogueInNested' at: sourceClusters\.source1\.snapshotInfo\.rogueInNested/);
    });

    it("should reject rogue keys inside piped document backfill options", () => {
        const config = cloneBaseConfig();
        config.snapshotMigrationConfigs[0].slices["slice-0"] = {
            documentBackfillConfig: {
                failedDocumentStream: {type: "disabled"},
                podReplicas: 1,
                documentBackfillPodReplicas: 2,
            },
        };

        expect(() => {
            transformer.validateInput(config);
        }).toThrow(/Unrecognized key 'documentBackfillPodReplicas' at: snapshotMigrationConfigs\.0\.documentBackfillConfig\.documentBackfillPodReplicas/,);
    });

    it("should reject stale pod replica keys outside proxy and replayer config blocks", () => {
        const config = cloneBaseConfig() as any;
        config.traffic.proxies.proxy1.podReplicas = 2;

        expect(() => {
            transformer.validateInput(config);
        }).toThrow(/Unrecognized key 'podReplicas' at: traffic\.proxies\.proxy1\.podReplicas/);

        delete config.traffic.proxies.proxy1.podReplicas;
        config.traffic.replayers.replay1.podReplicas = 2;

        expect(() => {
            transformer.validateInput(config);
        }).toThrow(/Unrecognized key 'podReplicas' at: traffic\.replayers\.replay1\.podReplicas/);
    });

    it("should validate refinements (bad repoName reference)", () => {
        // This is now a schema-level validation since repoName is inside snapshotInfo.snapshots
        // The refinement would need to be re-enabled in the schema
    });

    it("should accept valid configuration", () => {
        expect(() => {
            transformer.validateInput(baseConfig);
        }).not.toThrow();
    });

    it("should reject solrCollections on a user-facing ES/OS createSnapshotConfig", () => {
        // solrCollections is a Solr-only, internal (ARGO) field. It must not be settable on the
        // user-facing ES/OS snapshot config; ES/OS users use indexAllowlist instead.
        const configWithSolrCollections = cloneBaseConfig();
        configWithSolrCollections.sourceClusters.source1.snapshotInfo.snapshots.snap1.config.createSnapshotConfig = {
            solrCollections: ["collectionA"],
        };

        expect(() => {
            transformer.validateInput(configWithSolrCollections);
        }).toThrow(/Unrecognized key.*solrCollections/);
    });

    it("should reject solrContextPath on a user-facing ES/OS createSnapshotConfig", () => {
        // Solr-only as well: ES/OS snapshots have no context path to configure.
        const configWithContextPath = cloneBaseConfig();
        configWithContextPath.sourceClusters.source1.snapshotInfo.snapshots.snap1.config.createSnapshotConfig = {
            solrContextPath: "/tenant-a/solr",
        };

        expect(() => {
            transformer.validateInput(configWithContextPath);
        }).toThrow(/Unrecognized key.*solrContextPath/);
    });

    it("stamps a sanitized resourceName on each snapshot migration", async () => {
        const result = await transformer.processFromObject(baseConfig);
        const m = result.snapshotMigrations[0];
        // The resolved CRD name is computed once here so downstream consumers
        // (initializer CR name, uid-map key, workflow resourceName) all match.
        expect(m.resourceName).toBe(crdName(m.sourceLabel, m.targetConfig.label, m.label, m.migrationLabel));
        expect(m.resourceName).toBe("source1-target1-snap1-slice-0");
    });

    it("stamps resourceName on each dependsOnSnapshotMigrations entry", async () => {
        const config = cloneBaseConfig();
        config.traffic.replayers.replay1.dependsOnSnapshotMigrations = [
            { source: "source1", snapshot: "snap1" }
        ];
        const result = await transformer.processFromObject(config);
        const dep = result.trafficReplays[0].dependsOnSnapshotMigrations[0];
        expect(dep.resourceName).toBe("source1-target1-snap1-slice-0");
    });

    it("rejects a replayer dependency that matches no snapshot migration", async () => {
        const config = cloneBaseConfig();
        config.traffic.replayers.replay1.dependsOnSnapshotMigrations = [
            { source: "source1", snapshot: "snap1" }
        ];
        config.snapshotMigrationConfigs = [];
        await expect(transformer.processFromObject(config)).rejects.toThrow(
            /dependsOnSnapshotMigrations\[0\] does not match any snapshot migration/
        );
    });

    it("should reject s3 traffic sources that reference an unknown kafka cluster", () => {
        const config = cloneBaseConfig();
        config.traffic.s3Sources = {
            "loaded-dump": {
                s3Uri: "s3://traffic-bucket/captures/one.proto.gz",
                awsRegion: "us-east-1",
                kafka: "missing",
                kafkaTopic: "loaded-dump",
                sourceLabel: "detached-source",
            },
        };
        config.traffic.replayers.replay1.fromCapturedTraffic = "loaded-dump";

        expect(() => transformer.validateInput(config))
            .toThrow(/s3Source 'loaded-dump' references unknown kafka cluster 'missing'/,);
    });

    it("should reject capture proxies without an explicit kafka reference", () => {
        const config = cloneBaseConfig();
        config.traffic.kafkaClusters = {
            kafka: {autoCreate: {}},
        };
        delete config.traffic.proxies.proxy1.kafka;

        expect(() => transformer.validateInput(config))
            .toThrow(/expected string.*traffic\.proxies\.proxy1\.kafka/i);
    });

    it("should require source endpoint when snapshots or capture proxies reference the source", () => {
        const config = cloneBaseConfig();
        config.sourceClusters.source1.endpoint = "";

        expect(() => transformer.validateInput(config))
            .toThrow(/Source endpoint is required because snapshotMigrationConfigs\[0\], traffic\.proxies\.proxy1 references this source\. at: sourceClusters\.source1\.endpoint/,);
    });

    it("should allow snapshot migrations over externally managed snapshots without a source endpoint", () => {
        const config = cloneBaseConfig();
        config.sourceClusters.source1.endpoint = "";
        config.sourceClusters.source1.snapshotInfo.snapshots.snap1.config = {
            externallyManagedSnapshotName: "preexisting-snapshot",
        };
        delete config.traffic;

        expect(() => transformer.validateInput(config)).not.toThrow();
    });

    it("should reject kafka cluster configs that define both modes", () => {
        const config = cloneBaseConfig();
        config.traffic.kafkaClusters.default = {
            autoCreate: {},
            topics: {proxy1: {}},
            existing: {
                kafkaConnection: "broker:9092",
            },
        };

        expect(() => transformer.validateInput(config))
            .toThrow(/Kafka cluster configuration must define exactly one of 'existing' or 'autoCreate' at: traffic\.kafkaClusters\.default/,);
    });

    it("should reject capture proxies that reference an undefined topic", () => {
        const config = cloneBaseConfig();
        config.traffic.proxies.proxy1.kafkaTopic = "missing-topic";

        expect(() => transformer.validateInput(config))
            .toThrow(/Proxy 'proxy1' references unknown topic 'missing-topic' in kafka cluster 'default'/);
    });

    it("should reject multiple proxy producers for one topic", () => {
        const config = cloneBaseConfig();
        config.sourceClusters.source2 = {
            endpoint: "https://source2.example.com:9200",
            allowInsecure: true,
            version: "ES 7.10",
        };
        config.traffic.proxies.proxy2 = {
            source: "source2",
            kafka: "default",
            kafkaTopic: "proxy1",
            proxyConfig: {listenPort: 9202},
        };

        expect(() => transformer.validateInput(config)).toThrow(
            /traffic\.proxies\['proxy2'\].*already claimed by traffic\.proxies\['proxy1'\].*at most one producer/,
        );
    });

    it("should allow multiple replayers to consume one captured-traffic source", () => {
        const config = cloneBaseConfig();
        config.traffic.replayers.replay2 = {
            fromCapturedTraffic: "proxy1",
            toTarget: "target1",
        };

        expect(() => transformer.validateInput(config)).not.toThrow();
    });

    it("should transform s3 captured traffic sources without a live proxy", async () => {
        const config = cloneBaseConfig();
        delete config.traffic.kafkaClusters;
        config.snapshotMigrationConfigs = [];
        config.traffic = {
            kafkaClusters: {
                default: {
                    autoCreate: {},
                    topics: {"loaded-dump": {}},
                },
            },
            s3Sources: {
                "loaded-dump": {
                    s3Uri: "s3://traffic-bucket/captures/one.proto.gz",
                    awsRegion: "us-east-1",
                    endpoint: "http://localstack:4566",
                    kafka: "default",
                    kafkaTopic: "loaded-dump",
                    sourceLabel: "detached-source",
                },
            },
            replayers: {
                replay1: {
                    fromCapturedTraffic: "loaded-dump",
                    toTarget: "target1",
                    replayerConfig: {
                        speedupFactor: 2,
                    },
                },
            },
        };

        const result = await transformer.processFromObject(config);

        expect(result.proxies).toEqual([]);
        expect(result.kafkaClusters).toEqual([
            expect.objectContaining({
                name: "default",
                topics: ["loaded-dump"],
            }),
        ]);

        expect(result.s3TrafficLoaders).toHaveLength(1);
        const loader = result.s3TrafficLoaders![0];
        expect(loader).toEqual(expect.objectContaining({
            name: "loaded-dump",
            sourceLabel: "detached-source",
            s3Uri: "s3://traffic-bucket/captures/one.proto.gz",
            awsRegion: "us-east-1",
            endpoint: "http://localstack:4566",
            kafkaClusterName: "default",
            checksumForReplayer: expect.stringMatching(/^[a-f0-9]{16}$/),
            configChecksum: expect.stringMatching(/^[a-f0-9]{16}$/),
        }),);
        expect(loader.kafkaConfig).toEqual(expect.objectContaining({
            label: "default",
            kafkaTopic: "loaded-dump",
            managedByWorkflow: true,
            topicSpecOverrides: expect.objectContaining({
                config: expect.objectContaining({
                    "message.timestamp.type": "CreateTime",
                }),
            }),
            configChecksum: expect.stringMatching(/^[a-f0-9]{16}$/),
        }));

        expect(result.trafficReplays).toHaveLength(1);
        expect(result.trafficReplays![0]).toEqual(expect.objectContaining({
            name: "replay1",
            sourceLabel: "detached-source",
            fromCapturedTraffic: "loaded-dump",
            kafkaClusterName: "default",
            dependsOn: ["loaded-dump"],
            fromCapturedTrafficConfigChecksum: loader.checksumForReplayer,
            replayerConfig: expect.objectContaining({
                speedupFactor: 2,
            }),
        }),);
        expect(result.trafficReplays![0].kafkaConfig).toEqual(expect.objectContaining({
            kafkaTopic: "loaded-dump",
            managedByWorkflow: true,
        }),);
    });

    it("should preserve a cluster-only LocalStack hostname when host DNS cannot resolve it", async () => {
        const config = cloneBaseConfig();
        config.sourceClusters.source1.snapshotInfo.repos.default.endpoint =
            "localstack://not-resolvable.invalid:4566";

        const result = await transformer.processFromObject(config);

        expect(result.snapshots[0].createSnapshotConfig[0].repo.endpoint)
            .toBe("http://not-resolvable.invalid:4566");
        expect(result.snapshotMigrations[0].snapshotConfig.repoConfig.endpoint)
            .toBe("http://not-resolvable.invalid:4566",);
    });

    it("should still resolve a host-visible LocalStack hostname to an IP", async () => {
        const config = cloneBaseConfig();
        config.sourceClusters.source1.snapshotInfo.repos.default.endpoint =
            "localstacks://localhost:4566";

        const result = await transformer.processFromObject(config);
        const endpoint =
            result.snapshots[0].createSnapshotConfig[0].repo.endpoint;

        expect(endpoint).toMatch(
            /^https:\/\/(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\]):4566$/i
        );
    });

    it("should lower transform pipelines into provider configs with file-source mounts", async () => {
        const config = cloneBaseConfig();
        config.snapshotMigrationConfigs[0].slices = [
            {
                label: "slice-0",
                metadataMigrationConfig: {
                    metadataTransforms: {
                        entryPoint: {
                            javascriptFile: {
                                image: "example.com/transforms@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                                path: "metadata.js",
                            },
                        },
                        context: {
                            values: {
                                scope: {value: {phase: "metadata"}},
                            },
                        },
                    },
                },
                documentBackfillConfig: {
                    failedDocumentStream: {type: "disabled"},
                    documentTransforms: [
                        {
                            transformName: "TypeMappingSanitizationTransformerProvider",
                            context: {
                                valueDirectories: [
                                    {configMap: "type-mappings"}
                                ],
                                values: {
                                    staticMappings: {
                                        fromFile: {
                                            configMap: "type-mappings",
                                            path: "staticMappings.json",
                                        },
                                    },
                                    sourceProperties: {
                                        value: {version: "ES 7.10"},
                                    },
                                },
                            },
                        },
                    ],
                },
            },
        ];
        config.traffic.replayers.replay1.replayerConfig = {
            requestTransforms: {
                entryPoint: {
                    javascript: "function transformJson(value) { return value; }",
                },
                context: "request-context",
            },
            tupleTransforms: [
                {
                    entryPoint: {
                        pythonFile: {
                            image: "example.com/transforms@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                            path: "tuple.py",
                        },
                    },
                    context: {
                        values: {
                            format: {value: "tuple"},
                        },
                    },
                },
            ],
        };

        const result = await transformer.processFromObject(config);

        const snapshotMigration = result.snapshotMigrations[0];
        expect(snapshotMigration.metadataMigrationConfig!.fileSourceVolumes).toEqual([
            {
                name: expect.stringMatching(/^file-source-[a-f0-9]{12}$/),
                image: {
                    reference: "example.com/transforms@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    pullPolicy: "IfNotPresent",
                },
            },
        ]);
        const metadataMountPath = snapshotMigration.metadataMigrationConfig!.fileSourceVolumeMounts![0].mountPath;
        expect(JSON.parse(snapshotMigration.metadataMigrationConfig!.transformerConfig!)).toEqual([
            {
                JsonJSTransformerProvider: {
                    initializationScriptFile: `${metadataMountPath}/metadata.js`,
                    bindingsObject: {scope: {phase: "metadata"}},
                },
            },
        ]);
        expect(snapshotMigration.documentBackfillConfig!.fileSourceVolumes).toEqual([
            {
                name: expect.stringMatching(/^file-source-[a-f0-9]{12}$/),
                configMap: {name: "type-mappings"},
            },
        ]);
        const documentMountPath = snapshotMigration.documentBackfillConfig!.fileSourceVolumeMounts![0].mountPath;
        expect(JSON.parse(snapshotMigration.documentBackfillConfig!.docTransformerConfig!)).toEqual([
            {
                TypeMappingSanitizationTransformerProvider: {
                    providerConfigDirs: [
                        {path: documentMountPath}
                    ],
                    providerConfigFiles: {
                        staticMappings: {
                            path: `${documentMountPath}/staticMappings.json`,
                        },
                    },
                    sourceProperties: {version: "ES 7.10"},
                },
            },
        ]);

        const replayerConfig = result.trafficReplays[0].replayerConfig;
        expect(replayerConfig.fileSourceVolumes).toEqual([
            {
                name: expect.stringMatching(/^file-source-[a-f0-9]{12}$/),
                image: {
                    reference: "example.com/transforms@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    pullPolicy: "IfNotPresent",
                },
            },
        ]);
        const replayerMountPath = replayerConfig.fileSourceVolumeMounts![0].mountPath;
        expect(JSON.parse(replayerConfig.transformerConfig!)).toEqual([
            {
                JsonJSTransformerProvider: {
                    initializationScript: "function transformJson(value) { return value; }",
                    bindingsObject: JSON.stringify("request-context"),
                },
            },
        ]);
        expect(JSON.parse(replayerConfig.tupleTransformerConfig!)).toEqual([
            {
                JsonPythonTransformerProvider: {
                    initializationScriptFile: `${replayerMountPath}/tuple.py`,
                    bindingsObject: {format: "tuple"},
                },
            },
        ]);
    });

    it("should preserve image pull policy and dedupe repeated file sources", async () => {
        const config = cloneBaseConfig();
        config.snapshotMigrationConfigs[0].slices = [
            {
                label: "slice-0",
                metadataMigrationConfig: {
                    metadataTransforms: {
                        entryPoint: {
                            javascriptFile: {
                                image: "example.com/transforms:latest",
                                pullPolicy: "Always",
                                path: "metadata.js",
                            },
                        },
                        context: {
                            values: {
                                settings: {
                                    fromFile: {
                                        image: "example.com/transforms:latest",
                                        pullPolicy: "Always",
                                        path: "settings.json",
                                    },
                                },
                            },
                        },
                    },
                },
            },
        ];

        const result = await transformer.processFromObject(config);

        const metadataConfig = result.snapshotMigrations[0].metadataMigrationConfig!;
        expect(metadataConfig.fileSourceVolumes).toEqual([
            {
                name: expect.stringMatching(/^file-source-[a-f0-9]{12}$/),
                image: {
                    reference: "example.com/transforms:latest",
                    pullPolicy: "Always",
                },
            },
        ]);
        expect(metadataConfig.fileSourceVolumeMounts).toHaveLength(1);
    });

    it("should lower every supported transform context form and dedupe shared image sources", async () => {
        const config = cloneBaseConfig();
        const transformImage = "example.com/transforms@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        config.traffic.replayers.replay1.replayerConfig = {
            requestTransforms: [
                {
                    entryPoint: {
                        javascriptFile: {
                            image: transformImage,
                            path: "request.js",
                        },
                    },
                    context: {
                        valueDirectories: [
                            {
                                image: transformImage,
                                pullPolicy: "IfNotPresent",
                                path: "context/request",
                            },
                        ],
                        values: {
                            headerName: {value: "x-contextual-transform"},
                            nested: {value: {enabled: true}},
                            headerValue: {
                                fromFile: {
                                    image: transformImage,
                                    path: "context/request/headerValue",
                                },
                            },
                        },
                    },
                },
                {
                    entryPoint: {
                        javascript: "function transformJson(value) { return value; }",
                    },
                    context: "plain-string-context",
                },
                {
                    transformName: "TypeMappingSanitizationTransformerProvider",
                    context: {
                        valueDirectories: [
                            {
                                image: transformImage,
                                path: "context/type-mappings",
                            },
                        ],
                        values: {
                            staticMappings: {
                                fromFile: {
                                    image: transformImage,
                                    path: "context/type-mappings/staticMappings.json",
                                },
                            },
                            sourceProperties: {value: {version: "ES 7.10"}},
                        },
                    },
                },
            ],
            tupleTransforms: [
                {
                    entryPoint: {
                        pythonFile: {
                            image: transformImage,
                            path: "tuple.py",
                        },
                    },
                    context: {
                        values: {
                            tupleMode: {value: "contextual"},
                        },
                    },
                },
                {
                    transformName: "TypeMappingSanitizationTransformerProvider",
                    context: "tuple-string-context",
                },
            ],
        };

        const result = await transformer.processFromObject(config);

        const replayerConfig = result.trafficReplays[0].replayerConfig;
        expect(replayerConfig.fileSourceVolumes).toEqual([
            {
                name: expect.stringMatching(/^file-source-[a-f0-9]{12}$/),
                image: {
                    reference: transformImage,
                    pullPolicy: "IfNotPresent",
                },
            },
        ]);
        expect(replayerConfig.fileSourceVolumeMounts).toHaveLength(1);
        const mountPath = replayerConfig.fileSourceVolumeMounts![0].mountPath;

        expect(JSON.parse(replayerConfig.transformerConfig!)).toEqual([
            {
                JsonJSTransformerProvider: {
                    initializationScriptFile: `${mountPath}/request.js`,
                    bindingsObjectDirs: [
                        {path: `${mountPath}/context/request`}
                    ],
                    bindingsObjectFiles: {
                        headerValue: {
                            path: `${mountPath}/context/request/headerValue`,
                        },
                    },
                    bindingsObject: {
                        headerName: "x-contextual-transform",
                        nested: {enabled: true},
                    },
                },
            },
            {
                JsonJSTransformerProvider: {
                    initializationScript: "function transformJson(value) { return value; }",
                    bindingsObject: JSON.stringify("plain-string-context"),
                },
            },
            {
                TypeMappingSanitizationTransformerProvider: {
                    providerConfigDirs: [
                        {path: `${mountPath}/context/type-mappings`}
                    ],
                    providerConfigFiles: {
                        staticMappings: {
                            path: `${mountPath}/context/type-mappings/staticMappings.json`,
                        },
                    },
                    sourceProperties: {version: "ES 7.10"},
                },
            },
        ]);
        expect(JSON.parse(replayerConfig.tupleTransformerConfig!)).toEqual([
            {
                JsonPythonTransformerProvider: {
                    initializationScriptFile: `${mountPath}/tuple.py`,
                    bindingsObject: {tupleMode: "contextual"},
                },
            },
            {
                TypeMappingSanitizationTransformerProvider: "tuple-string-context",
            },
        ]);
    });

    it("should reject transform specs without exactly one selector", () => {
        const config = cloneBaseConfig();
        config.snapshotMigrationConfigs[0].slices = [
            {
                label: "slice-0",
                metadataMigrationConfig: {
                    metadataTransforms: {
                        entryPoint: {
                            javascript: "function transformJson(value) { return value; }",
                        },
                        transformName: "TypeMappingSanitizationTransformerProvider",
                    },
                },
            },
        ];

        expect(() => transformer.validateInput(config))
            .toThrow(/Exactly one of entryPoint or transformName is required/,);
    });

    it("should reject legacy transform source fields", () => {
        const config = cloneBaseConfig();
        config.transformsSources = {};

        expect(() => transformer.validateInput(config))
            .toThrow(/Unrecognized key 'transformsSources' at: transformsSources/,);
    });

    it("should lower capture proxy client-auth trust material into file-source mounts", async () => {
        const config = cloneBaseConfig();
        config.traffic.proxies.proxy1.proxyConfig.tls = {
            mode: "existingSecret",
            secretName: "proxy-tls",
            clientAuth: {
                trustedClientCaFile: {
                    configMap: "trusted-client-roots",
                    path: "ca.crt",
                },
                consoleClientSecretName: "console-client-cert",
            },
        };

        const result = await transformer.processFromObject(config);
        const proxyConfig = result.proxies[0].proxyConfig;
        const mountPath = proxyConfig.fileSourceVolumeMounts![0].mountPath;

        // clientAuth stays in the resolved workflow config so console-resource
        // projection can configure migration-console proxy clients.
        expect(proxyConfig.tls).toEqual({
            mode: "existingSecret",
            secretName: "proxy-tls",
            clientAuth: {
                trustedClientCaFile: {
                    configMap: "trusted-client-roots",
                    path: "ca.crt",
                },
                consoleClientSecretName: "console-client-cert",
            },
        });
        expect(proxyConfig.sslTrustCertFile).toBe(`${mountPath}/ca.crt`);
        expect(proxyConfig.requireClientAuth).toBe(true);
        expect(proxyConfig.fileSourceVolumes).toEqual([
            {
                name: expect.stringMatching(/^file-source-[a-f0-9]{12}$/),
                configMap: {name: "trusted-client-roots"},
            },
        ]);
    });

    it("should lower inline capture proxy client-auth trust material without mounts", async () => {
        const config = cloneBaseConfig();
        const pem = [
            "-----BEGIN CERTIFICATE-----",
            "MIIBtest",
            "-----END CERTIFICATE-----"
        ].join("\n");
        config.traffic.proxies.proxy1.proxyConfig.tls = {
            mode: "existingSecret",
            secretName: "proxy-tls",
            clientAuth: {
                trustedClientCaPem: pem,
            },
        };

        const result = await transformer.processFromObject(config);
        const proxyConfig = result.proxies[0].proxyConfig;

        expect(proxyConfig.tls).toEqual({
            mode: "existingSecret",
            secretName: "proxy-tls",
            clientAuth: {
                trustedClientCaPem: pem,
            },
        });
        expect(proxyConfig.sslTrustCertPem).toBe(pem);
        expect(proxyConfig.sslTrustCertPemEnvVar).toBe("CAPTURE_PROXY_SSL_TRUST_CERT_PEM");
        expect(proxyConfig.sslTrustCertFile).toBeUndefined();
        expect(proxyConfig.requireClientAuth).toBe(true);
        expect(proxyConfig.fileSourceVolumes).toEqual([]);
        expect(proxyConfig.fileSourceVolumeMounts).toEqual([]);
    });

    it("should keep workload identity stable across gated RFS changes only", async () => {
        const withBackfill = JSON.parse(JSON.stringify(baseConfig));
        withBackfill.snapshotMigrationConfigs[0].slices["slice-0"].documentBackfillConfig = {
            failedDocumentStream: {type: "disabled"},
            maxConnections: 4,
        };

        const gatedChange = JSON.parse(JSON.stringify(withBackfill));
        gatedChange.snapshotMigrationConfigs[0].slices["slice-0"].documentBackfillConfig.maxConnections = 5;

        const impossibleChange = JSON.parse(JSON.stringify(withBackfill));
        impossibleChange.snapshotMigrationConfigs[0].slices["slice-0"].documentBackfillConfig.indexAllowlist = [
            "logs-*"
        ];

        const baselineMigration = (await transformer.processFromObject(withBackfill)).snapshotMigrations[0];
        const gatedMigration = (await transformer.processFromObject(gatedChange)).snapshotMigrations[0];
        const impossibleMigration = (await transformer.processFromObject(impossibleChange)).snapshotMigrations[0];

        expect(gatedMigration.configChecksum).not.toEqual(baselineMigration.configChecksum);
        expect(gatedMigration.workloadIdentityChecksum).toEqual(baselineMigration.workloadIdentityChecksum);
        expect(impossibleMigration.workloadIdentityChecksum).not.toEqual(baselineMigration.workloadIdentityChecksum);
    });

    it("should include source connection changes in snapshot and migration identity", async () => {
        const sourceEndpointChange = JSON.parse(JSON.stringify(baseConfig));
        sourceEndpointChange.sourceClusters.source1.endpoint = "https://alternate-source:9200";

        const baseline = await transformer.processFromObject(baseConfig);
        const changed = await transformer.processFromObject(sourceEndpointChange);

        const baselineSnapshot = baseline.snapshots[0].createSnapshotConfig[0];
        const changedSnapshot = changed.snapshots[0].createSnapshotConfig[0];
        const baselineMigration = baseline.snapshotMigrations[0];
        const changedMigration = changed.snapshotMigrations[0];

        expect(changedSnapshot.configChecksum).not.toEqual(baselineSnapshot.configChecksum);
        expect(changedMigration.sourceEndpoint).toBe("https://alternate-source:9200");
        expect(changedMigration.snapshotConfigChecksum).not.toEqual(baselineMigration.snapshotConfigChecksum);
        expect(changedMigration.configChecksum).not.toEqual(baselineMigration.configChecksum);
        expect(changedMigration.workloadIdentityChecksum).not.toEqual(baselineMigration.workloadIdentityChecksum);
    });

    it("should include target connection changes in snapshot migration workload identity", async () => {
        const targetEndpointChange = JSON.parse(JSON.stringify(baseConfig));
        targetEndpointChange.targetClusters.target1.endpoint = "https://alternate-target:9200";

        const baselineMigration = (await transformer.processFromObject(baseConfig)).snapshotMigrations[0];
        const changedMigration = (await transformer.processFromObject(targetEndpointChange)).snapshotMigrations[0];

        expect(changedMigration.targetConfig.label).toBe(baselineMigration.targetConfig.label);
        expect(changedMigration.configChecksum).not.toEqual(baselineMigration.configChecksum);
        expect(changedMigration.workloadIdentityChecksum).not.toEqual(baselineMigration.workloadIdentityChecksum);
    });

    it("should produce distinct checksums when a migration stage config is added or removed", async () => {
        const withMetadataOnly = cloneBaseConfig(); // baseConfig already has only metadataMigrationConfig

        const withBoth = cloneBaseConfig();
        withBoth.snapshotMigrationConfigs[0].slices["slice-0"].documentBackfillConfig = {
            failedDocumentStream: {type: "disabled"},
        };

        const withBackfillOnly = cloneBaseConfig();
        delete withBackfillOnly.snapshotMigrationConfigs[0].slices["slice-0"].metadataMigrationConfig;
        withBackfillOnly.snapshotMigrationConfigs[0].slices["slice-0"].documentBackfillConfig = {
            failedDocumentStream: {type: "disabled"},
        };

        const metadataOnly = (await transformer.processFromObject(withMetadataOnly)).snapshotMigrations[0];
        const both = (await transformer.processFromObject(withBoth)).snapshotMigrations[0];
        const backfillOnly = (await transformer.processFromObject(withBackfillOnly)).snapshotMigrations[0];

        expect(metadataOnly.configChecksum).not.toEqual(both.configChecksum);
        expect(backfillOnly.configChecksum).not.toEqual(both.configChecksum);
        expect(metadataOnly.configChecksum).not.toEqual(backfillOnly.configChecksum);
    });

    it("should normalize workflow-managed Kafka auth and preserve explicit topic references", () => {
        const parsed = OVERALL_MIGRATION_CONFIG.parse(baseConfig);
        const normalized = normalizeUserConfig(parsed);

        expect(normalized.traffic?.kafkaClusters.default).toMatchObject({
            autoCreate: {
                auth: {
                    type: "scram-sha-512",
                },
            },
        });
        expect(normalized.traffic?.proxies?.proxy1?.kafkaTopic).toBe("proxy1");
    });

    it("should preserve the expert proxy Service type setting", async () => {
        const configWithClusterIpProxy = cloneBaseConfig();
        configWithClusterIpProxy.traffic.proxies.proxy1.proxyConfig.serviceType = "ClusterIP";

        const result = await transformer.processFromObject(configWithClusterIpProxy);

        expect(result.proxies?.[0]?.proxyConfig).toMatchObject({
            listenPort: 9201,
            serviceType: "ClusterIP",
        });
    });

    it("should lower capture header suppression maps to proxy process argument pairs", async () => {
        const configWithHeaderMatches = cloneBaseConfig();
        configWithHeaderMatches.traffic.proxies.proxy1.proxyConfig.suppressCaptureForHeaderMatch = {
            Authorization: "Bearer .*",
            "User-Agent": ".*healthcheck.*",
        };

        const result = await transformer.processFromObject(configWithHeaderMatches);

        expect(result.proxies?.[0]?.proxyConfig.suppressCaptureForHeaderMatch).toEqual([
            "Authorization",
            "Bearer .*",
            "User-Agent",
            ".*healthcheck.*",
        ]);
    });

    it("should derive managed Kafka auth profile for auto-created SCRAM clusters", async () => {
        const configWithScramKafka = {
            ...baseConfig,
            traffic: {
                ...baseConfig.traffic,
                kafkaClusters: {
                    default: {
                        topics: baseConfig.traffic.kafkaClusters.default.topics,
                        autoCreate: {
                            auth: {
                                type: "scram-sha-512",
                            },
                        },
                    },
                },
            },
        };

        const result = await transformer.processFromObject(configWithScramKafka);
        expect(result.trafficReplays?.[0]?.kafkaConfig).toMatchObject({
            managedByWorkflow: true,
            listenerName: "tls",
            authType: "scram-sha-512",
            secretName: "default-migration-app",
            caSecretName: "default-cluster-ca-cert",
            kafkaUserName: "default-migration-app",
            kafkaConnection: "default-kafka-bootstrap:9093",
        });
    });

    it("should materialize baseline Kafka defaults during parsing for auto-created clusters", async () => {
        const result = await transformer.processFromObject(baseConfig);
        expect(result.kafkaClusters?.[0]).toMatchObject({
            name: "default",
            config: {
                auth: {type: "scram-sha-512"},
                nodePoolSpecOverrides: {
                    replicas: 3,
                    roles: ["controller", "broker"],
                    storage: {
                        type: "persistent-claim",
                        size: "2Gi",
                        deleteClaim: true,
                    },
                },
                clusterSpecOverrides: {
                    kafka: {
                        config: {
                            "auto.create.topics.enable": false,
                            "default.replication.factor": 3,
                            "min.insync.replicas": 2,
                            "offsets.topic.replication.factor": 3,
                            "transaction.state.log.min.isr": 2,
                            "transaction.state.log.replication.factor": 3,
                        },
                    },
                },
            },
        });
    });

    it('should leave Kafka topology spread to the deployment unless the configuration overrides it', async () => {
        const defaults = await transformer.processFromObject(baseConfig);
        expect(defaults.kafkaClusters?.[0]?.config?.nodePoolSpecOverrides?.template).toBeUndefined();

        const constraints = [{
            maxSkew: 2,
            topologyKey: "topology.kubernetes.io/zone",
            whenUnsatisfiable: "ScheduleAnyway",
            labelSelector: {},
        }];
        const config = cloneBaseConfig();
        config.traffic.kafkaClusters.default.autoCreate.nodePoolSpecOverrides = {
            template: {pod: {topologySpreadConstraints: constraints}},
        };
        const overridden = await transformer.processFromObject(config);
        expect(overridden.kafkaClusters?.[0]?.config?.nodePoolSpecOverrides).toMatchObject({
            replicas: 3,
            template: {pod: {topologySpreadConstraints: constraints}},
        });
    });

    it('should default workflow-managed live proxy topics to LogAppendTime', async () => {
        const config = cloneBaseConfig();
        config.traffic.kafkaClusters.default.topics.proxy1 = {
            specOverrides: {
                partitions: 2,
                replicas: 3,
                config: {
                    "retention.ms": 12345,
                },
            },
        };

        const result = await transformer.processFromObject(config);

        expect(result.proxies[0].kafkaConfig.topicSpecOverrides).toEqual({
            partitions: 2,
            replicas: 3,
            config: {
                "retention.ms": 12345,
                "segment.bytes": 1073741824,
                "message.timestamp.type": "LogAppendTime",
            },
        });
    });

    it('should reject an explicit CreateTime override for workflow-managed live proxy topics', () => {
        const config = cloneBaseConfig();
        config.traffic.kafkaClusters.default.topics.proxy1 = {
            specOverrides: {
                config: {
                    "message.timestamp.type": "CreateTime",
                },
            },
        };

        expect(() => transformer.validateInput(config)).toThrow(
            /'message.timestamp.type' to be 'LogAppendTime'/
        );
    });

    it('should reject an explicit LogAppendTime override for workflow-managed BYOC topics', () => {
        const config = cloneBaseConfig();
        config.snapshotMigrationConfigs = [];
        config.traffic = {
            kafkaClusters: {
                default: {
                    autoCreate: {},
                    topics: {
                        "loaded-dump": {
                            specOverrides: {
                                config: {
                                    "message.timestamp.type": "LogAppendTime",
                                },
                            },
                        },
                    },
                },
            },
            s3Sources: {
                "loaded-dump": {
                    s3Uri: "s3://traffic-bucket/captures/one.proto.gz",
                    awsRegion: "us-east-1",
                    sourceLabel: "detached-source",
                    kafka: "default",
                    kafkaTopic: "loaded-dump",
                },
            },
            replayers: {},
        };

        expect(() => transformer.validateInput(config)).toThrow(
            /'message.timestamp.type' to be 'CreateTime'/
        );
    });

    it('should require a CA secret for existing SCRAM-managed Kafka clusters', () => {
        const configWithInvalidExistingScramKafka = {
            ...baseConfig,
            traffic: {
                ...baseConfig.traffic,
                kafkaClusters: {
                    default: {
                        topics: baseConfig.traffic.kafkaClusters.default.topics,
                        existing: {
                            kafkaConnection: "broker.example.org:9093",
                            auth: {
                                type: "scram-sha-512",
                                secretName: "existing-kafka-user-secret",
                            },
                        },
                    },
                },
            },
        };

        expect(() => {
            transformer.validateInput(configWithInvalidExistingScramKafka);
        }).toThrow(/existing/);
    });

    it("should report an unknown Kafka broker key without union noise", () => {
        const configWithBogusKafkaKey = {
            ...baseConfig,
            traffic: {
                ...baseConfig.traffic,
                kafkaClusters: {
                    default: {
                        topics: baseConfig.traffic.kafkaClusters.default.topics,
                        autoCreate: {
                            clusterSpecOverrides: {
                                kafka: {
                                    config: {
                                        "auto.create.topics.enable": false,
                                        "bogus.inner.key": true,
                                    },
                                },
                            },
                        },
                    },
                },
            },
        };

        expect(() => {
            transformer.validateInput(configWithBogusKafkaKey);
        }).toThrow(/Kafka broker config 'bogus\.inner\.key' is not part of the pinned Kafka 4\.2\.0 broker config catalog/,);

        expect(() => {
            transformer.validateInput(configWithBogusKafkaKey);
        }).not.toThrow(/must have required property 'existing'|must match a schema in anyOf/);
    });

    it("should attach a derived proxy route onto the transformed source config", async () => {
        const result = await transformer.processFromObject(baseConfig);
        expect(result.snapshots?.[0]?.sourceConfig).toMatchObject({
            label: "source1",
            proxy: {
                name: "proxy1",
                endpoint: "https://proxy1:9201",
                allowInsecure: true,
            },
        });
    });

    it("should reject multiple proxies attached to a single source", async () => {
        const configWithMultipleSourceProxies = {
            ...baseConfig,
            traffic: {
                ...baseConfig.traffic,
                proxies: {
                    ...baseConfig.traffic.proxies,
                    proxy2: {
                        source: "source1",
                        kafka: "default",
                        kafkaTopic: "proxy2",
                        proxyConfig: {listenPort: 9202 },
                    },
                },
                kafkaClusters: {
                    default: {
                        ...baseConfig.traffic.kafkaClusters.default,
                        topics: {
                            ...baseConfig.traffic.kafkaClusters.default.topics,
                            proxy2: {},
                        },
                    },
                },
            },
        };

        await expect(transformer.processFromObject(configWithMultipleSourceProxies))
            .rejects.toThrow(
                "Source 'source1' maps to multiple proxies (proxy1, proxy2). " +
                "Console test routing requires exactly zero or one proxy per source.",
            );
    });

    it("should key replay snapshot-migration dependencies by replay target", async () => {
        const configWithTwoTargets = {
            ...baseConfig,
            targetClusters: {
                target1: baseConfig.targetClusters.target1,
                target2: {
                    ...baseConfig.targetClusters.target1,
                    endpoint: "https://opensearch-target-2:9200",
                },
            },
            snapshotMigrationConfigs: [
                {
                    fromSource: "source1",
                    toTarget: "target2",
                    fromSnapshot: "snap1",
                    slices: {
                        "slice-1": {
                            skipApprovals: false,
                                metadataMigrationConfig: {
                                    skipEvaluateApproval: true,
                                    skipMigrateApproval: true,
                                },
                                documentBackfillConfig: {
                                    failedDocumentStream: {type: "disabled"},
                                    podReplicas: 1,
                                },
                            },
                    },
                },
                {
                    fromSource: "source1",
                    toTarget: "target1",
                    fromSnapshot: "snap1",
                    slices: {
                        "slice-2": {
                            skipApprovals: false,
                                metadataMigrationConfig: {
                                    skipEvaluateApproval: true,
                                    skipMigrateApproval: true,
                                },
                            },
                    },
                    },
            ],
            traffic: {
                ...baseConfig.traffic,
                replayers: {
                    replay2: {
                        fromCapturedTraffic: "proxy1",
                        toTarget: "target2",
                        dependsOnSnapshotMigrations: [
                            {source: "source1", snapshot: "snap1"}
                        ],
                    },
                },
            },
        };

        const result = await transformer.processFromObject(configWithTwoTargets);
        const target2Migration = result.snapshotMigrations?.find(
            (
            migration) => migration.sourceLabel === "source1" && migration.targetConfig.label === "target2",
        );
        const replay2 = result.trafficReplays?.find((replay) => replay.toTarget.label === "target2");

        expect(target2Migration).toBeDefined();
        expect(replay2?.dependsOnSnapshotMigrations?.[0]?.configChecksum)
            .toEqual(target2Migration?.checksumForReplayer,);
    });
});
