import {MigrationConfigTransformer, buildResolvedMigrationResources} from "../src";

function configWithProxyOptions(extraProxyConfig: Record<string, unknown> = {}) {
    return {
        sourceClusters: {
            source: {version: "ES 7.10.2", endpoint: "http://source:9200"},
        },
        targetClusters: {
            target: {endpoint: "http://target:9200"},
        },
        snapshotMigrationConfigs: [],
        traffic: {
            kafkaClusters: {
                default: {
                    autoCreate: {},
                    topics: {capture: {}},
                },
            },
            proxies: {
                capture: {
                    source: "source",
                    kafka: "default",
                    kafkaTopic: "capture",
                    proxyConfig: {listenPort: 9201, ...extraProxyConfig},
                },
            },
            replayers: {
                replay: {
                    fromCapturedTraffic: "capture",
                    toTarget: "target",
                },
            },
        },
    };
}

describe("proxy suppressCaptureIfHeaderMissing", () => {
    const transformer = new MigrationConfigTransformer();

    it("leaves the field out entirely when it is omitted", async () => {
        // Existing configurations must keep their snapshot and replayer checksums across an upgrade.
        // A schema default (even []) would add the key here and change those checksums.
        const config = await transformer.processFromObject(configWithProxyOptions());
        expect(config.proxies[0].proxyConfig).not.toHaveProperty("suppressCaptureIfHeaderMissing");
    });

    it("passes the header names through to the proxy process", async () => {
        const config = await transformer.processFromObject(configWithProxyOptions({
            suppressCaptureIfHeaderMissing: ["Host"],
        }));
        expect(config.proxies[0].proxyConfig.suppressCaptureIfHeaderMissing).toEqual(["Host"]);

        const resources = buildResolvedMigrationResources(config, "workflow");
        const proxy = resources.resources.find(resource => resource.kind === "CaptureProxy");
        expect(proxy?.parameters).toMatchObject({suppressCaptureIfHeaderMissing: ["Host"]});
    });

    it("changes the snapshot and replayer checksums like the other capture filters", async () => {
        const omitted = await transformer.processFromObject(configWithProxyOptions());
        const set = await transformer.processFromObject(configWithProxyOptions({
            suppressCaptureIfHeaderMissing: ["Host"],
        }));
        expect(set.proxies[0].checksumForSnapshot).not.toBe(omitted.proxies[0].checksumForSnapshot);
        expect(set.proxies[0].checksumForReplayer).not.toBe(omitted.proxies[0].checksumForReplayer);
    });

    it("rejects values that are not HTTP header names", async () => {
        await expect(transformer.processFromObject(configWithProxyOptions({
            suppressCaptureIfHeaderMissing: ["Host: x"],
        }))).rejects.toThrow();
    });
});
