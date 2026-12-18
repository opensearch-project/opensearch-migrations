import * as fs from "node:fs";
import * as path from "node:path";
import {z} from "zod";
import {ARGO_RFS_OPTIONS} from "../src/argoSchemas";
import {FieldMeta, USER_RFS_OPTIONS} from "../src/userSchemas";

/**
 * docs/reconfiguringWorkflows.md lists every documentBackfillConfig field; keep it in step with the schema.
 * CI skips tests for pull requests that only edit Markdown, unless the file is in TESTED_DOCS in
 * .github/workflows/detect-docs-only.yml. A new test that reads a Markdown file needs its file listed there.
 */
describe("reconfiguringWorkflows.md document backfill field table", () => {
    const doc = fs.readFileSync(path.join(__dirname, "../../../../docs/reconfiguringWorkflows.md"), "utf8");
    const section = doc.slice(doc.indexOf("**Document backfill (RFS) fields:**"));
    const rows = new Map<string, {category: string, replayerChecksum: boolean}>();
    for (const match of section.slice(0, section.indexOf("\n---\n")).matchAll(
        /^\| `spec\.documentBackfillConfig\.(\w+)` \| ([^|]+?) \|[^|]*\| (✅|❌) \|$/gm)) {
        rows.set(match[1], {category: match[2].trim(), replayerChecksum: match[3] === "✅"});
    }

    const userShape = (USER_RFS_OPTIONS.in as unknown as z.ZodObject<any>).shape;
    const argoShape = (ARGO_RFS_OPTIONS as unknown as z.ZodObject<any>).shape;
    const shape = {...userShape};
    // The public union is lowered into the flat workflow/CRD fields from ARGO_RFS_OPTIONS.
    delete shape.failedDocumentStream;
    for (const field of [
        "failedDocumentStreamS3Prefix",
        "failedDocumentStreamS3Bucket",
        "disableFailedDocumentStream",
        "failedDocumentStreamS3Region",
        "failedDocumentStreamS3Endpoint",
        "failedDocumentStreamMaxBufferBytes",
    ]) {
        shape[field] = argoShape[field];
    }
    const expected = Object.entries(shape).map(([field, schema]) => {
        const meta = ((schema as z.ZodTypeAny).meta() ?? {}) as FieldMeta;
        const category = meta.changeRestriction === "impossible" ? "Impossible"
            : meta.changeRestriction === "gated" ? (meta.gatedOnIncreaseOnly ? "Gated on increase" : "Gated")
            : "Safe";
        return {field, category, replayerChecksum: (meta.checksumFor ?? []).includes("replayer")};
    });

    test.each(expected.map(row => [row.field, row]))("%s", (field, row) => {
        expect(rows.get(field as string)).toEqual({category: row.category, replayerChecksum: row.replayerChecksum});
    });

    test("lists no fields the schema doesn't have", () => {
        expect([...rows.keys()].filter(field => !(field in shape))).toEqual([]);
    });
});
