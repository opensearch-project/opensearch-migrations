import {
    DUPLICATE_RESOURCE_IDENTITY_ISSUE,
    EffectiveDefaultHint,
    ExternalRefHint,
    FieldMeta,
    UiHint,
    getDescription,
    unwrapSchema as unwrapSchemaWithPipes,
} from "@opensearch-migrations/schemas/browser";

export type EditNodeStatus = "ok" | "required" | "error" | "warning" | "changed" | "gated" | "blocked";
export type EditDiagnosticCode = typeof DUPLICATE_RESOURCE_IDENTITY_ISSUE;

export interface EditDiagnostic {
    severity: Exclude<EditNodeStatus, "ok" | "changed">;
    message: string;
    path?: string[];
    code?: EditDiagnosticCode;
}

export interface EditNodeRename {
    // "renameConfig" renames the configuration key at `path`; "set" writes the
    // new name into the field at `path`, so the node keeps its edit target ID.
    operation: "renameConfig" | "set";
    path: string[];
    currentName: string;
    pattern?: string;
    message?: string;
    // Fixed text shown before the editable name, for names composed from other fields.
    displayPrefix?: string;
    // Names must be unique among entries that share this scope.
    collisionScope?: string;
    conflictingNames?: string[];
}

export type EditInputHint = UiHint & {
    options?: {
        label: string;
        value: string;
        description?: string;
        editTargetId?: string;
    }[];
};

export interface EditNode {
    id: string;
    path: string[];
    label: string;
    value?: unknown;
    valueDefaulted?: boolean;
    valueAuthored?: boolean;
    valueType?: "string" | "number" | "boolean";
    valueKind: "object" | "record" | "array" | "union" | "boolean" | "scalar" | "command";
    presence?: "required" | "optional";
    expert?: boolean;
    essential?: boolean;
    // A navigable effective configuration that is not authored in YAML yet.
    implicit?: boolean;
    // The label is a user-chosen name, so editors display it exactly as written.
    labelIsName?: boolean;
    rename?: EditNodeRename;
    // When this node is the editing scope, editors show its only child's
    // contents in its place. Used by sections that wrap a single collection.
    displayOnlyChildAsScope?: boolean;
    description?: string;
    required?: boolean;
    removable?: boolean;
    status?: EditNodeStatus;
    statusCounts?: {
        required?: number;
        errors?: number;
        warnings?: number;
        changed?: number;
        gated?: number;
        blocked?: number;
    };
    draftChange?: {
        kind: "added" | "modified";
        previousValue?: unknown;
        previousValuePresent: boolean;
    };
    draftChangeCount?: number;
    inputHint?: EditInputHint;
    externalRef?: ExternalRefHint;
    effectiveDefault?: EffectiveDefaultHint;
    validation?: {
        pattern?: string;
        message?: string;
        minimum?: number;
        maximum?: number;
        integer?: boolean;
    };
    diagnostics?: EditDiagnostic[];
    collapsed?: boolean;
    referenceTargetId?: string;
    referenceLabel?: string;
    variants?: {
        label: string;
        value: unknown;
        description?: string;
        childSchema?: EditNode[];
    }[];
    command?: {
        requiresName?: boolean;
        editAdded?: boolean;
        autoEditAdded?: boolean;
        blockedMessage?: string;
    };
    children?: EditNode[];
}

export interface EditStateV1 {
    formatVersion: 1;
    provenance: {
        source: "pending-yaml";
        lossy: boolean;
        warnings: string[];
        mode?: "structured" | "raw";
    };
    nodes: EditNode[];
    validation: {
        valid: boolean;
        errors: string[];
        diagnostics?: EditDiagnostic[];
    };
}

export type EditOperation =
    | { op: "set"; path: string[]; value: unknown }
    | { op: "unset"; path: string[] }
    | {
        op: "removeConfig";
        path: string[];
        referencingResources?: "delete" | "clear-references";
    }
    | { op: "renameConfig"; path: string[]; newName: string }
    | { op: "add"; path: string[]; value: unknown };

export interface EditApplyResultV1 {
    formatVersion: 1;
    yaml: string;
    editState: EditStateV1;
}

export type JsonSchema = Record<string, any>;
type StatusCounts = NonNullable<EditNode["statusCounts"]>;
type EditOption = NonNullable<EditInputHint["options"]>[number];

export interface SchemaEditContext {
    rootConfig?: unknown;
}

export interface SingleKeyUnionBranch {
    value: string;
    optionSchema: any;
    fieldSchema: any;
    description?: string;
}

export interface DiscriminatedUnionBranch {
    value: unknown;
    optionSchema: any;
    description?: string;
}

export interface ObjectUnionBranch {
    value: string;
    optionSchema: any;
    description?: string;
}

function objectUnionVariantLabel(path: string[], key: string, value: string): string {
    if (key === "entryPoint") {
        const labels: Record<string, string> = {
            javascript: "inline JavaScript",
            javascriptFile: "external JavaScript file",
            python: "inline Python",
            pythonFile: "external Python file",
        };
        return labels[value] ?? value;
    }
    if (value === "image" && path.some(part => part.endsWith("File") || part === "fromFile")) {
        return "mountable image";
    }
    if (value === "configMap" && path.some(part => part.endsWith("File") || part === "fromFile")) {
        return "ConfigMap key";
    }
    if (path.includes("context") && path.includes("values")) {
        const labels: Record<string, string> = {
            value: "inline value",
            fromFile: "external file",
        };
        return labels[value] ?? value;
    }
    return value;
}

const STATUS_PRIORITY: EditNodeStatus[] = ["blocked", "error", "required", "gated", "warning", "changed", "ok"];
const STATUS_COUNT_KEYS: Partial<Record<EditNodeStatus, keyof StatusCounts>> = {
    required: "required",
    error: "errors",
    warning: "warnings",
    changed: "changed",
    gated: "gated",
    blocked: "blocked",
};
const SCHEMA_SCALAR_TYPES: Record<string, EditNode["valueType"]> = {
    ZodNumber: "number",
    ZodBoolean: "boolean",
    ZodString: "string",
    ZodLiteral: "string",
};
const SCHEMA_OBJECT_TYPES = new Set(["ZodObject", "ZodRecord", "ZodUnion", "ZodDiscriminatedUnion"]);

export function descriptionOf(schema: any): string | undefined {
    return getDescription(schema) ?? schema?.description;
}

export function unwrapSchema(schema: any): any {
    return schema ? unwrapSchemaWithPipes(schema) : schema;
}

function schemaMetaValue<K extends keyof FieldMeta>(schema: any, key: K): FieldMeta[K] | undefined {
    const direct = schema?.meta?.() as FieldMeta | undefined;
    const unwrapped = unwrapSchema(schema);
    const inner = unwrapped === schema ? undefined : unwrapped?.meta?.() as FieldMeta | undefined;
    return direct?.[key] ?? inner?.[key];
}

export function uiHintOf(schema: any): EditInputHint | undefined {
    const hint = schemaMetaValue(schema, "uiHint");
    return hint ? {...hint} as EditInputHint : undefined;
}

export function externalRefOf(schema: any): ExternalRefHint | undefined {
    const hint = schemaMetaValue(schema, "externalRef");
    return hint ? structuredClone(hint) : undefined;
}

export function effectiveDefaultOf(schema: any): EffectiveDefaultHint | undefined {
    const hint = schemaMetaValue(schema, "effectiveDefault");
    return hint ? structuredClone(hint) : undefined;
}

export function essentialOf(schema: any): boolean {
    return schemaMetaValue(schema, "essential") === true;
}

export function expertOf(schema: any): boolean {
    return schemaMetaValue(schema, "expert") === true;
}

export function uiHintAt(schema: any, path: string[]): EditInputHint | undefined {
    let current = schema;
    for (const part of path) {
        const unwrapped = unwrapSchema(current);
        current = unwrapped?.shape?.[part];
        if (!current) {
            return undefined;
        }
    }
    return uiHintOf(current);
}

export function discriminatedUnionOption(schema: any, discriminator: string, value: unknown): any | undefined {
    const unwrapped = unwrapSchema(schema);
    const options = Array.isArray(unwrapped?.options) ? unwrapped.options : [];
    return options.find((option: any) => {
        const shape = unwrapSchema(option)?.shape ?? {};
        return literalValues(shape[discriminator]).has(value);
    });
}

export function literalValues(schema: any): Set<unknown> {
    const literal = unwrapSchema(schema);
    if (literal?.values instanceof Set) {
        return literal.values;
    }
    if (Object.hasOwn(literal ?? {}, "value")) {
        return new Set([literal.value]);
    }
    return new Set();
}

export function zodEnumValues(schema: any): unknown[] {
    const unwrapped = unwrapSchema(schema);
    if (String(unwrapped?.constructor?.name ?? "") !== "ZodEnum") {
        return [];
    }
    if (Array.isArray(unwrapped.options)) {
        return unwrapped.options;
    }
    const values = unwrapped._def?.values ?? unwrapped.def?.values;
    if (Array.isArray(values)) {
        return values;
    }
    const entries = unwrapped._def?.entries ?? unwrapped.def?.entries;
    if (isPlainObject(entries)) {
        return Object.values(entries);
    }
    return [];
}

export function validationFromHint(inputHint?: EditInputHint): EditNode["validation"] | undefined {
    return inputHint?.kind === "text" && inputHint.pattern
        ? {pattern: inputHint.pattern, message: inputHint.message}
        : undefined;
}

export function isRequiredSchema(schema: any): boolean {
    return schema?.safeParse?.(undefined)?.success === false;
}

export function defaultValueForSchema(schema: any): unknown {
    const parsed = schema?.safeParse?.(undefined);
    if (parsed?.success && parsed.data !== undefined) {
        return parsed.data;
    }
    return wrappedDefaultValueForSchema(schema);
}

function wrappedDefaultValueForSchema(schema: any, seen = new Set<any>()): unknown {
    if (!schema || seen.has(schema)) {
        return undefined;
    }
    seen.add(schema);

    const constructorName = String(schema?.constructor?.name ?? "");
    if (constructorName === "ZodDefault") {
        const parsed = schema.safeParse?.(undefined);
        if (parsed?.success) {
            return parsed.data;
        }
    }

    const inner = schema.unwrap?.() ?? schema._def?.innerType ?? schema.def?.innerType;
    if (inner) {
        return wrappedDefaultValueForSchema(inner, seen);
    }

    if (constructorName === "ZodPipe") {
        const def = schema._def ?? schema.def;
        return wrappedDefaultValueForSchema(def?.in?.constructor?.name === "ZodTransform" ? def.out : def?.in, seen);
    }

    return undefined;
}

export function schemaDescription(schema: any): string {
    return descriptionOf(schema) ?? descriptionOf(unwrapSchema(schema)) ?? "";
}

export function isExpertDescription(description: string): boolean {
    return /^\s*\[Expert\]/i.test(description) || /^\s*Expert\b/i.test(description);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function valueAtPath(value: unknown, path: string[]): unknown {
    let current = value;
    for (const part of path) {
        if (Array.isArray(current) && isArrayIndex(part)) {
            current = current[Number(part)];
        } else if (isPlainObject(current)) {
            current = current[part];
        } else {
            return undefined;
        }
    }
    return current;
}

function referenceOptionsFromRecord(
    record: unknown,
    sourcePath: string[],
): EditOption[] {
    if (!isPlainObject(record)) {
        return [];
    }
    return Object.keys(record)
        .sort((a, b) => a.localeCompare(b))
        .map(name => ({
            label: name,
            value: name,
            editTargetId: `edit:${[...sourcePath, name].join(".")}`,
        }));
}

function resolveRelativeConfigPath(basePath: string[], relativePath: unknown): string[] | undefined {
    if (!Array.isArray(relativePath)) {
        return undefined;
    }
    const resolved = [...basePath];
    for (const rawPart of relativePath) {
        const part = String(rawPart);
        if (part === ".") {
            continue;
        }
        if (part === "..") {
            resolved.pop();
        } else {
            resolved.push(part);
        }
    }
    return resolved;
}

function resolveReferencePathTemplate(
    template: unknown,
    currentPath: string[],
    context?: SchemaEditContext,
): string[] | undefined {
    if (!Array.isArray(template)) {
        return undefined;
    }
    const path: string[] = [];
    for (const segment of template) {
        if (typeof segment === "string") {
            path.push(segment);
            continue;
        }
        if (!isPlainObject(segment) || !Array.isArray(segment.valueFrom)) {
            const pathSegmentFromEnd = segment.pathSegmentFromEnd;
            if (
                typeof pathSegmentFromEnd !== "number"
                || !Number.isInteger(pathSegmentFromEnd)
                || pathSegmentFromEnd <= 0
            ) {
                return undefined;
            }
            const value = currentPath.at(-pathSegmentFromEnd);
            if (value === undefined || value === "") {
                return undefined;
            }
            path.push(value);
            continue;
        }
        const valuePath = resolveRelativeConfigPath(currentPath, segment.valueFrom);
        const value = valuePath ? valueAtPath(context?.rootConfig, valuePath) : undefined;
        if (value === undefined || value === null || value === "") {
            return undefined;
        }
        path.push(String(value));
    }
    return path;
}

function resolveReferenceSourcePaths(
    inputHint: EditInputHint,
    currentPath: string[],
    context?: SchemaEditContext,
): string[][] {
    if (inputHint.kind !== "reference") {
        return [];
    }
    const paths: string[][] = [];
    if (Array.isArray(inputHint.sourcePath)) {
        paths.push(inputHint.sourcePath);
    }
    if (Array.isArray(inputHint.sourcePaths)) {
        paths.push(...inputHint.sourcePaths.filter((path): path is string[] => Array.isArray(path)));
    }
    const templatedPath = resolveReferencePathTemplate(inputHint.sourcePathTemplate, currentPath, context);
    if (templatedPath) {
        paths.push(templatedPath);
    }
    return paths;
}

export function resolveReferenceOptions(
    inputHint: EditInputHint | undefined,
    currentPath: string[],
    context?: SchemaEditContext,
): EditOption[] | undefined {
    if (!inputHint || inputHint.kind !== "reference" || !context?.rootConfig) {
        return undefined;
    }
    const optionsByValue = new Map<string, EditOption>();
    for (const sourcePath of resolveReferenceSourcePaths(inputHint, currentPath, context)) {
        for (const option of referenceOptionsFromRecord(
            valueAtPath(context.rootConfig, sourcePath),
            sourcePath,
        )) {
            if (!optionsByValue.has(option.value)) {
                optionsByValue.set(option.value, option);
            }
        }
    }
    return [...optionsByValue.values()].sort((a, b) => a.value.localeCompare(b.value));
}

function blankReferenceValue(value: unknown): boolean {
    return value === undefined || value === null || value === "";
}

// An optional reference without a default (for example previousSnapshot) means
// "none" when omitted, so a sole choice must not be chosen on the user's behalf.
function omittableWithoutDefault(schema: any): boolean {
    const result = schema?.safeParse?.(undefined);
    return result?.success === true && result.data === undefined;
}

/**
 * Fills reference fields only when the current configuration offers one choice.
 *
 * This mutates an object that has just been explicitly added. It does not create
 * optional containers, and it never replaces an authored value. Traversal uses
 * the schema field order so one filled reference can resolve a dependent
 * reference later in the same object (for example source, then snapshot).
 */
export function applyUniqueReferenceDefaults(
    schema: any,
    value: unknown,
    currentPath: string[],
    context: SchemaEditContext,
): void {
    if (Array.isArray(value)) {
        const itemSchema = schemaArrayElement(schema);
        if (!itemSchema) {
            return;
        }
        value.forEach((item, index) =>
            applyUniqueReferenceDefaults(itemSchema, item, [...currentPath, String(index)], context));
        return;
    }
    if (!isPlainObject(value)) {
        return;
    }

    const visited = new Set<string>();
    for (const [key, fieldSchema] of Object.entries(schemaShape(schema) ?? {})) {
        visited.add(key);
        const fieldPath = [...currentPath, key];
        const inputHint = uiHintOf(fieldSchema);
        if (inputHint?.kind === "reference" && blankReferenceValue(value[key]) && !omittableWithoutDefault(fieldSchema)) {
            const options = resolveReferenceOptions(inputHint, fieldPath, context);
            if (options?.length === 1) {
                value[key] = options[0].value;
            }
        }
        if (Object.hasOwn(value, key)) {
            applyUniqueReferenceDefaults(fieldSchema, value[key], fieldPath, context);
        }
    }

    // Records and selected union branches expose their child schemas through
    // path lookup rather than a direct object shape.
    for (const [key, childValue] of Object.entries(value)) {
        if (visited.has(key)) {
            continue;
        }
        const childSchema = childSchemaAtPath(schema, [key]);
        if (childSchema) {
            applyUniqueReferenceDefaults(childSchema, childValue, [...currentPath, key], context);
        }
    }
}

function resolveInputHint(
    inputHint: EditInputHint | undefined,
    currentPath: string[],
    context?: SchemaEditContext,
    referenceOptions?: EditInputHint["options"],
): EditInputHint | undefined {
    if (!inputHint) {
        return undefined;
    }
    const definitionCollection = inputHint.definitionCollection;
    const resolvedHint = definitionCollection
        ? {
            ...inputHint,
            definitionCollection: {
                ...definitionCollection,
                navigation: {
                    ...definitionCollection.navigation,
                    groupId: definitionCollection.navigation.groupId
                        ?? `definition-group:edit:${currentPath.join(".")}`,
                },
            },
        }
        : inputHint;
    const resolvedSourcePaths = inputHint.kind === "reference"
        ? resolveReferenceSourcePaths(inputHint, currentPath, context)
        : [];
    const hintWithResolvedPath = (
        inputHint.kind === "reference"
        && !inputHint.sourcePath
        && resolvedSourcePaths.length === 1
    )
        ? {...resolvedHint, sourcePath: resolvedSourcePaths[0]}
        : resolvedHint;
    const options = referenceOptions ?? resolveReferenceOptions(inputHint, currentPath, context);
    return options ? {...hintWithResolvedPath, options} : hintWithResolvedPath;
}

function schemaConstructorName(schema: any): string {
    return String(unwrapSchema(schema)?.constructor?.name ?? "");
}

function schemaScalarType(schema: any): EditNode["valueType"] | undefined {
    return SCHEMA_SCALAR_TYPES[schemaConstructorName(schema)];
}

function schemaContainerKind(schema: any): "array" | "object" | undefined {
    const name = schemaConstructorName(schema);
    if (name === "ZodArray") {
        return "array";
    }
    return SCHEMA_OBJECT_TYPES.has(name) ? "object" : undefined;
}

function zodRecordValueSchema(schema: any): any | undefined {
    const unwrapped = unwrapSchema(schema);
    return unwrapped?.valueType ?? unwrapped?._def?.valueType;
}

export function schemaArrayElement(schema: any): any | undefined {
    const unwrapped = unwrapSchema(schema);
    if (schemaConstructorName(unwrapped) !== "ZodArray") {
        return undefined;
    }
    return unwrapped?.element ?? unwrapped?._def?.element ?? unwrapped?._def?.type;
}

let configuredUnifiedSchema: JsonSchema | undefined;

export function configureEditModelUnifiedSchema(schema: JsonSchema | undefined): void {
    configuredUnifiedSchema = schema;
}

function unifiedSchema(): JsonSchema | undefined {
    return configuredUnifiedSchema;
}

function isJsonSchemaObject(value: unknown): value is JsonSchema {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function resolveJsonSchemaRef(schema: JsonSchema | undefined, root: JsonSchema | undefined = unifiedSchema()): JsonSchema | undefined {
    if (!schema) {
        return undefined;
    }
    if (typeof schema.$ref !== "string" || !schema.$ref.startsWith("#/")) {
        return schema;
    }
    const refPath = schema.$ref
        .slice(2)
        .split("/")
        .map(part => part.replace(/~1/g, "/").replace(/~0/g, "~"));
    let current: any = root;
    for (const part of refPath) {
        current = current?.[part];
        if (!current) {
            return schema;
        }
    }
    const resolved = isJsonSchemaObject(current) ? current : schema;
    const {$ref: _ref, ...referenceAnnotations} = schema;
    return {
        ...resolved,
        ...referenceAnnotations,
        description: schema.description ?? resolved.description,
    };
}

export function jsonSchemaBranches(schema: JsonSchema | undefined): JsonSchema[] {
    const resolved = resolveJsonSchemaRef(schema);
    const branches = resolved?.oneOf ?? resolved?.anyOf;
    return Array.isArray(branches)
        ? branches.filter(isJsonSchemaObject).map(branch => resolveJsonSchemaRef(branch) ?? branch)
        : [];
}

export function jsonSchemaProperties(schema: JsonSchema | undefined): Record<string, JsonSchema> {
    const resolved = resolveJsonSchemaRef(schema);
    return isJsonSchemaObject(resolved?.properties) ? resolved.properties : {};
}

export function jsonSchemaRequired(schema: JsonSchema | undefined): Set<string> {
    const required = resolveJsonSchemaRef(schema)?.required;
    return new Set(Array.isArray(required) ? required.map(String) : []);
}

export function jsonSchemaType(schema: JsonSchema | undefined): string | undefined {
    const type = resolveJsonSchemaRef(schema)?.type;
    return Array.isArray(type) ? type.find(item => item !== "null") : type;
}

export function jsonSchemaProperty(schema: JsonSchema | undefined, key: string): JsonSchema | undefined {
    return jsonSchemaProperties(schema)[key];
}

function jsonSchemaChildAtPath(schema: JsonSchema | undefined, path: string[]): JsonSchema | undefined {
    const resolved = resolveJsonSchemaRef(schema);
    if (!resolved || !path.length) {
        return resolved;
    }

    const [part, ...rest] = path;
    const direct = jsonSchemaProperty(resolved, part);
    if (direct) {
        return jsonSchemaChildAtPath(direct, rest);
    }

    const branch = jsonSchemaBranches(resolved).find(item => Boolean(jsonSchemaProperty(item, part)));
    if (branch) {
        return jsonSchemaChildAtPath(branch, path);
    }

    const additional = resolved.additionalProperties;
    if (isJsonSchemaObject(additional)) {
        return jsonSchemaChildAtPath(additional, rest);
    }

    const items = resolveJsonSchemaRef(resolved.items);
    if (items && isArrayIndex(part)) {
        return jsonSchemaChildAtPath(items, rest);
    }

    return undefined;
}

export function jsonSchemaForConfigPath(path: string[]): JsonSchema | undefined {
    return jsonSchemaChildAtPath(unifiedSchema(), path);
}

function jsonSchemaDescription(schema: JsonSchema | undefined): string {
    return String(resolveJsonSchemaRef(schema)?.description ?? "");
}

function jsonScalarValueType(schema: JsonSchema | undefined): EditNode["valueType"] | undefined {
    const type = jsonSchemaType(schema);
    if (type === "number" || type === "integer") {
        return "number";
    }
    if (type === "boolean") {
        return "boolean";
    }
    if (type === "string") {
        return "string";
    }
    return undefined;
}

export function jsonSchemaEnumValues(schema: JsonSchema | undefined): unknown[] {
    const resolved = resolveJsonSchemaRef(schema);
    if (Object.hasOwn(resolved ?? {}, "const")) {
        return [resolved!.const];
    }
    return Array.isArray(resolved?.enum) ? resolved.enum : [];
}

export function defaultJsonValueForSchema(schema: JsonSchema | undefined): unknown {
    const resolved = resolveJsonSchemaRef(schema);
    if (!resolved) {
        return {};
    }
    if (resolved.default !== undefined) {
        return structuredClone(resolved.default);
    }
    const enumValues = jsonSchemaEnumValues(resolved);
    if (enumValues.length === 1) {
        return enumValues[0];
    }
    if (enumValues.length > 1) {
        return "";
    }
    const type = jsonSchemaType(resolved);
    if (type === "array") {
        return [];
    }
    if (type === "object" || jsonSchemaBranches(resolved).length > 0) {
        return {};
    }
    if (type === "boolean") {
        return false;
    }
    return "";
}

function jsonSchemaAdditionalPropertiesSchema(schema: JsonSchema | undefined): JsonSchema | undefined {
    const additional = resolveJsonSchemaRef(schema)?.additionalProperties;
    return isJsonSchemaObject(additional) ? resolveJsonSchemaRef(additional) : undefined;
}

function jsonSchemaInputHint(
    schema: JsonSchema | undefined,
    currentPath: string[],
    context?: SchemaEditContext,
): EditInputHint | undefined {
    const resolved = resolveJsonSchemaRef(schema);
    const schemaHint = jsonSchemaUiHint(resolved);
    const pattern = typeof resolved?.pattern === "string" ? resolved.pattern : undefined;
    if (schemaHint?.kind === "javaRegex") {
        return resolveInputHint(schemaHint, currentPath, context);
    }
    if (schemaHint?.kind === "text") {
        return resolveInputHint({
            ...schemaHint,
            pattern: schemaHint.pattern ?? pattern,
        }, currentPath, context);
    }
    if (schemaHint) {
        return resolveInputHint(schemaHint, currentPath, context);
    }
    return pattern ? {
        kind: "text",
        pattern,
        message: "Value does not match the expected format.",
    } : undefined;
}

function jsonSchemaUiHint(schema: JsonSchema | undefined): EditInputHint | undefined {
    const hint = resolveJsonSchemaRef(schema)?.["x-ui-hint"];
    return isJsonSchemaObject(hint) && typeof hint.kind === "string"
        ? hint as EditInputHint
        : undefined;
}

function jsonSchemaExternalRef(schema: JsonSchema | undefined): ExternalRefHint | undefined {
    const ref = resolveJsonSchemaRef(schema)?.["x-external-ref"];
    return isJsonSchemaObject(ref) && typeof ref.kind === "string"
        ? structuredClone(ref) as ExternalRefHint
        : undefined;
}

function jsonSchemaEssential(schema: JsonSchema | undefined): boolean {
    return resolveJsonSchemaRef(schema)?.["x-essential"] === true;
}

function arrayAddLabel(inputHint: EditInputHint | undefined): string {
    return inputHint?.kind === "array" && inputHint.addLabel
        ? inputHint.addLabel
        : "item";
}

function arrayDescriptionForAdd(addLabel: string): string {
    return `Create a new ${addLabel} in pending workflow YAML.`;
}

function jsonSchemaMinItems(schema: JsonSchema | undefined): number | undefined {
    const minItems = resolveJsonSchemaRef(schema)?.minItems;
    return typeof minItems === "number" && Number.isFinite(minItems) && minItems > 0
        ? minItems
        : undefined;
}

export function jsonSchemaDiscriminator(schema: JsonSchema | undefined): string | undefined {
    const branches = jsonSchemaBranches(schema);
    if (!branches.length) {
        return undefined;
    }
    const candidates = new Set<string>();
    for (const branch of branches) {
        for (const [key, childSchema] of Object.entries(jsonSchemaProperties(branch))) {
            if (jsonSchemaEnumValues(childSchema).length === 1) {
                candidates.add(key);
            }
        }
    }
    return [...candidates].find(candidate =>
        branches.every(branch => jsonSchemaEnumValues(jsonSchemaProperty(branch, candidate)).length === 1)
    );
}

export function jsonSchemaObjectUnionBranches(schema: JsonSchema | undefined): ObjectUnionBranch[] {
    const branches = jsonSchemaBranches(schema);
    if (!branches.length) {
        return [];
    }
    const requiredKeysByBranch = branches.map(branch => [...jsonSchemaRequired(branch)]);
    const sharedRequiredKeys = requiredKeysByBranch.reduce<Set<string>>((shared, keys, index) => {
        const keySet = new Set(keys);
        if (index === 0) {
            return keySet;
        }
        return new Set([...shared].filter(key => keySet.has(key)));
    }, new Set());
    const objectBranches = branches.map((branch, index) => {
        if (!Object.keys(jsonSchemaProperties(branch)).length) {
            return undefined;
        }
        const selectorKeys = requiredKeysByBranch[index].filter(key => !sharedRequiredKeys.has(key));
        if (selectorKeys.length !== 1) {
            return undefined;
        }
        return {
            value: selectorKeys[0],
            optionSchema: branch,
            description: jsonSchemaDescription(branch),
        };
    });
    const values = objectBranches.map(branch => branch?.value);
    return objectBranches.every(Boolean) && new Set(values).size === values.length
        ? objectBranches as ObjectUnionBranch[]
        : [];
}

function jsonSchemaUnionNode(
    path: string[],
    key: string,
    schema: JsonSchema,
    value: unknown,
    hasValue: boolean,
    required: boolean,
    expert: boolean,
    presence: EditNode["presence"],
    context?: SchemaEditContext,
): EditNode | undefined {
    const discriminator = jsonSchemaDiscriminator(schema);
    if (!discriminator) {
        return undefined;
    }

    const branches = jsonSchemaBranches(schema);
    const selectedValue = isPlainObject(value) ? value[discriminator] : undefined;
    const selectedBranch = branches.find(branch => jsonSchemaEnumValues(jsonSchemaProperty(branch, discriminator))[0] === selectedValue);
    const unset = !required && !hasValue && selectedValue === undefined;
    const variants = [
        ...(!required ? [{label: "unset", value: "unset", description: "Remove this optional configuration."}] : []),
        ...branches.map(branch => {
            const branchValue = jsonSchemaEnumValues(jsonSchemaProperty(branch, discriminator))[0];
            return {
                label: String(branchValue),
                value: branchValue,
                description: jsonSchemaDescription(branch),
            };
        }),
    ];
    const unknown = selectedValue !== undefined && !selectedBranch;

    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: `${key}: < ${unset ? "unset" : selectedValue ?? "required"} >`,
        value: unset ? "unset" : selectedValue,
        valueKind: "union",
        presence,
        expert,
        description: jsonSchemaDescription(schema),
        status: unknown ? "error" : required && selectedValue === undefined ? "required" : "ok",
        diagnostics: unknown ? [{
            severity: "error",
            message: `Unknown ${key} variant. Expected ${variants.map(variant => variant.value).join(" or ")}.`,
            path,
        }] : [],
        variants,
        children: selectedBranch
            ? jsonSchemaObjectChildren(path, selectedBranch, value, value, new Set([discriminator]), context)
            : isPlainObject(value) ? objectChildrenFromValue(path, value) : [],
    });
}

function jsonSchemaObjectUnionNode(
    path: string[],
    key: string,
    schema: JsonSchema,
    value: unknown,
    hasValue: boolean,
    required: boolean,
    expert: boolean,
    presence: EditNode["presence"],
    context?: SchemaEditContext,
): EditNode | undefined {
    const branches = jsonSchemaObjectUnionBranches(schema);
    if (!branches.length) {
        return undefined;
    }

    const selected = isPlainObject(value)
        ? branches.find(branch => Object.hasOwn(value, branch.value))
        : undefined;
    const selectedLabel = selected
        ? objectUnionVariantLabel(path, key, selected.value)
        : undefined;
    const unset = !required && !hasValue && value === undefined;
    const hasObjectValue = value !== undefined && value !== null;
    const missing = required && !selected;
    const unknown = hasObjectValue && !selected;
    const diagnostics: EditDiagnostic[] = [];
    if (missing) {
        diagnostics.push({severity: "required", message: `${key} is required.`, path});
    } else if (unknown) {
        diagnostics.push({
            severity: "error",
            message: `Unknown ${key} variant. Expected ${branches.map(branch => branch.value).join(" or ")}.`,
            path,
        });
    }

    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: `${key}: < ${unset ? "unset" : selectedLabel ?? (required ? "required" : "unknown")} >`,
        value: unset ? "unset" : selected?.value,
        valueKind: "union",
        presence,
        expert,
        description: jsonSchemaDescription(schema),
        status: missing ? "required" : unknown ? "error" : "ok",
        diagnostics,
        variants: [
            ...(!required ? [{label: "unset", value: "unset", description: "Remove this optional configuration."}] : []),
            ...branches.map(branch => ({
                label: objectUnionVariantLabel(path, key, branch.value),
                value: branch.value,
                description: branch.description,
            })),
        ],
        children: selected
            ? jsonSchemaObjectChildren(path, selected.optionSchema, value, value, new Set(), context)
            : isPlainObject(value) ? objectChildrenFromValue(path, value) : [],
    });
}

function jsonSchemaMixedObjectBranch(schema: JsonSchema): JsonSchema | undefined {
    return jsonSchemaBranches(schema).find(branch =>
        jsonSchemaType(branch) === "object" || Object.keys(jsonSchemaProperties(branch)).length > 0
    );
}

function jsonSchemaMixedObjectNode(
    path: string[],
    key: string,
    schema: JsonSchema,
    value: unknown,
    required: boolean,
    expert: boolean,
    presence: EditNode["presence"],
    authoredValue: unknown,
    context?: SchemaEditContext,
): EditNode | undefined {
    if (value !== undefined && value !== null && !isPlainObject(value)) {
        return undefined;
    }
    const objectBranch = jsonSchemaMixedObjectBranch(schema);
    if (!objectBranch) {
        return undefined;
    }
    const missing = required && (value === undefined || value === null);
    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: `${key}: ${value === undefined || value === null ? (required ? "<required>" : "<unset>") : Object.keys(value).length ? "configured" : "{}"}`,
        value,
        valueKind: "object",
        presence,
        expert,
        description: jsonSchemaDescription(schema),
        required,
        status: missing ? "required" : "ok",
        diagnostics: missing ? [{severity: "required", message: `${key} is required.`, path}] : [],
        children: jsonSchemaObjectChildren(path, objectBranch, value, authoredValue, new Set(), context),
    });
}

function jsonEnumNode(
    path: string[],
    key: string,
    schema: JsonSchema,
    value: unknown,
    required: boolean,
    expert: boolean,
    presence: EditNode["presence"],
): EditNode {
    const values = jsonSchemaEnumValues(schema);
    const unset = value === undefined || value === null || value === "";
    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: `${key}: < ${unset ? (required ? "required" : "unset") : String(value)} >`,
        value: unset && !required ? "unset" : value,
        valueKind: "union",
        presence,
        expert,
        description: jsonSchemaDescription(schema),
        status: required && unset ? "required" : "ok",
        variants: [
            ...(!required ? [{label: "unset", value: "unset", description: "Remove this optional value."}] : []),
            ...values.map(option => ({label: String(option), value: option})),
        ],
    });
}

function zodEnumNode(
    path: string[],
    key: string,
    schema: any,
    value: unknown,
    required: boolean,
    expert: boolean,
    presence: EditNode["presence"],
    defaultValue: unknown,
): EditNode {
    const values = zodEnumValues(schema);
    const unset = value === undefined || value === null || value === "";
    const defaultLabel = defaultValue === undefined ? undefined : String(defaultValue);
    const unsetLabel = defaultLabel ? `default (${defaultLabel})` : "unset";
    const displayValue = unset
        ? (required ? "required" : defaultLabel ? `default: ${defaultLabel}` : "unset")
        : String(value);
    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: `${key}: < ${displayValue} >`,
        value: unset && !required ? "unset" : value,
        valueKind: "union",
        presence,
        expert,
        description: schemaDescription(schema),
        status: required && unset ? "required" : "ok",
        diagnostics: required && unset ? [{
            severity: "required",
            message: `${key} is required.`,
            path,
        }] : [],
        variants: [
            ...(!required ? [{
                label: unsetLabel,
                value: "unset",
                description: defaultLabel
                    ? "Remove this value and use the schema default."
                    : "Remove this optional value.",
            }] : []),
            ...values.map(option => ({label: String(option), value: option})),
        ],
    });
}

function jsonSchemaObjectChildren(
    rootPath: string[],
    schema: JsonSchema,
    value: unknown,
    authoredValue: unknown,
    excludedKeys: Set<string> = new Set(),
    context?: SchemaEditContext,
): EditNode[] {
    const requiredKeys = jsonSchemaRequired(schema);
    const objectValue = isPlainObject(value) ? value : {};
    const authoredObject = isPlainObject(authoredValue) ? authoredValue : {};
    return Object.entries(jsonSchemaProperties(schema))
        .filter(([key]) => !excludedKeys.has(key))
        .map(([key, childSchema]) => jsonSchemaFieldNode(
            rootPath,
            key,
            childSchema,
            objectValue,
            requiredKeys.has(key),
            authoredObject,
            context,
        ));
}

function jsonSchemaArrayChildren(
    rootPath: string[],
    schema: JsonSchema,
    value: unknown,
    context?: SchemaEditContext,
): EditNode[] {
    const arrayValue = Array.isArray(value) ? value : [];
    const itemSchema = resolveJsonSchemaRef(schema.items);
    const addLabel = arrayAddLabel(jsonSchemaUiHint(schema));
    return [
        ...arrayValue.map((itemValue, index) => jsonSchemaArrayItemNode(rootPath, itemSchema, itemValue, index, addLabel, context)),
        addRow(rootPath, addLabel, arrayDescriptionForAdd(addLabel), false),
    ];
}

function recordAddLabel(inputHint: EditInputHint | undefined): string {
    return inputHint?.kind === "record" && inputHint.addLabel
        ? inputHint.addLabel
        : "item";
}

function fieldDisplayLabel(key: string, inputHint: EditInputHint | undefined): string {
    return inputHint?.label ?? key;
}

function jsonSchemaRecordChildren(
    rootPath: string[],
    schema: JsonSchema,
    value: unknown,
    context?: SchemaEditContext,
): EditNode[] {
    const recordValue = isPlainObject(value) ? value : {};
    const itemSchema = jsonSchemaAdditionalPropertiesSchema(schema);
    const recordHint = jsonSchemaUiHint(schema);
    const addLabel = recordAddLabel(recordHint);
    const children = Object.entries(recordValue)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([recordKey, recordItemValue]) => {
            const node = itemSchema
                ? jsonSchemaFieldNode(rootPath, recordKey, itemSchema, {[recordKey]: recordItemValue}, true, {[recordKey]: recordItemValue}, context)
                : genericDisplayNode([...rootPath, recordKey], recordKey, recordItemValue, "required", false, "");
            node.collapsed = false;
            node.removable = true;
            return node;
        });
    children.push(addRow(
        rootPath,
        addLabel,
        arrayDescriptionForAdd(addLabel),
        true,
        recordKeyHint(recordHint),
        false,
        true,
    ));
    return children;
}

function jsonSchemaArrayItemNode(
    rootPath: string[],
    schema: JsonSchema | undefined,
    value: unknown,
    index: number,
    itemLabel = "item",
    context?: SchemaEditContext,
): EditNode {
    const key = String(index);
    const node = schema
        ? jsonSchemaFieldNode(rootPath, key, schema, {[key]: value}, true, {[key]: value}, context)
        : genericDisplayNode([...rootPath, key], key, value, "required", false, "");
    const label = node.label;
    const valueSuffix = label.includes(":") ? label.slice(label.indexOf(":")) : "";
    node.label = `${itemLabel} ${index + 1}${valueSuffix}`;
    node.collapsed = true;
    node.removable = true;
    return node;
}

function jsonSchemaFieldNode(
    rootPath: string[],
    key: string,
    schema: JsonSchema,
    config: Record<string, unknown>,
    required = false,
    authoredConfig: Record<string, unknown> = config,
    context?: SchemaEditContext,
): EditNode {
    const resolved = resolveJsonSchemaRef(schema) ?? schema;
    const path = [...rootPath, key];
    const {hasValue, value, valueDefaulted} = effectiveConfigValue(config, key, resolved.default, authoredConfig);
    const description = jsonSchemaDescription(resolved);
    const fieldHint = jsonSchemaUiHint(resolved);
    const displayKey = fieldDisplayLabel(key, fieldHint);
    const userRequired = jsonSchemaRequiredForUser(resolved, required, resolved.default) && !valueDefaulted;
    const presence: EditNode["presence"] = userRequired ? "required" : "optional";
    const expert = resolved["x-expert"] === true || isExpertDescription(description);
    const essential = jsonSchemaEssential(resolved);
    const externalRef = jsonSchemaExternalRef(resolved);
    const mark = (node: EditNode) => markValueState(node, valueDefaulted, hasValue, essential);
    const unionNode = jsonSchemaUnionNode(path, key, resolved, value, hasValue, userRequired, expert, presence, context);
    if (unionNode) {
        return mark(unionNode);
    }
    const objectVariantNode = jsonSchemaObjectUnionNode(path, key, resolved, value, hasValue, userRequired, expert, presence, context);
    if (objectVariantNode) {
        return mark(objectVariantNode);
    }
    const mixedObjectNode = jsonSchemaMixedObjectNode(path, key, resolved, value, userRequired, expert, presence, authoredConfig[key], context);
    if (mixedObjectNode) {
        return mark(mixedObjectNode);
    }
    if (jsonSchemaEnumValues(resolved).length > 0) {
        return mark(jsonEnumNode(path, key, resolved, value, userRequired, expert, presence));
    }
    const valueType = jsonScalarValueType(resolved);
    if (valueType === "boolean") {
        return mark(booleanNode(path, key, value === true, description, expert, presence));
    }
    if (valueType === "number" || valueType === "string") {
        const node = scalarNode(path, key, value ?? "", description, userRequired, jsonSchemaInputHint(resolved, path, context), valueType, expert, presence, externalRef);
        if (valueType === "number") {
            node.validation = {
                ...node.validation,
                ...(typeof resolved.minimum === "number"
                    ? {minimum: resolved.minimum}
                    : {}),
                ...(typeof resolved.maximum === "number"
                    ? {maximum: resolved.maximum}
                    : {}),
                integer: jsonSchemaType(resolved) === "integer",
            };
        }
        return mark(node);
    }
    if (externalRef?.selection?.target === "objectRef") {
        return mark(objectRefNode(path, key, value, description, userRequired, externalRef));
    }

    const containerKind = jsonSchemaType(resolved) === "array" ? "array" : "object";
    const recordItemSchema = containerKind === "object" ? jsonSchemaAdditionalPropertiesSchema(resolved) : undefined;
    if (
        !userRequired
        && !valueDefaulted
        && (value === undefined || value === null || isPlainObject(value))
        && jsonOptionalObjectNeedsToggle(resolved)
    ) {
        const enabled = isPlainObject(value);
        return mark(finalizeNode({
            id: `edit:${path.join(".")}`,
            path,
            label: `${displayKey}: < ${enabled ? OPTIONAL_OBJECT_ENABLED : OPTIONAL_OBJECT_DISABLED} >`,
            value: enabled ? OPTIONAL_OBJECT_ENABLED : OPTIONAL_OBJECT_DISABLED,
            valueKind: "union",
            presence,
            expert,
            description,
            status: "ok",
            diagnostics: [],
            variants: [
                {
                    label: OPTIONAL_OBJECT_DISABLED,
                    value: OPTIONAL_OBJECT_DISABLED,
                    description: "Omit this optional configuration block.",
                },
                {
                    label: OPTIONAL_OBJECT_ENABLED,
                    value: OPTIONAL_OBJECT_ENABLED,
                    description: "Provide values for this configuration block.",
                },
            ],
            children: enabled
                ? jsonSchemaObjectChildren(path, resolved, value, authoredConfig[key], new Set(), context)
                : [],
        }));
    }
    const childNodes = recordItemSchema
        ? jsonSchemaRecordChildren(path, resolved, value, context)
        : containerKind === "object"
            ? jsonSchemaObjectChildren(path, resolved, value, authoredConfig[key], new Set(), context)
            : jsonSchemaArrayChildren(path, resolved, value, context);
    const minItems = containerKind === "array" ? jsonSchemaMinItems(resolved) : undefined;
    const missingArrayItems = userRequired && minItems !== undefined && Array.isArray(value) && value.length < minItems;
    const missing = userRequired && (value === undefined || value === null || missingArrayItems);
    const diagnostics: EditDiagnostic[] = missing
        ? [{
            severity: "required",
            message: missingArrayItems
                ? `${key} requires at least ${minItems} item${minItems === 1 ? "" : "s"}.`
                : `${key} is required.`,
            path,
        }]
        : [];
    if (childNodes.length || value === undefined || value === null || isPlainObject(value) || Array.isArray(value)) {
        return mark(finalizeNode({
            id: `edit:${path.join(".")}`,
            path,
            label: `${displayKey}: ${value === undefined || value === null ? (userRequired ? "<required>" : "<unset>") : Array.isArray(value) ? `${value.length} item${value.length === 1 ? "" : "s"}` : isPlainObject(value) ? (recordItemSchema ? `${Object.keys(value).length} item${Object.keys(value).length === 1 ? "" : "s"}` : (Object.keys(value).length ? "configured" : "{}")) : String(value)}`,
            value,
            valueKind: recordItemSchema ? "record" : containerKind,
            presence,
            expert,
            description,
            required: userRequired,
            status: missing ? "required" : "ok",
            diagnostics,
            children: childNodes,
        }));
    }

    return mark(genericDisplayNode(path, key, value, presence, expert, description));
}

function markValueState(node: EditNode, valueDefaulted: boolean, valueAuthored: boolean, essential = false): EditNode {
    if (valueDefaulted) {
        node.valueDefaulted = true;
    }
    if (valueAuthored) {
        node.valueAuthored = true;
    }
    if (essential) {
        node.essential = true;
    }
    return node;
}

function effectiveConfigValue(
    config: Record<string, unknown>,
    key: string,
    defaultValue: unknown,
    authoredConfig: Record<string, unknown> = config,
) {
    const hasValue = Object.hasOwn(authoredConfig, key);
    const hasEffectiveValue = Object.hasOwn(config, key);
    return {
        hasValue,
        value: hasEffectiveValue ? config[key] : defaultValue,
        valueDefaulted: !hasValue && (hasEffectiveValue || defaultValue !== undefined),
    };
}

function jsonSchemaRequiredForUser(schema: JsonSchema, required: boolean, defaultValue: unknown): boolean {
    if (!required) {
        return false;
    }
    const resolved = resolveJsonSchemaRef(schema) ?? schema;
    if (isJsonSchemaObject(resolved?.["x-effective-default"])) {
        return false;
    }
    return !defaultSatisfiesRequiredField(defaultValue, resolved);
}

function zodSchemaRequiredForUser(schema: any, required: boolean, defaultValue: unknown): boolean {
    if (!required) {
        return false;
    }
    if (effectiveDefaultOf(schema)) {
        return false;
    }
    return !defaultSatisfiesRequiredField(defaultValue);
}

function defaultSatisfiesRequiredField(defaultValue: unknown, schema?: JsonSchema): boolean {
    if (defaultValue === undefined || defaultValue === null || defaultValue === "") {
        return false;
    }
    if (Array.isArray(defaultValue)) {
        const minItems = jsonSchemaMinItems(schema);
        return minItems === undefined || defaultValue.length >= minItems;
    }
    return true;
}

export function schemaOptions(schema: any): any[] {
    const unwrapped = unwrapSchema(schema);
    const options = unwrapped?.options ?? unwrapped?._def?.options;
    return Array.isArray(options) ? options : [];
}

export function schemaShape(schema: any): Record<string, any> | undefined {
    const shape = unwrapSchema(schema)?.shape;
    return isPlainObject(shape) ? shape : undefined;
}

export function singleKeyUnionBranches(schema: any): SingleKeyUnionBranch[] {
    const options = schemaOptions(schema);
    if (!options.length) {
        return [];
    }
    const shapes = options.map(optionSchema => schemaShape(optionSchema));
    if (!shapes.every(Boolean)) {
        return [];
    }
    const sharedKeys = shapes.reduce<Set<string>>((shared, shape, index) => {
        const keys = new Set(Object.keys(shape ?? {}));
        return index === 0
            ? keys
            : new Set([...shared].filter(key => keys.has(key)));
    }, new Set());
    const branches = options.map((optionSchema, index) => {
        const shape = shapes[index]!;
        const selectorKeys = Object.keys(shape)
            .filter(key => !sharedKeys.has(key));
        if (selectorKeys.length !== 1) {
            return undefined;
        }
        const value = selectorKeys[0];
        return {
            value,
            optionSchema,
            fieldSchema: shape[value],
            description: schemaDescription(optionSchema),
        };
    });
    return branches.every(Boolean) ? branches as SingleKeyUnionBranch[] : [];
}

export function singleKeyUnionBranchFor(schema: any, value: string): SingleKeyUnionBranch | undefined {
    return singleKeyUnionBranches(schema).find(branch => branch.value === value);
}

export function objectUnionBranches(schema: any): ObjectUnionBranch[] {
    const options = schemaOptions(schema);
    if (!options.length) {
        return [];
    }
    const optionShapes = options.map(optionSchema => schemaShape(optionSchema));
    if (!optionShapes.every(Boolean)) {
        return [];
    }
    const requiredKeysByBranch = optionShapes.map(shape =>
        Object.entries(shape ?? {})
            .filter(([, fieldSchema]) => isRequiredSchema(fieldSchema))
            .map(([key]) => key)
    );
    const sharedRequiredKeys = requiredKeysByBranch.reduce<Set<string>>((shared, keys, index) => {
        const keySet = new Set(keys);
        if (index === 0) {
            return keySet;
        }
        return new Set([...shared].filter(key => keySet.has(key)));
    }, new Set());
    const branches = options.map((optionSchema, index) => {
        const selectorKeys = requiredKeysByBranch[index].filter(key => !sharedRequiredKeys.has(key));
        if (selectorKeys.length !== 1) {
            return undefined;
        }
        return {
            value: selectorKeys[0],
            optionSchema,
            description: schemaDescription(optionSchema),
        };
    });
    const values = branches.map(branch => branch?.value);
    return branches.every(Boolean) && new Set(values).size === values.length
        ? branches as ObjectUnionBranch[]
        : [];
}

function selectedSingleKeyUnionBranch(
    branches: SingleKeyUnionBranch[],
    value: unknown,
    fallbackValue?: string,
): SingleKeyUnionBranch | undefined {
    if (isPlainObject(value)) {
        const presentBranch = branches.find(branch => Object.hasOwn(value, branch.value));
        if (presentBranch) {
            return presentBranch;
        }
    }
    return branches.find(branch => branch.value === fallbackValue) ?? branches[0];
}

export function schemaObjectChildren(
    rootPath: string[],
    schema: any,
    value: unknown,
    excludedKeys: Set<string> = new Set(),
    context?: SchemaEditContext,
): EditNode[] {
    const shape = schemaShape(schema) ?? {};
    const config = isPlainObject(value) ? value : {};
    return Object.entries(shape)
        .filter(([key]) => !excludedKeys.has(key))
        .map(([key, fieldSchema]) => schemaFieldNode(rootPath, key, fieldSchema, config, config, context));
}

export function schemaFieldNodeFor(
    parentSchema: any,
    rootPath: string[],
    key: string,
    value: unknown,
    referenceOptions?: EditInputHint["options"],
    context?: SchemaEditContext,
    autoToggleOptionalObject = true,
): EditNode {
    const fieldSchema = schemaShape(parentSchema)?.[key];
    const config = isPlainObject(value) ? value : {};
    const node = fieldSchema
        ? schemaFieldNode(rootPath, key, fieldSchema, config, config, context, referenceOptions, autoToggleOptionalObject)
        : genericDisplayNode([...rootPath, key], key, config[key], "optional", false, "");
    return node;
}

export function schemaNestedObjectChildren(
    parentSchema: any,
    rootPath: string[],
    key: string,
    value: any,
    context?: SchemaEditContext,
): EditNode[] {
    const nestedSchema = schemaShape(parentSchema)?.[key];
    return nestedSchema
        ? schemaObjectChildren([...rootPath, key], nestedSchema, value?.[key], new Set(), context)
        : [];
}

export function schemaFieldDescription(parentSchema: any, key: string, fallback: string): string {
    return schemaDescription(schemaShape(parentSchema)?.[key]) || fallback;
}

export function singleKeyUnionMode(
    rootPath: string[],
    modeKey: string,
    schema: any,
    value: unknown,
    description: string | undefined,
    fallbackValue?: string,
    context?: SchemaEditContext,
): { modeNode: EditNode; branchChildren: EditNode[] } {
    const branches = singleKeyUnionBranches(schema);
    const selected = selectedSingleKeyUnionBranch(branches, value, fallbackValue);
    const selectedValue = selected?.value ?? "unknown";
    const branchValue = selected && isPlainObject(value) && isPlainObject(value[selected.value])
        ? value[selected.value]
        : {};
    const expectedValues = branches.map(branch => branch.value).join(" or ");
    const diagnostics: EditDiagnostic[] = selected
        ? []
        : [{severity: "error", message: `Unknown variant. Expected ${expectedValues}.`, path: rootPath}];

    return {
        modeNode: finalizeNode({
            id: `edit:${[...rootPath, modeKey].join(".")}`,
            path: [...rootPath, modeKey],
            label: `${modeKey}: < ${selectedValue} >`,
            value: selectedValue,
            valueKind: "union",
            description,
            status: selected ? "ok" : "error",
            diagnostics,
            variants: branches.map(branch => ({
                label: branch.value,
                value: branch.value,
                description: branch.description,
            })),
        }),
        branchChildren: selected
            ? schemaObjectChildren([...rootPath, selected.value], selected.fieldSchema, branchValue, new Set(), context)
            : [],
    };
}

export function optionalSingleKeyUnionNode(
    path: string[],
    key: string,
    schema: any,
    value: unknown,
    options: {
        unsetLabel: string;
        unsetValue: unknown;
        unsetDescription?: string;
        description?: string;
        unknownMessage?: string;
        presence?: EditNode["presence"];
        expert?: boolean;
    },
    context?: SchemaEditContext,
): EditNode {
    const branches = singleKeyUnionBranches(schema);
    const presentBranch = isPlainObject(value)
        ? branches.find(branch => Object.hasOwn(value, branch.value))
        : undefined;
    const hasObjectValue = value !== undefined && value !== null;
    const unknown = hasObjectValue && !presentBranch;
    const selectedValue = presentBranch?.value ?? options.unsetValue;
    const diagnostics: EditDiagnostic[] = unknown
        ? [{
            severity: "error",
            message: options.unknownMessage ?? `Unknown ${key} variant. Expected ${branches.map(branch => branch.value).join(" or ")} or omitted.`,
            path,
        }]
        : [];

    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: `${key}: < ${presentBranch ? presentBranch.value : options.unsetLabel} >`,
        value: selectedValue,
        valueKind: "union",
        presence: options.presence ?? "optional",
        expert: options.expert ?? false,
        description: options.description,
        status: unknown ? "error" : "ok",
        diagnostics,
        variants: [
            {
                label: options.unsetLabel,
                value: options.unsetValue,
                description: options.unsetDescription,
            },
            ...branches.map(branch => ({
                label: branch.value,
                value: branch.value,
                description: branch.description,
            })),
        ],
        children: presentBranch
            ? schemaNestedObjectChildren(presentBranch.optionSchema, path, presentBranch.value, value, context)
            : unknown ? objectChildrenFromValue(path, value) : [],
    });
}

// Values committed by the automatic on/off control for optional objects that
// demand required children. setAtPath translates them into omitting the block
// or keeping (re-creating) it, so turning a block off never strands a draft
// with unmet required fields.
export const OPTIONAL_OBJECT_DISABLED = "not configured";
export const OPTIONAL_OBJECT_ENABLED = "configured";

// Zod twin of jsonOptionalObjectNeedsToggle for paths built from zod schemas.
export function zodOptionalObjectNeedsToggle(schema: any): boolean {
    if (defaultValueForSchema(schema) !== undefined) return false;
    if (discriminatorForSchema(schema)) return false;
    if (schemaOptions(schema).length > 0) return false;
    const shape = schemaShape(schema);
    if (!shape) return false;
    // "Demands a value" means required with no default to fall back on.
    return Object.values(shape).some(child =>
        isRequiredSchema(child) && defaultValueForSchema(child) === undefined);
}

// An optional plain object whose schema demands children once the object
// exists, with no default to satisfy them. Such a field must offer an explicit
// off state: entering it is one keystroke, and without the off state nothing
// in the editor can leave it again.
export function jsonOptionalObjectNeedsToggle(
    schema: JsonSchema | undefined,
): boolean {
    const resolved = resolveJsonSchemaRef(schema);
    if (!resolved || resolved.default !== undefined) return false;
    if (jsonSchemaBranches(resolved).length > 0) return false;
    if (jsonSchemaEnumValues(resolved).length > 0) return false;
    if (resolved.additionalProperties && typeof resolved.additionalProperties === "object") return false;
    if (jsonSchemaType(resolved) !== "object") return false;
    const properties = jsonSchemaProperties(resolved);
    return [...jsonSchemaRequired(resolved)].some(name =>
        resolveJsonSchemaRef(properties[name])?.default === undefined);
}

export function optionalObjectToggleNode(
    path: string[],
    key: string,
    schema: any,
    value: unknown,
    options: {
        disabledLabel: string;
        disabledValue: unknown;
        disabledDescription?: string;
        enabledLabel: string;
        enabledValue: unknown;
        enabledDescription?: string;
        description?: string;
        unknownMessage?: string;
        presence?: EditNode["presence"];
        expert?: boolean;
    },
    context?: SchemaEditContext,
): EditNode {
    const enabled = isPlainObject(value);
    const disabled = value === undefined || value === null;
    const unknown = !enabled && !disabled;
    const objectValue = enabled ? value as Record<string, unknown> : {};
    const diagnostics: EditDiagnostic[] = unknown
        ? [{
            severity: "error",
            message: options.unknownMessage ?? `Unknown ${key} value. Expected an object or omission.`,
            path,
        }]
        : [];

    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: `${key}: < ${enabled ? options.enabledLabel : options.disabledLabel} >`,
        value: enabled ? options.enabledValue : options.disabledValue,
        valueKind: "union",
        presence: options.presence ?? "optional",
        expert: options.expert ?? false,
        description: options.description,
        status: unknown ? "error" : "ok",
        diagnostics,
        variants: [
            {
                label: options.disabledLabel,
                value: options.disabledValue,
                description: options.disabledDescription,
            },
            {
                label: options.enabledLabel,
                value: options.enabledValue,
                description: options.enabledDescription,
            },
        ],
        children: enabled
            ? schemaObjectChildren(path, schema, objectValue, new Set(), context)
            : unknown ? objectChildrenFromValue(path, value) : [],
    });
}

export function discriminatorForSchema(schema: any): string | undefined {
    const discriminator = unwrapSchema(schema)?._def?.discriminator;
    return typeof discriminator === "string" ? discriminator : undefined;
}

export function discriminatedUnionBranches(schema: any, discriminator: string): DiscriminatedUnionBranch[] {
    return schemaOptions(schema)
        .map(optionSchema => {
            const shape = schemaShape(optionSchema);
            const values = literalValues(shape?.[discriminator]);
            const [value] = values;
            if (value === undefined) {
                return undefined;
            }
            return {
                value,
                optionSchema,
                description: schemaDescription(optionSchema),
            };
        })
        .filter(Boolean) as DiscriminatedUnionBranch[];
}

export function discriminatedUnionNode(
    path: string[],
    key: string,
    schema: any,
    value: unknown,
    hasValue: boolean,
    description: string,
    required: boolean,
    expert: boolean,
    presence: EditNode["presence"],
    context?: SchemaEditContext,
): EditNode | undefined {
    const discriminator = discriminatorForSchema(schema);
    if (!discriminator) {
        return undefined;
    }

    const branches = discriminatedUnionBranches(schema, discriminator);
    if (!branches.length) {
        return undefined;
    }

    const selectedValue = isPlainObject(value) ? value[discriminator] : undefined;
    const selected = branches.find(branch => branch.value === selectedValue);
    const hasSchemaDefault = defaultValueForSchema(schema) !== undefined;
    const effectiveDefault = effectiveDefaultOf(schema);
    const includeUnset = !required && !hasSchemaDefault;
    const unset = includeUnset && !hasValue && selectedValue === undefined;
    const unsetLabel = effectiveDefault?.label
        ? `default: ${effectiveDefault.label}`
        : "unset";
    const missing = required && selectedValue === undefined;
    const unknown = selectedValue !== undefined && !selected;
    const diagnostics: EditDiagnostic[] = [];
    if (missing) {
        diagnostics.push({severity: "required", message: `${key} is required.`, path});
    } else if (unknown) {
        diagnostics.push({
            severity: "error",
            message: `Unknown ${key} variant. Expected ${branches.map(branch => String(branch.value)).join(" or ")}.`,
            path,
        });
    }

    const variants = [
        ...(includeUnset ? [{
            label: effectiveDefault?.label ? `default (${effectiveDefault.label})` : "unset",
            value: "unset",
            description: effectiveDefault?.description ?? "Remove this optional configuration.",
        }] : []),
        ...branches.map(branch => ({
            label: String(branch.value),
            value: branch.value,
            description: branch.description,
        })),
    ];

    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: `${key}: < ${unset ? unsetLabel : selectedValue ?? "required"} >`,
        value: unset ? "unset" : selectedValue,
        valueKind: "union",
        presence,
        expert,
        description,
        effectiveDefault,
        status: missing ? "required" : unknown ? "error" : "ok",
        diagnostics,
        variants,
        children: selected
            ? schemaObjectChildren(path, selected.optionSchema, value, new Set([discriminator]), context)
            : isPlainObject(value) ? objectChildrenFromValue(path, value) : [],
    });
}

export function objectUnionNode(
    path: string[],
    key: string,
    schema: any,
    value: unknown,
    hasValue: boolean,
    description: string,
    required: boolean,
    expert: boolean,
    presence: EditNode["presence"],
    context?: SchemaEditContext,
): EditNode | undefined {
    const branches = objectUnionBranches(schema);
    if (!branches.length) {
        return undefined;
    }

    const selected = isPlainObject(value)
        ? branches.find(branch => Object.hasOwn(value, branch.value))
        : undefined;
    const selectedLabel = selected
        ? objectUnionVariantLabel(path, key, selected.value)
        : undefined;
    const unset = !required && !hasValue && value === undefined;
    const hasObjectValue = value !== undefined && value !== null;
    const missing = required && !selected;
    const unknown = hasObjectValue && !selected;
    const diagnostics: EditDiagnostic[] = [];
    if (missing) {
        diagnostics.push({severity: "required", message: `${key} is required.`, path});
    } else if (unknown) {
        diagnostics.push({
            severity: "error",
            message: `Unknown ${key} variant. Expected ${branches.map(branch => branch.value).join(" or ")}.`,
            path,
        });
    }

    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: `${key}: < ${unset ? "unset" : selectedLabel ?? (required ? "required" : "unknown")} >`,
        value: unset ? "unset" : selected?.value,
        valueKind: "union",
        presence,
        expert,
        description,
        status: missing ? "required" : unknown ? "error" : "ok",
        diagnostics,
        variants: [
            ...(!required ? [{label: "unset", value: "unset", description: "Remove this optional configuration."}] : []),
            ...branches.map(branch => ({
                label: objectUnionVariantLabel(path, key, branch.value),
                value: branch.value,
                description: branch.description,
            })),
        ],
        children: selected
            ? schemaObjectChildren(path, selected.optionSchema, value, new Set(), context)
            : isPlainObject(value) ? objectChildrenFromValue(path, value) : [],
    });
}

export function recordKeyHint(recordHint: EditInputHint | undefined): EditInputHint | undefined {
    return recordHint?.kind === "record" ? {
        kind: "text",
        format: recordHint.keyFormat ?? "text",
        pattern: recordHint.keyPattern,
        message: recordHint.message,
    } : undefined;
}

function addCount(counts: StatusCounts, status: EditNodeStatus | undefined, amount = 1): void {
    const key = status ? STATUS_COUNT_KEYS[status] : undefined;
    if (key) {
        counts[key] = (counts[key] ?? 0) + amount;
    }
}

function mergeCounts(target: StatusCounts, source: StatusCounts | undefined): void {
    if (!source) {
        return;
    }
    for (const key of Object.keys(source) as Array<keyof StatusCounts>) {
        target[key] = (target[key] ?? 0) + (source[key] ?? 0);
    }
}

function statusFromCounts(counts: StatusCounts): EditNodeStatus {
    return STATUS_PRIORITY.find(status => {
        const key = STATUS_COUNT_KEYS[status];
        return key && counts[key];
    }) ?? "ok";
}

export function finalizeNode(node: EditNode): EditNode {
    const counts: StatusCounts = {};
    addCount(counts, node.status);
    for (const child of node.children ?? []) {
        mergeCounts(counts, child.statusCounts);
        if (!child.statusCounts) {
            addCount(counts, child.status);
        }
    }

    const derivedStatus = statusFromCounts(counts);
    node.status = highestStatus(node.status ?? "ok", derivedStatus);
    node.statusCounts = counts;
    return node;
}

function samePath(left: unknown[] = [], right: unknown[] = []): boolean {
    return left.length === right.length && left.every((part, index) => String(part) === String(right[index]));
}

function pathStartsWith(path: string[], prefix: string[]): boolean {
    return prefix.length <= path.length && prefix.every((part, index) => part === path[index]);
}

function findPathAncestors(nodes: EditNode[], path: string[]): EditNode[] {
    const visit = (node: EditNode): EditNode[] => {
        if (node.valueKind === "command") {
            return [];
        }
        const childAncestors = (node.children ?? []).flatMap(child => visit(child));
        if (pathStartsWith(path, node.path) || childAncestors.length) {
            return [node, ...childAncestors];
        }
        return [];
    };
    return nodes.flatMap(node => visit(node));
}

function addDiagnosticIfNew(node: EditNode, diagnostic: EditDiagnostic): boolean {
    const existing = node.diagnostics ?? [];
    const isDuplicate = existing.some(item =>
        item.message === diagnostic.message && samePath(item.path, diagnostic.path)
    );
    if (isDuplicate) {
        return false;
    }
    node.diagnostics = [...existing, diagnostic];
    return true;
}

function isMissingRequiredValue(node: EditNode): boolean {
    return node.required === true && (node.value === undefined || node.value === null || node.value === "");
}

function severityForDiagnosticNode(diagnostic: EditDiagnostic, target: EditNode): EditDiagnostic["severity"] {
    if (diagnostic.severity === "error" && (
        isMissingRequiredValue(target) || Boolean(target.statusCounts?.required)
    )) {
        return "required";
    }
    return diagnostic.severity;
}

export function applyValidationDiagnostics(nodes: EditNode[], diagnostics: EditDiagnostic[]): void {
    for (const diagnostic of diagnostics) {
        const path = diagnostic.path ?? [];
        const ancestors = findPathAncestors(nodes, path);
        if (!ancestors.length) {
            const fallback = nodes[0];
            if (!fallback) {
                continue;
            }
            addDiagnosticIfNew(fallback, diagnostic);
            fallback.essential = true;
            fallback.statusCounts = fallback.statusCounts ?? {};
            addCount(fallback.statusCounts, diagnostic.severity);
            fallback.status = highestStatus(fallback.status ?? "ok", diagnostic.severity);
            continue;
        }
        const target = ancestors[ancestors.length - 1];
        const severity = severityForDiagnosticNode(diagnostic, target);
        const adjustedDiagnostic = {...diagnostic, severity};
        if (!addDiagnosticIfNew(target, adjustedDiagnostic)) {
            continue;
        }
        target.essential = true;
        const alreadyRepresentedRequired = severity === "required" && Boolean(target.statusCounts?.required);
        for (const node of ancestors) {
            node.essential = true;
            node.statusCounts = node.statusCounts ?? {};
            if (!alreadyRepresentedRequired) {
                addCount(node.statusCounts, severity);
            }
            node.status = highestStatus(node.status ?? "ok", severity);
        }
    }
}

function highestStatus(a: EditNodeStatus, b: EditNodeStatus): EditNodeStatus {
    return STATUS_PRIORITY.indexOf(a) <= STATUS_PRIORITY.indexOf(b) ? a : b;
}

export function scalarNode(
    path: string[],
    key: string,
    value: unknown,
    description: string,
    required = false,
    inputHint?: EditInputHint,
    valueType?: EditNode["valueType"],
    expert = false,
    presence: EditNode["presence"] = required ? "required" : "optional",
    externalRef?: ExternalRefHint
): EditNode {
    const validation = validationFromHint(inputHint);
    const missing = required && (value === undefined || value === null || value === "");
    const present = value !== undefined && value !== null && value !== "";
    const patternMismatch = !missing && present && validation?.pattern
        ? !(new RegExp(validation.pattern).test(String(value)))
        : false;
    const diagnostics: EditDiagnostic[] = missing
        ? [{severity: "required", message: `${key} is required.`, path}]
        : patternMismatch ? [{
            severity: "error",
            message: validation?.message ?? `${key} does not match the expected format.`,
            path,
        }] : [];
    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: `${key}: ${value === undefined || value === null || value === "" ? (required ? "<required>" : "<unset>") : String(value)}`,
        value,
        valueType: valueType ?? (typeof value === "number" ? "number" : "string"),
        valueKind: typeof value === "boolean" ? "boolean" : "scalar",
        presence,
        expert,
        description,
        required,
        inputHint,
        externalRef,
        validation,
        status: missing ? "required" : patternMismatch ? "error" : "ok",
        diagnostics,
    });
}

export function booleanNode(
    path: string[],
    key: string,
    value: unknown,
    description: string,
    expert = false,
    presence: EditNode["presence"] = "optional"
): EditNode {
    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: `${key}: ${value === true ? "true" : "false"}`,
        value: value === true,
        valueType: "boolean",
        valueKind: "boolean",
        presence,
        expert,
        description,
        status: "ok",
    });
}

export function objectRefNode(
    path: string[],
    key: string,
    value: unknown,
    description: string,
    required: boolean,
    externalRef?: ExternalRefHint,
): EditNode {
    const refValue = isPlainObject(value) ? value : {};
    const name = typeof refValue.name === "string" ? refValue.name : "";
    const kind = typeof refValue.kind === "string" ? refValue.kind : "";
    const group = typeof refValue.group === "string" ? refValue.group : "";
    const missing = required && !name;
    const suffix = name
        ? `${name}${kind ? ` (${kind}${group ? `, ${group}` : ""})` : ""}`
        : required ? "<required>" : "<unset>";
    const diagnostics: EditDiagnostic[] = missing
        ? [{severity: "required", message: `${key} is required.`, path}]
        : [];
    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: `${key}: ${suffix}`,
        value: refValue,
        valueKind: "object",
        presence: required ? "required" : "optional",
        description,
        required,
        externalRef,
        status: missing ? "required" : "ok",
        diagnostics,
        children: objectChildrenFromValue(path, refValue),
    });
}

export function objectChildrenFromValue(path: string[], value: unknown): EditNode[] {
    if (!isPlainObject(value)) {
        return [];
    }
    return Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, childValue]) => genericDisplayNode([...path, key], key, childValue, "optional", false, ""));
}

export function genericDisplayNode(
    path: string[],
    key: string,
    value: unknown,
    presence: EditNode["presence"],
    expert: boolean,
    description: string,
): EditNode {
    if (typeof value === "boolean") {
        return booleanNode(path, key, value, description, expert, presence);
    }
    if (typeof value === "number") {
        return scalarNode(path, key, value, description, false, undefined, "number", expert, presence);
    }
    if (typeof value === "string" || value === undefined || value === null) {
        return scalarNode(path, key, value ?? "", description, false, undefined, "string", expert, presence);
    }
    if (Array.isArray(value)) {
        return finalizeNode({
            id: `edit:${path.join(".")}`,
            path,
            label: `${key}: ${value.length ? `${value.length} item${value.length === 1 ? "" : "s"}` : "[]"}`,
            value,
            valueKind: "array",
            presence,
            expert,
            description,
            status: "ok",
        });
    }
    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: key,
        value,
        valueKind: "object",
        presence,
        expert,
        description,
        status: "ok",
        children: objectChildrenFromValue(path, value),
    });
}

export function schemaFieldNode(
    rootPath: string[],
    key: string,
    schema: any,
    config: Record<string, unknown>,
    authoredConfig: Record<string, unknown> = config,
    context?: SchemaEditContext,
    referenceOptions?: EditInputHint["options"],
    // Applies to this node only, never its descendants: bespoke builders that
    // already provide their own add/remove affordances opt out of the
    // automatic off/on control for optional objects.
    autoToggleOptionalObject = true,
): EditNode {
    const path = [...rootPath, key];
    const description = schemaDescription(schema);
    const required = isRequiredSchema(schema);
    const defaultValue = defaultValueForSchema(schema);
    const userRequired = zodSchemaRequiredForUser(schema, required, defaultValue);
    const presence: EditNode["presence"] = userRequired ? "required" : "optional";
    const expert = expertOf(schema) || isExpertDescription(description);
    const essential = essentialOf(schema);
    const {hasValue, value, valueDefaulted} = effectiveConfigValue(config, key, defaultValue, authoredConfig);
    const authoredValue = hasValue ? authoredConfig[key] : undefined;
    const inputHint = resolveInputHint(uiHintOf(schema), path, context, referenceOptions);
    const externalRef = externalRefOf(schema);
    const scalarType = schemaScalarType(schema);
    const mark = (node: EditNode) => markValueState(node, valueDefaulted, hasValue, essential);

    if (schemaConstructorName(schema) === "ZodArray") {
        const jsonSchema = jsonSchemaForConfigPath(path);
        if (jsonSchema && jsonSchemaType(jsonSchema) === "array") {
            return mark(jsonSchemaFieldNode(rootPath, key, jsonSchema, config, required, authoredConfig, context));
        }
        return mark(zodArrayNode(path, key, schema, value, userRequired, inputHint, description, expert, presence, context));
    }
    if (schemaConstructorName(schema) === "ZodRecord") {
        const jsonSchema = jsonSchemaForConfigPath(path);
        if (jsonSchema && (
            Object.keys(jsonSchemaProperties(jsonSchema)).length > 0
            || jsonSchemaBranches(jsonSchema).length > 0
            || jsonSchemaEnumValues(jsonSchema).length > 0
        )) {
            return mark(jsonSchemaFieldNode(rootPath, key, jsonSchema, config, required, authoredConfig, context));
        }
        return mark(zodRecordNode(
            path,
            key,
            schema,
            value,
            userRequired,
            inputHint,
            description,
            expert,
            presence,
            context,
        ));
    }
    const unionNode = discriminatedUnionNode(path, key, schema, value, hasValue, description, userRequired, expert, presence, context);
    if (unionNode) {
        return mark(unionNode);
    }
    const objectVariantNode = objectUnionNode(path, key, schema, value, hasValue, description, userRequired, expert, presence, context);
    if (objectVariantNode) {
        return mark(objectVariantNode);
    }
    if (zodEnumValues(schema).length > 0) {
        return mark(zodEnumNode(path, key, schema, value, userRequired, expert, presence, defaultValue));
    }
    if (scalarType === "boolean") {
        return mark(booleanNode(path, key, value === true, description, expert, presence));
    }
    if (scalarType === "number") {
        return mark(scalarNode(path, key, value, description, userRequired, inputHint, "number", expert, presence, externalRef));
    }
    if (scalarType === "string") {
        return mark(scalarNode(path, key, value ?? "", description, userRequired, inputHint, "string", expert, presence, externalRef));
    }
    if (externalRef?.selection?.target === "objectRef") {
        return mark(objectRefNode(path, key, value, description, userRequired, externalRef));
    }
    if (schemaShape(schema)) {
        if (
            autoToggleOptionalObject
            && !userRequired
            && !valueDefaulted
            && (value === undefined || value === null || isPlainObject(value))
            && zodOptionalObjectNeedsToggle(schema)
        ) {
            const enabled = isPlainObject(value);
            const children = enabled
                ? zodObjectNode(path, key, schema, value as Record<string, unknown>, authoredValue, userRequired, description, expert, presence, context).children ?? []
                : [];
            return mark(finalizeNode({
                id: `edit:${path.join(".")}`,
                path,
                label: `${key}: < ${enabled ? OPTIONAL_OBJECT_ENABLED : OPTIONAL_OBJECT_DISABLED} >`,
                value: enabled ? OPTIONAL_OBJECT_ENABLED : OPTIONAL_OBJECT_DISABLED,
                valueKind: "union",
                presence,
                expert,
                description,
                status: "ok",
                diagnostics: [],
                variants: [
                    {
                        label: OPTIONAL_OBJECT_DISABLED,
                        value: OPTIONAL_OBJECT_DISABLED,
                        description: "Omit this optional configuration block.",
                    },
                    {
                        label: OPTIONAL_OBJECT_ENABLED,
                        value: OPTIONAL_OBJECT_ENABLED,
                        description: "Provide values for this configuration block.",
                    },
                ],
                children,
            }));
        }
        if (isPlainObject(value)) {
            return mark(zodObjectNode(path, key, schema, value, authoredValue, userRequired, description, expert, presence, context));
        }
        const jsonSchema = jsonSchemaForConfigPath(path);
        if (jsonSchema && (
            Object.keys(jsonSchemaProperties(jsonSchema)).length > 0
            || jsonSchemaBranches(jsonSchema).length > 0
            || jsonSchemaEnumValues(jsonSchema).length > 0
            || jsonSchemaType(jsonSchema) === "object"
        )) {
            return mark(jsonSchemaFieldNode(rootPath, key, jsonSchema, config, required));
        }
    }
    if (value === undefined || value === null) {
        const containerKind = schemaContainerKind(schema);
        if (containerKind) {
            return mark(finalizeNode({
                id: `edit:${path.join(".")}`,
                path,
                label: `${key}: <unset>`,
                value,
                valueKind: containerKind,
                presence,
                expert,
                description,
                status: "ok",
            }));
        }
        return mark(scalarNode(path, key, "", description, userRequired, inputHint, "string", expert, presence, externalRef));
    }
    return mark(genericDisplayNode(path, key, value, presence, expert, description));
}

function zodRecordNode(
    path: string[],
    key: string,
    schema: any,
    value: unknown,
    required: boolean,
    inputHint: EditInputHint | undefined,
    description: string,
    expert: boolean,
    presence: EditNode["presence"],
    context?: SchemaEditContext,
): EditNode {
    const recordValue = isPlainObject(value) ? value : {};
    const valueSchema = zodRecordValueSchema(schema);
    const addLabel = recordAddLabel(inputHint);
    const displayKey = fieldDisplayLabel(key, inputHint);
    const children = [
        ...Object.entries(recordValue)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([recordKey, recordItemValue]) => {
                const node = valueSchema
                    ? schemaFieldNode(path, recordKey, valueSchema, {[recordKey]: recordItemValue}, {[recordKey]: recordItemValue}, context)
                    : genericDisplayNode([...path, recordKey], recordKey, recordItemValue, "required", false, "");
                node.removable = true;
                return node;
            }),
        addRow(
            path,
            addLabel,
            arrayDescriptionForAdd(addLabel),
            true,
            recordKeyHint(inputHint),
            expert,
            true,
        ),
    ];
    const missing = required && (value === undefined || value === null);
    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: `${displayKey}: ${Object.keys(recordValue).length} item${Object.keys(recordValue).length === 1 ? "" : "s"}`,
        value,
        valueKind: "record",
        presence,
        expert,
        description,
        required,
        inputHint,
        status: missing ? "required" : "ok",
        diagnostics: missing ? [{severity: "required", message: `${key} is required.`, path}] : [],
        children,
    });
}

function zodObjectNode(
    path: string[],
    key: string,
    schema: any,
    value: Record<string, unknown>,
    authoredValue: unknown,
    required: boolean,
    description: string,
    expert: boolean,
    presence: EditNode["presence"],
    context?: SchemaEditContext,
): EditNode {
    const shape = schemaShape(schema) ?? {};
    const authoredObject = isPlainObject(authoredValue) ? authoredValue : {};
    const knownKeys = new Set(Object.keys(shape));
    const children = [
        ...Object.entries(shape).map(([childKey, childSchema]) =>
            schemaFieldNode(path, childKey, childSchema, value, authoredObject, context)
        ),
        ...Object.keys(value)
            .filter(childKey => !knownKeys.has(childKey))
            .sort((a, b) => a.localeCompare(b))
            .map(childKey => genericDisplayNode(
                [...path, childKey],
                childKey,
                value[childKey],
                "optional",
                false,
                "",
            )),
    ];
    const missing = required && (value === undefined || value === null);
    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: `${key}: ${Object.keys(value).length ? "configured" : "{}"}`,
        value,
        valueKind: "object",
        presence,
        expert,
        description,
        required,
        status: missing ? "required" : "ok",
        diagnostics: missing ? [{severity: "required", message: `${key} is required.`, path}] : [],
        children,
    });
}

function zodArrayNode(
    path: string[],
    key: string,
    schema: any,
    value: unknown,
    required: boolean,
    inputHint: EditInputHint | undefined,
    description: string,
    expert: boolean,
    presence: EditNode["presence"],
    context?: SchemaEditContext,
): EditNode {
    const arrayValue = Array.isArray(value) ? value : [];
    const itemSchema = schemaArrayElement(schema);
    const addLabel = arrayAddLabel(inputHint);
    const displayKey = fieldDisplayLabel(key, inputHint);
    const children = [
        ...arrayValue.map((itemValue, index) => zodArrayItemNode(path, itemSchema, itemValue, index, addLabel, context)),
        addRow(path, addLabel, arrayDescriptionForAdd(addLabel), false),
    ];
    const missing = required && (value === undefined || value === null);
    return finalizeNode({
        id: `edit:${path.join(".")}`,
        path,
        label: `${displayKey}: ${value === undefined || value === null ? (required ? "<required>" : "<unset>") : `${arrayValue.length} item${arrayValue.length === 1 ? "" : "s"}`}`,
        value,
        valueKind: "array",
        presence,
        expert,
        description,
        required,
        inputHint,
        status: missing ? "required" : "ok",
        diagnostics: missing ? [{severity: "required", message: `${key} is required.`, path}] : [],
        children,
    });
}

function zodArrayItemNode(
    rootPath: string[],
    schema: any,
    value: unknown,
    index: number,
    itemLabel: string,
    context?: SchemaEditContext,
): EditNode {
    const key = String(index);
    const node = schema
        ? schemaFieldNode(rootPath, key, schema, {[key]: value}, {[key]: value}, context)
        : genericDisplayNode([...rootPath, key], key, value, "required", false, "");
    const label = node.label;
    const valueSuffix = label.includes(":") ? label.slice(label.indexOf(":")) : "";
    node.label = `${itemLabel} ${index + 1}${valueSuffix}`;
    node.collapsed = true;
    node.removable = true;
    return node;
}

export function addRow(
    path: string[],
    label: string,
    description: string,
    requiresName = true,
    inputHint?: EditInputHint,
    expert = false,
    editAdded = false,
    autoEditAdded = true,
): EditNode {
    return finalizeNode({
        id: `edit:${path.join(".")}:add`,
        path,
        label: `+ Add ${label}`,
        valueKind: "command",
        description,
        expert,
        inputHint,
        validation: validationFromHint(inputHint),
        command: {requiresName, editAdded, autoEditAdded},
        status: "ok",
    });
}

export function isArrayIndex(part: string): boolean {
    const index = Number(part);
    return Number.isInteger(index) && index >= 0;
}

export function childSchemaAtPath(schema: any, path: string[]): any | undefined {
    if (!path.length) {
        return schema;
    }

    const [part, ...rest] = path;
    const shape = schemaShape(schema);
    if (shape?.[part]) {
        return childSchemaAtPath(shape[part], rest);
    }

    const optionFields = schemaOptions(schema)
        .map(optionSchema => schemaShape(optionSchema)?.[part]);
    if (optionFields.length > 0 && optionFields.every(Boolean)) {
        return childSchemaAtPath(optionFields[0], rest);
    }

    const keyedBranch = singleKeyUnionBranches(schema).find(branch => branch.value === part);
    if (keyedBranch) {
        return childSchemaAtPath(keyedBranch.fieldSchema, rest);
    }

    const objectBranch = objectUnionBranches(schema).find(branch => Boolean(schemaShape(branch.optionSchema)?.[part]));
    if (objectBranch) {
        const branchShape = schemaShape(objectBranch.optionSchema);
        return childSchemaAtPath(branchShape?.[part], rest);
    }

    const discriminator = discriminatorForSchema(schema);
    if (discriminator) {
        const branch = schemaOptions(schema).find(optionSchema => Boolean(schemaShape(optionSchema)?.[part]));
        const branchShape = branch ? schemaShape(branch) : undefined;
        if (branchShape?.[part]) {
            return childSchemaAtPath(branchShape[part], rest);
        }
    }

    const unwrapped = unwrapSchema(schema);
    const elementSchema = unwrapped?.element ?? unwrapped?._def?.element;
    if (elementSchema && isArrayIndex(part)) {
        return childSchemaAtPath(elementSchema, rest);
    }

    if (schemaConstructorName(unwrapped) === "ZodRecord") {
        const valueSchema = unwrapped?.valueType ?? unwrapped?._def?.valueType;
        if (valueSchema) {
            return childSchemaAtPath(valueSchema, rest);
        }
    }

    return undefined;
}

export function singleKeyUnionValueForVariant(schema: any, existing: any, variant: unknown): unknown {
    const branch = singleKeyUnionBranches(schema).find(item => item.value === variant);
    if (!branch) {
        throw new Error(`Unknown variant: ${String(variant)}`);
    }
    const branchValues = new Set(singleKeyUnionBranches(schema).map(item => item.value));
    const sharedValues = Object.fromEntries(
        Object.keys(schemaShape(branch.optionSchema) ?? {}).flatMap(key => (
            !branchValues.has(key)
            && isPlainObject(existing)
            && Object.hasOwn(existing, key)
                ? [[key, existing[key]]]
                : []
        )),
    );
    return {
        ...sharedValues,
        [branch.value]: isPlainObject(existing?.[branch.value]) ? existing[branch.value] : {},
    };
}

export function objectUnionValueForVariant(schema: any, existing: any, variant: unknown): unknown {
    if (isUnsetVariant(variant)) {
        return undefined;
    }
    const branch = objectUnionBranches(schema).find(item => item.value === variant);
    if (!branch) {
        throw new Error(`Unknown variant: ${String(variant)}`);
    }
    const shape = schemaShape(branch.optionSchema) ?? {};
    const next: Record<string, unknown> = {};
    for (const [key, fieldSchema] of Object.entries(shape)) {
        if (isPlainObject(existing) && Object.hasOwn(existing, key)) {
            next[key] = existing[key];
            continue;
        }
        const defaultValue = defaultValueForSchema(fieldSchema);
        if (defaultValue !== undefined) {
            next[key] = defaultValue;
        } else if (isRequiredSchema(fieldSchema)) {
            next[key] = emptyRequiredValueForSchema(fieldSchema);
        }
    }
    return next;
}

function emptyRequiredValueForSchema(schema: any): unknown {
    const scalarType = schemaScalarType(schema);
    if (scalarType === "number") {
        return 0;
    }
    if (scalarType === "boolean") {
        return false;
    }
    if (schemaConstructorName(schema) === "ZodArray") {
        return [];
    }
    if (
        schemaShape(schema)
        || schemaConstructorName(schema) === "ZodRecord"
        || objectUnionBranches(schema).length > 0
        || discriminatorForSchema(schema)
    ) {
        return {};
    }
    return "";
}

function isUnsetVariant(variant: unknown): boolean {
    return variant === "unset" || variant === null || variant === undefined || variant === "";
}

function valueForDiscriminatedUnionBranch(
    discriminator: string,
    existing: any,
    variant: unknown,
    fields: Array<[string, any]>,
    defaultForField: (schema: any) => unknown,
): Record<string, unknown> {
    const next: Record<string, unknown> = {[discriminator]: variant};
    for (const [key, fieldSchema] of fields) {
        if (key === discriminator) {
            continue;
        }
        if (isPlainObject(existing) && Object.hasOwn(existing, key)) {
            next[key] = existing[key];
            continue;
        }
        const defaultValue = defaultForField(fieldSchema);
        if (defaultValue !== undefined) {
            next[key] = defaultValue;
        }
    }
    return next;
}

export function discriminatedUnionValueForVariant(schema: any, existing: any, variant: unknown): unknown {
    if (isUnsetVariant(variant)) {
        return undefined;
    }

    const discriminator = discriminatorForSchema(schema);
    if (!discriminator) {
        throw new Error("Schema is not a discriminated union");
    }
    const branch = discriminatedUnionBranches(schema, discriminator).find(item => item.value === variant);
    if (!branch) {
        throw new Error(`Unknown ${discriminator} variant: ${String(variant)}`);
    }

    return valueForDiscriminatedUnionBranch(
        discriminator,
        existing,
        variant,
        Object.entries(schemaShape(branch.optionSchema) ?? {}),
        defaultValueForSchema,
    );
}

export function jsonDiscriminatedUnionValueForVariant(schema: JsonSchema, existing: any, variant: unknown): unknown {
    if (isUnsetVariant(variant)) {
        return undefined;
    }

    const discriminator = jsonSchemaDiscriminator(schema);
    if (!discriminator) {
        throw new Error("JSON schema is not a discriminated union");
    }
    const branch = jsonSchemaBranches(schema).find(item =>
        jsonSchemaEnumValues(jsonSchemaProperty(item, discriminator))[0] === variant
    );
    if (!branch) {
        throw new Error(`Unknown ${discriminator} variant: ${String(variant)}`);
    }

    return valueForDiscriminatedUnionBranch(
        discriminator,
        existing,
        variant,
        Object.entries(jsonSchemaProperties(branch)),
        fieldSchema => resolveJsonSchemaRef(fieldSchema)?.default,
    );
}

export function jsonObjectUnionValueForVariant(schema: JsonSchema, existing: any, variant: unknown): unknown {
    if (isUnsetVariant(variant)) {
        return undefined;
    }
    const branch = jsonSchemaObjectUnionBranches(schema).find(item => item.value === variant);
    if (!branch) {
        throw new Error(`Unknown variant: ${String(variant)}`);
    }
    const next: Record<string, unknown> = {};
    const requiredKeys = jsonSchemaRequired(branch.optionSchema);
    for (const [key, fieldSchema] of Object.entries(jsonSchemaProperties(branch.optionSchema))) {
        if (isPlainObject(existing) && Object.hasOwn(existing, key)) {
            next[key] = existing[key];
            continue;
        }
        const resolvedField = resolveJsonSchemaRef(fieldSchema);
        if (resolvedField?.default !== undefined) {
            next[key] = structuredClone(resolvedField.default);
        } else if (requiredKeys.has(key)) {
            next[key] = defaultJsonValueForSchema(resolvedField);
        }
    }
    return next;
}
