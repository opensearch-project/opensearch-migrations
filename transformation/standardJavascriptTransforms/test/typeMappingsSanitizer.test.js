const main = require("../src/typeMappingsSanitizer");

const MAP_METHODS = new Set([
    "clear", "delete", "entries", "forEach", "get", "has", "keys", "set", "values"
]);

function foreignHash(input) {
    const map = new Map(Object.entries(input));
    return new Proxy(map, {
        get(target, prop) {
            if (typeof prop !== "string") {
                const value = target[prop];
                return typeof value === "function" ? value.bind(target) : value;
            }
            if (target.has(prop)) {
                return target.get(prop);
            }
            if (prop === "size") {
                return target.size;
            }
            if (MAP_METHODS.has(prop)) {
                return target[prop].bind(target);
            }
            return undefined;
        },
        set(target, prop, value) {
            target.set(prop, value);
            return true;
        },
        deleteProperty(target, prop) {
            target.delete(prop);
            return true;
        },
        has(target, prop) {
            return target.has(prop);
        },
        ownKeys(target) {
            return [...target.keys()];
        },
        getOwnPropertyDescriptor(target, prop) {
            if (!target.has(prop)) {
                return undefined;
            }
            return {
                configurable: true,
                enumerable: true,
                value: target.get(prop),
                writable: true
            };
        }
    });
}

function toPlain(value) {
    if (value instanceof Map) {
        const plain = {};
        for (const [key, child] of value.entries()) {
            plain[key] = toPlain(child);
        }
        return plain;
    }
    if (Array.isArray(value)) {
        return value.map(toPlain);
    }
    if (value && typeof value === "object") {
        const plain = {};
        for (const [key, child] of Object.entries(value)) {
            plain[key] = toPlain(child);
        }
        return plain;
    }
    return value;
}

function action(type, parameters) {
    return foreignHash({ [type]: foreignHash(parameters) });
}

function request(uri, payload, method = "POST") {
    return foreignHash({
        method,
        URI: uri,
        protocol: "HTTP/1.1",
        headers: {},
        payload
    });
}

function contextFor() {
    return {
        source_properties: { version: { major: 6, minor: 8 } },
        index_mappings: {
            indexa: { type1: "indexa_1", type2: "indexa_2" },
            indexb: { type1: "indexb", type2: "indexb" },
            indexc: { type2: "indexc" }
        },
        regex_mappings: [
            {
                sourceIndexPattern: "time-(.*)",
                sourceTypePattern: "(.*)",
                targetIndexPattern: "time-$1-$2"
            },
            {
                sourceIndexPattern: "(.*)",
                sourceTypePattern: "_doc",
                targetIndexPattern: "$1"
            }
        ]
    };
}

function transform(document, context = contextFor()) {
    return main(context)(document);
}

describe("TypeMappingsSanitizer", () => {
    beforeEach(() => {
        jest.spyOn(console, "log").mockImplementation(() => {});
        jest.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test("null context throws", () => {
        expect(() => main(null)).toThrow();
    });

    test.each(["delete", "index", "create", "update"])(
        "single %s action stored on inlinedJsonBody is rewritten as ndjson",
        (operation) => {
            const payload = foreignHash({
                inlinedJsonBody: action(operation, { _id: "1" })
            });
            const result = transform(request("/my-index/_bulk", payload));

            expect(toPlain(result)).toEqual({
                method: "POST",
                URI: "/my-index/_bulk",
                protocol: "HTTP/1.1",
                headers: {},
                payload: {
                    inlinedJsonSequenceBodies: [
                        { [operation]: { _id: "1" } }
                    ]
                }
            });
            expect(payload.has("inlinedJsonBody")).toBe(false);
            expect(payload.inlinedJsonBody).toBeUndefined();
            expect(payload.get("inlinedJsonSequenceBodies")).toHaveLength(1);
        }
    );

    test("plain object payload drops inlinedJsonBody with the delete operator", () => {
        const payload = {
            inlinedJsonBody: action("delete", { _id: "1" })
        };
        const result = transform(request("/my-index/_bulk", payload));

        expect(Object.hasOwn(payload, "inlinedJsonBody")).toBe(false);
        expect(toPlain(payload.inlinedJsonSequenceBodies)).toEqual([
            { delete: { _id: "1" } }
        ]);
        expect(toPlain(result).payload.inlinedJsonBody).toBeUndefined();
    });

    test("null inlinedJsonSequenceBodies falls back to the single body", () => {
        const payload = foreignHash({
            inlinedJsonSequenceBodies: null,
            inlinedJsonBody: action("delete", { _id: "1" })
        });
        const result = transform(request("/my-index/_bulk", payload, "PUT"));

        expect(toPlain(result).payload).toEqual({
            inlinedJsonSequenceBodies: [
                { delete: { _id: "1" } }
            ]
        });
        expect(result.method).toBe("PUT");
        expect(payload.has("inlinedJsonBody")).toBe(false);
    });

    test("single delete with explicit index and type is retargeted", () => {
        const payload = foreignHash({
            inlinedJsonBody: action("delete", {
                _index: "indexa",
                _type: "type1",
                _id: "2"
            })
        });
        const result = transform(request("/_bulk", payload));

        expect(toPlain(result)).toMatchObject({
            URI: "/_bulk",
            payload: {
                inlinedJsonSequenceBodies: [
                    { delete: { _index: "indexa_1", _id: "2" } }
                ]
            }
        });
        expect(payload.has("inlinedJsonBody")).toBe(false);
    });

    test("index and type in the bulk URI are rewritten for a single delete", () => {
        const payload = foreignHash({
            inlinedJsonBody: action("delete", { _id: "1" })
        });
        const result = transform(request("/indexa/type1/_bulk", payload));

        expect(result.URI).toBe("/indexa_1/_bulk");
        expect(toPlain(payload.get("inlinedJsonSequenceBodies"))).toEqual([
            { delete: { _id: "1" } }
        ]);
        expect(payload.has("inlinedJsonBody")).toBe(false);
    });

    test("regex mapping applies to a single delete body", () => {
        const payload = foreignHash({
            inlinedJsonBody: action("delete", {
                _index: "time-January_1970",
                _type: "cpu",
                _id: "8"
            })
        });
        const result = transform(request("/_bulk", payload));

        expect(toPlain(payload.get("inlinedJsonSequenceBodies"))).toEqual([
            { delete: { _index: "time-January_1970-cpu", _id: "8" } }
        ]);
        expect(result.URI).toBe("/_bulk");
        expect(payload.has("inlinedJsonBody")).toBe(false);
    });

    test("unmapped single delete is dropped and the original body is removed", () => {
        const payload = foreignHash({
            inlinedJsonBody: action("delete", {
                _index: "indexa",
                _type: "typeDontMap",
                _id: "1"
            })
        });
        const result = transform(request("/_bulk", payload));

        expect(toPlain(result).payload).toEqual({
            inlinedJsonSequenceBodies: []
        });
        expect(payload.has("inlinedJsonBody")).toBe(false);
    });

    test("unmapped index in the URI collapses to /_bulk for a single body", () => {
        const payload = foreignHash({
            inlinedJsonBody: action("delete", { _id: "1" })
        });
        const result = transform(request("/indexa/typeDontMap/_bulk", payload));

        expect(result.URI).toBe("/_bulk");
        expect(payload.get("inlinedJsonSequenceBodies")).toEqual([]);
        expect(payload.has("inlinedJsonBody")).toBe(false);
    });

    test("multi-action sequence is rewritten and does not gain inlinedJsonBody", () => {
        const payload = foreignHash({
            inlinedJsonSequenceBodies: [
                action("index", { _index: "indexa", _type: "type1", _id: "1" }),
                { field1: "value1" },
                action("delete", { _index: "test", _type: "type1", _id: "2" }),
                action("delete", { _index: "time-January_1970", _type: "cpu", _id: "8" }),
                action("create", { _index: "indexc", _type: "type2", _id: "14" }),
                { field14: "value14" },
                action("update", { _id: "1", _type: "type1", _index: "indexb" }),
                { doc: { field2: "value2" } },
                action("delete", { _id: "12", _index: "index_without_typemappings" }),
                action("update", { _id: "13", _index: "index_without_typemappings" }),
                { doc: { field13: "value11" } }
            ]
        });
        const result = transform(request("/_bulk", payload, "PUT"));

        expect(toPlain(result)).toEqual({
            method: "PUT",
            URI: "/_bulk",
            protocol: "HTTP/1.1",
            headers: {},
            payload: {
                inlinedJsonSequenceBodies: [
                    { index: { _index: "indexa_1", _id: "1" } },
                    { field1: "value1" },
                    { delete: { _index: "time-January_1970-cpu", _id: "8" } },
                    { create: { _index: "indexc", _id: "14" } },
                    { field14: "value14" },
                    { update: { _id: "1", _index: "indexb" } },
                    { doc: { field2: "value2" } },
                    { delete: { _id: "12", _index: "index_without_typemappings" } },
                    { update: { _id: "13", _index: "index_without_typemappings" } },
                    { doc: { field13: "value11" } }
                ]
            }
        });
        expect(payload.has("inlinedJsonBody")).toBe(false);
    });

    test("stale inlinedJsonBody is removed when a sequence is already present", () => {
        const payload = foreignHash({
            inlinedJsonBody: action("delete", { _id: "stale" }),
            inlinedJsonSequenceBodies: [
                action("index", { _index: "indexa", _type: "type1", _id: "1" }),
                { field1: "value1" }
            ]
        });
        const result = transform(request("/_bulk", payload));

        expect(toPlain(result).payload).toEqual({
            inlinedJsonSequenceBodies: [
                { index: { _index: "indexa_1", _id: "1" } },
                { field1: "value1" }
            ]
        });
        expect(payload.has("inlinedJsonBody")).toBe(false);
        expect(payload.inlinedJsonBody).toBeUndefined();
    });

    test("empty sequence stays empty", () => {
        const payload = foreignHash({ inlinedJsonSequenceBodies: [] });
        const result = transform(request("/_bulk", payload));

        expect(toPlain(result).payload).toEqual({ inlinedJsonSequenceBodies: [] });
    });

    test("bulk payload with neither json body throws", () => {
        const payload = foreignHash({});
        expect(() => transform(request("/_bulk", payload))).toThrow(TypeError);
    });
});
