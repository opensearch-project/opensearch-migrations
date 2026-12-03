import {
    CHANGE_RESTRICTION_OVERRIDE_ALL_FIELDS_ANNOTATION,
    CHANGE_RESTRICTION_OVERRIDE_FIELD_ANNOTATION_PREFIX,
    changeRestrictionOverrideFieldAnnotation,
    generateMigrationCrdsYaml,
    generateValidatingAdmissionPoliciesYaml,
    main as generateMigrationResourcesMain,
} from "../src/generateMigrationResources";
import {
    collectProjectedFields,
    collectRestrictedProjectedFields,
} from "../src/migrationResourceProjections";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {parseAllDocuments} from "yaml";

describe("generated migration resources", () => {
    test("uses the same override annotation keys as the console command that writes them", () => {
        // The VAPs are generated here and the annotations are written by the console's
        // `workflow approve ... --override-change-restrictions`; a mismatch would make the command silently ineffective.
        const consoleModule = fs.readFileSync(path.resolve(__dirname,
            "../../../../migrationConsole/lib/console_link/console_link/workflow/commands/change_restriction_override.py"),
            "utf-8");
        const pythonConstant = (name: string) =>
            new RegExp(`^${name} = '([^']*)'$`, "m").exec(consoleModule)?.[1];
        expect(pythonConstant("FIELD_ANNOTATION_PREFIX")).toBe(CHANGE_RESTRICTION_OVERRIDE_FIELD_ANNOTATION_PREFIX);
        expect(pythonConstant("ALL_FIELDS_ANNOTATION")).toBe(CHANGE_RESTRICTION_OVERRIDE_ALL_FIELDS_ANNOTATION);
    });

    const crds = generateMigrationCrdsYaml();
    const vaps = generateValidatingAdmissionPoliciesYaml();

    test("generates CRDs for every projected resource field", () => {
        for (const field of collectProjectedFields()) {
            expect(crds).toContain(`${field.specPath[field.specPath.length - 1]}:`);
        }
    });

    test("projects safe user-visible fields into CRDs without VAP checks", () => {
        expect(crds).toContain("name: trafficreplays.migrations.opensearch.org");
        expect(crds).toContain("speedupFactor:");
        expect(vaps).not.toContain("speedupFactor");
    });

    test("adds schema-only fields that were missing from hand-written CRDs", () => {
        expect(crds).toContain("compressionEnabled:");
        expect(crds).toContain("includeGlobalState:");
        expect(crds).toContain("tupleMaxBufferSeconds:");
        expect(crds).toContain("tupleMaxFileSizeMb:");
        expect(crds).toContain("metadataMigrationEnableSourcelessMigrations:");
    });

    test("generates collector endpoint CRD fields as strings", () => {
        for (const fieldName of [
            "otelTraceCollectorEndpoint",
            "otelMetricsCollectorEndpoint",
            "metadataMigrationOtelTraceCollectorEndpoint",
            "metadataMigrationOtelMetricsCollectorEndpoint",
            "documentBackfillOtelTraceCollectorEndpoint",
            "documentBackfillOtelMetricsCollectorEndpoint",
        ]) {
            expect(crds).toContain(`${fieldName}:\n                  type: string`);
        }
    });

    test("keeps string enum values and defaults strings under the YAML 1.1 rules Kubernetes reads them with", () => {
        // Unquoted ON and OFF are booleans in YAML 1.1, which made emitDocType's enum [AUTO, true, false].
        const documents = parseAllDocuments(crds, {version: "1.1"});
        expect(documents.flatMap(document => document.errors)).toEqual([]);
        const nonStrings: string[] = [];
        let emitDocTypeEnum: unknown;
        const visit = (node: unknown, path: string[]) => {
            if (Array.isArray(node)) {
                node.forEach((child, i) => visit(child, [...path, String(i)]));
                return;
            }
            if (typeof node !== "object" || node === null) return;
            const schema = node as Record<string, unknown>;
            if (schema.type === "string") {
                for (const value of [...(Array.isArray(schema.enum) ? schema.enum : []), ...("default" in schema ? [schema.default] : [])]) {
                    if (typeof value !== "string") nonStrings.push(`${path.join(".")}: ${JSON.stringify(value)}`);
                }
            }
            if (path[path.length - 1] === "documentBackfillEmitDocType") emitDocTypeEnum = schema.enum;
            for (const [key, child] of Object.entries(schema)) visit(child, [...path, key]);
        };
        documents.forEach(document => visit(document.toJS(), []));

        expect(nonStrings).toEqual([]);
        expect(emitDocTypeEnum).toEqual(["AUTO", "ON", "OFF"]);
    });

    test("does not add dependency fields to approval gates", () => {
        const approvalGateCrd = crds.split("---")
            .find(document => document.includes("name: approvalgates.migrations.opensearch.org"));
        expect(approvalGateCrd).toBeDefined();
        expect(approvalGateCrd).not.toContain("dependsOn:");
    });

    test("gates RFS maxConnections only on increase and leaves the other throughput knobs safe", () => {
        expect(vaps).toContain("object.spec.documentBackfillMaxConnections <= oldObject.spec.documentBackfillMaxConnections");
        expect(vaps).toContain("documentBackfillMaxConnections (increase)");
        for (const safeField of [
            "documentBackfillInitialLeaseDuration",
            "documentBackfillDocumentsPerBulkRequest",
            "documentBackfillDocumentsSizePerBulkRequest",
            "documentBackfillMaxLeaseDuration",
        ]) {
            expect(vaps).not.toContain(safeField);
        }
    });

    test("allows restriction overrides except for the memory ceiling", () => {
        for (const field of collectRestrictedProjectedFields()) {
            const annotationCheck = `'${changeRestrictionOverrideFieldAnnotation(field)}' in object.metadata.annotations`;
            if (field.invariant === "nonDecreasingMemoryCeiling") {
                expect(vaps).not.toContain(annotationCheck);
            } else {
                expect(vaps).toContain(annotationCheck);
            }
        }
        expect(vaps).toContain(`'${CHANGE_RESTRICTION_OVERRIDE_ALL_FIELDS_ANNOTATION}' in object.metadata.annotations`);
    });

    test.each(["lock-on-complete", "deleting-phase-guard", "migrationrun-immutability"])(
        "keeps the override out of the %s policy", (policy) => {
            const document = vaps.split("\n---\n").find(doc => doc.includes(`name: migrations-${policy}-policy`));
            expect(document).toBeDefined();
            expect(document).not.toContain("change-restriction-override");
        });

    test("rejects spec paths that can't be annotation names", () => {
        expect(changeRestrictionOverrideFieldAnnotation({specPath: ["documentBackfillDocTransformerConfig"]}))
            .toBe("change-restriction-override.migrations.opensearch.org/documentBackfillDocTransformerConfig");
        expect(() => changeRestrictionOverrideFieldAnnotation({specPath: ["x".repeat(64)]})).toThrow("63");
        for (const field of collectRestrictedProjectedFields()) {
            expect(() => changeRestrictionOverrideFieldAnnotation(field)).not.toThrow();
        }
    });

    test("generates VAP checks for every restricted projected field", () => {
        for (const field of collectRestrictedProjectedFields()) {
            expect(vaps).toContain(field.specPath.join("."));
        }
    });

    test("emits source auth restrictions only for DataSnapshot", () => {
        const policy = (kind: string) => vaps.split("---").find(document =>
            document.includes(`name: migrations-${kind.toLowerCase()}-policy`)
        );
        const sourceAuthFields = [
            "sourceAuthType",
            "sourceAuthBasicSecretName",
            "sourceAuthSigv4Region",
            "sourceAuthSigv4Service",
            "sourceAuthMtlsClientSecretName",
            "sourceAuthMtlsCaCertHash",
        ];

        for (const field of sourceAuthFields) {
            expect(policy("CaptureProxy")).not.toContain(field);
            expect(policy("SnapshotMigration")).not.toContain(field);
            expect(policy("DataSnapshot")).toContain(field);
        }
    });

    test("keeps gated VAP approval tied to the migration run number annotation", () => {
        expect(vaps).toContain("'migrations.opensearch.org/approved-during-run' in object.metadata.annotations");
        expect(vaps).toContain("'migrations.opensearch.org/run-number' in object.metadata.labels");
        expect(vaps).toContain(
            "object.metadata.annotations['migrations.opensearch.org/approved-during-run'] == object.metadata.labels['migrations.opensearch.org/run-number']"
        );
        expect(vaps).not.toContain("== &&");
    });

    test("preserves stricter invariants alongside gated checks", () => {
        expect(vaps).toContain("object.spec.partitions >= oldObject.spec.partitions");
        expect(vaps).toContain("Gated changes detected on CapturedTraffic fields: partitions, replicas, topicConfig");
        expect(vaps).not.toContain("Impossible: partitions cannot be changed");
        expect(vaps).not.toContain("Impossible: replicas cannot be changed");
    });

    test("generates lifecycle guard policies from resource projections", () => {
        expect(vaps).toContain("name: migrations-lock-on-complete-policy");
        expect(vaps).toContain("resources: [\"datasnapshots\", \"snapshotmigrations\"]");
        expect(vaps).toContain("name: migrations-deleting-phase-guard-policy");
        expect(vaps).toContain("resources: [\"kafkaclusters\", \"capturedtraffics\", \"captureproxies\", \"datasnapshots\", \"snapshotmigrations\", \"trafficreplays\"]");
        expect(crds).toContain("enum: [Created, Pending, Completed, Failed, Deleting, Error, Paused]");
        expect(crds).toContain("enum: [Created, Pending, Completed, Failed, Deleting, Error]");
        expect(crds).toContain("enum: [Created, Pending, Ready, Deleting, Error]");
        expect(vaps).toContain("oldObject.status.phase == 'Created'");
    });

    test("generates immutable MigrationRun history resources", () => {
        expect(crds).toContain("name: migrationruns.migrations.opensearch.org");
        expect(crds).toContain("kind: MigrationRun");
        expect(crds).toContain("shortNames: [mrun]");
        expect(crds).toContain("required: [workflowName, runNumber, timestamp, resolvedConfig]");
        expect(crds).toContain("rule: \"self == oldSelf\"");
        expect(crds).toContain("message: MigrationRun specs are historical records and are immutable after creation.");
        expect(crds).toContain("message: MigrationRun workflow status fields may only be set once.");
        expect(crds).toContain("jsonPath: .spec.workflowName");
        expect(crds).toContain("jsonPath: .status.workflowUid");
        expect(crds).toContain("workflowUid:");
        expect(crds).toContain("workflowCreationTimestamp:");
        expect(crds).toContain("resolvedConfig:");
        expect(crds).toContain("x-kubernetes-preserve-unknown-fields: true");

        expect(vaps).toContain("name: migrations-migrationrun-immutability-policy");
        expect(vaps).toContain("resources: [\"migrationruns\"]");
        expect(vaps).toContain("object.spec == oldObject.spec");
        expect(vaps).toContain("'migrations.opensearch.org/workflow-uid' in object.metadata.labels");
        expect(vaps).toContain("object.metadata.annotations == oldObject.metadata.annotations");
        expect(vaps).toContain("name: migrations-migrationrun-immutability-binding");
        expect(vaps).toContain("MigrationRun workflow UID label may only be set once.");
        expect(vaps).toContain("name: migrations-migrationrun-status-immutability-policy");
        expect(vaps).toContain("resources: [\"migrationruns/status\"]");
        expect(vaps).toContain("MigrationRun workflow status fields may only be set once.");
    });

    test("stages globally-scoped image-installable resources", () => {
        const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "migration-resources-"));
        generateMigrationResourcesMain(["--all", "--output-dir", outputDir]);

        const stagedCrds = fs.readFileSync(path.join(outputDir, "migrationCrds.yaml"), "utf8");
        const stagedVaps = fs.readFileSync(path.join(outputDir, "validatingAdmissionPolicies.yaml"), "utf8");

        expect(stagedCrds).toContain("kind: CustomResourceDefinition");
        expect(stagedVaps).toContain("migrations-trafficreplay-policy");
        expect(stagedVaps).not.toContain("namespaceSelector");
        expect(stagedVaps).not.toContain("{{");
    });
});
