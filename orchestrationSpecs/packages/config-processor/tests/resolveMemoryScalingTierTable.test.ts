import {resolveMemoryScalingTierTable} from "../src/migrationConfigTransformer";

describe("resolveMemoryScalingTierTable", () => {
    const resources = {requests: {memory: "7000Mi"}, limits: {memory: "7000Mi"}};

    it("uses the container limit as the single tier for a fixed-memory worker", () => {
        expect(resolveMemoryScalingTierTable(undefined, {requests: {memory: "1Gi"}, limits: {memory: "4Gi"}}))
            .toEqual({memoryScalingEnabled: false, memoryScalingTierTable: ["4Gi"]});
    });

    it("doubles memory by default and clamps the last entry to exactly maxMemory", () => {
        const out = resolveMemoryScalingTierTable(
            {maxMemory: "56000Mi"}, resources);
        // 7000 -> 14000 -> 28000 -> (56000 == max, so the clamp IS the user's literal quantity)
        expect(out.memoryScalingTierTable).toEqual(["7000Mi", "14000Mi", "28000Mi", "56000Mi"]);
    });

    it("rejects a growth factor below 2 before computing tiers", () => {
        expect(() => resolveMemoryScalingTierTable({growthFactor: 1.99, maxMemory: "56000Mi"}, resources))
            .toThrow();
    });

    it("stores the ceiling only once when an intermediate quantity rounds up to it", () => {
        expect(resolveMemoryScalingTierTable({growthFactor: 2, maxMemory: "2Mi"},
            {requests: {memory: "513Ki"}}).memoryScalingTierTable).toEqual(["513Ki", "2Mi"]);
    });

    it("clamps a non-aligned maximum to the user's exact quantity", () => {
        const out = resolveMemoryScalingTierTable(
            {maxMemory: "20000Mi", growthFactor: 2}, resources);
        expect(out.memoryScalingTierTable).toEqual(["7000Mi", "14000Mi", "20000Mi"]);
    });

    it("keeps the tier-0 entry verbatim and rounds intermediate tiers up to whole Mi", () => {
        const out = resolveMemoryScalingTierTable(
            {maxMemory: "8Gi", growthFactor: 2.5},
            {requests: {memory: "1025Mi"}, limits: {memory: "1025Mi"}});
        expect(out.memoryScalingTierTable).toEqual(["1025Mi", "2563Mi", "6407Mi", "8Gi"]);
    });

    it("start == maxMemory yields a single-tier table", () => {
        const out = resolveMemoryScalingTierTable({maxMemory: "7000Mi"}, resources);
        expect(out.memoryScalingTierTable).toEqual(["7000Mi"]);
    });

    it("rejects maxMemory below the starting size", () => {
        expect(() => resolveMemoryScalingTierTable({maxMemory: "1Gi"}, resources))
            .toThrow(/at least the starting size/);
    });

    it("rejects diverging requests/limits memory", () => {
        expect(() => resolveMemoryScalingTierTable(
            {maxMemory: "56000Mi"},
            {requests: {memory: "7000Mi"}, limits: {memory: "9000Mi"}}))
            .toThrow(/requests.memory/);
    });

    it("rejects a missing starting size", () => {
        expect(() => resolveMemoryScalingTierTable({maxMemory: "56000Mi"}, {}))
            .toThrow(/requests.memory/);
    });
});
