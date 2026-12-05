import {OVERALL_MIGRATION_CONFIG, zodSchemaToJsonSchema} from "../src";

// A field's value is hidden from browsers exactly when its input control masks
// what the user types (password or secretMultilineText) - both the editor and
// the server derive sensitivity from the control, with no separate flag.
// This test keeps that rule safe to rely on: every form that writes into a
// Kubernetes Secret must put each written field on a masking control, unless
// the field is explicitly listed here as displayable.
const DISPLAYABLE_SECRET_FIELDS = new Set([
    // A basic-auth username identifies the account; operators see it in the
    // picker and in cluster configuration.
    "username",
    // Certificates are the public half of a key pair.
    "certificate",
]);

const MASKING_INPUTS = new Set(["password", "secretMultilineText"]);

interface SecretForm {
    purpose: string;
    fields: {name: string; input?: string}[];
    written: string[];
}

function collectSecretForms(root: unknown): SecretForm[] {
    const forms: SecretForm[] = [];
    const stack: unknown[] = [root];
    const seen = new Set<unknown>();
    while (stack.length) {
        const node = stack.pop();
        if (!node || typeof node !== "object" || seen.has(node)) {
            continue;
        }
        seen.add(node);
        const ref = (node as Record<string, any>)["x-external-ref"];
        const create = ref?.create;
        if (create?.output?.kind === "Secret") {
            const mappings = {
                ...(create.output.stringData ?? {}),
                ...(create.output.data ?? {}),
            };
            forms.push({
                purpose: String(ref.purpose ?? "unknown"),
                fields: create.fields ?? [],
                written: Object.values(mappings)
                    .map((source: any) => String(source?.fromField ?? ""))
                    .filter(Boolean),
            });
        }
        for (const value of Object.values(node)) {
            if (value && typeof value === "object") {
                stack.push(value);
            }
        }
    }
    return forms;
}

describe("Secret-backed external resource forms", () => {
    const forms = collectSecretForms(
        zodSchemaToJsonSchema(OVERALL_MIGRATION_CONFIG),
    );

    it("exist in the schema", () => {
        expect(forms.length).toBeGreaterThanOrEqual(4);
    });

    it("put every field written into a Secret on a masking control unless it is explicitly displayable", () => {
        const violations = forms.flatMap(form =>
            form.written
                .filter(name => !DISPLAYABLE_SECRET_FIELDS.has(name))
                .filter(name => {
                    const field = form.fields.find(
                        candidate => candidate.name === name,
                    );
                    return !MASKING_INPUTS.has(field?.input ?? "");
                })
                .map(name => `${form.purpose}: ${name}`),
        );
        expect(violations).toEqual([]);
    });
});
