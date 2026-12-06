import {
    applyEditOperation,
    buildEditStateFromObject,
    OPTIONAL_OBJECT_DISABLED,
    OPTIONAL_OBJECT_ENABLED,
    type EditNode,
} from "../src";
import {describe, expect, it} from "@jest/globals";

function allNodes(nodes: EditNode[]): EditNode[] {
    return nodes.flatMap(node => [node, ...allNodes(node.children ?? [])]);
}

function nodeAt(nodes: EditNode[], path: string): EditNode {
    const found = allNodes(nodes).find(node => node.path.join(".") === path);
    if (!found) throw new Error(`No edit node at ${path}`);
    return found;
}

const config = (backfill: Record<string, unknown>) => ({
    sourceClusters: {
        es: {
            endpoint: "https://es.example.com:9200",
            version: "ES 7.10",
            snapshotInfo: {
                repos: {repo: {repoPathUri: "s3://bucket/es", awsRegion: "us-east-1"}},
                snapshots: {snap: {repoName: "repo", config: {externallyManagedSnapshotName: "snap"}}},
            },
        },
    },
    targetClusters: {target: {endpoint: "https://target.example.com:9200"}},
    snapshotMigrationConfigs: [{
        fromSource: "es", toTarget: "target", fromSnapshot: "snap", slice: "s0",
        documentBackfillConfig: {failedDocumentStream: {type: "disabled"}, ...backfill},
    }],
});
const memoryScalingPath =
    "snapshotMigrationConfigs.0.documentBackfillConfig.memoryScaling";

describe("optional objects that demand required children", () => {
    it("renders as an off/on choice instead of a bare object", () => {
        const absent = nodeAt(
            buildEditStateFromObject(config({})).nodes,
            memoryScalingPath,
        );
        expect(absent.valueKind).toBe("union");
        expect(absent.value).toBe(OPTIONAL_OBJECT_DISABLED);
        expect(absent.children ?? []).toHaveLength(0);

        const authored = nodeAt(
            buildEditStateFromObject(config({memoryScaling: {}})).nodes,
            memoryScalingPath,
        );
        expect(authored.value).toBe(OPTIONAL_OBJECT_ENABLED);
        const maxMemory = (authored.children ?? []).find(
            child => child.path.at(-1) === "maxMemory",
        );
        expect(maxMemory?.presence).toBe("required");
    });

    it("turns the block on, remembers its values, and turns it off cleanly", () => {
        const path = memoryScalingPath.split(".");
        const enabled = applyEditOperation(config({}), {
            op: "set", path, value: OPTIONAL_OBJECT_ENABLED,
        }) as any;
        expect(enabled.snapshotMigrationConfigs[0].documentBackfillConfig.memoryScaling)
            .toEqual({});

        const filled = applyEditOperation(enabled, {
            op: "set", path: [...path, "maxMemory"], value: "32Gi",
        }) as any;
        const disabled = applyEditOperation(filled, {
            op: "set", path, value: OPTIONAL_OBJECT_DISABLED,
        }) as any;
        expect("memoryScaling" in disabled.snapshotMigrationConfigs[0].documentBackfillConfig)
            .toBe(false);

        // Re-enabling within the same draft restores what the block last held.
        const restored = applyEditOperation(
            {...filled}, {op: "set", path, value: OPTIONAL_OBJECT_ENABLED},
        ) as any;
        expect(restored.snapshotMigrationConfigs[0].documentBackfillConfig.memoryScaling)
            .toEqual({maxMemory: "32Gi"});
    });

    it("leaves no optional object anywhere that demands values without offering its off state", () => {
        const {nodes} = buildEditStateFromObject(config({memoryScaling: {}}));
        const offersAbsence = (node: EditNode) => (
            node.removable === true
            || (node.variants ?? []).some(variant =>
                variant.value === OPTIONAL_OBJECT_DISABLED
                || variant.value === undefined
                || variant.value === null
                || variant.value === "disabled")
        );
        const trapped = allNodes(nodes).filter(node => (
            node.valueKind === "object"
            && node.presence === "optional"
            && node.valueAuthored === true
            && (node.children ?? []).some(child => child.presence === "required"
                && (child.value === undefined || child.value === ""))
            && !offersAbsence(node)
        ));
        expect(trapped.map(node => node.path.join("."))).toEqual([]);
    });
});
