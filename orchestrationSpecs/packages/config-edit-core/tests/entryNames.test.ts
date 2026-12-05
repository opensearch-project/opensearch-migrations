import {
    DUPLICATE_RESOURCE_IDENTITY_ISSUE,
    buildEditStateFromObject,
    type EditNode,
} from "../src";
import {describe, expect, it} from "@jest/globals";

const KUBERNETES_NAME_PATTERN = String.raw`^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$`;

function allNodes(nodes: EditNode[]): EditNode[] {
    return nodes.flatMap(node => [node, ...allNodes(node.children ?? [])]);
}

function nodeAt(nodes: EditNode[], path: string[]): EditNode {
    const found = allNodes(nodes).find(node => node.path.join(".") === path.join("."));
    if (!found) {
        throw new Error(`No edit node at ${path.join(".")}`);
    }
    return found;
}

const migration = (slice: string) => ({
    fromSource: "es",
    toTarget: "target",
    fromSnapshot: "snap1",
    slice,
    documentBackfillConfig: {},
});

const config = {
    sourceClusters: {
        es: {
            endpoint: "https://es.example.com:9200",
            version: "ES 7.10",
            snapshotInfo: {
                repos: {repo1: {}},
                snapshots: {snap1: {repoName: "repo1"}},
            },
        },
        solr: {
            endpoint: "https://solr.example.com:8983",
            version: "SOLR 9.7.0",
            snapshotInfo: {
                repos: {solrRepo: {repoPathUri: "s3://bucket/solr", awsRegion: "us-east-1"}},
                backups: {backup1: {repoName: "solrRepo", externalBackupName: "external"}},
            },
        },
    },
    targetClusters: {
        target: {endpoint: "https://target.example.com:9200"},
    },
    snapshotMigrationConfigs: [migration("first"), migration("first"), migration("other")],
    traffic: {
        kafkaClusters: {
            kafka: {autoCreate: {}, topics: {capture: {}}},
        },
        proxies: {
            capture: {kafka: "kafka", kafkaTopic: "capture"},
        },
        s3Sources: {
            imported: {kafka: "kafka", kafkaTopic: "capture"},
        },
        replayers: {
            replay: {fromCapturedTraffic: "capture", toTarget: "target"},
        },
    },
};

describe("entry names in the edit model", () => {
    const {nodes} = buildEditStateFromObject(config);

    it("offers key renames only where the rename operation supports them", () => {
        const renamed = allNodes(nodes)
            .filter(node => node.rename?.operation === "renameConfig")
            .map(node => node.path.join("."))
            .sort();

        expect(renamed).toEqual([
            "sourceClusters.es",
            "sourceClusters.es.snapshotInfo.repos.repo1",
            "sourceClusters.es.snapshotInfo.snapshots.snap1",
            "sourceClusters.solr",
            "sourceClusters.solr.snapshotInfo.repos.solrRepo",
            "targetClusters.target",
            "traffic.kafkaClusters.kafka",
            "traffic.kafkaClusters.kafka.topics.capture",
            "traffic.proxies.capture",
            "traffic.replayers.replay",
            "traffic.s3Sources.imported",
        ]);
        expect(nodeAt(nodes, ["sourceClusters", "solr", "snapshotInfo", "backups", "backup1"]).rename)
            .toBeUndefined();
    });

    it("requires Kubernetes names for traffic resources", () => {
        expect(nodeAt(nodes, ["traffic", "proxies", "capture"]).rename).toEqual(expect.objectContaining({
            currentName: "capture",
            pattern: KUBERNETES_NAME_PATTERN,
            message: expect.stringContaining("Kubernetes DNS name"),
        }));
    });

    it("marks every entry of a resource or definition collection as user-named", () => {
        const named = allNodes(nodes)
            .filter(node => node.labelIsName)
            .map(node => node.path.join("."))
            .sort();

        expect(named).toEqual([
            "snapshotMigrationConfigs.0",
            "snapshotMigrationConfigs.1",
            "snapshotMigrationConfigs.2",
            "sourceClusters.es",
            "sourceClusters.es.snapshotInfo.repos.repo1",
            "sourceClusters.es.snapshotInfo.snapshots.snap1",
            "sourceClusters.solr",
            "sourceClusters.solr.snapshotInfo.backups.backup1",
            "sourceClusters.solr.snapshotInfo.repos.solrRepo",
            "targetClusters.target",
            "traffic.kafkaClusters.kafka",
            "traffic.kafkaClusters.kafka.topics.capture",
            "traffic.proxies.capture",
            "traffic.replayers.replay",
            "traffic.s3Sources.imported",
        ]);
    });

    it("renames a snapshot migration through its slice and reports name collisions", () => {
        const first = nodeAt(nodes, ["snapshotMigrationConfigs", "0"]);
        const other = nodeAt(nodes, ["snapshotMigrationConfigs", "2"]);

        expect(first.rename).toEqual({
            operation: "set",
            path: ["snapshotMigrationConfigs", "0", "slice"],
            currentName: "first",
            pattern: KUBERNETES_NAME_PATTERN,
            message: expect.stringContaining("Kubernetes DNS name"),
            displayPrefix: "es-target-snap1-",
            collisionScope: "es-target-snap1",
            conflictingNames: ["first", "other"],
        });
        expect(other.rename?.conflictingNames).toEqual(["first", "first"]);
    });

    it("uses placeholders until a migration's source, target, and snapshot are chosen", () => {
        const state = buildEditStateFromObject({
            ...config,
            snapshotMigrationConfigs: [{fromSource: "es", documentBackfillConfig: {}}],
        });
        const rename = nodeAt(state.nodes, ["snapshotMigrationConfigs", "0"]).rename;

        expect(rename?.displayPrefix).toBe("es-<TARGET>-<SNAPSHOT>-");
        expect(rename?.collisionScope).toBeUndefined();
        expect(rename?.conflictingNames).toBeUndefined();
    });

    it("identifies a duplicate migration by diagnostic code", () => {
        // Cross-field checks such as duplicate detection only run once the
        // rest of the configuration is valid.
        const metadataMigration = (slice: string) => ({
            fromSource: "es",
            toTarget: "target",
            fromSnapshot: "snap1",
            slice,
            metadataMigrationConfig: {},
        });
        const state = buildEditStateFromObject({
            sourceClusters: {
                es: {
                    endpoint: "https://es.example.com:9200",
                    version: "ES 7.10",
                    snapshotInfo: {
                        repos: {repo1: {repoPathUri: "s3://bucket/es", awsRegion: "us-east-1"}},
                        snapshots: {snap1: {repoName: "repo1", config: {externallyManagedSnapshotName: "snap1"}}},
                    },
                },
            },
            targetClusters: {target: {endpoint: "https://target.example.com:9200"}},
            snapshotMigrationConfigs: [metadataMigration("first"), metadataMigration("first")],
        });
        const duplicate = nodeAt(state.nodes, ["snapshotMigrationConfigs", "1"]);

        expect(duplicate.diagnostics).toEqual(expect.arrayContaining([
            expect.objectContaining({
                severity: "error",
                code: DUPLICATE_RESOURCE_IDENTITY_ISSUE,
            }),
        ]));
    });

    it("shows the snapshot migration collection in place of its wrapping section", () => {
        const section = nodes.find(node => node.id === "edit:snapshotMigration");

        expect(section?.displayOnlyChildAsScope).toBe(true);
        expect(nodes.find(node => node.id === "edit:workflowConfiguration")?.displayOnlyChildAsScope)
            .toBeUndefined();
    });
});
