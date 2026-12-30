import {z} from "zod";
import { DEFAULT_RESOURCES, parseK8sQuantity } from "./schemaUtilities";

// ── Schema field metadata ────────────────────────────────────────────
// Downstream dependency names used in checksumFor annotations.
export type ChecksumDependency = 'snapshot' | 'snapshotMigration' | 'replayer';
export type UiTextFormat = 'text' | 'http-endpoint' | 'optional-http-endpoint' | 'cluster-version' | 'k8s-name' | 'oci-image-reference';
export type UiReferencePathTemplateSegment =
    | string
    | { valueFrom: string[] }
    | { pathSegmentFromEnd: number };
export interface ResourceNavigationHint {
    sectionId: string;
    sectionLabel: string;
    sectionOrder: number;
    groupId: string;
    groupLabel: string;
    groupOrder: number;
    parentGroupId?: string;
    parentGroupLabel?: string;
    parentGroupOrder?: number;
    addControlId?: string;
    // Entries are listed directly under the section instead of under the group.
    entriesInSection?: boolean;
}

// Carried in a custom Zod issue's params so editors can recognize the issue
// without matching its message text.
export const DUPLICATE_RESOURCE_IDENTITY_ISSUE = "duplicate-resource-identity";
export type ResourceIdentityHint =
    | {
        kind: 'named';
        prefix?: string;
        suffix?: string;
    }
    | {
        kind: 'indexed-config';
        prefix: string;
        firstIndex: number;
    };
export interface ResourceCollectionHint {
    navigation: ResourceNavigationHint;
    resource: {
        kind: string;
        plural: string;
        typeLabel: string;
        identity: ResourceIdentityHint;
    };
}
export interface DefinitionCollectionHint {
    // Climb from the collection node to the configuration resource that owns it.
    ownerAncestorLevels: number;
    navigation: {
        groupLabel: string;
        groupOrder: number;
        // Filled by the edit-model resolver because the collection path is dynamic.
        groupId?: string;
    };
    definition: {
        typeLabel: string;
    };
}
export type UiHint = {
    label?: string;
    resourceCollection?: ResourceCollectionHint;
    definitionCollection?: DefinitionCollectionHint;
    readOnly?: boolean;
} & (
    | {
        kind: 'text';
        format?: UiTextFormat;
        pattern?: string;
        message?: string;
        examples?: string[];
    }
    | {
        kind: 'javaRegex';
        message?: string;
        examples?: string[];
        testStrings?: string[];
    }
    | {
        kind: 'reference';
        sourcePath?: string[];
        sourcePaths?: string[][];
        sourcePathTemplate?: UiReferencePathTemplateSegment[];
        allowCustom?: boolean;
        emptyMeansDefault?: string;
        createReference?: {
            label: string;
            value?: string;
            valueFromPathSegmentFromEnd?: number;
            description?: string;
            // Defaults to true. Set false only for create-and-stay workflows.
            navigateToCreated?: boolean;
            // Defaults to true for derived names and false for fixed names.
            focusName?: boolean;
        };
        message?: string;
    }
    | {
        kind: 'record';
        addLabel: string;
        keyFormat?: UiTextFormat;
        keyPattern?: string;
        message?: string;
    }
    | {
        kind: 'array';
        addLabel: string;
    }
    );

function resourceNavigation(
    sectionLabel: string,
    sectionOrder: number,
    groupLabel: string,
    groupOrder: number,
    addAtSection = false,
    parentGroup?: {label: string; order: number},
): ResourceNavigationHint {
    const sectionId = `section:${sectionLabel}`;
    const parentGroupId = parentGroup
        ? `group:${sectionLabel}:${parentGroup.label}`
        : undefined;
    return {
        sectionId,
        sectionLabel,
        sectionOrder,
        groupId: parentGroupId
            ? `${parentGroupId}:${groupLabel}`
            : `group:${sectionLabel}:${groupLabel}`,
        groupLabel,
        groupOrder,
        ...(parentGroupId && parentGroup ? {
            parentGroupId,
            parentGroupLabel: parentGroup.label,
            parentGroupOrder: parentGroup.order,
        } : {}),
        ...(addAtSection ? {addControlId: sectionId} : {}),
    };
}

function resourceCollection(
    navigation: ResourceNavigationHint,
    kind: string,
    plural: string,
    typeLabel: string,
    identity: ResourceIdentityHint = {kind: 'named'},
): ResourceCollectionHint {
    return {
        navigation,
        resource: {kind, plural, typeLabel, identity},
    };
}

const SOURCE_RESOURCE_COLLECTION = resourceCollection(
    resourceNavigation('Sources', 0, 'Sources', 0),
    'SourceConfig',
    'sourceconfigs',
    'Source cluster',
);
const TARGET_RESOURCE_COLLECTION = resourceCollection(
    resourceNavigation('Targets', 1, 'Targets', 0),
    'TargetConfig',
    'targetconfigs',
    'Target cluster',
);
const SNAPSHOT_MIGRATION_RESOURCE_COLLECTION = resourceCollection(
    {
        ...resourceNavigation('Snapshot Migration', 2, 'Backfill', 1, true),
        entriesInSection: true,
    },
    'SnapshotMigration',
    'snapshotmigrations',
    'Snapshot migration',
    {kind: 'indexed-config', prefix: 'slice-', firstIndex: 0},
);
const KAFKA_RESOURCE_COLLECTION = resourceCollection(
    resourceNavigation(
        'Live Traffic Migration',
        3,
        'Kafka Clusters',
        0,
        false,
        {label: 'Buffer', order: 0},
    ),
    'Kafka',
    'kafkaclusters',
    'Kafka cluster',
);
const KAFKA_TOPIC_DEFINITION_COLLECTION: DefinitionCollectionHint = {
    ownerAncestorLevels: 1,
    navigation: {
        groupLabel: 'Topics',
        groupOrder: 0,
    },
    definition: {
        typeLabel: 'Kafka topic',
    },
};
const S3_SOURCE_RESOURCE_COLLECTION = resourceCollection(
    resourceNavigation(
        'Live Traffic Migration',
        3,
        'Previously Captured Traffic',
        1,
        false,
        {label: 'Buffer', order: 0},
    ),
    'CapturedTraffic',
    'capturedtraffics',
    'Previously captured traffic',
    {kind: 'named', suffix: '-topic'},
);
const CAPTURE_PROXY_RESOURCE_COLLECTION = resourceCollection(
    resourceNavigation('Live Traffic Migration', 3, 'Capture', 1),
    'CaptureProxy',
    'captureproxies',
    'Capture proxy',
);
const TRAFFIC_REPLAY_RESOURCE_COLLECTION = resourceCollection(
    resourceNavigation('Live Traffic Migration', 3, 'Replay', 2),
    'TrafficReplay',
    'trafficreplays',
    'Traffic replay',
);
const SNAPSHOT_REPOSITORY_DEFINITION_COLLECTION: DefinitionCollectionHint = {
    ownerAncestorLevels: 2,
    navigation: {
        groupLabel: 'Repositories',
        groupOrder: 0,
    },
    definition: {
        typeLabel: 'Snapshot repository',
    },
};
const SOURCE_SNAPSHOT_DEFINITION_COLLECTION: DefinitionCollectionHint = {
    ownerAncestorLevels: 2,
    navigation: {
        groupLabel: 'Snapshots',
        groupOrder: 1,
    },
    definition: {
        typeLabel: 'Source snapshot',
    },
};
const SOURCE_BACKUP_DEFINITION_COLLECTION: DefinitionCollectionHint = {
    ownerAncestorLevels: 2,
    navigation: {
        groupLabel: 'Backups',
        groupOrder: 1,
    },
    definition: {
        typeLabel: 'Source backup',
    },
};

export interface EffectiveDefaultHint {
    label: string;
    value?: unknown;
    description?: string;
}

export type ExternalRefKind = 'kubernetesResource' | 'image' | 'secret' | 'configMap' | 'certManagerIssuer';
export type ExternalRefPurpose =
    | 'http-basic-auth'
    | 'proxy-server-tls'
    | 'proxy-console-client-tls'
    | 'proxy-client-ca'
    | 'file-ref-config-map'
    | 'kafka-scram-password'
    | 'kafka-ca'
    | 'log4j-config'
    | 'transform-entrypoint'
    | 'transform-context-file'
    | 'transform-context-directory'
    | 'cert-manager-issuer';
export type KubernetesExternalRefMatchProfile =
    | 'http-basic-auth-secret'
    | 'tls-secret'
    | 'kafka-scram-password-secret'
    | 'kafka-ca-secret'
    | 'log4j-configmap';
export interface KubernetesResourceType {
    group: string;
    version: string;
    kind: string;
    namespaced: boolean;
    plural?: string;
}
export interface KubernetesExternalRefMatch {
    acceptedSecretTypes?: string[];
    requiredKeys?: string[];
    recommendedKeys?: string[];
    keyPatterns?: string[];
    contentValidationIds?: ExternalContentValidationId[];
}

export type ExternalContentValidationId =
    | 'non-empty-keys'
    | 'pem-certificate-chain'
    | 'pem-private-key'
    | 'tls-certificate-key-pair'
    | 'log4j-properties'
    | 'javascript-syntax'
    | 'python-syntax'
    | 'json';

export type ExternalFormValidationId =
    | 'k8s-name'
    | 'configmap-key'
    | 'non-empty'
    | ExternalContentValidationId;

export interface ExternalResourceFormField {
    name: string;
    label: string;
    input: 'name' | 'text' | 'password' | 'multilineText' | 'secretMultilineText' | 'select';
    required?: boolean;
    default?: string;
    options?: string[];
    validationIds?: ExternalFormValidationId[];
    confirm?: boolean;
}

export interface ExternalResourceCreateDescriptor {
    label: string;
    fields: ExternalResourceFormField[];
    output:
        | {
            kind: 'Secret';
            type: string;
            stringData: Record<string, { fromField: string }>;
        }
        | {
            kind: 'ConfigMap';
            data: Record<string, { fromField: string }>;
        };
    apply:
        | { target: 'scalarName'; nameField: string }
        | { target: 'fileRefConfigMap'; nameField: string; pathField: string };
}

export type ExternalRefSelectionDescriptor =
    | { target: 'scalarName' }
    | {
        target: 'fileRefConfigMap';
        nameField: string;
        pathField: string;
    }
    | {
        target: 'objectRef';
        nameField?: string;
        kindField?: string;
        groupField?: string;
    };

export interface ExternalRefHint {
    kind: ExternalRefKind;
    purpose: ExternalRefPurpose;
    displayName: string;
    description?: string;
    matchProfiles?: KubernetesExternalRefMatchProfile[];
    selection?: ExternalRefSelectionDescriptor;
    k8s?: {
        resourceTypes?: KubernetesResourceType[];
        match?: KubernetesExternalRefMatch;
        /** @deprecated use resourceTypes */
        resource?: 'Secret' | 'ConfigMap' | 'Issuer' | 'ClusterIssuer';
        /** @deprecated use match */
        acceptedSecretTypes?: string[];
        /** @deprecated use matchProfiles or match */
        requiredKeys?: string[];
        /** @deprecated use match */
        recommendedKeys?: string[];
        /** @deprecated use match */
        keyPatterns?: string[];
        /** @deprecated use match */
        contentValidationIds?: ExternalContentValidationId[];
    };
    image?: {
        expects: 'file' | 'directory';
        recommendedPathPatterns?: string[];
        contentValidationIds?: ExternalContentValidationId[];
    };
    create?: ExternalResourceCreateDescriptor;
}

export interface FieldMeta {
    /** Which downstream dependencies include this field in their checksum. */
    checksumFor?: ChecksumDependency[];
    /** Change restriction category for VAP generation. Omit for 'safe'. */
    changeRestriction?: 'impossible' | 'gated';
    invariant?: "nonDecreasingMemoryCeiling";
    /** With changeRestriction 'gated': only an increase needs approval; a decrease applies immediately. */
    gatedOnIncreaseOnly?: boolean;
    /** Optional field that should still appear in the first-pass guided editor. */
    essential?: boolean;
    /** UI editing hint exported into JSON schema and edit-state DTOs. */
    uiHint?: UiHint;
    /** External resource reference hint exported into JSON schema and edit-state DTOs. */
    externalRef?: ExternalRefHint;
    /** Effective runtime default when omission is meaningful and the Zod schema cannot express the resolved value directly. */
    effectiveDefault?: EffectiveDefaultHint;
    /** Advanced field hint exported into JSON schema. */
    expert?: boolean;
}

declare module "zod" {
    interface ZodType {
        checksumFor(...deps: ChecksumDependency[]): this;
        changeRestriction(restriction: 'impossible' | 'gated'): this;
        /** Gated, but only for an increase; decreasing the (numeric) value is safe. */
        gatedOnIncrease(): this;
        essential(): this;
        uiHint(hint: UiHint): this;
        externalRef(hint: ExternalRefHint): this;
        effectiveDefault(hint: EffectiveDefaultHint): this;
        expert(): this;
    }
}

z.ZodType.prototype.checksumFor = function(...deps: ChecksumDependency[]) {
    const existing = (this.meta() ?? {}) as FieldMeta;
    return this.meta({ ...existing, checksumFor: deps });
};

z.ZodType.prototype.changeRestriction = function(restriction: 'impossible' | 'gated') {
    const existing = (this.meta() ?? {}) as FieldMeta;
    return this.meta({ ...existing, changeRestriction: restriction });
};

z.ZodType.prototype.gatedOnIncrease = function() {
    const existing = (this.meta() ?? {}) as FieldMeta;
    return this.meta({ ...existing, changeRestriction: 'gated', gatedOnIncreaseOnly: true });
};

z.ZodType.prototype.essential = function() {
    const existing = (this.meta() ?? {}) as FieldMeta;
    return this.meta({ ...existing, essential: true });
};

z.ZodType.prototype.uiHint = function(hint: UiHint) {
    const existing = (this.meta() ?? {}) as FieldMeta;
    return this.meta({ ...existing, uiHint: hint });
};

z.ZodType.prototype.externalRef = function(hint: ExternalRefHint) {
    const existing = (this.meta() ?? {}) as FieldMeta;
    return this.meta({ ...existing, externalRef: hint });
};

z.ZodType.prototype.effectiveDefault = function(hint: EffectiveDefaultHint) {
    const existing = (this.meta() ?? {}) as FieldMeta;
    return this.meta({ ...existing, effectiveDefault: hint });
};

z.ZodType.prototype.expert = function() {
    const existing = (this.meta() ?? {}) as FieldMeta;
    return this.meta({ ...existing, expert: true });
};

const REQUEST_TRANSFORMER_SUFFIX = " Request transformers modify each captured HTTP request before it is replayed to the target cluster.";
const TUPLE_TRANSFORMER_SUFFIX = " Tuple transformers operate on request-response pairs, enabling stateful transformations that depend on the source cluster's response.";
const METADATA_TRANSFORMER_SUFFIX = " Metadata transformers modify index mappings and settings during migration.";
const DOC_TRANSFORMER_SUFFIX = " Document transformers modify each document during the snapshot backfill (e.g. field renaming, type conversion).";
const EXPERT_FILE_SUFFIX = " [Expert] The file must be mounted into the container by the user (e.g. via Kyverno pod mutation or custom image). Not wired through the workflow by default.";
const JVM_ARGS_DESC = "Additional JVM arguments passed via JDK_JAVA_OPTIONS (e.g. '-Xmx4g -XX:+UseG1GC'). " +
    "If setting -Xmx, ensure the heap size is smaller than the container's memory limit in resources to account for off-heap memory usage.";
const LOGGING_CONFIG_OVERRIDE_DESC = "Name of a Kubernetes ConfigMap containing a custom Log4j2 properties configuration. " +
    "The ConfigMap should have a single key whose value is the Log4j2 properties file content. " +
    "When set, it is mounted into the container and passed via -Dlog4j2.configurationFile. " +
    "See https://logging.apache.org/log4j/2.x/manual/configuration.html#properties for format reference.";
const PROXY_METHOD_REGEX_HINT: UiHint = {
    kind: 'javaRegex',
    message: "Java regex matched against the full HTTP method string; use alternatives like GET|HEAD for multiple methods.",
    examples: ["GET", "GET|HEAD", "POST|PUT|PATCH"],
    testStrings: ["GET", "HEAD", "POST", "PUT", "DELETE"],
};
const PROXY_URI_PATH_REGEX_HINT: UiHint = {
    kind: 'javaRegex',
    message: "Java regex matched against the full request URI path; include .* when you want a contains-style match.",
    examples: ["/_cluster/health", "/_cat/.*", ".*/_search"],
    testStrings: ["/_cluster/health", "/_cat/indices?v", "/my-index/_search", "/_bulk", "/favicon.ico"],
};
const PROXY_METHOD_AND_PATH_REGEX_HINT: UiHint = {
    kind: 'javaRegex',
    message: "Java regex matched against '<METHOD> <URI path>'; include both method and path in the pattern.",
    examples: ["GET /_cluster/health", "(GET|HEAD) /.*", "POST .*/_search"],
    testStrings: ["GET /_cluster/health", "HEAD /", "POST /my-index/_search", "GET /_cat/indices?v", "POST /_bulk"],
};
const PROXY_HEADER_VALUE_REGEX_HINT: UiHint = {
    kind: 'javaRegex',
    message: "Java regex matched against the full value for the named header; header names are matched case-insensitively.",
    examples: ["healthcheck", "Bearer .*", ".*OpenSearch.*"],
    testStrings: ["healthcheck", "Mozilla/5.0 healthcheck", "curl/8.6.0", "Bearer eyJhbGciOi...", "application/json"],
};

const CORE_V1_SECRET: KubernetesResourceType = {group: "", version: "v1", kind: "Secret", namespaced: true};
const CORE_V1_CONFIG_MAP: KubernetesResourceType = {group: "", version: "v1", kind: "ConfigMap", namespaced: true};
const CERT_MANAGER_ISSUER_TYPES: KubernetesResourceType[] = [
    {group: "cert-manager.io", version: "v1", kind: "Issuer", namespaced: true},
    {group: "cert-manager.io", version: "v1", kind: "ClusterIssuer", namespaced: false},
    {group: "awspca.cert-manager.io", version: "v1beta1", kind: "AWSPCAClusterIssuer", namespaced: false},
];

const KUBERNETES_EXTERNAL_REF_MATCH_PROFILES: Record<KubernetesExternalRefMatchProfile, KubernetesExternalRefMatch> = {
    'http-basic-auth-secret': {
        acceptedSecretTypes: ['kubernetes.io/basic-auth', 'Opaque'],
        requiredKeys: ['username', 'password'],
        contentValidationIds: ['non-empty-keys'],
    },
    'tls-secret': {
        acceptedSecretTypes: ['kubernetes.io/tls', 'Opaque'],
        requiredKeys: ['tls.crt', 'tls.key'],
        contentValidationIds: ['tls-certificate-key-pair'],
    },
    'kafka-scram-password-secret': {
        requiredKeys: ['password'],
        contentValidationIds: ['non-empty-keys'],
    },
    'kafka-ca-secret': {
        requiredKeys: ['ca.crt'],
        contentValidationIds: ['pem-certificate-chain'],
    },
    'log4j-configmap': {
        requiredKeys: ['log4j2.properties'],
        contentValidationIds: ['log4j-properties'],
    },
};

function mergeKubernetesMatchProfiles(profiles: KubernetesExternalRefMatchProfile[]): KubernetesExternalRefMatch {
    const result: KubernetesExternalRefMatch = {};
    for (const profile of profiles) {
        const profileMatch = KUBERNETES_EXTERNAL_REF_MATCH_PROFILES[profile];
        for (const key of Object.keys(profileMatch) as (keyof KubernetesExternalRefMatch)[]) {
            const values = profileMatch[key];
            if (values) {
                (result as Record<string, string[]>)[key] = [...new Set([...(result[key] ?? []), ...values])];
            }
        }
    }
    return result;
}

function kubernetesResourceRef(args: {
    purpose: ExternalRefPurpose;
    displayName: string;
    description?: string;
    resourceTypes: KubernetesResourceType[];
    matchProfiles?: KubernetesExternalRefMatchProfile[];
    selection?: ExternalRefSelectionDescriptor;
    create?: ExternalResourceCreateDescriptor;
}): ExternalRefHint {
    const matchProfiles = args.matchProfiles ?? [];
    return {
        kind: 'kubernetesResource',
        purpose: args.purpose,
        displayName: args.displayName,
        ...(args.description ? {description: args.description} : {}),
        ...(matchProfiles.length ? {matchProfiles} : {}),
        selection: args.selection ?? {target: 'scalarName'},
        k8s: {
            resourceTypes: args.resourceTypes,
            ...(matchProfiles.length ? {match: mergeKubernetesMatchProfiles(matchProfiles)} : {}),
        },
        ...(args.create ? {create: args.create} : {}),
    };
}

const LOGGING_CONFIG_MAP_EXTERNAL_REF: ExternalRefHint = {
    ...kubernetesResourceRef({
        purpose: 'log4j-config',
        displayName: 'Log4j2 ConfigMap',
        description: 'Kubernetes ConfigMap containing a Log4j2 properties file.',
        resourceTypes: [CORE_V1_CONFIG_MAP],
        matchProfiles: ['log4j-configmap'],
    }),
    create: {
        label: 'Log4j2 ConfigMap',
        fields: [
            {
                name: 'configMapName',
                label: 'ConfigMap name',
                input: 'name',
                required: true,
                validationIds: ['k8s-name'],
            },
            {
                name: 'properties',
                label: 'log4j2.properties',
                input: 'multilineText',
                required: true,
                validationIds: ['non-empty', 'log4j-properties'],
            },
        ],
        output: {
            kind: 'ConfigMap',
            data: {
                'log4j2.properties': {fromField: 'properties'},
            },
        },
        apply: {
            target: 'scalarName',
            nameField: 'configMapName',
        },
    },
};

const FILE_REF_CONFIG_MAP_EXTERNAL_REF: ExternalRefHint = kubernetesResourceRef({
    purpose: 'file-ref-config-map',
    displayName: 'ConfigMap',
    description: 'Kubernetes ConfigMap containing the referenced file key.',
    resourceTypes: [CORE_V1_CONFIG_MAP],
    selection: {
        target: 'fileRefConfigMap',
        nameField: 'configMap',
        pathField: 'path',
    },
});

const TLS_SECRET_EXTERNAL_REF: ExternalRefHint = {
    ...kubernetesResourceRef({
        purpose: 'proxy-server-tls',
        displayName: 'TLS Certificate Secret',
        description: "Kubernetes TLS Secret containing 'tls.crt' and 'tls.key' entries.",
        resourceTypes: [CORE_V1_SECRET],
        matchProfiles: ['tls-secret'],
    }),
    create: {
        label: 'TLS Certificate Secret',
        fields: [
            {
                name: 'secretName',
                label: 'Secret name',
                input: 'name',
                required: true,
                validationIds: ['k8s-name'],
            },
            {
                name: 'certificate',
                label: 'Certificate PEM',
                input: 'multilineText',
                required: true,
                validationIds: ['non-empty', 'pem-certificate-chain'],
            },
            {
                name: 'privateKey',
                label: 'Private key PEM',
                input: 'secretMultilineText',
                required: true,
                validationIds: ['non-empty', 'pem-private-key'],
                confirm: true,
            },
        ],
        output: {
            kind: 'Secret',
            type: 'kubernetes.io/tls',
            stringData: {
                'tls.crt': {fromField: 'certificate'},
                'tls.key': {fromField: 'privateKey'},
            },
        },
        apply: {
            target: 'scalarName',
            nameField: 'secretName',
        },
    },
};
const CERT_MANAGER_ISSUER_EXTERNAL_REF: ExternalRefHint = kubernetesResourceRef({
    purpose: 'cert-manager-issuer',
    displayName: 'cert-manager Issuer',
    description: 'cert-manager Issuer, ClusterIssuer, or AWS PCA ClusterIssuer that signs proxy TLS certificates.',
    resourceTypes: CERT_MANAGER_ISSUER_TYPES,
    selection: {target: 'objectRef'},
});
const PROXY_CONSOLE_CLIENT_TLS_EXTERNAL_REF: ExternalRefHint = {
    ...TLS_SECRET_EXTERNAL_REF,
    purpose: 'proxy-console-client-tls',
    displayName: 'Proxy Client Certificate Secret',
    description: "Kubernetes TLS Secret containing the client certificate and private key used by console commands when connecting to the proxy.",
    create: {
        ...TLS_SECRET_EXTERNAL_REF.create!,
        label: 'Proxy Client Certificate Secret',
    },
};
const KAFKA_SCRAM_PASSWORD_EXTERNAL_REF: ExternalRefHint = {
    ...kubernetesResourceRef({
        purpose: 'kafka-scram-password',
        displayName: 'Kafka SCRAM Password Secret',
        description: "Kubernetes Secret containing the SCRAM password for an existing Kafka user. The workflow reads the 'password' key.",
        resourceTypes: [CORE_V1_SECRET],
        matchProfiles: ['kafka-scram-password-secret'],
    }),
    create: {
        label: 'Kafka SCRAM Password Secret',
        fields: [
            {
                name: 'secretName',
                label: 'Secret name',
                input: 'name',
                required: true,
                validationIds: ['k8s-name'],
            },
            {
                name: 'password',
                label: 'Password',
                input: 'password',
                required: true,
                validationIds: ['non-empty'],
                confirm: true,
            },
        ],
        output: {
            kind: 'Secret',
            type: 'Opaque',
            stringData: {
                password: {fromField: 'password'},
            },
        },
        apply: {
            target: 'scalarName',
            nameField: 'secretName',
        },
    },
};
const KAFKA_CA_EXTERNAL_REF: ExternalRefHint = {
    ...kubernetesResourceRef({
        purpose: 'kafka-ca',
        displayName: 'Kafka CA Secret',
        description: "Kubernetes Secret containing the Kafka cluster CA certificate. The workflow mounts the 'ca.crt' key.",
        resourceTypes: [CORE_V1_SECRET],
        matchProfiles: ['kafka-ca-secret'],
    }),
    create: {
        label: 'Kafka CA Secret',
        fields: [
            {
                name: 'secretName',
                label: 'Secret name',
                input: 'name',
                required: true,
                validationIds: ['k8s-name'],
            },
            {
                name: 'certificate',
                label: 'CA certificate PEM',
                input: 'multilineText',
                required: true,
                validationIds: ['non-empty', 'pem-certificate-chain'],
            },
        ],
        output: {
            kind: 'Secret',
            type: 'Opaque',
            stringData: {
                'ca.crt': {fromField: 'certificate'},
            },
        },
        apply: {
            target: 'scalarName',
            nameField: 'secretName',
        },
    },
};
const MIN_POD_REPLICAS_DESC = "Minimum number of pods that must remain available during voluntary Kubernetes disruptions. " +
    "This renders a PodDisruptionBudget minAvailable value for the service. " +
    "The default is 0 so single-replica and single-node dev deployments can still drain; set to 1 or higher for disruption protection, and never above podReplicas.";
import deepmerge from "deepmerge";

export function getZodKeys<T extends z.ZodRawShape>(schema: z.ZodObject<T>): readonly (keyof T)[] {
    return Object.keys(schema.shape) as (keyof T)[];
}

function validateMinPodReplicas(
    ctx: z.RefinementCtx,
    data: {podReplicas?: number, minPodReplicas?: number}
) {
    if (data.minPodReplicas !== undefined && data.podReplicas !== undefined
        && data.minPodReplicas > data.podReplicas) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `minPodReplicas (${data.minPodReplicas}) must be less than or equal to podReplicas (${data.podReplicas}).`,
            path: ["minPodReplicas"]
        });
    }
}

export const LOG_LEVEL = z.enum(["off", "fatal", "error", "warn", "info", "debug", "trace", "all"]);

const ROOT_LOG_LEVEL_DESC = "Level for the root logger (MIGRATIONS_ROOT_LOG_LEVEL), which covers everything without " +
    "its own setting below, including Netty and the AWS SDK. Defaults to 'info'.";

const LOG_LEVELS_DESC_SUFFIX = " Changing these rolls the pods. For per-logger control beyond these, use " +
    "loggingConfigurationOverrideConfigMap.";

function rootLogLevelOption(component: string) {
    return z.object({
        root: LOG_LEVEL.optional().describe(ROOT_LOG_LEVEL_DESC),
    }).optional()
        .describe(`Log levels for the ${component}.` + LOG_LEVELS_DESC_SUFFIX);
}

export const ISO_DURATION_PATTERN = /^[-+]?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;

/** Seconds in an ISO 8601 duration matching {@link ISO_DURATION_PATTERN}, or undefined if it doesn't match. */
export function isoDurationSeconds(duration: string): number | undefined {
    const match = ISO_DURATION_PATTERN.exec(duration);
    if (!match) return undefined;
    const [days, hours, minutes, seconds] = match.slice(1).map(part => part === undefined ? 0 : Number(part));
    const total = ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
    return duration.startsWith("-") ? -total : total;
}

function validateMaxLeaseDuration(
    ctx: z.RefinementCtx,
    data: {initialLeaseDuration?: string, maxLeaseDuration?: string}
) {
    if (data.initialLeaseDuration === undefined || data.maxLeaseDuration === undefined) return;
    const initial = isoDurationSeconds(data.initialLeaseDuration);
    const max = isoDurationSeconds(data.maxLeaseDuration);
    if (initial !== undefined && max !== undefined && max < initial) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `maxLeaseDuration (${data.maxLeaseDuration}) must be at least initialLeaseDuration (${data.initialLeaseDuration}).`,
            path: ["maxLeaseDuration"]
        });
    }
}

function scalableServiceWorkflowOptions(serviceName: string, podReplicasDescription: string) {
    return z.object({
        podReplicas: z.number().int().nonnegative().default(1).optional()
            .describe(podReplicasDescription),
        minPodReplicas: z.number().int().nonnegative().default(0).optional()
            .describe(MIN_POD_REPLICAS_DESC.replace("the service", `the ${serviceName} service`)),
    });
}

function withScalableServiceValidation<T extends z.ZodObject<any>>(schema: T): T {
    return schema.superRefine((data, ctx) => validateMinPodReplicas(ctx, data)) as T;
}

export const OPTIONAL_STORAGE_ENDPOINT_PATTERN = /^(?:(?:https?|localstacks?):\/\/[^/]+\/?)?$/;
export const SNAPSHOT_REPO_AWS_REGION_REQUIRED_MESSAGE =
    "AWS region is required for s3:// snapshot repositories.";

export function snapshotRepoRequiresAwsRegion(repo: {repoPathUri?: unknown}): boolean {
    return typeof repo.repoPathUri === "string"
        && repo.repoPathUri.toLowerCase().startsWith("s3://");
}

// An assumable IAM role ARN in any partition (aws, aws-cn, aws-us-gov, aws-iso-b, ...), with an optional
// IAM path (role/service-role/Name). Only roles can be assumed, so users, groups, and policies are rejected.
export const S3_ROLE_ARN_PATTERN = /^(arn:aws(-[a-z]+)*:iam::\d{12}:role(\/[\w+=,.@-]+)*\/[\w+=,.@-]+)?$/;

// Name lengths: S3 bucket 3-63, GCS bucket 3-222 (dotted names), Azure account 3-24, Azure container 3-63.
const S3_BUCKET_PATTERN = "[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]";
const GCS_BUCKET_PATTERN = "[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]";
const AZURE_ACCOUNT_PATTERN = "[a-z0-9]{3,24}";
// The lookahead bounds the container's length; the rest rules out leading, trailing and repeated hyphens.
const AZURE_CONTAINER_PATTERN = "(?=[a-z0-9-]{3,63}(?:\\/|$))[a-z0-9]+(?:-[a-z0-9]+)*";
const REPO_SUBPATH_PATTERN = "(\\/[a-zA-Z0-9!\\-_.*'()/]*)?";
const REPO_PATH_URI_PATTERN = new RegExp(
    `^(?:s3:\\/\\/${S3_BUCKET_PATTERN}|gs:\\/\\/${GCS_BUCKET_PATTERN}` +
    `|azure:\\/\\/${AZURE_ACCOUNT_PATTERN}\\/${AZURE_CONTAINER_PATTERN})${REPO_SUBPATH_PATTERN}$`);

export const REPO_CONFIG = z.object({
    repoPathUri: z.string().regex(REPO_PATH_URI_PATTERN)
        .uiHint({
            kind: 'text',
            pattern: REPO_PATH_URI_PATTERN.source,
            message: "Use s3://BUCKET/OPTIONAL_PATH, gs://BUCKET/OPTIONAL_PATH, or azure://ACCOUNT/CONTAINER/OPTIONAL_PATH.",
        })
        .describe("Repository URI in the format 's3://BUCKET_NAME/OPTIONAL_PATH', 'gs://BUCKET_NAME/OPTIONAL_PATH', " +
            "or 'azure://STORAGE_ACCOUNT/CONTAINER/OPTIONAL_PATH'. " +
            "The scheme determines the backend. The bucket or container must already exist and be accessible from the source cluster. " +
            "For GCS, the source cluster must have the `repository-gcs` plugin installed with a configured client. " +
            "For Azure Blob Storage, the source cluster must have the `repository-azure` plugin installed with a configured client."),
    awsRegion: z.string().default("").optional()
        .describe("AWS region where the S3 bucket resides (e.g. 'us-east-2'). Required for s3:// URIs; ignored otherwise."),
    endpoint: z.string().regex(OPTIONAL_STORAGE_ENDPOINT_PATTERN).default("").optional()
        .describe("Override the storage endpoint URL. Supports http://, https://, localstack://, and localstacks:// schemes. " +
            "LocalStack endpoints are automatically resolved to IP addresses during config transformation. " +
            "Used for S3 (LocalStack), GCS (fake-gcs-server), or Azure (Azurite) testing. " +
            "Honored by the tools that read a snapshot repository directly, for every scheme. " +
            "Snapshot creation registers the repository on the cluster instead, and only repository-s3 " +
            "has a repository-level endpoint setting, so creation ignores this for gs:// and azure://.")
        .expert(),
    s3RoleArn: z.string().regex(S3_ROLE_ARN_PATTERN).default("").optional()
        .describe("IAM role ARN that the source cluster will assume to read/write snapshots to S3 " +
            "(e.g. 'arn:aws:iam::123456789012:role/service-role/SnapshotRole'). " +
            "Used for s3:// URIs only; ignored for gs:// and azure://. " +
            "Leave empty if the cluster's own IAM role already has S3 access."),
    azureCredentialsSecretName: z.string().regex(/^(?:[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*)?$/).default("").optional()
        .describe("Name of a Kubernetes Secret holding either an 'accountKey' or a 'sasToken' key, used by the " +
            "migration tools to read an azure:// repository. Used for azure:// URIs only; ignored otherwise. " +
            "Leave empty to use the ambient Azure identity.")
}).describe("Configuration for a snapshot repository used by the source cluster. " +
    "The URI scheme in repoPathUri determines whether the backend is S3, GCS, or Azure Blob Storage. " +
    "For GCS, authentication is expected to be provided to the source cluster out-of-band " +
    "(e.g. via a service-account key loaded into the cluster keystore, or via Workload Identity). " +
    "For Azure Blob Storage, the source cluster likewise expects an account key or SAS token in its " +
    "keystore, while the migration tools' own Azure reader authenticates separately, from " +
    "azureCredentialsSecretName when set and otherwise from the ambient Azure identity.")
    .superRefine((repo, ctx) => {
        if (snapshotRepoRequiresAwsRegion(repo) && !repo.awsRegion?.trim()) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: SNAPSHOT_REPO_AWS_REGION_REQUIRED_MESSAGE,
                path: ["awsRegion"],
            });
        }
    });

// OpenSearch and Elasticsearch both reject empty repository names, '#', and their
// shared invalid-filename set: \ / * ? " < > | space and comma.
// https://docs.opensearch.org/latest/api-reference/snapshots/create-repository/
// https://www.elastic.co/docs/api/doc/elasticsearch/operation/operation-snapshot-create-repository
export const SNAPSHOT_REPOSITORY_NAME_PATTERN = /^[^\\/*?"<>| ,#]+$/;
export const SNAPSHOT_REPOSITORY_NAME_MESSAGE =
    "Use a non-empty repository name without spaces or any of these characters: \\, /, *, ?, \", <, >, |, comma, #.";
export const SNAPSHOT_REPOSITORY_NAME = z.string()
    .regex(SNAPSHOT_REPOSITORY_NAME_PATTERN, SNAPSHOT_REPOSITORY_NAME_MESSAGE)
    .describe("Elasticsearch/OpenSearch snapshot repository name.")
    .uiHint({
        kind: 'text',
        pattern: SNAPSHOT_REPOSITORY_NAME_PATTERN.source,
        message: SNAPSHOT_REPOSITORY_NAME_MESSAGE,
        examples: ['migration-repository', 'snapshots_prod'],
    });

export const PORT_NUMBER_PATTERN = "(?:[1-9]\\d{0,3}|[1-5]\\d{4}|6[0-4]\\d{3}|65[0-4]\\d{2}|655[0-2]\\d|6553[0-5])";
export const OPTIONAL_PORT_PATTERN = `(?::${PORT_NUMBER_PATTERN})?`;
export const HOSTNAME_PATTERN = "[^:\\/\\s]+";
export const HTTP_ENDPOINT_PATTERN = `^https?:\\/\\/${HOSTNAME_PATTERN}${OPTIONAL_PORT_PATTERN}(?:\\/)?$`;
export const OPTIONAL_HTTP_ENDPOINT_PATTERN = `^(?:https?:\\/\\/${HOSTNAME_PATTERN}${OPTIONAL_PORT_PATTERN}(?:\\/)?)?$`;

export const GENERIC_JSON_OBJECT = z.record(z.string(), z.any());
export const HTTP_HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
export const K8S_NAMING_PATTERN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
export const WORKFLOW_RESOURCE_ALIAS_MESSAGE =
    "Use a valid resource alias: lowercase letters, numbers, '-' or '.', starting and ending with an alphanumeric character.";
export const WORKFLOW_RESOURCE_ALIAS = z.string()
    .regex(K8S_NAMING_PATTERN, WORKFLOW_RESOURCE_ALIAS_MESSAGE);
export const DNS_LABEL_PATTERN = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
export const DNS_NAME_PATTERN = `^(?:\\*\\.)?${DNS_LABEL_PATTERN}(?:\\.${DNS_LABEL_PATTERN})*$`;
export const K8S_IMAGE_PULL_POLICY = z.enum(["Always", "Never", "IfNotPresent"]);

const K8S_NAME_UI_HINT: UiHint = {
    kind: 'text',
    format: 'k8s-name',
    pattern: K8S_NAMING_PATTERN.source,
    message: "Use a valid Kubernetes DNS name: lowercase letters, numbers, '-' or '.', starting and ending with an alphanumeric character.",
};
const HTTP_ENDPOINT_UI_HINT: UiHint = {
    kind: 'text',
    format: 'http-endpoint',
    pattern: HTTP_ENDPOINT_PATTERN,
    message: "Use an http:// or https:// endpoint with an optional port and trailing slash.",
};
const OPTIONAL_HTTP_ENDPOINT_UI_HINT: UiHint = {
    kind: 'text',
    format: 'optional-http-endpoint',
    pattern: OPTIONAL_HTTP_ENDPOINT_PATTERN,
    message: "Leave empty or use an http:// or https:// endpoint with an optional port and trailing slash.",
};
const DNS_NAME_UI_HINT: UiHint = {
    kind: 'text',
    pattern: DNS_NAME_PATTERN,
    message: "Use a DNS name without a scheme, port, path, or spaces. Wildcards are allowed only as the leftmost label, like *.example.com.",
};
export const OCI_IMAGE_REFERENCE_PATTERN = /^(?=.{1,255}$)(?:(?:localhost|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)(?::[0-9]+)?\/)?[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@[A-Za-z][A-Za-z0-9]*(?:[+._-][A-Za-z][A-Za-z0-9]*)*:[0-9a-fA-F]{32,})?$/;
const OCI_IMAGE_REFERENCE_MESSAGE = "Use an OCI image reference like repo/name:tag, registry:5000/repo/name:tag, or repo/name@sha256:<digest>; spaces and extra colons are not allowed.";
const OCI_IMAGE_REFERENCE_UI_HINT: UiHint = {
    kind: 'text',
    format: 'oci-image-reference',
    pattern: OCI_IMAGE_REFERENCE_PATTERN.source,
    message: OCI_IMAGE_REFERENCE_MESSAGE,
};

export const FILE_RELATIVE_PATH = z.string()
    .regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$)).+$/)
    .describe("Path relative to the mounted image root. Absolute paths and '..' traversal are rejected.");

export const CONFIGMAP_FILE_KEY = z.string()
    .regex(/^(?!\.{1,2}$)(?!\.\.)[A-Za-z0-9._-]+$/)
    .describe("ConfigMap key to expose as a mounted file. Nested paths are not supported for ConfigMap-backed file refs.");

export const CERTIFICATE_DNS_NAME = z.string()
    .min(1)
    .max(253)
    .regex(new RegExp(DNS_NAME_PATTERN))
    .uiHint(DNS_NAME_UI_HINT)
    .describe("DNS name to include as a Subject Alternative Name on the proxy TLS certificate. Use a bare DNS name, not a URL.");

export const FILE_REF_FROM_IMAGE = z.object({
    image: z.string().min(1)
        .regex(OCI_IMAGE_REFERENCE_PATTERN, OCI_IMAGE_REFERENCE_MESSAGE)
        .uiHint(OCI_IMAGE_REFERENCE_UI_HINT)
        .describe("OCI image reference (preferably with digest) whose mounted filesystem contains the requested file."),
    pullPolicy: K8S_IMAGE_PULL_POLICY.default("IfNotPresent").optional()
        .describe("Kubernetes image pull policy. Use 'Always' for mutable tags like 'latest'; leave as 'IfNotPresent' for immutable tags or digests.")
        .expert(),
    path: FILE_RELATIVE_PATH
}).strict().describe("Load one file from a mountable OCI image.");

export const FILE_REF_FROM_CONFIGMAP = z.object({
    configMap: z.string().min(1)
        .externalRef(FILE_REF_CONFIG_MAP_EXTERNAL_REF)
        .describe("Name of a pre-existing Kubernetes ConfigMap."),
    path: CONFIGMAP_FILE_KEY
}).strict().describe("Load one file from a Kubernetes ConfigMap key.");

export const FILE_REF = z.union([
    FILE_REF_FROM_IMAGE,
    FILE_REF_FROM_CONFIGMAP
]).describe("Reference to one file from a ConfigMap key or mountable OCI image.");

export const INLINE_JSON_VALUE = z.any()
    .refine(value => value !== undefined, {message: "value is required"});

export const TRANSFORM_CONTEXT_VALUE_DIRECTORY = z.union([
    z.object({
        configMap: z.string().min(1)
            .externalRef(FILE_REF_CONFIG_MAP_EXTERNAL_REF)
            .describe("Name of a pre-existing Kubernetes ConfigMap. Each key becomes one transform context value.")
    }).strict().describe("Load transform context values from every key in a ConfigMap."),
    z.object({
        image: z.string().min(1)
            .regex(OCI_IMAGE_REFERENCE_PATTERN, OCI_IMAGE_REFERENCE_MESSAGE)
            .uiHint(OCI_IMAGE_REFERENCE_UI_HINT)
            .describe("OCI image reference whose mounted filesystem contains transform context files."),
        pullPolicy: K8S_IMAGE_PULL_POLICY.default("IfNotPresent").optional()
            .expert(),
        path: FILE_RELATIVE_PATH.optional()
    }).strict().describe("Load transform context values from files under a directory in a mountable OCI image.")
]).describe("Directory whose immediate files become transform context values.");

export const CONFIG_VALUE_FROM_FILE = z.object({
    fromFile: FILE_REF.describe("File source for one named transform context value.")
}).strict().describe("Load this named context value from a single ConfigMap key or mountable OCI image file.");

export const TRANSFORM_CONTEXT_VALUE = z.union([
    z.object({
        value: INLINE_JSON_VALUE
            .describe("Inline JSON-compatible value made available to the transform under this context name.")
    }).strict().describe("Inline context value stored directly in workflow YAML."),
    CONFIG_VALUE_FROM_FILE
]).describe("One named transform context value. Choose an inline JSON-compatible value or a file-backed value.");

export const TRANSFORM_CONTEXT = z.union([
    z.string(),
    z.object({
        valueDirectories: z.array(TRANSFORM_CONTEXT_VALUE_DIRECTORY)
            .uiHint({kind: "array", label: "value directories", addLabel: "context value directory"})
            .default([])
            .optional()
            .essential()
            .describe("Directories of context values. Each ConfigMap key or immediate file under the mounted directory becomes a named context value."),
        values: z.record(z.string(), TRANSFORM_CONTEXT_VALUE)
            .uiHint({
                kind: "record",
                label: "named values",
                addLabel: "context value",
                message: "Name used by transform code to read this context value."
            })
            .default({})
            .optional()
            .essential()
            .describe("Named transform context values. Add a context name, then choose an inline value or a single file source for that name.")
    }).strict()
]).describe("Optional transform provider context. Values are either inline or loaded at runtime from mounted files.");

export const SCRIPT_TRANSFORM_ENTRY_POINT = z.union([
    z.object({javascript: z.string().min(1).essential()}).strict()
        .describe("**Inline JavaScript** transform source. The script body is stored directly in workflow YAML."),
    z.object({javascriptFile: FILE_REF.essential()}).strict()
        .describe("**External JavaScript file** loaded from a ConfigMap key or mountable OCI image. Use this when package-transforms.sh produced an image reference."),
    z.object({python: z.string().min(1).essential()}).strict()
        .describe("**Inline Python** transform source. The script body is stored directly in workflow YAML."),
    z.object({pythonFile: FILE_REF.essential()}).strict()
        .describe("**External Python file** loaded from a ConfigMap key or mountable OCI image. Use this when package-transforms.sh produced an image reference.")
]).describe("Script transform entry point. Choose **javascript/python** for inline source code, or **javascriptFile/pythonFile** for a script loaded from a ConfigMap key or mountable OCI image.");

export const TRANSFORM_SPEC = z.union([
    z.object({
        entryPoint: SCRIPT_TRANSFORM_ENTRY_POINT
            .describe("Script transform entry point. Choose **javascript/python** for inline source code, or **javascriptFile/pythonFile** for a script loaded from a ConfigMap key or mountable OCI image.")
            .essential(),
        context: TRANSFORM_CONTEXT.optional().essential()
    }).strict().describe("Run a JavaScript/Python transform from inline source code or from an external file source."),
    z.object({
        transformName: z.string().min(1)
            .describe("Name of a built-in transform provider to run.")
            .essential(),
        context: TRANSFORM_CONTEXT.optional().essential()
    }).strict().describe("Run a named built-in transform provider."),
], {error: "Exactly one of entryPoint or transformName is required"})
    .describe("Transform specification. Choose exactly one of entryPoint or transformName.");

export const TRANSFORM_PIPELINE = z.preprocess(
    v => v === undefined || Array.isArray(v) ? v : [v],
    z.array(TRANSFORM_SPEC)
).describe("Ordered transform pipeline. Each item is run in sequence.");

function hasTransformPipelineEntries(value: unknown): boolean {
    return Array.isArray(value) && value.length > 0;
}

function hasConfiguredString(value: unknown): boolean {
    return typeof value === "string" && value.trim().length > 0;
}

function hasRequestTransform(config: z.infer<typeof USER_REPLAYER_OPTIONS> | undefined): boolean {
    return (config?.requestTransforms?.length ?? 0) > 0
        || [config?.transformerConfig, config?.transformerConfigEncoded, config?.transformerConfigFile]
            .some(hasConfiguredString);
}

function validatePipelineRawConfigConflict(
    ctx: z.RefinementCtx,
    data: Record<string, unknown>,
    pipelineKey: string,
    rawConfigKeys: string[]
) {
    if (!hasTransformPipelineEntries(data[pipelineKey])) {
        return;
    }
    const conflictingKey = rawConfigKeys.find(key => hasConfiguredString(data[key]));
    if (conflictingKey !== undefined) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Cannot configure both '${pipelineKey}' and '${conflictingKey}'. Use either the transform pipeline or the raw transformer config source.`,
            path: [pipelineKey]
        });
    }
}

export const DEFAULT_OTEL_METRICS_COLLECTOR_ENDPOINT = "http://otel-collector:4317";

export const OTEL_EXPORT_CONTROL_FIELD_MASK = {
    otelTraceExportEnabled: true,
    otelMetricsExportEnabled: true,
} as const;

const OTEL_COLLECTOR_ENDPOINT = z.string()
    .refine(value => value.trim().length > 0, "OpenTelemetry collector endpoints must not be blank.");

const OTEL_EXPORT_OPTIONS = {
    otelTraceExportEnabled: z.boolean().optional()
        .describe("Export OpenTelemetry traces. When omitted, providing otelTraceCollectorEndpoint enables export; otherwise export is disabled.")
        .meta({default: false})
        .expert(),
    otelTraceCollectorEndpoint: OTEL_COLLECTOR_ENDPOINT.optional()
        .describe("URL for the OpenTelemetry Collector endpoint used for traces (e.g. 'http://otel-trace-collector:4317').")
        .expert(),
    otelMetricsExportEnabled: z.boolean().optional()
        .describe(`Export OpenTelemetry metrics. Defaults to enabled; when enabled without an explicit endpoint, the workflow uses '${DEFAULT_OTEL_METRICS_COLLECTOR_ENDPOINT}'.`)
        .meta({default: true})
        .expert(),
    otelMetricsCollectorEndpoint: OTEL_COLLECTOR_ENDPOINT.optional()
        .describe("URL for the OpenTelemetry Collector endpoint used for metrics (e.g. 'http://otel-collector:4317').")
        .expert(),
} as const;

type OtelExportOptions = {
    otelTraceExportEnabled?: boolean;
    otelTraceCollectorEndpoint?: string;
    otelMetricsExportEnabled?: boolean;
    otelMetricsCollectorEndpoint?: string;
};

function resolveOtelExportEnabled(
    configuredValue: boolean | undefined,
    collectorEndpoint: string | undefined,
    defaultValue: boolean,
): boolean {
    return configuredValue ?? (collectorEndpoint !== undefined ? true : defaultValue);
}

function validateOtelExportOptions(ctx: z.RefinementCtx, data: OtelExportOptions) {
    const traceExportEnabled = resolveOtelExportEnabled(
        data.otelTraceExportEnabled,
        data.otelTraceCollectorEndpoint,
        false,
    );
    const metricsExportEnabled = resolveOtelExportEnabled(
        data.otelMetricsExportEnabled,
        data.otelMetricsCollectorEndpoint,
        true,
    );

    if (traceExportEnabled && data.otelTraceCollectorEndpoint === undefined) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "'otelTraceCollectorEndpoint' is required when 'otelTraceExportEnabled' is true.",
            path: ["otelTraceCollectorEndpoint"]
        });
    } else if (!traceExportEnabled && data.otelTraceCollectorEndpoint !== undefined) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "'otelTraceCollectorEndpoint' cannot be set when 'otelTraceExportEnabled' is false.",
            path: ["otelTraceCollectorEndpoint"]
        });
    }

    if (!metricsExportEnabled && data.otelMetricsCollectorEndpoint !== undefined) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "'otelMetricsCollectorEndpoint' cannot be set when 'otelMetricsExportEnabled' is false.",
            path: ["otelMetricsCollectorEndpoint"]
        });
    }
}

function normalizeOtelExportOptions<T extends OtelExportOptions>(data: T): T {
    const otelTraceExportEnabled = resolveOtelExportEnabled(
        data.otelTraceExportEnabled,
        data.otelTraceCollectorEndpoint,
        false,
    );
    const otelMetricsExportEnabled = resolveOtelExportEnabled(
        data.otelMetricsExportEnabled,
        data.otelMetricsCollectorEndpoint,
        true,
    );

    return {
        ...data,
        otelTraceExportEnabled,
        otelMetricsExportEnabled,
        ...(otelMetricsExportEnabled && data.otelMetricsCollectorEndpoint === undefined
            ? {otelMetricsCollectorEndpoint: DEFAULT_OTEL_METRICS_COLLECTOR_ENDPOINT}
            : {}),
    } as T;
}

function withOtelExportOptions<T extends z.ZodObject<any>>(schema: T): T {
    return schema
        .superRefine((data, ctx) => validateOtelExportOptions(ctx, data))
        .overwrite(data => normalizeOtelExportOptions(data)) as T;
}

export const KAFKA_CLIENT_CONFIG = z.object({
    enableMSKAuth: z.boolean().default(false).optional()
        .describe("Enable SASL/IAM authentication for Amazon MSK. When true, configures the Kafka client with the required SASL properties for IAM-based authentication. Uses the pod's IAM role via EKS Pod Identity.")
        .expert(),
    kafkaConnection: z.string()
        .describe("Comma-delimited list of Kafka broker addresses in 'HOSTNAME:PORT' format (e.g. 'broker1:9092,broker2:9092'). " +
            "Required when using an externally managed Kafka cluster.")
        .regex(new RegExp(`^(?:[a-z0-9][-a-z0-9.]*:${PORT_NUMBER_PATTERN}(?:,(?!$)|$))*$`)),
    kafkaTopic: z.string()
        .describe("Default Kafka topic name for this cluster. Can be overridden per-proxy via the capture config's kafkaTopic field.")
        .default(""),
    managedByWorkflow: z.boolean().default(false).optional()
      .describe("Internal flag indicating whether the Kafka cluster is created and resolved by the workflow.")
      .expert(),
    listenerName: z.string().default("").optional()
      .describe("Resolved Kafka listener name used by migration applications.")
      .expert(),
    authType: z.enum(["none", "scram-sha-512"]).default("none").optional()
      .describe("Resolved Kafka auth mode used by migration applications.")
      .expert(),
    secretName: z.string().default("").optional()
      .describe("Resolved Kubernetes secret containing Kafka client credentials.")
      .expert(),
    caSecretName: z.string().default("").optional()
      .describe("Resolved Kubernetes secret containing the Kafka cluster CA certificate for TLS trust.")
      .expert(),
    kafkaUserName: z.string().default("").optional()
      .describe("Resolved Kafka principal name used by migration applications.")
      .expert(),
    topicSpecOverrides: GENERIC_JSON_OBJECT.default({}).optional()
      .describe("Resolved Strimzi KafkaTopic.spec overrides used when the workflow creates the topic resource.")
      .expert(),
}).describe("Connection configuration for an externally managed Kafka cluster.");

export const KAFKA_EXISTING_AUTH_CONFIG = z.discriminatedUnion("type", [
    z.object({
        type: z.literal("none")
            .describe("Do not use Kafka client authentication."),
    }),
    z.object({
        type: z.literal("scram-sha-512")
            .describe("Use SASL/SCRAM-SHA-512 authentication for the existing Kafka cluster."),
        secretName: z.string().regex(K8S_NAMING_PATTERN)
            .describe("Name of a Kubernetes Secret containing the Kafka SCRAM password in the 'password' key.")
            .uiHint(K8S_NAME_UI_HINT)
            .externalRef(KAFKA_SCRAM_PASSWORD_EXTERNAL_REF),
        caSecretName: z.string().regex(K8S_NAMING_PATTERN).optional()
            .describe("Optional Kubernetes Secret containing the Kafka cluster CA certificate in the 'ca.crt' key. Omit to use the client runtime's default trust store.")
            .uiHint(K8S_NAME_UI_HINT)
            .externalRef(KAFKA_CA_EXTERNAL_REF),
        kafkaUserName: z.string().regex(K8S_NAMING_PATTERN)
            .uiHint(K8S_NAME_UI_HINT)
            .describe("Kafka SCRAM principal name used by migration clients. The password is read from secretName; this username is not read from the Secret."),
    }),
]);

export const KAFKA_AUTO_CREATE_AUTH_CONFIG = z.discriminatedUnion("type", [
    z.object({
        type: z.literal("none"),
    }),
    z.object({
        type: z.literal("scram-sha-512"),
    }),
]);

export const DEFAULT_KAFKA_TOPIC_SPEC_OVERRIDES = {
    partitions: 2,
    replicas: 3,
    config: {
        "retention.ms": 604800000,
        "segment.bytes": 1073741824,
    }
} as const;

export const DEFAULT_KAFKA_NODE_POOL_SPEC_OVERRIDES = {
    // 3 is the minimum broker count that satisfies RF=3/minISR=2 below.
    replicas: 3,
    roles: ["controller", "broker"],
    storage: {
        type: "persistent-claim",
        // Smoke-test size. Real deployments should override.
        size: "2Gi",
        deleteClaim: true,
    },
} as const;

// These defaults are resolved during initialization so workflow templates do not
// need to invent their own Kafka defaults. That keeps default ownership here,
// even though some workflow templates currently unpack pieces of the resolved
// Strimzi objects into explicit fields for Argo rendering safety.
const DEFAULT_AUTO_CREATE_KAFKA = {
    clusterSpecOverrides: {
        kafka: {
            readinessProbe: {
                initialDelaySeconds: 10,
                periodSeconds: 10,
                timeoutSeconds: 5,
                failureThreshold: 12,
            },
            livenessProbe: {
                initialDelaySeconds: 30,
                periodSeconds: 15,
                timeoutSeconds: 5,
                failureThreshold: 8,
            },
            config: {
                // RF=3 + minISR=2 on a 3-broker cluster survives one broker down
                // during a rolling restart, drain, or single-node loss without losing
                // writes or quorum. auto.create.topics.enable stays false because
                // migration topics are declared explicitly via KafkaTopic CRs.
                "auto.create.topics.enable": false,
                "offsets.topic.replication.factor": 3,
                "transaction.state.log.replication.factor": 3,
                "transaction.state.log.min.isr": 2,
                "default.replication.factor": 3,
                "min.insync.replicas": 2,
            }
        }
    },
    nodePoolSpecOverrides: {
        ...DEFAULT_KAFKA_NODE_POOL_SPEC_OVERRIDES,
        // Zone and host spread are not defaults here: the workflow generates them from the
        // deployment's workloadZoneSpread setting unless template.pod.topologySpreadConstraints is
        // set explicitly in these overrides, in which case that list is used as given.
    },
};

const replaceArrayMerge = (_destinationArray: unknown[], sourceArray: unknown[]) => sourceArray;

export const KAFKA_EXISTING_CLUSTER_CONFIG = z.object({
    enableMSKAuth: z.boolean().default(false).optional()
        .expert(),
    kafkaConnection: z.string()
        .describe("Sequence of <HOSTNAME:PORT> values delimited by ','.")
        .regex(new RegExp(`^(?:[a-z0-9][-a-z0-9.]*:${PORT_NUMBER_PATTERN}(?:,(?!$)|$))*$`)),
    auth: KAFKA_EXISTING_AUTH_CONFIG.default({type: "none"}).optional(),
});

export const CPU_QUANTITY = z.string()
    .regex(/^[0-9]+m$/)
    .describe("CPU quantity in Kubernetes millicores (e.g. '100m' = 0.1 CPU, '3500m' = 3.5 CPUs). Must end with 'm'.");

export const MEMORY_QUANTITY = z.string()
    .regex(/^[0-9]+(([EPTGM])i?|Ki|k)$/)
    .describe("Memory quantity in Kubernetes resource format with binary or decimal units (e.g. '512Mi', '2Gi', '4G').");

export const STORAGE_QUANTITY = z.string()
    .regex(/^[0-9]+(([EPTGM])i?|Ki|k)$/)
    .describe("Storage quantity in Kubernetes resource format with binary or decimal units (e.g. '10Gi', '100G').");

export const CONTAINER_RESOURCES = {
    cpu: CPU_QUANTITY.describe("CPU allocation for the container in Kubernetes millicores."),
    memory: MEMORY_QUANTITY.describe("Memory allocation for the container."),
    "ephemeral-storage": STORAGE_QUANTITY.optional()
        .describe("Local ephemeral storage allocation for the container's writable layer, logs, and disk-backed emptyDir volumes.")
}

export const RESOURCE_REQUIREMENTS = z.object({
    limits: z.object(CONTAINER_RESOURCES).describe("Maximum resource limits for the container. The container will be terminated if it exceeds these limits."),
    requests: z.object(CONTAINER_RESOURCES).describe("Minimum guaranteed resources for the container. Used by the Kubernetes scheduler for pod placement.")
}).describe("Kubernetes compute resource requirements for a container. " +
    "When limits equal requests, the pod gets 'Guaranteed' QoS class and is less likely to be evicted. " +
    "See https://kubernetes.io/docs/concepts/workloads/pods/pod-qos/#guaranteed for details.");

export type ResourceRequirementsType = z.infer<typeof RESOURCE_REQUIREMENTS>;

export const CERT_MANAGER_ISSUER_REF = z.object({
    name: z.string().describe("Name of the cert-manager Issuer or ClusterIssuer resource that will sign the certificate."),
    kind: z.enum(["Issuer", "ClusterIssuer", "AWSPCAClusterIssuer"]).default("ClusterIssuer").optional()
        .describe("Kind of the issuer resource. 'ClusterIssuer' and 'AWSPCAClusterIssuer' are cluster-scoped; 'Issuer' is namespace-scoped."),
    group: z.string().default("cert-manager.io").optional()
        .describe("API group of the issuer. Use 'cert-manager.io' for standard issuers or 'awspca.cert-manager.io' for AWS Private CA issuers."),
}).describe("Reference to a cert-manager issuer that will sign TLS certificates for the proxy.")
    .externalRef(CERT_MANAGER_ISSUER_EXTERNAL_REF);

export const PROXY_TLS_CLIENT_AUTH_CONFIG = z.object({
    trustedClientCaFile: FILE_REF.optional()
        .describe("PEM trusted CA certificate file used to verify client certificates accepted by the capture proxy."),
    trustedClientCaPem: z.string().min(1).optional()
        .describe("Inline PEM trusted CA certificate used to verify client certificates accepted by the capture proxy."),
    consoleClientSecretName: z.string().optional()
        .describe("Name of a Kubernetes TLS Secret containing the client certificate and private key that migration-console commands use when connecting to this mTLS-enabled proxy.")
        .uiHint(K8S_NAME_UI_HINT)
        .externalRef(PROXY_CONSOLE_CLIENT_TLS_EXTERNAL_REF),
}).strict().superRefine((value, ctx) => {
    const trustSourceCount = [
        value.trustedClientCaFile !== undefined,
        value.trustedClientCaPem !== undefined
    ].filter(Boolean).length;

    if (trustSourceCount !== 1) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Exactly one of trustedClientCaFile or trustedClientCaPem is required"
        });
    }
}).describe("Optional mutual TLS client-authentication configuration for the capture proxy listener.");

export const PROXY_TLS_CONFIG = z.discriminatedUnion("mode", [
    z.object({
        mode: z.literal("certManager")
            .describe("Use cert-manager to automatically provision and renew a TLS certificate."),
        issuerRef: CERT_MANAGER_ISSUER_REF,
        commonName: z.string().optional()
            .describe("Optional common name (CN) for the TLS certificate subject."),
        dnsNames: z.array(CERTIFICATE_DNS_NAME).min(1)
            .uiHint({kind: 'array', addLabel: 'DNS name'})
            .describe("DNS Subject Alternative Names for the certificate. Must include the proxy's Kubernetes service DNS name (e.g. 'my-proxy.default.svc.cluster.local')."),
        duration: z.string().default("2160h").optional()
            .describe("Requested certificate validity duration in Go duration format (e.g. '2160h' = 90 days)."),
        renewBefore: z.string().default("360h").optional()
            .describe("How long before certificate expiry to trigger renewal (e.g. '360h' = 15 days).")
            .expert(),
        clientAuth: PROXY_TLS_CLIENT_AUTH_CONFIG.optional()
    }).superRefine((value, ctx) => {
        if (
            value.issuerRef.name === "migrations-selfsigned-bootstrap" &&
            (value.issuerRef.kind ?? "ClusterIssuer") === "ClusterIssuer" &&
            (value.issuerRef.group ?? "cert-manager.io") === "cert-manager.io"
        ) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["issuerRef", "name"],
                message: "migrations-selfsigned-bootstrap is only for bootstrapping the migration CA and can create proxy certificates that Java rejects. Use migrations-ca for self-signed proxy TLS."
            });
        }
    }).describe("Provision a TLS certificate via cert-manager. A Certificate resource is created and the resulting secret is mounted into the proxy pod."),
    z.object({
        mode: z.literal("existingSecret")
            .describe("Use a pre-existing Kubernetes TLS secret."),
        secretName: z.string()
            .describe("Name of an existing Kubernetes TLS secret containing 'tls.crt' and 'tls.key' entries. The secret is mounted into the proxy pod at /etc/proxy-tls/.")
            .uiHint(K8S_NAME_UI_HINT)
            .externalRef(TLS_SECRET_EXTERNAL_REF),
        clientAuth: PROXY_TLS_CLIENT_AUTH_CONFIG.optional()
    }).describe("Use a pre-existing Kubernetes TLS secret for proxy HTTPS termination."),
    z.object({
        mode: z.literal("plaintext")
            .describe("Explicitly disable TLS. The proxy will serve plaintext HTTP. Use this to opt out of the secure-by-default TLS behavior."),
    }).describe("Explicitly disable TLS termination on the capture proxy."),
]).describe("TLS configuration for the capture proxy. When omitted, a self-signed certificate is automatically provisioned via cert-manager. Specify mode 'plaintext' to opt out.");

export const USER_PROXY_WORKFLOW_OPTIONS = withScalableServiceValidation(z.object({
    ...scalableServiceWorkflowOptions(
        "capture proxy",
        "Number of proxy pod replicas in the Kubernetes Deployment. Increase for higher throughput or availability."
    ).shape,
    loggingConfigurationOverrideConfigMap: z.string().default("").optional()
        .describe(LOGGING_CONFIG_OVERRIDE_DESC)
        .uiHint(K8S_NAME_UI_HINT)
        .externalRef(LOGGING_CONFIG_MAP_EXTERNAL_REF)
        .expert(),
    logLevels: rootLogLevelOption("capture proxy"),
    serviceType: z.enum(["LoadBalancer", "ClusterIP"]).default("LoadBalancer").optional()
        .describe("Expert setting controlling how the capture proxy Kubernetes Service is exposed. " +
            "'LoadBalancer' provisions a cloud/load-balancer-backed Service and waits for load balancer ingress before the proxy is Ready. " +
            "'ClusterIP' exposes the proxy only inside the Kubernetes cluster and waits for the cluster-local Service endpoint before the proxy is Ready.")
        .expert()
        .changeRestriction('impossible'),
    internetFacing: z.boolean().default(false).optional()
        .describe("When true and serviceType is 'LoadBalancer', the proxy's Kubernetes Service is annotated with 'internet-facing' load balancer scheme, making it accessible from outside the VPC.")
        .changeRestriction('impossible'),
    resources: z.preprocess((v) => deepmerge(DEFAULT_RESOURCES.PROXY, (v ?? {})), RESOURCE_REQUIREMENTS)
        .describe("Kubernetes resource limits and requests for the capture proxy container. " +
            "Partial overrides are deep-merged with the built-in defaults. " +
            "By default, limits equal requests, giving the pod 'Guaranteed' QoS (least likely to be evicted). " +
            "Setting requests lower than limits results in 'Burstable' QoS, allowing the pod to use less resources when idle but burst up to the limit.")
        .expert()
        .default(DEFAULT_RESOURCES.PROXY),
}))
    .describe("Kubernetes deployment-level options for the capture proxy.");

export const USER_PROXY_PROCESS_OPTIONS = withOtelExportOptions(z.object({
    ...OTEL_EXPORT_OPTIONS,
    setHeader: z.array(z.string()).optional()
        .uiHint({kind: 'array', addLabel: 'header'})
        .describe("List of static headers to add to proxied requests, each in 'Header-Name: value' format.")
        .checksumFor('snapshot', 'replayer')
        .changeRestriction('gated'),
    destinationConnectionPoolSize: z.number().default(0).optional()
        .describe("Number of warm destination connections maintained per Netty worker thread. " +
            "0 disables the warm pool and opens destination connections on demand.")
        .expert(),
    destinationConnectionPoolTimeout: z.string()
        .regex(/^[-+]?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/)
        .default("PT30S").optional()
        .describe("ISO 8601 duration for how long idle connections in the destination pool are kept alive before being closed (e.g. 'PT30S' = 30 seconds, 'PT5M' = 5 minutes).")
        .expert(),
    kafkaClientId: z.string().default("HttpCaptureProxyProducer").optional()
        .describe("Kafka producer client ID used when publishing captured traffic to Kafka. Useful for identifying this proxy in Kafka broker logs and metrics.")
        .expert(),
    listenPort: z.number()
        .describe("TCP port the capture proxy listens on for incoming HTTP(S) traffic. This port is exposed via the Kubernetes Service and used to construct the proxy endpoint URL.")
        .checksumFor('snapshot', 'replayer')
        .changeRestriction('impossible'),
    maxTrafficBufferSize: z.number().min(1).max(1048576).default(1048576).optional()
        .describe("Maximum size in bytes for buffering a single HTTP request/response payload before forwarding to Kafka.")
        .expert()
        .changeRestriction('gated'),
    noCapture: z.boolean().default(false).optional()
        .describe("When true, the proxy forwards traffic to the source cluster without capturing it to Kafka. Useful for TLS termination or routing without traffic recording.")
        .checksumFor('snapshot', 'replayer')
        .changeRestriction('gated'),
    numThreads: z.number().default(0).optional()
        .describe("Number of Netty worker threads for the proxy to handle concurrent connections. " +
            "0 uses Netty's processor-aware default.")
        .expert(),
    tls: PROXY_TLS_CONFIG.optional()
        .describe("TLS certificate configuration for HTTPS termination at the proxy. When configured, the proxy serves HTTPS and the TLS secret is mounted at /etc/proxy-tls/.")
        .effectiveDefault({
            label: "cert-manager migration CA",
            description: "When omitted, the workflow creates a cert-manager certificate using the cluster's preconfigured migrations-ca issuer and generated proxy service DNS names.",
        })
        .changeRestriction('gated'),
    sslProtocols: z.string()
        .regex(/^\s*(TLSv1\.3|TLSv1\.2|TLSv1\.1|TLSv1)\s*(,\s*(TLSv1\.3|TLSv1\.2|TLSv1\.1|TLSv1)\s*)*$/,
            "Must be a comma-separated list of TLSv1.3, TLSv1.2, TLSv1.1 or TLSv1")
        .default("TLSv1.3,TLSv1.2").optional()
        .describe("Comma-separated TLS protocols the proxy accepts from clients when TLS is enabled (e.g. 'TLSv1.3,TLSv1.2'). " +
            "Enabling TLSv1.1 or TLSv1 is insecure, is intended only for legacy clients, and also requires the JVM " +
            "property jdk.tls.disabledAlgorithms to permit those protocols.")
        .changeRestriction('gated'),
    enableMSKAuth: z.boolean().default(false).optional()
        .describe("Enable SASL/IAM authentication for the proxy's Kafka producer when connecting to Amazon MSK. Uses the pod's IAM role via EKS Pod Identity.")
        .expert()
        .changeRestriction('gated'),
    suppressCaptureForHeaderMatch: z.record(
        z.string().regex(HTTP_HEADER_NAME_PATTERN),
        z.string().min(1).uiHint(PROXY_HEADER_VALUE_REGEX_HINT)
            .describe("Java regex pattern to test against the named header's value. The proxy uses full-string matching. Matching requests are forwarded but not recorded.")
    ).default({}).optional()
        .uiHint({
            kind: 'record',
            addLabel: 'header match',
            keyPattern: HTTP_HEADER_NAME_PATTERN.source,
            message: "Use an HTTP header name, such as User-Agent, Authorization, or x-amz-security-token.",
        })
        .describe("Map of HTTP header names to Java regex patterns. Header names are matched case-insensitively. When a request has a matching header value, the request is forwarded but not recorded.")
        .checksumFor('snapshot', 'replayer')
        .changeRestriction('gated'),
    // No .default(): an omitted value must stay out of the snapshot/replayer checksums so that
    // upgrading does not mark completed snapshots and backfills for reprocessing.
    suppressCaptureIfHeaderMissing: z.array(z.string().regex(HTTP_HEADER_NAME_PATTERN)).optional()
        .describe("List of HTTP header names, matched case-insensitively. A request missing any of these headers is forwarded to the source but not replayed. A header with an empty value counts as present. For example, ['Host'] excludes requests without a Host header. If a request's headers arrive in more than one read, some of its bytes may still be recorded in Kafka, but the replayer discards them.")
        .checksumFor('snapshot', 'replayer')
        .changeRestriction('gated'),
    suppressCaptureForMethod: z.string().default("").optional()
        .uiHint(PROXY_METHOD_REGEX_HINT)
        .describe("Java regex pattern to test against the HTTP method of the incoming request (for example, 'HEAD' or 'GET|HEAD'). The proxy uses full-string matching. Matching requests are forwarded but not recorded.")
        .checksumFor('snapshot', 'replayer')
        .changeRestriction('gated'),
    suppressCaptureForUriPath: z.string().default("").optional()
        .uiHint(PROXY_URI_PATH_REGEX_HINT)
        .describe("Java regex pattern to test against the URI path of the incoming request. The proxy uses full-string matching. Matching requests are forwarded but not recorded.")
        .checksumFor('snapshot', 'replayer')
        .changeRestriction('gated'),
    suppressMethodAndPath: z.string().default("").optional()
        .uiHint(PROXY_METHOD_AND_PATH_REGEX_HINT)
        .describe("Java regex pattern to test against the combined 'METHOD /path' value of the incoming request. The proxy uses full-string matching. Matching requests are forwarded but not recorded.")
        .checksumFor('snapshot', 'replayer')
        .changeRestriction('gated'),
})).describe("Process-level configuration options for the capture proxy application. These are passed as command-line arguments to the proxy container.");

export const USER_PROXY_WORKFLOW_OPTION_KEYS = getZodKeys(USER_PROXY_WORKFLOW_OPTIONS);
export const USER_PROXY_PROCESS_OPTION_KEYS = getZodKeys(USER_PROXY_PROCESS_OPTIONS);

export const USER_PROXY_OPTIONS = withOtelExportOptions(withScalableServiceValidation(z.object({
    ...USER_PROXY_WORKFLOW_OPTIONS.shape,
    ...USER_PROXY_PROCESS_OPTIONS.shape,
})))
    .describe("Process-level and deployment-level configuration options for the capture proxy.");

const REPLAYER_POD_REPLICAS_DESCRIPTION =
    "Number of replayer pod replicas in the Kubernetes Deployment. Each replica independently consumes assigned Kafka partitions and replays traffic to the target.";
const REPLAYER_SERVICE_WORKFLOW_OPTIONS = scalableServiceWorkflowOptions(
    "traffic replayer",
    REPLAYER_POD_REPLICAS_DESCRIPTION,
);

export const USER_REPLAYER_WORKFLOW_OPTIONS = withScalableServiceValidation(z.object({
    ...REPLAYER_SERVICE_WORKFLOW_OPTIONS.shape,
    minPodReplicas: REPLAYER_SERVICE_WORKFLOW_OPTIONS.shape.minPodReplicas.expert(),
    jvmArgs: z.string().default("").optional()
        .describe(JVM_ARGS_DESC)
        .expert(),
    loggingConfigurationOverrideConfigMap: z.string().default("").optional()
        .describe(LOGGING_CONFIG_OVERRIDE_DESC)
        .uiHint(K8S_NAME_UI_HINT)
        .externalRef(LOGGING_CONFIG_MAP_EXTERNAL_REF)
        .expert(),
    logLevels: rootLogLevelOption("traffic replayer"),
    useLocalStack: z.boolean().default(false).optional()
        .describe("[Internal] Mount local test AWS credentials for LocalStack-backed tuple S3 output. Workflow-only testing hook; not passed to the replayer process and not intended for production use.")
        .expert(),
    resources: z.preprocess((v) => deepmerge(DEFAULT_RESOURCES.REPLAYER, (v ?? {})), RESOURCE_REQUIREMENTS)
        .describe("Kubernetes resource limits and requests for the replayer container. " +
            "Partial overrides are deep-merged with the built-in defaults. " +
            "By default, limits equal requests, giving the pod 'Guaranteed' QoS (least likely to be evicted). " +
            "Setting requests lower than limits results in 'Burstable' QoS, allowing the pod to use less resources when idle but burst up to the limit.")
        .expert()
        .default(DEFAULT_RESOURCES.REPLAYER),
}))
    .describe("Kubernetes deployment-level options for the traffic replayer.");

export const TUPLE_OUTPUT_CONFIG = z.discriminatedUnion("type", [
    z.object({
        type: z.literal("s3")
            .describe("Persist replay result tuples to S3."),
        bucket: z.string().trim().min(1)
            .describe("S3 bucket where replay result tuples are recorded."),
        prefix: z.string().default("tuples/").optional()
            .describe("S3 key prefix for tuple objects. Defaults to 'tuples/'."),
        region: z.string().trim().min(1)
            .describe("AWS region for the S3 bucket. Must be set explicitly for tuple output."),
        endpoint: z.string().regex(new RegExp(OPTIONAL_HTTP_ENDPOINT_PATTERN)).default("").optional()
            .describe("Optional S3 endpoint override (for example, LocalStack). Must be an HTTP(S) URL."),
    }).strict(),
    z.object({
        type: z.literal("disabled")
            .describe("Run without persisting replay result tuples to S3. Tuples continue to use the configured tuple logger."),
    }).strict(),
]).describe("Optional destination for replay result tuples. Select S3 storage or explicitly disable S3 " +
    "persistence. Omit tupleOutput to use the configured tuple logger.");

export const USER_REPLAYER_PROCESS_OPTIONS = withOtelExportOptions(z.object({
    kafkaTrafficEnableMSKAuth: z.boolean().default(false).optional()
        .describe("Enable SASL/IAM authentication for the replayer's Kafka consumer when connecting to Amazon MSK. Uses the pod's IAM role via EKS Pod Identity.")
        .expert()
        .changeRestriction('impossible'),
    kafkaTrafficPropertyFile: z.string().optional()
        .describe("[Expert] Path to a Java properties file with additional or overridden Kafka consumer configuration. The file must be mounted into the container by the user (e.g. via Kyverno pod mutation or custom image). Not wired through the workflow by default.")
        .expert()
        .changeRestriction('impossible'),
    maxConcurrentRequests: z.number().int().min(1).optional()
        .describe("Maximum number of target HTTP requests that can be in flight simultaneously.")
        .expert(),
    numClientThreads: z.number().int().nonnegative().default(0).optional()
        .describe("Number of target Netty event-loop threads. 0 uses Netty's default of 2 times the available processors.")
        .expert(),
    cancellationGraceMs: z.number().int().nonnegative().default(1000).optional()
        .describe("Milliseconds allowed for generation-revocation cancellation before force. This does not bound orderly shutdown.")
        .expert(),
    kafkaQuietWindowMs: z.number().int().min(1).default(60000).optional()
        .describe("Milliseconds Kafka consumer-group membership must stop growing before partitions are rebalanced across new replayers. " +
            "Replacements for departed replayers are filled immediately. Also the delay before the first assignment after the whole " +
            "replayer fleet starts. Must be greater than cancellationGraceMs.")
        .expert(),
    targetRetryMaxDelayMs: z.number().int().min(100).default(30000).optional()
        .describe("Upper bound in milliseconds on one request's jittered exponential backoff between target attempts.")
        .expert(),
    targetRetryBudgetRatio: z.number().nonnegative().default(0.2).optional()
        .describe("Sustained target retries allowed per first attempt across each replayer process. Retries beyond the budget wait for it, " +
            "so retry load stays proportional to the replayed load.")
        .expert(),
    targetRetryBudgetFloorPerSecond: z.number()
        .refine(value => value > 0, "targetRetryBudgetFloorPerSecond must be positive")
        .default(50).optional()
        .describe("Target retries per second always allowed in each replayer process, so a process whose requests are all retrying still makes progress.")
        .expert(),
    targetConnectionInitialRate: z.number().nonnegative()
        .refine(value => value === 0 || (value >= 10 && value <= 1000000), "targetConnectionInitialRate must be 0 or between 10 and 1000000")
        .default(200).optional()
        .describe("Starting allowance, in new target connections per second, for each replayer process's adaptive connection limiter. " +
            "The allowance halves when connects or TLS handshakes fail and grows while they succeed. 0 disables the limiter.")
        .expert(),
    catchUpFactor: z.number().nonnegative()
        .refine(value => value === 0 || value > 1, "catchUpFactor must be 0 or greater than 1")
        .default(2).optional()
        .describe("How many times faster than the normal schedule a newly assigned partition replays work that is already overdue. " +
            "0 sends overdue work immediately.")
        .expert(),
    heartbeatExpirationIntervalSeconds: z.number().int().min(1).default(30).optional()
        .describe("Broker-time heartbeat expiration interval E in seconds.")
        .expert(),
    maximumBackwardSkewSeconds: z.number().int().nonnegative().default(5).optional()
        .describe("Maximum permitted Kafka broker timestamp regression S in seconds.")
        .expert(),
    sourceResponseRetryWindowSeconds: z.number().int().min(1).default(5).optional()
        .describe("Broker-time source-response retry window W in seconds.")
        .expert(),
    readyRequestsBufferPerThread: z.number().int().min(1).default(2).optional()
        .describe("Retry-ready request buffer target P for each target Netty event-loop thread.")
        .expert(),
    nonRetryableDocExceptionTypes: z.array(z.string()).optional()
        .uiHint({kind: 'array', addLabel: 'exception type'})
        .describe("List of document-level exception types that should not be retried during bulk replay. " +
            "These errors still count as failures in the output but are not retried because they are " +
            "deterministic client or mapping errors that will produce the same result on every attempt. " +
            "When omitted, defaults to a built-in set including version_conflict_engine_exception, " +
            "mapper_parsing_exception, strict_dynamic_mapping_exception, and others. " +
            "Set explicitly to override the defaults entirely (not additive). " +
            "An item is not retried if its error type or any of its caused_by types is in the list. " +
            "Common values: version_conflict_engine_exception, mapper_parsing_exception, " +
            "illegal_argument_exception, resource_already_exists_exception."),
    ...OTEL_EXPORT_OPTIONS,
    preserveSourceGeneratedIds: z.boolean().optional()
        .describe("For Elasticsearch and OpenSearch sources: replay writes that let the source generate the document " +
            "ID (POST /<index>/_doc without an ID, and _bulk index or create lines without _id) with the ID the source " +
            "generated, read from the captured source response, so later updates and deletes by ID find the same " +
            "document on the target. Typed paths such as POST /<index>/<type> aren't selected. A selected request " +
            "waits for its source response until it arrives, a later record on its Kafka partition is " +
            "sourceResponseRetryWindowSeconds of broker time later, or a captured close or connection expiration " +
            "ends the wait, so on a quiet partition it waits for the next record. A 409 on a rewritten single write " +
            "finishes without a retry. A custom nonRetryableDocExceptionTypes list must include " +
            "version_conflict_engine_exception for bulk create conflicts to stop retrying. Don't use with Amazon " +
            "OpenSearch Serverless vector search or time series collections, which require service-generated IDs. " +
            "IDs can't be recovered when the client filters _id out of bulk responses with filter_path, as the " +
            "Beats and Logstash Elasticsearch outputs do by default.")
        .changeRestriction('gated'),
    removeAuthHeader: z.boolean().default(false).optional()
        .describe("Remove the Authorization header from replayed requests without replacing it. Useful when the target uses a different auth mechanism (e.g. SigV4) configured separately.")
        .changeRestriction('gated'),
    requestFilterConfig: z.string().optional()
        .describe("Inline request filter configuration as a JSON string: an object with one key, the predicate provider name, " +
            "whose value configures the predicate (e.g. {\"JsonJMESPathPredicateProvider\":{\"script\":\"method != 'DELETE'\"}}). " +
            "Requests that fail the predicate are skipped: nothing is sent to the target, the skip reason is recorded on the " +
            "tuple, and replay continues with later requests. When this is not set and the target uses authConfig.sigv4, " +
            "requests that SigV4 can't sign (no Host header, or an HTTP method the signer doesn't support) are skipped by " +
            "default instead of being retried. Setting a filter replaces that default.")
        .expert()
        .changeRestriction('gated'),
    speedupFactor: z.number()
        .refine(value => value > 0, "speedupFactor must be positive")
        .default(1.1).optional()
        .describe("Multiplier to accelerate replay timing relative to the original captured traffic. 1.0 = real-time, 2.0 = double speed.")
        .essential(),
    targetServerResponseTimeoutSeconds: z.number().default(150).optional()
        .describe("Maximum seconds to wait for a response from the target cluster before timing out a replayed request.")
        .essential(),
    transformerConfig: z.string().optional()
        .describe("Inline request transformer configuration as a JSON string." + REQUEST_TRANSFORMER_SUFFIX)
        .expert()
        .changeRestriction('gated'),
    transformerConfigEncoded: z.string().optional()
        .describe("Base64-encoded request transformer configuration, for configurations that would be cumbersome to otherwise encode in a JSON field." + REQUEST_TRANSFORMER_SUFFIX)
        .expert()
        .changeRestriction('gated'),
    transformerConfigFile: z.string().optional()
        .describe("Path to a JSON file containing request transformer configuration." + REQUEST_TRANSFORMER_SUFFIX + EXPERT_FILE_SUFFIX)
        .expert()
        .changeRestriction('gated'),
    requestTransforms: TRANSFORM_PIPELINE.optional()
        .describe("Request transform pipeline. Generates the existing transformerConfig inline JSON option.")
        .essential()
        .changeRestriction('gated'),
    tupleTransformerConfig: z.string().optional()
        .describe("Inline tuple transformer configuration as a JSON string." + TUPLE_TRANSFORMER_SUFFIX)
        .expert()
        .changeRestriction('gated'),
    tupleTransformerConfigBase64: z.string().optional()
        .describe("Base64-encoded tuple transformer configuration." + TUPLE_TRANSFORMER_SUFFIX)
        .expert()
        .changeRestriction('gated'),
    tupleTransformerConfigFile: z.string().optional()
        .describe("Path to a JSON file containing tuple transformer configuration." + TUPLE_TRANSFORMER_SUFFIX + EXPERT_FILE_SUFFIX)
        .expert()
        .changeRestriction('gated'),
    tupleTransforms: TRANSFORM_PIPELINE.optional()
        .describe("Tuple transform pipeline. Generates the existing tupleTransformerConfig inline JSON option.")
        .essential()
        .changeRestriction('gated'),
    tupleOutput: TUPLE_OUTPUT_CONFIG.optional()
        .changeRestriction('gated'),
    tupleMaxBufferSeconds: z.number().default(60).optional()
        .describe("Maximum seconds before rotating/uploading a tuple file to S3.")
        .expert()
        .changeRestriction('gated'),
    tupleMaxFileSizeMb: z.number().default(256).optional()
        .describe("Maximum uncompressed size in MB before rotating a tuple file to S3.")
        .expert()
        .changeRestriction('gated'),
    tupleMaxPerFile: z.number().default(0).optional()
        .describe("Maximum number of tuples per S3 object. 0 means no count limit.")
        .expert()
        .changeRestriction('gated'),
    userAgent: z.string().optional()
        .describe("String appended to the User-Agent header on all replayed requests to the target cluster. Useful for identifying replayed traffic in target cluster logs.")
        .expert(),
})).describe("Process-level configuration options for the traffic replayer application. These control how captured traffic is read from Kafka and replayed to the target cluster.");

export const USER_REPLAYER_WORKFLOW_OPTION_KEYS = getZodKeys(USER_REPLAYER_WORKFLOW_OPTIONS);
export const USER_REPLAYER_PROCESS_OPTION_KEYS = getZodKeys(USER_REPLAYER_PROCESS_OPTIONS);

export const USER_REPLAYER_OPTIONS = withOtelExportOptions(z.object({
    ...USER_REPLAYER_WORKFLOW_OPTIONS.shape,
    ...USER_REPLAYER_PROCESS_OPTIONS.shape,
}).superRefine((data, ctx) => {
    validateMinPodReplicas(ctx, data);
    validatePipelineRawConfigConflict(ctx, data, "requestTransforms", [
        "transformerConfig",
        "transformerConfigEncoded",
        "transformerConfigFile"
    ]);
    validatePipelineRawConfigConflict(ctx, data, "tupleTransforms", [
        "tupleTransformerConfig",
        "tupleTransformerConfigBase64",
        "tupleTransformerConfigFile"
    ]);
}));

// Internal (glue-layer) field: the config transformer folds the user-facing Solr
// `collectionAllowlist` into this on the shared create-snapshot config. It is NOT a
// user-facing option — ES/OS users use `indexAllowlist`, Solr users use
// `collectionAllowlist`. Lives on ARGO_CREATE_SNAPSHOT_OPTIONS, not the user schema.
export const SOLR_COLLECTIONS_OPTION = z.array(z.string()).default([]).optional()
    .describe("Internal: Solr collection/core names for a Solr snapshot/backup, populated by the config " +
        "transformer from the user-facing collectionAllowlist. When empty, CreateSnapshot auto-discovers all " +
        "live Solr collections/cores. Not user-configurable.");

// A source-connection property, like endpoint — not a per-backup option.
// The refinement mirrors SolrContextPath.normalize (Java) and normalize_solr_context_path (console),
// so a value any of the three would reject is caught here first.
export const SOLR_CONTEXT_PATH_OPTION = z.string()
    .refine(v => !v.includes("://") && !v.includes("?") && !v.includes("#"),
        "solrContextPath must be a path such as '/solr' (or empty when Solr is served at the root), " +
        "not a URL or query string")
    .default("/solr").optional()
    .describe("The path Solr's APIs are served under, appended to this cluster's endpoint when building Solr " +
        "URLs. Defaults to '/solr'. Set this when Solr runs with a custom solr.contextPath or sits behind a " +
        "reverse proxy that rewrites the prefix; use an empty string when Solr is served at the root of the " +
        "host. Only valid on Solr sources.");

const SOLR_COLLECTION_ALLOWLIST = z.array(z.string()).default([]).optional()
    .describe("Solr collection/core names included in this backup. When omitted, the workflow discovers and validates all available Solr collections/cores.");

export const SOLR_TOPOLOGY_OPTION = z.enum(["cloud", "standalone"]).optional()
    .describe("Whether the source Solr runs as SolrCloud or standalone. Usually inferred, but required for an " +
        "externally-managed backup whose layout identifies neither, which is the common case since the schema is " +
        "staged into the backup while preparing it. Supplying it also skips inference on a restricted source.")
    .expert();

// Note: noWait is not included here as it is hardcoded to true in the workflow.
// The workflow manages snapshot completion polling separately via checkSnapshotStatus.
export const USER_CREATE_SNAPSHOT_WORKFLOW_OPTIONS = z.object({
    snapshotPrefix: z.string().default("").optional()
        .describe("Prefix for auto-generated snapshot names. When set, the snapshot name is '<snapshotPrefix>_<uniqueId>'. When empty, defaults to '<sourceLabel>_<uniqueId>'.")
        .expert()
        .changeRestriction('impossible'),
    jvmArgs: z.string().default("").optional()
        .describe(JVM_ARGS_DESC)
        .expert(),
    loggingConfigurationOverrideConfigMap: z.string().default("").optional()
        .describe(LOGGING_CONFIG_OVERRIDE_DESC)
        .uiHint(K8S_NAME_UI_HINT)
        .externalRef(LOGGING_CONFIG_MAP_EXTERNAL_REF)
        .expert()
}).describe("Workflow-level options for snapshot creation, controlling naming and JVM configuration.");

export const USER_CREATE_SNAPSHOT_PROCESS_OPTIONS = withOtelExportOptions(z.object({
    ...OTEL_EXPORT_OPTIONS,
    indexAllowlist: z.array(z.string()).default([]).optional()
        .uiHint({kind: 'array', addLabel: 'index pattern'})
        .describe("Filters which indices are captured at the snapshot layer — evaluated by the source cluster when the snapshot is created. " +
            "Entries use the cluster's native multi-index expression syntax (the same format accepted by the _snapshot API's 'indices' field): " +
            "exact names (e.g. 'logs-2024-01'), wildcards (e.g. 'logs-*'), and exclusions via a leading '-' (e.g. '-*-archive'). " +
            "The entries are joined with commas and sent verbatim as the 'indices' field of the snapshot creation request; this is NOT a regex. " +
            "Only the matching indices end up in the snapshot, so downstream stages have no way to recover indices excluded here. " +
            "To further narrow which indices are migrated after the snapshot is taken (including with 'regex:' patterns), use the metadata or RFS indexAllowlist, " +
            "which filter client-side on the snapshot contents. " +
            "An empty list includes all indices.")
        .changeRestriction('impossible'),
    maxSnapshotRateMbPerNode: z.number().default(0).optional()
        .describe("Maximum snapshot throughput in MB/s per data node. 0 means no rate limiting. Use to reduce I/O impact on the source cluster during snapshot creation.")
        .expert(),
    compressionEnabled: z.boolean().default(false).optional()
        .describe("[Expert] Enables metadata compression for the snapshot. Must be set to false for Elasticsearch 1.x sources, as compressed snapshot metadata is not supported by the snapshot reader for that version.")
        .expert()
        .changeRestriction('impossible'),
    includeGlobalState: z.boolean().default(true).optional()
        .describe("[Expert] Includes cluster global state (persistent settings, templates, etc.) in the snapshot. " +
            "Only disable if metadata migration encounters template processing issues that cannot be resolved via an allowlist.")
        .expert()
        .changeRestriction('impossible'),
    skipRepositoryVerification: z.boolean().default(false).optional()
        .describe("[Expert] Registers the snapshot repository with verify=false, skipping the source cluster's check that every node can write to it. " +
            "Intended for storage emulators whose URLs the cluster's repository plugin cannot verify against. Not supported for Solr sources."),
})).describe("Process-level options for the CreateSnapshot command, controlling which indices are snapshotted and rate limiting.");

export const USER_CREATE_SNAPSHOT_WORKFLOW_OPTION_KEYS = getZodKeys(USER_CREATE_SNAPSHOT_WORKFLOW_OPTIONS);
export const USER_CREATE_SNAPSHOT_PROCESS_OPTION_KEYS = getZodKeys(USER_CREATE_SNAPSHOT_PROCESS_OPTIONS);

export const USER_CREATE_SNAPSHOT_OPTIONS = withOtelExportOptions(z.object({
    ...USER_CREATE_SNAPSHOT_WORKFLOW_OPTIONS.shape,
    ...USER_CREATE_SNAPSHOT_PROCESS_OPTIONS.shape,
}));

export const USER_METADATA_WORKFLOW_OPTIONS = z.object({
    jvmArgs: z.string().default("").optional()
        .describe(JVM_ARGS_DESC)
        .expert(),
    loggingConfigurationOverrideConfigMap: z.string().default("").optional()
        .describe(LOGGING_CONFIG_OVERRIDE_DESC)
        .uiHint(K8S_NAME_UI_HINT)
        .externalRef(LOGGING_CONFIG_MAP_EXTERNAL_REF)
        .expert(),
    logLevels: rootLogLevelOption("metadata migration"),
    resources: z.preprocess(
        (v) => deepmerge(
            DEFAULT_RESOURCES.JAVA_MIGRATION_CONSOLE_CLI,
            (v ?? {}) as Partial<ResourceRequirementsType>
        ),
        RESOURCE_REQUIREMENTS
    )
        .describe("Kubernetes resource limits and requests for the metadata migration container. " +
            "Partial overrides are deep-merged with the built-in defaults. " +
            "By default, limits equal requests, giving the pod 'Guaranteed' QoS (least likely to be evicted). " +
            "Setting requests lower than limits results in 'Burstable' QoS, allowing the pod to use less resources when idle but burst up to the limit.")
        .default(DEFAULT_RESOURCES.JAVA_MIGRATION_CONSOLE_CLI),
    skipEvaluateApproval: z.boolean().optional()
        .describe("When true, skips the manual approval gate after the metadata evaluation step. The evaluation step analyzes what metadata changes would be applied without making changes."),
    skipMigrateApproval: z.boolean().optional()
        .describe("When true, skips the manual approval gate after the metadata migration step. The migration step applies the evaluated metadata changes to the target cluster.")
}).describe("Workflow-level options for metadata migration, controlling JVM settings and approval gates.");

export const USER_METADATA_PROCESS_OPTIONS = withOtelExportOptions(z.object({
    componentTemplateAllowlist: z.array(z.string()).default([]).optional()
        .uiHint({kind: 'array', addLabel: 'component template'})
        .describe("List of component template names to include in the metadata migration. " +
            "Each entry is either an exact name or a regex pattern prefixed with 'regex:'. " +
            "An empty list includes all non-system component templates.")
        .essential(),
    indexAllowlist: z.array(z.string()).default([]).optional()
        .uiHint({kind: 'array', addLabel: 'index pattern'})
        .describe("Filters which indices are migrated at the metadata stage — evaluated client-side on the snapshot contents after the snapshot has been taken. " +
            "Each entry is either an exact index name (e.g. 'my-index') or a regex pattern prefixed with 'regex:' (e.g. 'regex:logs-.*'). " +
            "Applies only among indices already captured in the snapshot; to exclude an index from the snapshot itself, use the CreateSnapshot indexAllowlist. " +
            "An empty list includes all non-system indices.")
        .essential(),
    indexTemplateAllowlist: z.array(z.string()).default([]).optional()
        .uiHint({kind: 'array', addLabel: 'index template'})
        .describe("List of index template names to include in the metadata migration. " +
            "Each entry is either an exact name or a regex pattern prefixed with 'regex:'. " +
            "An empty list includes all non-system index templates.")
        .essential(),

    allowLooseVersionMatching: z.boolean().default(true).optional()
        .describe("[Expert] Allows migration between clusters with non-exact version compatibility (e.g. ES 7.x to OS 2.x). " +
            "Only disable if metadata has parsing issues on snapshots that require strict version matching.")
        .expert(),
    clusterAwarenessAttributes: z.number().default(1).optional()
        .describe("Number of shard allocation awareness attributes to preserve during metadata migration. Controls how index settings related to cluster topology are handled.")
        .expert(),
    ...OTEL_EXPORT_OPTIONS,
    output: z.enum(["HUMAN_READABLE", "JSON"]).default("HUMAN_READABLE").optional()
        .describe("Output format for the metadata migration evaluation report. 'HUMAN_READABLE' for formatted text, 'JSON' for machine-parseable output.")
        .expert(),
    transformerConfigBase64: z.string().default("").optional()
        .describe("Base64-encoded JSON transformer configuration." + METADATA_TRANSFORMER_SUFFIX)
        .expert()
        .checksumFor('snapshot', 'replayer')
        .changeRestriction('impossible'),
    transformerConfig: z.string().optional()
        .describe("Inline JSON transformer configuration. Keys are transformer names and values are their configuration." + METADATA_TRANSFORMER_SUFFIX)
        .expert()
        .checksumFor('snapshot', 'replayer')
        .changeRestriction('impossible'),
    transformerConfigFile: z.string().optional()
        .describe("Path to a JSON file containing transformer configuration." + METADATA_TRANSFORMER_SUFFIX + EXPERT_FILE_SUFFIX)
        .expert()
        .checksumFor('snapshot', 'replayer')
        .changeRestriction('impossible'),
    metadataTransforms: TRANSFORM_PIPELINE.optional()
        .describe("Metadata transform pipeline. Generates the existing transformerConfig inline JSON option.")
        .essential()
        .checksumFor('snapshot', 'replayer')
        .changeRestriction('impossible'),
    enableSourcelessMigrations: z.boolean().default(false).optional()
        .describe("Enable migration of indices that have _source disabled or partially filtered (includes/excludes). " +
            "When enabled, document backfill will reconstruct documents from stored fields and doc_values. " +
            "Without this flag, metadata migration will fail if any selected index has _source disabled or partially filtered.")
        .changeRestriction('impossible'),
    useRecoverySource: z.boolean().default(false).optional()
        .describe("When enabled, treat the _recovery_source stored field (present in ES 7+ / OpenSearch snapshots " +
            "with soft-deletes) as _source. This field is transient and may not be present for all documents, " +
            "so results can be inconsistent. Use only when reconstruction from doc_values and stored fields is insufficient.")
        .expert()
        .changeRestriction('impossible'),
})).describe("Process-level options for the metadata migration command, controlling which metadata is migrated and how it is transformed.");

export const USER_METADATA_WORKFLOW_OPTION_KEYS = getZodKeys(USER_METADATA_WORKFLOW_OPTIONS);
export const USER_METADATA_PROCESS_OPTION_KEYS = getZodKeys(USER_METADATA_PROCESS_OPTIONS);

export const USER_METADATA_OPTIONS = withOtelExportOptions(z.object({
    ...USER_METADATA_WORKFLOW_OPTIONS.shape,
    ...USER_METADATA_PROCESS_OPTIONS.shape,
}).superRefine((data, ctx) => {
    validatePipelineRawConfigConflict(ctx, data, "metadataTransforms", [
        "transformerConfig",
        "transformerConfigBase64",
        "transformerConfigFile"
    ]);
}));

export const RFS_MEMORY_GROWTH_FACTOR = z.number().min(2).default(2);

export const USER_RFS_WORKFLOW_OPTIONS = withScalableServiceValidation(z.object({
    ...scalableServiceWorkflowOptions(
        "RFS document backfill",
        "Initial number of RFS workers. After shard setup, the monitor trims surplus replicas as the remaining work declines." +
            " An explicit maxTotalPods overrides this initial size."
    ).shape,
    podReplicas: scalableServiceWorkflowOptions(
        "RFS document backfill",
        "Number of RFS worker pod replicas. Each replica independently acquires and processes snapshot shards in parallel —" +
            " throughput scales linearly up to the total number of source shards."
    ).shape.podReplicas.essential(),
    minPodReplicas: scalableServiceWorkflowOptions(
        "RFS document backfill",
        "Number of RFS worker pod replicas."
    ).shape.minPodReplicas.expert(),
    jvmArgs: z.string().default("").optional()
        .describe(JVM_ARGS_DESC)
        .expert(),
    loggingConfigurationOverrideConfigMap: z.string().default("").optional()
        .describe(LOGGING_CONFIG_OVERRIDE_DESC)
        .uiHint(K8S_NAME_UI_HINT)
        .externalRef(LOGGING_CONFIG_MAP_EXTERNAL_REF)
        .expert(),
    logLevels: z.object({
        root: LOG_LEVEL.optional().describe(ROOT_LOG_LEVEL_DESC),
        bulkRequestTrace: LOG_LEVEL.optional()
            .describe("Level for the BulkRequestTrace logger (BULK_REQUEST_TRACE_LOG_LEVEL). 'trace' logs every bulk " +
                "request and response, including document contents. Defaults to 'off'."),
        failedRequests: LOG_LEVEL.optional()
            .describe("Level for the pod-local FailedRequestsLogger file (FAILED_REQUESTS_LOGGER_LEVEL). Defaults to 'warn'."),
    }).optional()
        .describe("Log levels for the RFS workers." + LOG_LEVELS_DESC_SUFFIX),
    skipApproval: z.boolean().optional()
        .describe("When true, skips the manual approval gate after the document backfill completes. Useful for automated pipelines where human approval is not needed."),
    useTargetClusterForWorkCoordination: z.boolean().default(false)
        .describe("[Expert] When true, uses the target OpenSearch cluster for RFS work coordination (lease management and shard assignment). " +
            "When false (default), a dedicated single-node OpenSearch coordinator cluster is automatically deployed within the Kubernetes cluster, used for the lifetime of the migration, then torn down on completion. " +
            "Using a dedicated coordinator avoids adding coordination overhead to the target cluster.")
        .expert(),
    resources: z.preprocess((v) => deepmerge(DEFAULT_RESOURCES.RFS, (v ?? {})), RESOURCE_REQUIREMENTS)
        .pipe(RESOURCE_REQUIREMENTS.extend({
            requests: RESOURCE_REQUIREMENTS.shape.requests.extend({
                "ephemeral-storage":
                    RESOURCE_REQUIREMENTS.shape.requests.shape["ephemeral-storage"].describe(
                        "Ephemeral storage for RFS temporary Lucene segments. If omitted, automatically computed as ceil(2.5 * maxShardSizeBytes) to ensure sufficient space for the largest shard."
                    ),
            }),
        }))
        .describe("Kubernetes resource limits and requests for the RFS container. " +
            "Partial overrides are deep-merged with the built-in defaults. " +
            "By default, limits equal requests, giving the pod 'Guaranteed' QoS (least likely to be evicted). " +
            "Setting requests lower than limits results in 'Burstable' QoS. " +
            "Ephemeral storage is auto-calculated from maxShardSizeBytes if not specified.")
        .default(DEFAULT_RESOURCES.RFS)
        .expert(),
    memoryScaling: z.object({
        growthFactor: RFS_MEMORY_GROWTH_FACTOR.optional()
            .describe("[Expert] Multiplier between consecutive memory tiers (minimum and default 2). Tier n's memory is " +
                "resources.requests.memory × growthFactor^n, with the last tier clamped to exactly maxMemory."),
        maxMemory: MEMORY_QUANTITY
            .describe("Upper bound on per-worker memory. Shards that OOM are retried on fleets with " +
                "geometrically more memory up to this value. If a shard still cannot fit here, the " +
                "backfill pauses after runnable shards finish. Raise maxMemory with workflow configure edit, then run " +
                "workflow submit. Must be at least resources.requests.memory."),
    }).optional()
        .describe("Memory-tier scaling for shards that out-size the worker fleet: a worker killed by " +
            "an out-of-memory condition has its shard escalated and re-run on a fleet with more memory, " +
            "growing geometrically from resources.requests.memory by growthFactor up to maxMemory. " +
            "Omitting this block or setting maxMemory to the worker limit uses a single tier. " +
            "Raise the ceiling with workflow configure edit and workflow submit. The ceiling cannot decrease. " +
            "Multiple tiers require equal memory requests and limits."),
    maxTotalPods: z.number().int().min(1).optional()
        .describe("Fleet-wide cap on RFS worker pods ACROSS ALL memory tiers (a maximum, not a constant). " +
            "Pod count is the throughput budget: per-pod load on the target is memory-independent. " +
            "When omitted, a single tier honors manual replica changes and multiple tiers share the podReplicas budget."),
}))
    .describe("Kubernetes deployment-level options for the Reindex From Snapshot (RFS) document backfill.");

export function validateMemoryScaling(
    ctx: z.RefinementCtx,
    data: {
        memoryScaling?: {growthFactor?: number, maxMemory: string},
        resources?: {requests?: {memory?: string}, limits?: {memory?: string}},
    }
) {
    if (data.memoryScaling === undefined) {
        return;
    }
    const requestMemory = data.resources?.requests?.memory;
    const limitMemory = data.resources?.limits?.memory;
    if (requestMemory !== undefined && limitMemory !== undefined
        && parseK8sQuantity(data.memoryScaling.maxMemory) !== parseK8sQuantity(limitMemory)
        && parseK8sQuantity(requestMemory) !== parseK8sQuantity(limitMemory)) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `memoryScaling requires resources requests.memory (${requestMemory}) == limits.memory `
                + `(${limitMemory}): heap sizing follows the limit while scheduling follows the request, so `
                + "letting them diverge would make each tier's memory ambiguous.",
            path: ["memoryScaling"],
        });
    }
    if (requestMemory !== undefined
        && parseK8sQuantity(data.memoryScaling.maxMemory) < parseK8sQuantity(requestMemory)) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `memoryScaling.maxMemory (${data.memoryScaling.maxMemory}) must be at least the starting `
                + `size resources.requests.memory (${requestMemory}).`,
            path: ["memoryScaling", "maxMemory"],
        });
    }
}

export const FAILED_DOCUMENT_STREAM_CONFIG = z.discriminatedUnion("type", [
    z.object({
        type: z.literal("s3")
            .describe("Persist terminal document failures to S3."),
        bucket: z.string().trim().min(1)
            .describe("S3 bucket where documents that can't be written are recorded."),
        prefix: z.string().default("rfs-failed-document-stream/").optional()
            .describe("S3 key prefix. Each RFS run writes under <prefix>/session=<workflow-uid>/. " +
                "Defaults to 'rfs-failed-document-stream/'."),
        region: z.string().optional()
            .describe("AWS region for the S3 bucket. Resolved before submission from this value, the snapshot " +
                "repository, or the deployment default."),
        endpoint: z.string().optional()
            .describe("Optional S3 endpoint override (for example, LocalStack). Resolved before submission from " +
                "this value, the snapshot repository, or the deployment default."),
        maxBufferBytes: z.number().default(67108864).optional()
            .describe("Maximum uncompressed bytes buffered in memory per target index before rotating to a new " +
                "S3 object. Defaults to 67108864 (64 MiB)."),
    }).strict(),
    z.object({
        type: z.literal("disabled")
            .describe("Run without recording terminal document failures."),
    }).strict(),
]).describe("Required destination for terminal document failures. Select S3 storage or explicitly disable " +
    "the failed document stream.");

export const USER_RFS_PROCESS_OPTIONS = withOtelExportOptions(z.object({
    indexAllowlist: z.array(z.string()).default([]).optional()
        .uiHint({kind: 'array', addLabel: 'index pattern'})
        .describe("Filters which indices are migrated by the document backfill (RFS) — evaluated client-side on the snapshot contents after the snapshot has been taken. " +
            "Each entry is either an exact index name or a regex pattern prefixed with 'regex:' (e.g. 'regex:logs-.*'). " +
            "Applies only among indices already captured in the snapshot; to exclude an index from the snapshot itself, use the CreateSnapshot indexAllowlist. " +
            "An empty list includes all non-system indices from the snapshot.")
        .essential()
        .checksumFor('replayer')
        .changeRestriction('impossible'),
    allowLooseVersionMatching: z.boolean().default(true).optional()
        .describe("[Expert] Allows document migration between clusters with non-exact version compatibility. " +
            "Only disable if snapshot parsing issues require strict version matching.")
        .expert()
        .checksumFor('replayer')
        .changeRestriction('impossible'),
    docTransformerConfigBase64: z.string().default("").optional()
        .describe("Base64-encoded JSON transformer configuration." + DOC_TRANSFORMER_SUFFIX)
        .expert()
        .checksumFor('replayer')
        .changeRestriction('impossible'),
    docTransformerConfig: z.string().optional()
        .describe("Inline JSON transformer configuration. Keys are transformer names and values are their configuration." + DOC_TRANSFORMER_SUFFIX)
        .expert()
        .checksumFor('replayer')
        .changeRestriction('impossible'),
    docTransformerConfigFile: z.string().optional()
        .describe("Path to a JSON file containing transformer configuration." + DOC_TRANSFORMER_SUFFIX + EXPERT_FILE_SUFFIX)
        .expert()
        .checksumFor('replayer')
        .changeRestriction('impossible'),
    documentTransforms: TRANSFORM_PIPELINE.optional()
        .describe("Document transform pipeline. Generates the existing docTransformerConfig inline JSON option.")
        .essential()
        .checksumFor('replayer')
        .changeRestriction('impossible'),
    documentsPerBulkRequest: z.number().default(0x7fffffff).optional()
        .describe("Maximum number of documents per bulk indexing request to the target cluster. Lower values reduce per-request latency but increase overhead.")
        .expert(),
    documentsSizePerBulkRequest: z.number().default(10*1024*1024).optional()
        .describe("Maximum aggregate document size in bytes per bulk indexing request. Individual documents larger than this limit are sent as single-document requests. " +
            "5–15 MB works well; keep it at or under the largest request the target accepts: its http.max_content_length, " +
            "or a smaller limit set in front of it.")
        .expert(),
    bulkRequestTraceMaxBytes: z.number().int().nonnegative().default(1024*1024).optional()
        .describe("Maximum request or response body bytes included in each BulkRequestTrace log entry. " +
            "Set to 0 to log complete bodies. The trace contains document contents and can produce logs rapidly. " +
            "Default: 1048576 (1 MiB).")
        .expert(),
    maxDocumentSizeBytes: z.number().int().min(1).optional()
        .describe("Documents bigger than this many bytes are not sent to the target. They are recorded in the failed " +
            "document stream with failureType 'document_too_large' and the backfill moves past them. The limit applies " +
            "to each document body after transformation, or to the original document body when no transform is " +
            "configured. It excludes bulk action metadata and NDJSON separators, so leave room for that overhead " +
            "under the target's request limit. Unset means no limit.")
        .expert()
        .checksumFor('replayer')
        .changeRestriction('impossible'),
    initialLeaseDuration: z.string()
        .regex(ISO_DURATION_PATTERN)
        .default("PT1H").optional()
        .describe("[Expert] ISO 8601 duration for the initial work item lease in the coordination store (e.g. 'PT1H' = 1 hour, 'PT10M' = 10 minutes). " +
            "If a worker fails to complete a shard within this duration, the lease expires and another worker can pick it up, doubling the lease duration on each retry. " +
            "Increase for very large shards (>200GB) to reduce the number of re-downloads per shard needed to complete the migration. " +
            "Safe to change on a running migration: it only affects leases granted after the change.")
        .expert(),
    maxLeaseDuration: z.string()
        .regex(ISO_DURATION_PATTERN)
        .default("P1D").optional()
        .describe("[Expert] ISO 8601 upper bound on a work item lease (e.g. 'P1D' = 1 day). The lease doubles each time " +
            "a shard is picked up again after its lease expired; once the doubled lease would reach this value, it stays " +
            "at this value. Must be at least initialLeaseDuration.")
        .expert(),
    bulkResponseTimeout: z.string()
        .regex(ISO_DURATION_PATTERN)
        .refine(d => (isoDurationSeconds(d) ?? 0) > 0, {message: "bulkResponseTimeout must be positive"})
        .default("PT310S").optional()
        .describe("[Expert] ISO 8601 duration each bulk request waits for its response once sent, before it is retried as " +
            "a request that got no response. The target keeps working on a bulk it has received, so a retry adds a second " +
            "copy of the work; this should outlast the slowest bulk the target completes. The default is just over the " +
            "300 s idle timeout common to load balancers in front of a cluster, so behind one a stuck bulk is answered " +
            "with a 504 first. " +
            "Work coordination and other requests keep their shorter timeout.")
        .expert(),
    maxConnections: z.number().default(10).optional()
        .describe("M, the most bulk requests each RFS worker may have in flight to the target at once (and so the most " +
            "connections it uses for them). The worker's limit L starts at 1: each success while L is in use adds 1 " +
            "(1/L above the threshold), each throttle (429, rejected execution, response timeout) multiplies it by a " +
            "random 0.5-0.7, " +
            "and it stays within [1/32, M]; below 1 the worker paces its one request. So M is the ceiling, not what a " +
            "worker always uses. " +
            "On a running migration, lowering it applies immediately; raising it adds load to the target and needs approval.")
        .expert()
        .gatedOnIncrease(),
    maxShardSizeBytes: z.number().default(80*1024*1024*1024).optional()
        .describe("Expected maximum shard size in bytes. Used to auto-calculate ephemeral storage requirements as ceil(2.5 * maxShardSizeBytes). Set this to match your largest shard to ensure sufficient disk space for Lucene segment processing.")
        .changeRestriction('gated'),
    ...OTEL_EXPORT_OPTIONS,
    serverGeneratedIds: z.enum(["AUTO", "ALWAYS", "NEVER"]).default("AUTO").optional()
        .describe("Controls document ID generation on the target. " +
            "'AUTO': auto-detect serverless TIMESERIES/VECTOR collections and enable server-generated IDs. " +
            "'ALWAYS': always use server-generated IDs (discards source IDs). " +
            "'NEVER': always preserve source document IDs (may fail on serverless TIMESERIES/VECTOR collections).")
        .expert(),
    emitDocType: z.enum(["AUTO", "ON", "OFF"]).default("AUTO").optional()
        .describe("Controls whether the ES _type field is propagated into bulk action-line metadata. " +
            "'AUTO' (default): emit _type only when the source is ES 6 or older AND a document transformer " +
            "is configured (e.g. TypeMappingSanitizationTransformerProvider for multi-type indices). " +
            "'ON': always emit _type. 'OFF': never emit _type.")
        .expert()
        .checksumFor('replayer')
        .changeRestriction('impossible'),
    allowedDocExceptionTypes: z.array(z.string()).default([]).optional()
        .uiHint({kind: 'array', addLabel: 'exception type'})
        .describe("List of document-level exception types to treat as successful operations during bulk migration. " +
            "Documents that fail with these errors are not retried and not counted as failures — they are silently accepted. " +
            "Use this for idempotent migrations where certain errors are expected and harmless. " +
            "For example, set to ['version_conflict_engine_exception'] when migrating into a data stream " +
            "where backing index writes may conflict with existing documents. " +
            "Defaults to empty (all errors are treated as failures). " +
            "See BulkDocErrorTypes for common OpenSearch exception type strings."),
    coordinatorRetryMaxRetries: z.number().default(7).optional()
        .describe("[Expert] Maximum number of retries when marking work items as completed on the coordinator.")
        .expert(),
    coordinatorRetryInitialDelayMs: z.number().default(1000).optional()
        .describe("[Expert] Initial delay in milliseconds for coordinator completion retries. Doubles with each attempt up to coordinatorRetryMaxDelayMs.")
        .expert(),
    coordinatorRetryMaxDelayMs: z.number().default(64000).optional()
        .describe("[Expert] Maximum delay in milliseconds for any single coordinator completion retry.")
        .expert(),
    enableSourcelessMigrations: z.boolean().default(false).optional()
        .describe("Enable migration of indices that have _source disabled or partially filtered (includes/excludes). " +
            "When enabled, documents are reconstructed from stored fields and doc_values instead of _source. " +
            "Without this flag, migration of sourceless indices will fail with an error.")
        .checksumFor('replayer')
        .changeRestriction('impossible'),
    useRecoverySource: z.boolean().default(false).optional()
        .describe("When enabled, treat the _recovery_source stored field (present in ES 7+ / OpenSearch snapshots " +
            "with soft-deletes) as _source. This field is transient and may not be present for all documents, " +
            "so results can be inconsistent. Use only when reconstruction from doc_values and stored fields is insufficient.")
        .expert()
        .checksumFor('replayer')
        .changeRestriction('impossible'),
    failedDocumentStream: FAILED_DOCUMENT_STREAM_CONFIG
        .changeRestriction('gated'),
    positionGapStopword: z.string().default("a").optional()
        .describe("Token used to fill skipped Lucene positions when reconstructing analyzed-text fields from postings. " +
            "ES preserves position increments for stop-word-filtered tokens (e.g. 'i like the tree' with stopword 'the' indexes " +
            "at positions 0,1,3 — position 2 is consumed by 'the' but the term itself is dropped). Without filler the " +
            "reconstructor joins on spaces and OS re-tokenizes the document at consecutive positions [0,1,2], silently " +
            "changing slop / proximity / phrase semantics on migrated documents. The reconstructor splices this token " +
            "into the gap so OS — assumed to have the same token configured as a stopword — re-creates the original " +
            "[0,1,3] postings while indexing. The token MUST be on the target's stopword list or it leaks into search " +
            "results; 'a' is a safe default for the english / standard analyzers. " +
            "Pass an empty string to opt out and fall back to the legacy multi-space behaviour. " +
            "Default: 'a'.")
        .expert()
        .checksumFor('replayer')
        .changeRestriction('impossible'),
})).describe("Process-level options for the RFS document backfill command, controlling indexing behavior, concurrency, and transformations.");

/**
 * Deployment-level S3 defaults read from the cluster (the migrations-default-s3-config ConfigMap) by the
 * submitter/initializer and passed to the config processor as an explicit input. This lets the processor
 * resolve the effective failed-document-stream region/endpoint before MigrationRun.spec is created,
 * instead of RFS discovering them from pod env at runtime.
 */
export const DEPLOYMENT_DEFAULTS_CONFIG = z.object({
    defaultS3Bucket: z.string().optional()
        .describe("Deployment-provisioned default S3 bucket (migrations-default-s3-config BUCKET_NAME). " +
            "Not a fallback for the failed document stream — that bucket must be named explicitly."),
    defaultS3Region: z.string().optional()
        .describe("Deployment-provisioned default AWS region (migrations-default-s3-config AWS_REGION)."),
    defaultS3Endpoint: z.string().optional()
        .describe("Deployment-provisioned default S3 endpoint override, e.g. LocalStack (migrations-default-s3-config ENDPOINT_HTTP)."),
}).describe("Deployment-level S3 defaults resolved before workflow submission.");

export const USER_RFS_WORKFLOW_OPTION_KEYS = getZodKeys(USER_RFS_WORKFLOW_OPTIONS);
export const USER_RFS_PROCESS_OPTION_KEYS = getZodKeys(USER_RFS_PROCESS_OPTIONS);

export const USER_RFS_OPTIONS = withOtelExportOptions(z.object({
    ...USER_RFS_WORKFLOW_OPTIONS.shape,
    ...USER_RFS_PROCESS_OPTIONS.shape,
})
    .superRefine((data, ctx) => {
        validateMinPodReplicas(ctx, data);
        validateMaxLeaseDuration(ctx, data);
        validateMemoryScaling(ctx, data);
        validatePipelineRawConfigConflict(ctx, data, "documentTransforms", [
            "docTransformerConfig",
            "docTransformerConfigBase64",
            "docTransformerConfigFile"
        ]);
    }))
    .transform((data) => {
        const requestEphemeral = data.resources?.requests?.["ephemeral-storage"];
        const userRequestEphemeralStorageBytes = requestEphemeral
            ? parseK8sQuantity(requestEphemeral)
            : undefined;
        const limitsEphemeral = data.resources?.limits?.["ephemeral-storage"];
        const userLimitsEphemeralStorageBytes = limitsEphemeral
            ? parseK8sQuantity(limitsEphemeral)
            : undefined;
        const minimumEphemeralBytes = Math.ceil(2.5 * (data.maxShardSizeBytes??0))

        if (userRequestEphemeralStorageBytes != undefined && userRequestEphemeralStorageBytes < minimumEphemeralBytes) {
            throw new Error(
                `Resource requests for RFS storage of ${userRequestEphemeralStorageBytes} is too low to support maxShardSizeBytes value of ${data.maxShardSizeBytes}.
            Increase to at least ${minimumEphemeralBytes} to support the migration or decrease maxShardSizeBytes`)
        }

        if (userLimitsEphemeralStorageBytes != undefined && userLimitsEphemeralStorageBytes < minimumEphemeralBytes) {
            throw new Error(
                `Resource limits for RFS storage of ${userLimitsEphemeralStorageBytes} is too low to support maxShardSizeBytes value of ${data.maxShardSizeBytes}.
            Increase to at least ${minimumEphemeralBytes} to support the migration or decrease maxShardSizeBytes`)
        }

        // pick the larger of (user, minimum); if neither present fall back to minimum
        const reqBytes = Math.max(userRequestEphemeralStorageBytes ?? 0, minimumEphemeralBytes);
        // ensure limits >= requests; if user set a higher limit, keep it
        const limBytes = Math.max(userLimitsEphemeralStorageBytes ?? 0, reqBytes);

        return deepmerge(
            data,
            {
                resources: {
                    requests: { "ephemeral-storage": Math.ceil(reqBytes / 1024) + "Ki" },
                    limits: { "ephemeral-storage": Math.ceil(limBytes / 1024) + "Ki" },
                },
            },
        );
});

export const KAFKA_CLUSTER_CREATION_CONFIG = z.preprocess(
    (value) => deepmerge(DEFAULT_AUTO_CREATE_KAFKA, (value ?? {}), {arrayMerge: replaceArrayMerge}),
    z.object({
        auth: KAFKA_AUTO_CREATE_AUTH_CONFIG.optional()
            .describe("Workflow-owned Kafka client auth for auto-created Strimzi clusters. "
                + "If omitted, transform-time resolution defaults workflow-managed Kafka to "
                + "`scram-sha-512` over its TLS listener as the secure-by-default policy. This default is intentionally "
                + "resolved outside the deep-merged Strimzi object defaults so auth policy can change "
                + "without being hidden inside the structural Kafka/NodePool/Topic default merge.")
            .effectiveDefault({
                label: "scram-sha-512",
                value: {type: "scram-sha-512"},
                description: "Omitting this field uses workflow-managed Kafka SCRAM-SHA-512 authentication over TLS.",
            })
            .expert(),
        // Intended contract: users provide Strimzi-shaped partial Kafka.spec values and
        // initialization deep-merges them with the baseline defaults above.
        //
        // Current limitation: some workflow templates still render selected nested
        // Strimzi fields explicitly instead of passing the merged subtree through
        // verbatim, because Argo resource-manifest rendering has proven unreliable
        // for certain whole-object injections. That means new Strimzi fields may
        // require workflow-template updates before they can flow end to end.
        //
        // Future direction: move Strimzi resource application onto a rendering/apply
        // path that can preserve full merged subtrees without unpacking them into
        // explicit Argo parameters, restoring better fidelity as Strimzi evolves.
        clusterSpecOverrides: GENERIC_JSON_OBJECT.optional()
            .describe("Optional overrides merged into the generated Strimzi Kafka.spec. " +
                "Workflow-managed fields such as resource names, required listeners, and workflow-owned auth settings may be overwritten by the workflow.")
            .expert(),
        nodePoolSpecOverrides: GENERIC_JSON_OBJECT.optional()
            .describe("Optional overrides merged into the generated Strimzi KafkaNodePool.spec. " +
                "Workflow-managed fields such as cluster labels may be overwritten by the workflow.")
            .expert(),
    }).describe("Workflow-managed Strimzi Kafka cluster creation. Structural defaults for broker and node-pool settings are deep-merged here, while the auth default is resolved separately during transform-time policy application.")
);

const KAFKA_TOPIC_SPEC_OVERRIDES = GENERIC_JSON_OBJECT.superRefine((value, ctx) => {
    for (const field of ["partitions", "replicas"] as const) {
        const candidate = value[field];
        if (
            candidate !== undefined
            && (
                typeof candidate !== "number"
                || !Number.isInteger(candidate)
                || candidate < 1
            )
        ) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `${field} must be an integer greater than or equal to 1.`,
                path: [field],
            });
        }
    }
});

export const KAFKA_TOPIC_CONFIG = z.object({
    specOverrides: KAFKA_TOPIC_SPEC_OVERRIDES.optional()
        .describe("Optional overrides merged into this generated Strimzi KafkaTopic.spec. Configure partitions, replicas, retention, segment size, and other Kafka topic settings here.")
        .expert(),
}).describe("An explicitly declared Kafka topic belonging to this cluster.");

export const KAFKA_TOPICS_MAP = z.record(
    z.string().regex(K8S_NAMING_PATTERN),
    KAFKA_TOPIC_CONFIG,
).default({}).optional()
    .describe("Kafka topics declared for this cluster. Each key is a topic name and each value can override that topic's Strimzi KafkaTopic.spec.")
    .uiHint({
        kind: 'record',
        addLabel: 'Kafka topic',
        keyFormat: 'k8s-name',
        keyPattern: K8S_NAMING_PATTERN.source,
        message: "Use a valid Kubernetes DNS name for the Kafka topic.",
        definitionCollection: KAFKA_TOPIC_DEFINITION_COLLECTION,
    });

export const KAFKA_CLUSTER_CONFIG = z.union([
    z.object({
        existing: KAFKA_EXISTING_CLUSTER_CONFIG,
        topics: KAFKA_TOPICS_MAP,
    }).strict()
        .describe("Use an existing Kafka cluster by providing connection details."),
    z.object({
        autoCreate: KAFKA_CLUSTER_CREATION_CONFIG,
        topics: KAFKA_TOPICS_MAP,
    }).strict()
        .describe("Auto-create a new Strimzi Kafka cluster with the specified configuration. " +
            "The cluster bootstrap service is available at '<clusterName>-kafka-bootstrap.<namespace>:9092'.")
]).describe("Kafka cluster configuration: either auto-create a new Strimzi cluster or connect to an existing one.");

export const KAFKA_CLUSTERS_MAP = z.record(z.string().regex(K8S_NAMING_PATTERN), KAFKA_CLUSTER_CONFIG)
    .describe("Map of explicitly configured Kafka clusters. Keys become Kubernetes resource names and must be valid DNS labels. Capture configurations must reference one of these entries.")
    .uiHint({
        kind: 'record',
        addLabel: 'Kafka cluster',
        keyFormat: 'k8s-name',
        keyPattern: K8S_NAMING_PATTERN.source,
        message: "Use a valid Kubernetes DNS name for the Kafka cluster.",
        resourceCollection: KAFKA_RESOURCE_COLLECTION,
    });

export const HTTP_AUTH_BASIC = z.object({
    basic: z.object({
        secretName: z.string().regex(K8S_NAMING_PATTERN)
            .describe("Name of a Kubernetes Secret containing 'username' and 'password' keys for HTTP Basic authentication.")
            .uiHint(K8S_NAME_UI_HINT)
            .externalRef({
                ...kubernetesResourceRef({
                    purpose: 'http-basic-auth',
                    displayName: 'HTTP Basic Auth Secret',
                    description: "Kubernetes Secret containing 'username' and 'password' keys for HTTP Basic authentication.",
                    resourceTypes: [CORE_V1_SECRET],
                    matchProfiles: ['http-basic-auth-secret'],
                }),
                create: {
                    label: 'HTTP Basic Auth Secret',
                    fields: [
                        {
                            name: 'secretName',
                            label: 'Secret name',
                            input: 'name',
                            required: true,
                            validationIds: ['k8s-name'],
                        },
                        {
                            name: 'username',
                            label: 'Username',
                            input: 'text',
                            required: true,
                            validationIds: ['non-empty'],
                        },
                        {
                            name: 'password',
                            label: 'Password',
                            input: 'password',
                            required: true,
                            validationIds: ['non-empty'],
                            confirm: true,
                        },
                    ],
                    output: {
                        kind: 'Secret',
                        type: 'kubernetes.io/basic-auth',
                        stringData: {
                            username: {fromField: 'username'},
                            password: {fromField: 'password'},
                        },
                    },
                    apply: {
                        target: 'scalarName',
                        nameField: 'secretName',
                    },
                },
            })
    })
}).describe("HTTP Basic authentication using credentials from a Kubernetes Secret.");

export const HTTP_AUTH_SIGV4 = z.object({
    sigv4: z.object({
        region: z.string()
            .describe("AWS region for SigV4 request signing (e.g. 'us-east-1')."),
        service: z.string().default("es").optional()
            .describe("AWS service name for SigV4 signing. Use 'es' for Amazon OpenSearch Service or 'aoss' for OpenSearch Serverless."),
    })
}).describe("AWS SigV4 request signing authentication. Uses the pod's IAM role credentials via EKS Pod Identity.");

export const HTTP_AUTH_MTLS = z.object({
    mtls: z.object({
        caCert: z.string()
            .describe("PEM-encoded CA certificate or path to CA certificate file for verifying the server's TLS certificate."),
        clientSecretName: z.string()
            .describe("Name of a Kubernetes TLS Secret containing the client certificate and private key for mutual TLS authentication.")
            .uiHint(K8S_NAME_UI_HINT)
    })
}).describe("Mutual TLS (mTLS) authentication using client certificates.");

export const CLUSTER_VERSION_PATTERN = /^(?:ES [125678]|OS [123]|SOLR [6789])(?:\.[0-9]+)+$/;
export const CLUSTER_VERSION_STRING = z.string().regex(CLUSTER_VERSION_PATTERN)
    .describe("Cluster version string in '<ENGINE> <VERSION>' format. Supported engines: 'ES' (Elasticsearch) versions 1, 2, 5, 6, 7, 8; 'OS' (OpenSearch) versions 1, 2, 3; 'SOLR' (Apache Solr) versions 6, 7, 8, 9. Examples: 'ES 7.10.2', 'OS 2.11.0', 'SOLR 9.7.0', 'SOLR 6.6.0'.")
    .uiHint({
        kind: 'text',
        format: 'cluster-version',
        pattern: CLUSTER_VERSION_PATTERN.source,
        message: "Use '<ENGINE> <VERSION>', such as 'ES 7.10.2', 'OS 2.11.0', or 'SOLR 9.7.0'.",
        examples: ['ES 7.10.2', 'OS 2.11.0', 'SOLR 9.7.0'],
    });

export const CLUSTER_CONFIG = z.object({
    endpoint:  z.string().regex(new RegExp(OPTIONAL_HTTP_ENDPOINT_PATTERN)).default("").optional()
        .describe("HTTP(S) endpoint URL for the cluster (e.g. 'https://my-cluster:9200/'). Leave empty if the cluster is not directly accessible or will be accessed through a proxy.")
        .uiHint(OPTIONAL_HTTP_ENDPOINT_UI_HINT),
    allowInsecure: z.boolean().default(false).optional()
        .describe("When true, disables TLS certificate verification when connecting to the cluster. Use only for development or self-signed certificates."),
    authConfig: z.union([HTTP_AUTH_BASIC, HTTP_AUTH_SIGV4, HTTP_AUTH_MTLS]).optional()
        .describe("Authentication configuration for connecting to the cluster. Supports HTTP Basic (Kubernetes Secret), AWS SigV4, or mutual TLS."),
}).describe("Base connection configuration for an Elasticsearch or OpenSearch cluster.");

export const TARGET_CLUSTER_CONFIG = CLUSTER_CONFIG.extend({
    endpoint:  z.string().regex(new RegExp(HTTP_ENDPOINT_PATTERN))
        .describe("HTTP(S) endpoint URL for the target cluster (e.g. 'https://target-cluster:9200/'). Required for target clusters.")
        .uiHint(HTTP_ENDPOINT_UI_HINT),
    collectionRouted: z.boolean().optional()
        .describe("Set to true when the endpoint is an OpenSearch Serverless per-account endpoint (<account-id>.aoss.<region>.on.aws), " +
            "which selects the collection from a request header. Requires SigV4 auth with service 'aoss', and every snapshot migration " +
            "to this target must define staticCollectionRouting or regexCollectionRouting. " +
            "A replayer to this target needs a request transform that adds the x-amz-aoss-collection-name header. " +
            "Migration console cluster commands don't send the collection header, so most of them don't work against this target."),
}).describe("Connection configuration for a target OpenSearch cluster. Extends the base cluster config with a required endpoint.");

export const SOURCE_CLUSTER_REPOS_RECORD =
    z.record(z.string(), REPO_CONFIG)
    .uiHint({
        kind: 'record',
        addLabel: 'snapshot repository',
        definitionCollection: SNAPSHOT_REPOSITORY_DEFINITION_COLLECTION,
    })
    .describe("Map of snapshot repository names to their backing-store configurations. Keys are the repository names as registered in the source cluster. Each value's repoPathUri scheme determines the backend (s3://, gs://, or azure://).");

export const ELASTICSEARCH_SOURCE_CLUSTER_REPOS_RECORD =
    z.record(SNAPSHOT_REPOSITORY_NAME, REPO_CONFIG)
    .uiHint({
        kind: 'record',
        addLabel: 'snapshot repository',
        keyPattern: SNAPSHOT_REPOSITORY_NAME_PATTERN.source,
        message: SNAPSHOT_REPOSITORY_NAME_MESSAGE,
        definitionCollection: SNAPSHOT_REPOSITORY_DEFINITION_COLLECTION,
    })
    .describe("Map of Elasticsearch/OpenSearch snapshot repository names to their backing-store configurations. Keys must follow the repository naming rules enforced by Elasticsearch and OpenSearch.");

export const CAPTURE_CONFIG = z.object({
    kafka: z.string().regex(K8S_NAMING_PATTERN)
        .describe("Label of the Kafka cluster to use for captured traffic. Must match a key in traffic.kafkaClusters.")
        .uiHint({
            kind: 'reference',
            sourcePath: ['traffic', 'kafkaClusters'],
            message: "Choose a configured Kafka cluster.",
        }),
    kafkaTopic: z.string().regex(K8S_NAMING_PATTERN)
        .describe("Kafka topic that receives captured traffic. It must be explicitly defined under the selected traffic.kafkaClusters entry.")
        .uiHint({
            kind: 'reference',
            sourcePathTemplate: [
                'traffic',
                'kafkaClusters',
                {valueFrom: ['..', 'kafka']},
                'topics',
            ],
            createReference: {
                label: "Create topic for this proxy",
                valueFromPathSegmentFromEnd: 2,
                description: "Add an explicit topic to the selected Kafka cluster and use it for this capture proxy.",
            },
            message: "Choose a topic from the selected Kafka cluster or create one for this proxy.",
        }),
    source: z.string()
        .describe("Name of the source cluster this proxy sits in front of. Must match a key in sourceClusters.")
        .uiHint({
            kind: 'reference',
            sourcePath: ['sourceClusters'],
            message: "Choose one source cluster from sourceClusters.",
        }),
    skipApproval: z.boolean().optional()
        .describe("When true, skips the manual approval gate after this proxy is configured and ready."),
    proxyConfig: USER_PROXY_OPTIONS
        .describe("Configuration for the capture proxy deployment and process options.")
}).describe("Configuration for a single capture proxy instance, including its Kafka topic and source cluster binding.");

export const S3_CAPTURED_TRAFFIC_SOURCE = z.object({
    s3Uri: z.string()
        .regex(/^s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\/.+\.proto\.gz$/)
        .describe("S3 URI of a gzipped traffic export produced by kafkaExport.sh. Format must be 's3://BUCKET/PATH/<file>.proto.gz'."),
    awsRegion: z.string()
        .describe("AWS region of the S3 bucket holding the export."),
    endpoint: z.string().regex(OPTIONAL_STORAGE_ENDPOINT_PATTERN).default("").optional()
        .describe("Override the S3 endpoint URL. Supports http://, https://, localstack://, and localstacks:// schemes. " +
            "LocalStack endpoints are automatically resolved to IP addresses during config transformation.")
        .expert(),
    kafka: z.string().regex(K8S_NAMING_PATTERN)
        .describe("Label of the Kafka cluster to load captured traffic into. Must match a key in traffic.kafkaClusters.")
        .uiHint({
            kind: 'reference',
            sourcePath: ['traffic', 'kafkaClusters'],
            message: "Choose a configured Kafka cluster.",
        }),
    kafkaTopic: z.string().regex(K8S_NAMING_PATTERN)
        .describe("Kafka topic to load this captured traffic into. It must be explicitly defined under the selected traffic.kafkaClusters entry.")
        .uiHint({
            kind: 'reference',
            sourcePathTemplate: [
                'traffic',
                'kafkaClusters',
                {valueFrom: ['..', 'kafka']},
                'topics',
            ],
            createReference: {
                label: "Create topic for this captured traffic",
                valueFromPathSegmentFromEnd: 2,
                description: "Add an explicit topic to the selected Kafka cluster and use it for this captured-traffic source.",
            },
            message: "Choose a topic from the selected Kafka cluster or create one for this captured traffic.",
        }),
    sourceLabel: z.string()
        .describe("Label of the source cluster this dump was originally captured from. " +
            "Used for resource labeling. Does NOT need to match a sourceClusters key " +
            "(the original source may be long gone by the time the dump is replayed)."),
}).describe("Configuration for a one-time load of a previously captured traffic archive from S3 onto a Kafka topic. " +
    "When set, the workflow does NOT stand up a CaptureProxy — replay reads from the loaded topic directly. " +
    "The loader runs once per CapturedTraffic resource: re-runs are blocked by the resource lifecycle, " +
    "and changing the s3Uri requires deleting the CapturedTraffic resource and re-running the workflow.");

export const SNAPSHOT_MIGRATION_FILTER = z.object({
    source: z.string()
        .describe("Name of the source cluster. Must match a key in sourceClusters.")
        .uiHint({
            kind: 'reference',
            sourcePath: ['sourceClusters'],
            message: "Choose one source cluster from sourceClusters.",
        }),
    snapshot: z.string()
        .describe("Name of the snapshot or backup. Must match a key in the source cluster's snapshotInfo.snapshots or snapshotInfo.backups.")
        .uiHint({
            kind: 'reference',
            sourcePathTemplate: [
                'sourceClusters',
                {valueFrom: ['..', 'source']},
                'snapshotInfo',
                'snapshots',
            ],
            allowCustom: true,
            message: "Choose a snapshot defined under the selected source cluster's snapshotInfo.snapshots, or enter a backup name from snapshotInfo.backups.",
        })
}).describe("Reference to a specific snapshot from a specific source cluster, used to express dependencies.");

export const REPLAYER_CONFIG = z.object({
    fromCapturedTraffic: z.string()
        .describe("Name of the captured-traffic source to replay from. Must match a key in either traffic.proxies (live capture) or traffic.s3Sources (pre-recorded S3 dump).")
        .uiHint({
            kind: 'reference',
            sourcePaths: [
                ['traffic', 'proxies'],
                ['traffic', 's3Sources'],
            ],
            message: "Choose one captured-traffic source from traffic.proxies or traffic.s3Sources.",
        }),
    toTarget: z.string()
        .describe("Name of the target cluster to replay traffic to. Must match a key in targetClusters.")
        .uiHint({
            kind: 'reference',
            sourcePath: ['targetClusters'],
            message: "Choose one target cluster from targetClusters.",
        }),
    dependsOnSnapshotMigrations: z.array(SNAPSHOT_MIGRATION_FILTER).default([]).optional()
        .describe("List of snapshot migrations that must complete before this replayer starts. Ensures data consistency when replaying traffic that depends on backfilled data.")
        .essential(),
    replayerConfig: USER_REPLAYER_OPTIONS.optional()
        .describe("Optional replayer configuration overrides. If omitted, replayer runs with schema defaults.")
}).describe("Configuration for a single traffic replayer instance, binding a captured-traffic source (live proxy or S3 dump) to a target cluster.");

export const TRAFFIC_CONFIG = z.object({
    kafkaClusters: KAFKA_CLUSTERS_MAP.default({}).optional()
        .describe("Kafka cluster configurations for live traffic capture/replay. Each entry explicitly defines an auto-created or external Kafka cluster referenced by proxies and S3 captured traffic sources via 'kafka'."),
    proxies: z.record(z.string().regex(K8S_NAMING_PATTERN), CAPTURE_CONFIG).default({}).optional()
        .describe("Map of proxy names to their live-capture configurations. Keys become the Kubernetes Service names and must be valid DNS labels.")
        .uiHint({
            kind: 'record',
            addLabel: 'capture proxy',
            keyFormat: 'k8s-name',
            keyPattern: K8S_NAMING_PATTERN.source,
            message: "Use a valid Kubernetes DNS name for the capture proxy.",
            resourceCollection: CAPTURE_PROXY_RESOURCE_COLLECTION,
        }),
    s3Sources: z.record(z.string().regex(K8S_NAMING_PATTERN), S3_CAPTURED_TRAFFIC_SOURCE).default({}).optional()
        .describe("[Expert] Optional map of pre-recorded traffic source names to their S3 archive configurations. " +
            "Each entry triggers a one-time load from S3 onto a Kafka topic; no live capture proxy is created. " +
            "Keys must not collide with traffic.proxies keys (replayer.fromCapturedTraffic resolves across both maps).")
        .uiHint({
            kind: 'record',
            addLabel: 'optional S3 archive source (no capture proxy)',
            keyFormat: 'k8s-name',
            keyPattern: K8S_NAMING_PATTERN.source,
            message: "Use a valid Kubernetes DNS name for the optional S3 archive source.",
            resourceCollection: S3_SOURCE_RESOURCE_COLLECTION,
        })
        .expert(),
    replayers: z.record(z.string().regex(K8S_NAMING_PATTERN), REPLAYER_CONFIG).default({}).optional()
        .describe("Map of replayer names to their replay configurations. Each replayer consumes from a Kafka topic and replays to a target cluster.")
        .uiHint({
            kind: 'record',
            addLabel: 'traffic replay',
            keyFormat: 'k8s-name',
            keyPattern: K8S_NAMING_PATTERN.source,
            message: "Replay names become Kubernetes TrafficReplay resource names and must use lower-case RFC 1123 syntax.",
            resourceCollection: TRAFFIC_REPLAY_RESOURCE_COLLECTION,
        })
}).superRefine((data, ctx) => {
    const proxies = data.proxies ?? {};
    const s3Sources = data.s3Sources ?? {};
    for (const name of Object.keys(s3Sources)) {
        if (name in proxies) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `Name '${name}' is used in both traffic.proxies and traffic.s3Sources. Each captured-traffic source must have a unique name.`,
                path: ['s3Sources', name]
            });
        }
    }
    // Two captured-traffic sources cannot land in the same explicitly declared
    // Kafka topic on the same cluster.
    // Without this, two producers would share one topic — any replayer reading
    // that topic would interleave records from both, with no way to tell them
    // apart, and `kafkaImport.sh`-style reloads would write into a topic the
    // proxy is also feeding.
    type Origin = { kind: 'proxy' | 's3Source'; name: string };
    const claims = new Map<string, Origin>();
    const originPath = (origin: Origin) => (
        origin.kind === 'proxy' ? 'proxies' : 's3Sources'
    );
    const recordClaim = (cluster: string, topic: string, origin: Origin, path: (string | number)[]) => {
        const key = `${cluster}\0${topic}`;
        const existing = claims.get(key);
        if (existing) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `traffic.${originPath(origin)}['${origin.name}'] targets kafka cluster '${cluster}' topic '${topic}', which is already claimed by traffic.${originPath(existing)}['${existing.name}']. Each (kafka cluster, topic) tuple must have at most one producer.`,
                path
            });
        } else {
            claims.set(key, origin);
        }
    };
    for (const [name, p] of Object.entries(proxies)) {
        recordClaim(p.kafka, p.kafkaTopic, { kind: 'proxy', name }, ['proxies', name, 'kafkaTopic']);
    }
    for (const [name, s3] of Object.entries(s3Sources)) {
        recordClaim(s3.kafka, s3.kafkaTopic, { kind: 's3Source', name }, ['s3Sources', name, 'kafkaTopic']);
    }
    for (const [name, rc] of Object.entries(data.replayers ?? {})) {
        const inProxies = rc.fromCapturedTraffic in proxies;
        const inS3 = rc.fromCapturedTraffic in s3Sources;
        if (!inProxies && !inS3) {
            const available = [...Object.keys(proxies), ...Object.keys(s3Sources)];
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `Replayer '${name}' references unknown captured-traffic source '${rc.fromCapturedTraffic}'. Available (proxies + s3Sources): ${available.join(', ')}`,
                path: ['replayers', name, 'fromCapturedTraffic']
            });
        }
    }
});

export const ELASTICSEARCH_EXTERNALLY_MANAGED_SNAPSHOT = z.object({
    externallyManagedSnapshotName: z.string()
        .describe("Name of a pre-existing snapshot in the source cluster's repository. The workflow will use this snapshot directly without creating a new one."),
}).describe("Reference to an Elasticsearch/OpenSearch snapshot that was created outside of this migration workflow.");

export const ELASTICSEARCH_GENERATE_SNAPSHOT = z.object({
    createSnapshotConfig: USER_CREATE_SNAPSHOT_OPTIONS
        .describe("Configuration for creating a new Elasticsearch/OpenSearch snapshot of the source cluster."),
}).describe("Configuration to create a new Elasticsearch/OpenSearch snapshot of the source cluster as part of the migration workflow.");

export const ELASTICSEARCH_SNAPSHOT_NAME_CONFIG = z.union([
    ELASTICSEARCH_EXTERNALLY_MANAGED_SNAPSHOT, ELASTICSEARCH_GENERATE_SNAPSHOT
]).describe("Elasticsearch/OpenSearch snapshot source: either reference an existing snapshot or configure creation of a new one.");

export const ELASTICSEARCH_DYNAMIC_SNAPSHOT_CONFIG = z.object({
    config: ELASTICSEARCH_SNAPSHOT_NAME_CONFIG
        .describe("Elasticsearch/OpenSearch snapshot configuration: either an externally managed snapshot name or settings to create a new snapshot."),
    repoName: SNAPSHOT_REPOSITORY_NAME
        .describe("Name of the Elasticsearch/OpenSearch snapshot repository. Must match a key in the source cluster's snapshotInfo.repos.")
        .uiHint({
            kind: 'reference',
            sourcePathTemplate: [
                'sourceClusters',
                {pathSegmentFromEnd: 5},
                'snapshotInfo',
                'repos',
            ],
            message: "Choose a repository defined under this source cluster's snapshotInfo.repos.",
        })
}).describe("An Elasticsearch/OpenSearch snapshot configuration bound to a specific repository.");

export const ELASTICSEARCH_SNAPSHOT_CONFIGS_MAP = z.record(
    z.string(),
    ELASTICSEARCH_DYNAMIC_SNAPSHOT_CONFIG
).uiHint({
    kind: 'record',
    addLabel: 'source snapshot',
    definitionCollection: SOURCE_SNAPSHOT_DEFINITION_COLLECTION,
}).describe("Map of snapshot names to their configurations. Keys are used as labels and in snapshot name generation.");

export const ELASTICSEARCH_SNAPSHOT_INFO = z.object({
    repos: ELASTICSEARCH_SOURCE_CLUSTER_REPOS_RECORD.optional()
        .describe("Elasticsearch/OpenSearch snapshot repositories registered with the source cluster."),
    snapshots: ELASTICSEARCH_SNAPSHOT_CONFIGS_MAP
        .describe("Elasticsearch/OpenSearch snapshots to use or create for this source cluster."),
    serializeSnapshotCreation: z.boolean().optional()
        .describe("Controls whether snapshot creations for this source run one-at-a-time or in parallel. " +
            "When true, all snapshot creations share a single semaphore so only one runs at any given time; " +
            "when false, each snapshot can run in parallel with others for this source. " +
            "When omitted, defaults to true for legacy sources (ES 1-7, OS 1) and false for modern sources (ES 8+, OS 2+). " +
            "Set explicitly to override the version-based default. " +
            "Common reason to force true on a modern source: the cluster only supports one snapshot at a time for the indices being captured " +
            "(for example, OpenSearch UltraWarm indices, which only allow a single index per snapshot and cannot be snapshotted concurrently).")
        .expert()
}).describe("Elasticsearch/OpenSearch snapshot repository and snapshot configuration for a source cluster.");

const SOLR_BACKUP_PROCESS_OPTIONS = {
    collectionAllowlist: SOLR_COLLECTION_ALLOWLIST,
    topology: SOLR_TOPOLOGY_OPTION,
    ...OTEL_EXPORT_OPTIONS,
    jvmArgs: z.string().default("").optional()
        .describe(JVM_ARGS_DESC)
        .expert(),
    loggingConfigurationOverrideConfigMap: z.string().default("").optional()
        .describe(LOGGING_CONFIG_OVERRIDE_DESC)
        .expert(),
} as const;

export const SOLR_CREATE_BACKUP_OPTIONS = withOtelExportOptions(z.object({
    snapshotPrefix: z.string().default("").optional()
        .describe("Prefix for auto-generated Solr backup names. When set, the backup name is '<snapshotPrefix>_<uniqueId>'. When empty, defaults to '<sourceLabel>_<uniqueId>'.")
        .expert(),
    ...SOLR_BACKUP_PROCESS_OPTIONS,
})).describe("Configuration for creating a new Solr backup as part of the migration workflow.");

export const SOLR_CREATE_BACKUP_CONFIG = z.object({
    repoName: z.string()
        .describe("Name of the Solr backup repository. Must match a key in the source cluster's snapshotInfo.repos.")
        .uiHint({
            kind: 'reference',
            sourcePathTemplate: [
                'sourceClusters',
                {pathSegmentFromEnd: 5},
                'snapshotInfo',
                'repos',
            ],
            message: "Choose a repository defined under this source cluster's snapshotInfo.repos.",
        }),
    createBackupConfig: SOLR_CREATE_BACKUP_OPTIONS
        .describe("Configuration for creating a new Solr backup of the source cluster."),
}).describe("Configuration to create a new Solr backup of the source cluster as part of the migration workflow.");

export const SOLR_EXTERNAL_BACKUP_CONFIG = withOtelExportOptions(z.object({
    externalBackupName: z.string()
        .describe("Name of a pre-existing Solr backup in the configured repository. The workflow prepares and validates this backup before metadata and document migration."),
    repoName: z.string()
        .describe("Name of the Solr backup repository. Must match a key in the source cluster's snapshotInfo.repos.")
        .uiHint({
            kind: 'reference',
            sourcePathTemplate: [
                'sourceClusters',
                {pathSegmentFromEnd: 5},
                'snapshotInfo',
                'repos',
            ],
            message: "Choose a repository defined under this source cluster's snapshotInfo.repos.",
        }),
    ...SOLR_BACKUP_PROCESS_OPTIONS,
})).describe("Externally-managed Solr backup configuration. Solr backups are prepared and validated automatically; collectionAllowlist scopes the collections/cores to validate and migrate.");

export const SOLR_BACKUP_CONFIG = z.union([
    SOLR_EXTERNAL_BACKUP_CONFIG,
    SOLR_CREATE_BACKUP_CONFIG,
]).describe("Solr backup source: either reference an existing backup or configure creation of a new one.");

export const SOLR_BACKUPS_MAP = z.record(
    z.string(),
    SOLR_BACKUP_CONFIG
).uiHint({
    kind: 'record',
    addLabel: 'source backup',
    definitionCollection: SOURCE_BACKUP_DEFINITION_COLLECTION,
}).describe("Map of Solr backup labels to their configurations. Keys are used as labels and in backup name generation.");

export const SOLR_SNAPSHOT_INFO = z.object({
    repos: SOURCE_CLUSTER_REPOS_RECORD.optional()
        .describe("Solr backup repositories registered with the source cluster."),
    backups: SOLR_BACKUPS_MAP
        .describe("Solr backups to use or create for this source cluster."),
    serializeSnapshotCreation: z.boolean().optional()
        .describe("Controls whether Solr backup creation or prepare/validation steps for this source run one-at-a-time or in parallel. When omitted, defaults are version-based.")
        .expert()
}).describe("Solr backup repository and backup configuration for a source cluster.");

export const SNAPSHOT_INFO = z.union([
    ELASTICSEARCH_SNAPSHOT_INFO,
    SOLR_SNAPSHOT_INFO
]).describe("Source-specific snapshot or backup configuration for a source cluster.");

type SnapshotInfo = z.infer<typeof SNAPSHOT_INFO>;
type SnapshotInfoEntry = {
    repoName?: string;
    config?: z.infer<typeof ELASTICSEARCH_SNAPSHOT_NAME_CONFIG>;
};
type SnapshotInfoVariant = {
    kind: string;
    itemKey: string;
    allowedSourceDescription: string;
    matchesSnapshotInfo: (snapshotInfo: SnapshotInfo) => boolean;
    matchesSourceVersion: (version: unknown) => boolean;
    entries: (snapshotInfo: SnapshotInfo) => Record<string, SnapshotInfoEntry>;
};

function isSolrVersion(version: unknown): boolean {
    return typeof version === "string" && version.startsWith("SOLR ");
}

function isElasticsearchVersion(version: unknown): boolean {
    return typeof version === "string" && (version.startsWith("ES ") || version.startsWith("OS "));
}

const SNAPSHOT_INFO_VARIANTS: readonly SnapshotInfoVariant[] = [
    {
        kind: "elasticsearch",
        itemKey: "snapshots",
        allowedSourceDescription: "Elasticsearch/OpenSearch-style snapshot sources",
        matchesSnapshotInfo: (snapshotInfo) => "snapshots" in snapshotInfo,
        matchesSourceVersion: isElasticsearchVersion,
        entries: (snapshotInfo) => "snapshots" in snapshotInfo ? snapshotInfo.snapshots : {},
    },
    {
        kind: "solr",
        itemKey: "backups",
        allowedSourceDescription: "Solr sources (version 'SOLR ...')",
        matchesSnapshotInfo: (snapshotInfo) => "backups" in snapshotInfo,
        matchesSourceVersion: isSolrVersion,
        entries: (snapshotInfo) => "backups" in snapshotInfo
            ? Object.fromEntries(
                Object.entries(snapshotInfo.backups).map(([name, backup]) => [
                    name,
                    {repoName: backup.repoName}
                ])
            )
            : {},
    },
];

function snapshotInfoVariant(snapshotInfo: SnapshotInfo | undefined): SnapshotInfoVariant | undefined {
    if (!snapshotInfo) return undefined;
    return SNAPSHOT_INFO_VARIANTS.find(variant => variant.matchesSnapshotInfo(snapshotInfo));
}

function snapshotInfoRepoNames(snapshotInfo: SnapshotInfo | undefined): Record<string, z.infer<typeof REPO_CONFIG>> | undefined {
    return snapshotInfo?.repos;
}

function snapshotInfoEntries(snapshotInfo: SnapshotInfo | undefined): Record<string, SnapshotInfoEntry> {
    if (!snapshotInfo) return {};
    return snapshotInfoVariant(snapshotInfo)?.entries(snapshotInfo) ?? {};
}

function snapshotRequiresSourceEndpoint(snapshotInfo: SnapshotInfo | undefined, snapshotName: string): boolean {
    if (!snapshotInfo) return false;
    if ("snapshots" in snapshotInfo) {
        const snapshot = snapshotInfo.snapshots[snapshotName];
        return snapshot?.config !== undefined && "createSnapshotConfig" in snapshot.config;
    }
    // Solr's external-backup import path still contacts the source to capture its live schema.
    return snapshotInfo.backups[snapshotName] !== undefined;
}

const AWS_MANAGED_ENDPOINT_PATTERN = /(?:\.es\.amazonaws\.com|\.aos\.[a-z0-9-]+\.on\.aws)(?::\d+)?(?:\/)?$/i;

export const SOURCE_CLUSTER_CONFIG = CLUSTER_CONFIG.extend({
    version: CLUSTER_VERSION_STRING,
    solrContextPath: SOLR_CONTEXT_PATH_OPTION.expert(),
    snapshotInfo: SNAPSHOT_INFO.optional()
        .essential()
        .describe("Source-specific snapshot or backup configuration for this source cluster. Required if any snapshot-based migrations reference this source.")
}).describe("Connection and snapshot configuration for a source cluster.").superRefine((data, ctx) => {
    const snapshotVariant = snapshotInfoVariant(data.snapshotInfo);
    const repos = snapshotInfoRepoNames(data.snapshotInfo);
    const snapshots = snapshotInfoEntries(data.snapshotInfo);
    const snapshotInfoItemKey = snapshotVariant?.itemKey ?? "snapshots";

    // Compared against the default, not checked for presence: the field is defaulted, so an unset
    // ES/OS source is indistinguishable here from one that set "/solr".
    if (data.solrContextPath !== undefined && data.solrContextPath !== "/solr" && !isSolrVersion(data.version)) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `solrContextPath is only supported for Solr sources, but source version is '${data.version ?? "<unset>"}'`,
            path: ['solrContextPath']
        });
    }
    if (data.snapshotInfo && snapshotVariant && !snapshotVariant.matchesSourceVersion(data.version)) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `snapshotInfo.${snapshotVariant.itemKey} is only supported for ${snapshotVariant.allowedSourceDescription}, but source version is '${data.version ?? "<unset>"}'`,
            path: ['snapshotInfo', snapshotVariant.itemKey]
        });
    }

    for (const [snapName, snapConfig] of Object.entries(snapshots)) {
        const repoName = snapConfig.repoName;
        if (repoName) {
            if (!repos) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `Snapshot '${snapName}' references repoName '${repoName}' but no repos are defined`,
                    path: ['snapshotInfo', snapshotInfoItemKey, snapName, 'repoName']
                });
            } else if (!(repoName in repos)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `Snapshot '${snapName}' references unknown repoName '${repoName}'. Available: ${Object.keys(repos).join(', ')}`,
                    path: ['snapshotInfo', snapshotInfoItemKey, snapName, 'repoName']
                });
            }
        }
    }

    // AWS managed clusters require SigV4 auth when triggering snapshot creation
    if (data.endpoint && AWS_MANAGED_ENDPOINT_PATTERN.test(data.endpoint)) {
        const hasCreateSnapshot = Object.values(snapshots).some(s =>
            s.config !== undefined && "createSnapshotConfig" in s.config);
        if (hasCreateSnapshot && (!data.authConfig || !HTTP_AUTH_SIGV4.safeParse(data.authConfig).success)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: "SigV4 auth is required for Amazon OpenSearch domains when the workflow creates snapshot",
                path: ['authConfig']
            });
        }
    }

    // SigV4 auth + createSnapshotConfig requires s3RoleArn on the referenced S3 repo.
    // (GCS repos are not affected — they authenticate via the cluster's GCS keystore / Workload Identity.)
    if (data.authConfig && HTTP_AUTH_SIGV4.safeParse(data.authConfig).success) {
        for (const [snapName, snapConfig] of Object.entries(snapshots)) {
            if (snapConfig.config !== undefined && "createSnapshotConfig" in snapConfig.config && snapConfig.repoName) {
                const repo = repos?.[snapConfig.repoName];
                if (repo && repo.repoPathUri.startsWith("s3://") && !repo.s3RoleArn) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: `Snapshot '${snapName}' uses SigV4 auth with createSnapshotConfig but repo '${snapConfig.repoName}' is missing s3RoleArn`,
                        path: ['snapshotInfo', 'repos', snapConfig.repoName, 's3RoleArn']
                    });
                }
            }
        }
    }

});

export const NORMALIZED_COMPLETE_SNAPSHOT_CONFIG = z.object({
    snapshotName: z.string()
        .describe("Resolved name of the snapshot to use for migration.")
}).describe("A fully resolved snapshot configuration with a concrete snapshot name.");

export const STATIC_COLLECTION_ROUTING = z.array(z.object({
    sourceIndex: z.string().regex(/\S/, "must not be blank")
        .describe("Exact source index name."),
    collection: z.string().regex(/\S/, "must not be blank")
        .describe("OpenSearch Serverless collection name, used as is."),
}).describe("Routes one source index to one OpenSearch Serverless collection."))
    .describe("Exact source index to collection mappings for a collection-routed target. A static match wins over every regex entry. " +
        "Each sourceIndex may appear only once.");

export const REGEX_COLLECTION_ROUTING = z.array(z.object({
    sourceIndex: z.string().regex(/\S/, "must not be blank")
        .describe("Java regular expression that must match the whole source index name (e.g. '(.+)-\\d{4}')."),
    collection: z.string().regex(/\S/, "must not be blank")
        .describe("Collection name replacement pattern, which may reference the regex's capture groups by number or name (e.g. '$1' or '${tenant}')."),
}).describe("Routes source indices that match a regex to one OpenSearch Serverless collection."))
    .describe("Ordered regex mappings for a collection-routed target, used when no static entry matches. The first regex that matches " +
        "the whole index name wins. Patterns and group references are validated with JavaScript's regex engine, which " +
        "rejects Java-only syntax such as (?i), a++ and (?>a), and then fully by Java when the migration starts.");

export function normalizeLegacySnapshotMigrationSlices(value: unknown): unknown {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return value;
    }
    const config = value as Record<string, unknown>;
    if (!Array.isArray(config.snapshotMigrationConfigs)) {
        return value;
    }
    let changed = false;
    const snapshotMigrationConfigs = config.snapshotMigrationConfigs.flatMap(migrationValue => {
        if (!migrationValue || typeof migrationValue !== "object" || Array.isArray(migrationValue)) {
            return [migrationValue];
        }
        const migration = migrationValue as Record<string, unknown>;
        if (migration.perSnapshotConfig
            && typeof migration.perSnapshotConfig === "object"
            && !Array.isArray(migration.perSnapshotConfig)) {
            const normalized: Array<Record<string, unknown>> = [];
            const {perSnapshotConfig: _perSnapshotConfig, ...shared} = migration;
            for (const [fromSnapshot, slicesValue] of Object.entries(
                migration.perSnapshotConfig as Record<string, unknown>
            )) {
                if (!Array.isArray(slicesValue)) {
                    return [migrationValue];
                }
                for (const [index, sliceValue] of slicesValue.entries()) {
                    if (!sliceValue || typeof sliceValue !== "object" || Array.isArray(sliceValue)) {
                        return [migrationValue];
                    }
                    const sliceConfig = sliceValue as Record<string, unknown>;
                    const {
                        label,
                        ...configWithoutLabel
                    } = sliceConfig;
                    normalized.push({
                        ...shared,
                        fromSnapshot,
                        slice: typeof label === "string" && label.length > 0
                            ? label
                            : `migration-${index}`,
                        ...configWithoutLabel,
                    });
                }
            }
            if (normalized.length > 0) {
                changed = true;
                return normalized;
            }
        }
        if (!Array.isArray(migration.slices) && (
            !migration.slices
            || typeof migration.slices !== "object"
        )) {
            return [migrationValue];
        }
        const entries: Array<[string, Record<string, unknown>]> = [];
        const labels = new Set<string>();
        if (Array.isArray(migration.slices)) {
            for (const sliceValue of migration.slices) {
                if (!sliceValue || typeof sliceValue !== "object" || Array.isArray(sliceValue)) {
                    return [migrationValue];
                }
                const slice = sliceValue as Record<string, unknown>;
                if (typeof slice.label !== "string" || labels.has(slice.label)) {
                    return [migrationValue];
                }
                labels.add(slice.label);
                const {label: _label, ...sliceConfig} = slice;
                entries.push([slice.label, sliceConfig]);
            }
        } else {
            for (const [sliceName, sliceValue] of Object.entries(
                migration.slices as Record<string, unknown>
            )) {
                if (!sliceValue || typeof sliceValue !== "object" || Array.isArray(sliceValue)) {
                    return [migrationValue];
                }
                entries.push([sliceName, sliceValue as Record<string, unknown>]);
            }
        }
        changed = true;
        const {slices: _slices, ...shared} = migration;
        if (entries.length === 0) {
            return [{
                ...shared,
                slice: "",
            }];
        }
        return entries.map(([slice, sliceConfig]) => ({
            ...shared,
            slice,
            ...sliceConfig,
        }));
    });
    return changed
        ? {...config, snapshotMigrationConfigs}
        : value;
}

export const USER_SNAPSHOT_MIGRATION_SLICE_CONFIG = z.object({
    skipApprovals: z.boolean().optional()
        .describe("When true, skips manual approval gates for this snapshot migration. When omitted, the global skipApprovals setting applies."),
    metadataMigrationConfig: USER_METADATA_OPTIONS.optional()
        .describe("Configuration for migrating index metadata (mappings, settings, templates) from the snapshot to the target. Omit to skip metadata migration."),
    documentBackfillConfig: USER_RFS_OPTIONS.optional()
        .describe("Configuration for backfilling documents from the snapshot to the target using Reindex From Snapshot. Omit to skip document backfill."),
    staticCollectionRouting: STATIC_COLLECTION_ROUTING.optional()
        .describe("Exact source index to OpenSearch Serverless collection mappings. With regexCollectionRouting, needs at least one entry " +
            "when the target is collectionRouted and is not allowed otherwise. Shared by metadata migration and document backfill " +
            "so an index's metadata and documents reach the same collection. Templates aren't migrated to collection-routed targets."),
    regexCollectionRouting: REGEX_COLLECTION_ROUTING.optional()
        .describe("Ordered regex source index to OpenSearch Serverless collection mappings, used when no static entry matches. " +
            "Same rules as staticCollectionRouting."),
}).describe("Configuration for one independently deployed snapshot migration. At least one of metadataMigrationConfig or documentBackfillConfig must be provided.").refine(data =>
        data.metadataMigrationConfig !== undefined ||
        data.documentBackfillConfig !== undefined,
    {message: "At least one of metadataMigrationConfig or documentBackfillConfig must be provided"});

/** @deprecated Use USER_SNAPSHOT_MIGRATION_SLICE_CONFIG. */
export const USER_PER_INDICES_SNAPSHOT_MIGRATION_CONFIG = USER_SNAPSHOT_MIGRATION_SLICE_CONFIG;

export const SNAPSHOT_MIGRATION_SLICES =
    z.record(WORKFLOW_RESOURCE_ALIAS, USER_SNAPSHOT_MIGRATION_SLICE_CONFIG)
    .refine(slices => Object.keys(slices).length > 0, {
        message: "Add at least one migration slice.",
    })
    .uiHint({
        kind: 'record',
        addLabel: 'slice',
        keyFormat: 'k8s-name',
        keyPattern: K8S_NAMING_PATTERN.source,
        message: WORKFLOW_RESOURCE_ALIAS_MESSAGE,
    })
    .describe("Independent migration slices for this source, target, and snapshot tuple. " +
        "Each key is the slice suffix used in the generated SnapshotMigration resource name. " +
        "Each slice can migrate metadata, backfill documents, or both.");

const SNAPSHOT_LAG_DURATION_PATTERN = /^([1-9][0-9]*)(s|m|h|d)$/;
const DURATION_UNIT_SECONDS: Readonly<Record<string, number>> = {s: 1, m: 60, h: 3600, d: 86400};

export function snapshotLagDurationSeconds(duration: string): number {
    const match = SNAPSHOT_LAG_DURATION_PATTERN.exec(duration);
    const seconds = match ? Number(match[1]) * DURATION_UNIT_SECONDS[match[2]] : Number.NaN;
    if (!Number.isSafeInteger(seconds) || seconds <= 0) {
        throw new Error("snapshotLag must be a positive duration such as '30s', '2m', '1h', or '1d'");
    }
    return seconds;
}

export const BACKFILL_REPEAT_POLICY = z.object({
    maxRuns: z.number().int().min(1)
        .describe("Maximum number of snapshot/backfill rounds, including the initial full backfill. " +
            "Later rounds apply deltas. Increase this budget to continue a completed policy without redoing prior rounds."),
    until: z.object({
        snapshotLag: z.string().refine(value => {
            try {
                snapshotLagDurationSeconds(value);
                return true;
            } catch {
                return false;
            }
        }, "snapshotLag must be a positive, safely representable duration")
            .describe("Stop when the backfill completion time minus the source snapshot start time is at most this duration " +
                "(for example '2m'). This measures snapshot age, not transactional replication lag. " +
                "If maxRuns is reached first, report the unmet target and fail before starting replay."),
    }).optional(),
}).describe("A bounded repetition policy. With no until condition, perform exactly maxRuns rounds.");

/** Repeat rounds are named <fromSnapshot>-<round>; this matches the labels a template generates. */
export function repeatRoundLabelPattern(templateSnapshot: string): RegExp {
    return new RegExp(`^${templateSnapshot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-[0-9]+$`);
}

export const NORMALIZED_PARAMETERIZED_MIGRATION_CONFIG = z.object({
    fromSource: z.string()
        .describe("Label of the source cluster to migrate from. Must match a key in sourceClusters.")
        .uiHint({
            kind: 'reference',
            sourcePath: ['sourceClusters'],
            message: "Choose one source cluster from sourceClusters.",
        }),
    toTarget: z.string()
        .describe("Label of the target cluster to migrate to. Must match a key in targetClusters.")
        .uiHint({
            kind: 'reference',
            sourcePath: ['targetClusters'],
            message: "Choose one target cluster from targetClusters.",
        }),
    fromSnapshot: z.string()
        .describe("Label of the snapshot or backup to migrate. It must be defined by the selected source cluster.")
        .uiHint({
            kind: 'reference',
            sourcePathTemplate: [
                'sourceClusters',
                {valueFrom: ['..', 'fromSource']},
                'snapshotInfo',
                'snapshots',
            ],
            allowCustom: false,
            message: "Choose a snapshot or backup defined by the selected source cluster.",
    }),
    slice: WORKFLOW_RESOURCE_ALIAS
        .describe("User-provided name used in the generated SnapshotMigration resource name.")
        .uiHint({
            kind: 'text',
            format: 'k8s-name',
            pattern: K8S_NAMING_PATTERN.source,
            message: WORKFLOW_RESOURCE_ALIAS_MESSAGE,
        }),
    skipApprovals: USER_SNAPSHOT_MIGRATION_SLICE_CONFIG.shape.skipApprovals,
    metadataMigrationConfig: USER_SNAPSHOT_MIGRATION_SLICE_CONFIG.shape.metadataMigrationConfig,
    documentBackfillConfig: USER_SNAPSHOT_MIGRATION_SLICE_CONFIG.shape.documentBackfillConfig,
    staticCollectionRouting: USER_SNAPSHOT_MIGRATION_SLICE_CONFIG.shape.staticCollectionRouting,
    regexCollectionRouting: USER_SNAPSHOT_MIGRATION_SLICE_CONFIG.shape.regexCollectionRouting,
    previousSnapshot: z.string().optional()
        .describe("Label of the snapshot this migration follows in a successive-snapshot sequence. Another migration " +
            "with the same source, target, and slice must migrate that snapshot. This migration's snapshot is created " +
            "only after that migration's backfill and approval finish, and then applies its updates and deletes in one " +
            "RFS run. Keep both snapshots until the delta completes. Omit on the first migration of a sequence.")
        .uiHint({
            kind: 'reference',
            sourcePathTemplate: [
                'sourceClusters',
                {valueFrom: ['..', 'fromSource']},
                'snapshotInfo',
                'snapshots',
            ],
            allowCustom: false,
            message: "Choose the snapshot migrated by the preceding migration of this sequence.",
        }),
    repeat: BACKFILL_REPEAT_POLICY.optional()
        .describe("Repeat this migration with successive snapshots. fromSnapshot must name a snapshot the workflow " +
            "creates; its definition is the template for every round, and round N migrates the generated snapshot " +
            "'<fromSnapshot>-N'. The first round is a full backfill and later rounds apply deltas. " +
            "Cannot be combined with previousSnapshot."),
}).describe("One independently deployed snapshot migration binding a source, target, and source snapshot.")
    .refine(data =>
            data.metadataMigrationConfig !== undefined ||
            data.documentBackfillConfig !== undefined,
        {
            message: "At least one of metadataMigrationConfig or documentBackfillConfig must be provided",
        });

export const SOURCE_CLUSTERS_MAP = z.record(WORKFLOW_RESOURCE_ALIAS, SOURCE_CLUSTER_CONFIG)
    .describe("Map of source cluster names to their configurations. Keys are used as labels throughout the migration workflow.")
    .uiHint({
        kind: 'record',
        addLabel: 'source cluster',
        keyFormat: 'k8s-name',
        keyPattern: K8S_NAMING_PATTERN.source,
        message: WORKFLOW_RESOURCE_ALIAS_MESSAGE,
        resourceCollection: SOURCE_RESOURCE_COLLECTION,
    });
export const TARGET_CLUSTERS_MAP = z.record(WORKFLOW_RESOURCE_ALIAS, TARGET_CLUSTER_CONFIG)
    .describe("Map of target cluster names to their configurations. Keys are used as labels and must be referenced by snapshotMigrationConfigs and traffic replayers.")
    .uiHint({
        kind: 'record',
        addLabel: 'target cluster',
        keyFormat: 'k8s-name',
        keyPattern: K8S_NAMING_PATTERN.source,
        message: WORKFLOW_RESOURCE_ALIAS_MESSAGE,
        resourceCollection: TARGET_RESOURCE_COLLECTION,
    });

// Keep in sync with REPLACEMENT_TOKEN in ServerlessCollectionRouting.java. In order: an escaped character, ${name},
// $n, then the incomplete forms ${, $ and a trailing backslash.
const COLLECTION_REPLACEMENT_TOKEN = /\\.|\$\{([^}]*)}|\$(\d)|\$\{|\$|\\/gs;

/** Returns why a regex route's collection can't work with its pattern, or undefined when it can. */
function collectionReplacementProblem(collection: string, groupCount: number, groupNames: string[]): string | undefined {
    for (const [token, groupName, groupNumber] of collection.matchAll(COLLECTION_REPLACEMENT_TOKEN)) {
        if (groupName !== undefined) {
            if (!groupNames.includes(groupName)) {
                return `references undefined group '${groupName}'`;
            }
        } else if (groupNumber !== undefined) {
            if (Number(groupNumber) > groupCount) {
                return `references undefined group ${groupNumber}`;
            }
        } else if (token === "${") {
            return "has an unclosed '${'";
        } else if (token === "$") {
            return "has '$' that is not a group reference";
        } else if (token === "\\") {
            return "ends with an unescaped backslash";
        }
    }
    return undefined;
}

function validateRegexRoute(
    route: z.infer<typeof REGEX_COLLECTION_ROUTING>[number],
    routePath: (string | number)[],
    ctx: z.RefinementCtx
) {
    let compiled: RegExp;
    try {
        compiled = new RegExp(route.sourceIndex);
    } catch {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `regexCollectionRouting sourceIndex '${route.sourceIndex}' is not a valid regular expression. ` +
                `This check uses JavaScript's engine, so it also rejects Java-only syntax such as (?i), a++ and (?>a).`,
            path: [...routePath, 'sourceIndex']
        });
        return;
    }
    // An empty alternative always matches, which exposes the groups without needing an index name that fits the pattern
    const groups = new RegExp(`${compiled.source}|`).exec("")!;
    const problem = collectionReplacementProblem(route.collection, groups.length - 1, Object.keys(groups.groups ?? {}));
    if (problem !== undefined) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Collection '${route.collection}' for regex '${route.sourceIndex}' in regexCollectionRouting ${problem}.`,
            path: [...routePath, 'collection']
        });
    }
}

function validateCollectionRouting(
    targetCluster: z.infer<typeof TARGET_CLUSTER_CONFIG> | undefined,
    mc: z.infer<typeof NORMALIZED_PARAMETERIZED_MIGRATION_CONFIG>,
    i: number,
    ctx: z.RefinementCtx
) {
    if (!targetCluster) {
        return;
    }
    const routed = targetCluster.collectionRouted === true;
    if (routed) {
        const sigv4 = HTTP_AUTH_SIGV4.safeParse(targetCluster.authConfig);
        if (!sigv4.success || sigv4.data.sigv4.service !== "aoss") {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `Target '${mc.toTarget}' is collectionRouted, which requires sigv4 authConfig with service 'aoss'.`,
                path: ['targetClusters', mc.toTarget, 'authConfig']
            });
        }
    }
    const entryPath = ['snapshotMigrationConfigs', i];
    const staticRoutes = mc.staticCollectionRouting;
    const regexRoutes = mc.regexCollectionRouting;
    const hasRoutingField = staticRoutes !== undefined || regexRoutes !== undefined;
    const routeCount = (staticRoutes?.length ?? 0) + (regexRoutes?.length ?? 0);
    if (routed && routeCount === 0) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Target '${mc.toTarget}' is collectionRouted, so snapshotMigrationConfigs[${i}] needs at least one ` +
                `staticCollectionRouting or regexCollectionRouting entry.`,
            path: [...entryPath, 'staticCollectionRouting']
        });
    } else if (!routed && hasRoutingField) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `snapshotMigrationConfigs[${i}] sets collection routing, but target '${mc.toTarget}' is not collectionRouted.`,
            path: [...entryPath, staticRoutes !== undefined ? 'staticCollectionRouting' : 'regexCollectionRouting']
        });
    }
    const seen = new Set<string>();
    (staticRoutes ?? []).forEach((route, k) => {
        if (seen.has(route.sourceIndex)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `staticCollectionRouting lists source index '${route.sourceIndex}' more than once.`,
                path: [...entryPath, 'staticCollectionRouting', k, 'sourceIndex']
            });
        }
        seen.add(route.sourceIndex);
    });
    (regexRoutes ?? []).forEach((route, k) =>
        validateRegexRoute(route, [...entryPath, 'regexCollectionRouting', k], ctx));
}

type SnapshotMigrationEntry = z.infer<typeof NORMALIZED_PARAMETERIZED_MIGRATION_CONFIG>;
type SuccessiveBackfillConfig = {
    sourceClusters: Record<string, z.infer<typeof SOURCE_CLUSTER_CONFIG>>;
    snapshotMigrationConfigs: SnapshotMigrationEntry[];
    traffic?: z.infer<typeof TRAFFIC_CONFIG>;
};

function validateDeltaDocumentOptions(
    options: z.infer<typeof USER_RFS_OPTIONS>, ctx: z.RefinementCtx, path: (string | number)[],
) {
    if (options.serverGeneratedIds === "ALWAYS" || options.enableSourcelessMigrations ||
        options.useRecoverySource || options.docTransformerConfig || options.docTransformerConfigBase64 ||
        options.docTransformerConfigFile || (options.documentTransforms?.length ?? 0) > 0) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Successive backfills require preserved document IDs and _source, without document transformations",
            path,
        });
    }
}

/**
 * Rules for successive backfills: a chain of entries linked by previousSnapshot, or one entry with a repeat
 * policy. Entries with neither field are not affected.
 */
function validateSuccessiveBackfills(data: SuccessiveBackfillConfig, ctx: z.RefinementCtx) {
    const migrations = data.snapshotMigrationConfigs;
    const entryPath = (i: number, ...rest: (string | number)[]) => ['snapshotMigrationConfigs', i, ...rest];
    const issue = (message: string, path: (string | number)[]) =>
        ctx.addIssue({code: z.ZodIssueCode.custom, message, path});
    const sequencePairs = new Set(migrations
        .filter(mc => mc.repeat !== undefined || mc.previousSnapshot !== undefined)
        .map(mc => JSON.stringify([mc.fromSource, mc.toTarget])));
    const pairOf = (mc: SnapshotMigrationEntry) => JSON.stringify([mc.fromSource, mc.toTarget]);
    const snapshotsOf = (sourceName: string) => {
        const snapshotInfo = data.sourceClusters[sourceName]?.snapshotInfo;
        return snapshotInfo && "snapshots" in snapshotInfo ? snapshotInfo.snapshots : undefined;
    };

    migrations.forEach((mc, i) => {
        if (mc.repeat !== undefined && mc.previousSnapshot !== undefined) {
            issue("repeat cannot be combined with previousSnapshot", entryPath(i, 'previousSnapshot'));
        }
        if (!sequencePairs.has(pairOf(mc))) {
            return;
        }
        // A sequence owns its source and target: every other entry using either must belong to the same chain.
        const conflict = migrations.findIndex((other, j) => j !== i &&
            (other.fromSource === mc.fromSource || other.toTarget === mc.toTarget) &&
            (mc.repeat !== undefined || other.repeat !== undefined || pairOf(other) !== pairOf(mc)));
        if (conflict >= 0) {
            issue(`A snapshot sequence or repeated backfill requires an exclusive source and target, ` +
                `but snapshotMigrationConfigs[${conflict}] also uses source '${mc.fromSource}' or target '${mc.toTarget}'`,
                entryPath(i));
        }
        if (!mc.documentBackfillConfig) {
            issue("Each migration of a snapshot sequence or repeated backfill requires documentBackfillConfig",
                entryPath(i, 'documentBackfillConfig'));
        } else {
            validateDeltaDocumentOptions(mc.documentBackfillConfig, ctx, entryPath(i, 'documentBackfillConfig'));
        }
        const snapshots = snapshotsOf(mc.fromSource);
        if (data.sourceClusters[mc.fromSource] && !snapshots) {
            issue("Snapshot sequences and repeated backfills require Elasticsearch/OpenSearch snapshots",
                entryPath(i, 'fromSource'));
        }
    });

    migrations.forEach((mc, i) => {
        if (mc.repeat === undefined) {
            return;
        }
        const snapshots = snapshotsOf(mc.fromSource);
        const template = snapshots?.[mc.fromSnapshot];
        if (template && !("createSnapshotConfig" in template.config)) {
            issue("repeat requires fromSnapshot to name a snapshot the workflow creates (createSnapshotConfig)",
                entryPath(i, 'fromSnapshot'));
        }
        const otherReference = migrations.findIndex((other, j) => j !== i &&
            other.fromSource === mc.fromSource &&
            (other.fromSnapshot === mc.fromSnapshot || other.previousSnapshot === mc.fromSnapshot));
        if (otherReference >= 0) {
            issue(`Snapshot '${mc.fromSnapshot}' is a repeat template, so only this migration may reference it ` +
                `(also referenced by snapshotMigrationConfigs[${otherReference}])`, entryPath(i, 'fromSnapshot'));
        }
        const roundLabel = repeatRoundLabelPattern(mc.fromSnapshot);
        for (const label of Object.keys(snapshots ?? {})) {
            if (roundLabel.test(label)) {
                issue(`Snapshot label '${label}' collides with the round names '${mc.fromSnapshot}-<round>' ` +
                    `generated by the repeat policy of snapshotMigrationConfigs[${i}]`,
                    ['sourceClusters', mc.fromSource, 'snapshotInfo', 'snapshots', label]);
            }
        }
    });

    // Explicit chains: group the entries of each sequence pair that has no repeat entry.
    const chains = new Map<string, number[]>();
    migrations.forEach((mc, i) => {
        const key = pairOf(mc);
        if (sequencePairs.has(key) && !migrations.some(other => pairOf(other) === key && other.repeat !== undefined)) {
            chains.set(key, [...(chains.get(key) ?? []), i]);
        }
    });
    for (const members of chains.values()) {
        const head = members.find(i => migrations[i].previousSnapshot === undefined);
        if (head === undefined) {
            // Every member follows another, so the links close into a cycle and nothing can run first.
            for (const i of members) {
                issue("This snapshot sequence has no first migration; previousSnapshot links must form one chain " +
                    "without a cycle, so omit previousSnapshot on the first migration", entryPath(i, 'previousSnapshot'));
            }
            continue;
        }
        const headEntry = migrations[head];
        for (const i of members) {
            const mc = migrations[i];
            if (mc.slice !== headEntry.slice) {
                issue(`Migrations of a snapshot sequence must share one slice ('${headEntry.slice}')`, entryPath(i, 'slice'));
            }
        }
        const successors = new Map<string, number>();
        const invalidLinks = new Set<number>();
        for (const i of members) {
            const mc = migrations[i];
            if (mc.previousSnapshot === undefined) {
                if (i !== head) {
                    issue("A snapshot sequence has exactly one first migration; set previousSnapshot on this one",
                        entryPath(i, 'previousSnapshot'));
                }
                continue;
            }
            if (!members.some(j => j !== i && migrations[j].fromSnapshot === mc.previousSnapshot)) {
                invalidLinks.add(i);
                issue(`previousSnapshot '${mc.previousSnapshot}' must name the fromSnapshot of another migration ` +
                    `from source '${mc.fromSource}' to target '${mc.toTarget}'`, entryPath(i, 'previousSnapshot'));
            } else if (successors.has(mc.previousSnapshot)) {
                issue(`Snapshot '${mc.previousSnapshot}' already precedes snapshotMigrationConfigs[` +
                    `${successors.get(mc.previousSnapshot)}]; a snapshot sequence cannot branch`,
                    entryPath(i, 'previousSnapshot'));
                invalidLinks.add(i);
            } else {
                successors.set(mc.previousSnapshot, i);
            }
        }
        // Walk from the head; members that are never reached form a cycle (or hang off an invalid link).
        const reached = new Set<number>();
        for (let current: number | undefined = head; current !== undefined && !reached.has(current);
             current = successors.get(migrations[current].fromSnapshot)) {
            reached.add(current);
        }
        for (const i of members) {
            if (!reached.has(i) && migrations[i].previousSnapshot !== undefined && !invalidLinks.has(i)) {
                issue("This migration is not reachable from the first migration of its snapshot sequence; " +
                    "previousSnapshot links must form one chain without a cycle", entryPath(i, 'previousSnapshot'));
            }
        }

        const snapshots = snapshotsOf(headEntry.fromSource) ?? {};
        const headRepo = snapshots[headEntry.fromSnapshot]?.repoName;
        const headAllowlist = JSON.stringify(headEntry.documentBackfillConfig?.indexAllowlist ?? []);
        for (const i of members) {
            const mc = migrations[i];
            const repo = snapshots[mc.fromSnapshot]?.repoName;
            if (repo !== undefined && headRepo !== undefined && repo !== headRepo) {
                issue("All snapshots in a sequence must exist in the same repository", entryPath(i, 'fromSnapshot'));
            }
            if (mc.documentBackfillConfig &&
                JSON.stringify(mc.documentBackfillConfig.indexAllowlist ?? []) !== headAllowlist) {
                issue("A snapshot sequence must use the same document indexAllowlist for every snapshot",
                    entryPath(i, 'documentBackfillConfig', 'indexAllowlist'));
            }
            for (const key of ["staticCollectionRouting", "regexCollectionRouting"] as const) {
                if (JSON.stringify(mc[key] ?? []) !== JSON.stringify(headEntry[key] ?? [])) {
                    issue("A snapshot sequence must use the same collection routing for every snapshot",
                        entryPath(i, key));
                }
            }
        }

        // Replay to a sequence target must wait for the final snapshot.
        const tail = [...reached].find(i => !successors.has(migrations[i].fromSnapshot));
        if (tail === undefined) {
            continue;
        }
        const finalEntry = migrations[tail];
        for (const [name, replayer] of Object.entries(data.traffic?.replayers ?? {})) {
            if (replayer.toTarget === finalEntry.toTarget && !replayer.dependsOnSnapshotMigrations?.some(dependency =>
                dependency.source === finalEntry.fromSource && dependency.snapshot === finalEntry.fromSnapshot)) {
                issue(`Traffic replay to a snapshot sequence target must depend on its final snapshot ` +
                    `(source '${finalEntry.fromSource}', snapshot '${finalEntry.fromSnapshot}')`,
                    ['traffic', 'replayers', name, 'dependsOnSnapshotMigrations']);
            }
        }
    }
}

const OVERALL_MIGRATION_CONFIG_OBJECT = //validateOptionalDefaultConsistency
(
    z.object({
        skipApprovals : z.boolean().default(false).optional()
            .describe("Global fallback for skipping manual approval gates across the migration when a lower-level skipApproval setting is not defined."),
        requireBeginApproval: z.boolean().default(false).optional()
            .describe("When true, requires a manual approval before the migration workflow begins."),
        sourceClusters: SOURCE_CLUSTERS_MAP
            .describe("Source Elasticsearch or OpenSearch clusters to migrate from."),
        targetClusters: TARGET_CLUSTERS_MAP
            .describe("Target OpenSearch clusters to migrate to."),
        snapshotMigrationConfigs: z.array(NORMALIZED_PARAMETERIZED_MIGRATION_CONFIG)
            .default([])
            .describe("List of independently deployed snapshot migrations.")
            .uiHint({
                kind: 'array',
                addLabel: 'snapshot migration',
                resourceCollection: SNAPSHOT_MIGRATION_RESOURCE_COLLECTION,
            }),
        traffic: TRAFFIC_CONFIG
            .describe("Traffic capture and replay configuration. Proxies capture live traffic from source clusters to Kafka, and replayers consume from Kafka to replay against target clusters. " +
                "All top-level items are independent, but replayers can declare dependencies on snapshot migrations to ensure data consistency.")
            .optional()
    }).describe("Top-level migration configuration defining source clusters, target clusters, snapshot migrations, and optional traffic capture/replay.").superRefine((data, ctx) => {
        const duplicateClusterNames = Object.keys(data.sourceClusters)
            .filter(name => name in data.targetClusters);
        const sourcesRequiringEndpoint = new Map<string, Set<string>>();
        const addSourceEndpointRequirement = (sourceName: string, reason: string) => {
            if (!sourceName || !(sourceName in data.sourceClusters)) {
                return;
            }
            if (!sourcesRequiringEndpoint.has(sourceName)) {
                sourcesRequiringEndpoint.set(sourceName, new Set());
            }
            sourcesRequiringEndpoint.get(sourceName)!.add(reason);
        };
        for (const name of duplicateClusterNames) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `Cluster name '${name}' is used in both sourceClusters and targetClusters. Source and target cluster names must be unique.`,
                path: ['targetClusters', name]
            });
        }

        const migrationIdentityIndexes = new Map<string, number>();

        for (let i = 0; i < data.snapshotMigrationConfigs.length; i++) {
            const mc = data.snapshotMigrationConfigs[i];
            const identityParts = [
                mc.fromSource,
                mc.toTarget,
                mc.fromSnapshot,
                mc.slice,
            ];
            if (identityParts.every(Boolean)) {
                const identityKey = JSON.stringify(identityParts);
                const previousIndex = migrationIdentityIndexes.get(identityKey);
                if (previousIndex !== undefined) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: `Snapshot migration '${identityParts.join("-")}' is already configured at snapshotMigrationConfigs[${previousIndex}]. Choose a different name, source, target, or snapshot.`,
                        path: ['snapshotMigrationConfigs', i, 'slice'],
                        params: {code: DUPLICATE_RESOURCE_IDENTITY_ISSUE},
                    });
                } else {
                    migrationIdentityIndexes.set(identityKey, i);
                }
            }

            if (!(mc.fromSource in data.sourceClusters)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `snapshotMigrationConfigs[${i}] references unknown source '${mc.fromSource}'. Available: ${Object.keys(data.sourceClusters).join(', ')}`,
                    path: ['snapshotMigrationConfigs', i, 'fromSource']
                });
            } else {
                const source = data.sourceClusters[mc.fromSource];
                if (snapshotRequiresSourceEndpoint(source.snapshotInfo, mc.fromSnapshot)) {
                    addSourceEndpointRequirement(mc.fromSource, `snapshotMigrationConfigs[${i}]`);
                }
            }

            if (!(mc.toTarget in data.targetClusters)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `snapshotMigrationConfigs[${i}] references unknown target '${mc.toTarget}'. Available: ${Object.keys(data.targetClusters).join(', ')}`,
                    path: ['snapshotMigrationConfigs', i, 'toTarget']
                });
            }

            validateCollectionRouting(data.targetClusters[mc.toTarget], mc, i, ctx);

            if (mc.fromSource in data.sourceClusters) {
                const sourceCluster = data.sourceClusters[mc.fromSource];
                const availableSnapshots = snapshotInfoEntries(sourceCluster?.snapshotInfo);
                if (!(mc.fromSnapshot in availableSnapshots)) {
                    const available = Object.keys(availableSnapshots);
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: `fromSnapshot references unknown snapshot '${mc.fromSnapshot}' in source '${mc.fromSource}'. ` +
                            `Define sourceClusters.${mc.fromSource}.snapshotInfo.snapshots.${mc.fromSnapshot}, ` +
                            (available.length
                                ? `choose one of: ${available.join(', ')}, `
                                : "define at least one source snapshot, ") +
                            "or remove this snapshot migration tuple.",
                        path: ['snapshotMigrationConfigs', i, 'fromSnapshot']
                    });
                }
            }
        }

        validateSuccessiveBackfills(data, ctx);

        if (data.traffic) {
            const proxies = data.traffic.proxies ?? {};
            const s3Sources = data.traffic.s3Sources ?? {};
            const kafkaClusters = data.traffic.kafkaClusters ?? {};
            const reportedTimestampRequirements = new Set<string>();
            const validateWorkflowManagedTimestampType = (
                kafkaClusterName: string,
                kafkaTopicName: string,
                requiredTimestampType: "LogAppendTime" | "CreateTime",
                topicKind: string
            ) => {
                const kafkaCluster = kafkaClusters[kafkaClusterName];
                if (!kafkaCluster || !("autoCreate" in kafkaCluster)) {
                    return;
                }
                const topicConfig = kafkaCluster.topics?.[kafkaTopicName]?.specOverrides?.config;
                const configuredTimestampType =
                    topicConfig !== null
                    && typeof topicConfig === "object"
                    && !Array.isArray(topicConfig)
                        ? topicConfig["message.timestamp.type"]
                        : undefined;
                if (configuredTimestampType === undefined
                    || configuredTimestampType === requiredTimestampType) {
                    return;
                }

                const requirementKey = `${kafkaClusterName}\0${kafkaTopicName}\0${requiredTimestampType}`;
                if (reportedTimestampRequirements.has(requirementKey)) {
                    return;
                }
                reportedTimestampRequirements.add(requirementKey);
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    message: `Workflow-managed ${topicKind} '${kafkaTopicName}' on Kafka cluster '${kafkaClusterName}' requires `
                        + `'message.timestamp.type' to be '${requiredTimestampType}'.`,
                    path: [
                        "traffic",
                        "kafkaClusters",
                        kafkaClusterName,
                        "topics",
                        kafkaTopicName,
                        "specOverrides",
                        "config",
                        "message.timestamp.type",
                    ],
                });
            };
            for (const [proxyName, proxyConfig] of Object.entries(proxies)) {
                if (!(proxyConfig.source in data.sourceClusters)) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: `Proxy '${proxyName}' references unknown source '${proxyConfig.source}'. Available: ${Object.keys(data.sourceClusters).join(', ')}`,
                        path: ['traffic', 'proxies', proxyName, 'source']
                    });
                } else {
                    addSourceEndpointRequirement(proxyConfig.source, `traffic.proxies.${proxyName}`);
                }
                const kafkaRef = proxyConfig.kafka;
                if (!(kafkaRef in kafkaClusters)) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: `Proxy '${proxyName}' references unknown kafka cluster '${kafkaRef}'. Available: ${Object.keys(kafkaClusters).join(', ')}. Set traffic.proxies.${proxyName}.kafka or add traffic.kafkaClusters.${kafkaRef}.`,
                        path: ['traffic', 'proxies', proxyName, 'kafka']
                    });
                } else if (!(proxyConfig.kafkaTopic in (kafkaClusters[kafkaRef].topics ?? {}))) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: `Proxy '${proxyName}' references unknown topic '${proxyConfig.kafkaTopic}' in kafka cluster '${kafkaRef}'. Define traffic.kafkaClusters.${kafkaRef}.topics.${proxyConfig.kafkaTopic} or select another topic.`,
                        path: ['traffic', 'proxies', proxyName, 'kafkaTopic']
                    });
                }

                if (proxyConfig.proxyConfig.noCapture !== true) {
                    const effectiveKafkaRef = kafkaRef ?? "default";
                    validateWorkflowManagedTimestampType(
                        effectiveKafkaRef,
                        proxyConfig.kafkaTopic,
                        "LogAppendTime",
                        "live capture topics"
                    );
                    const kafkaCluster = kafkaClusters[effectiveKafkaRef];
                    const partitionCount = kafkaCluster && 'autoCreate' in kafkaCluster
                        ? kafkaCluster.topics?.[proxyConfig.kafkaTopic]?.specOverrides?.partitions
                            ?? DEFAULT_KAFKA_TOPIC_SPEC_OVERRIDES.partitions
                        : undefined;
                    const proxyCount = proxyConfig.proxyConfig.podReplicas ?? 1;
                    const requiredPartitionCount = proxyCount > 0 ? proxyCount + 1 : 1;
                    if (typeof partitionCount === "number" && partitionCount < requiredPartitionCount) {
                        const topicName = proxyConfig.kafkaTopic || proxyName;
                        ctx.addIssue({
                            code: z.ZodIssueCode.custom,
                            message: `Kafka topic '${topicName}' on cluster '${effectiveKafkaRef}' has ${partitionCount} partition(s), but capture proxy '${proxyName}' with ${proxyCount} pod replica(s) requires at least ${requiredPartitionCount} partition(s) so a rolling update always has a spare writer partition.`,
                            path: [
                                'traffic',
                                'kafkaClusters',
                                effectiveKafkaRef,
                                'topics',
                                proxyConfig.kafkaTopic,
                                'specOverrides',
                                'partitions'
                            ]
                        });
                    }
                }
            }
            for (const [s3Name, s3Config] of Object.entries(s3Sources)) {
                const kafkaRef = s3Config.kafka;
                if (!(kafkaRef in kafkaClusters)) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: `s3Source '${s3Name}' references unknown kafka cluster '${kafkaRef}'. Available: ${Object.keys(kafkaClusters).join(', ')}. Set traffic.s3Sources.${s3Name}.kafka or add traffic.kafkaClusters.${kafkaRef}.`,
                        path: ['traffic', 's3Sources', s3Name, 'kafka']
                    });
                } else if (!(s3Config.kafkaTopic in (kafkaClusters[kafkaRef].topics ?? {}))) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: `s3Source '${s3Name}' references unknown topic '${s3Config.kafkaTopic}' in kafka cluster '${kafkaRef}'. Define traffic.kafkaClusters.${kafkaRef}.topics.${s3Config.kafkaTopic} or select another topic.`,
                        path: ['traffic', 's3Sources', s3Name, 'kafkaTopic']
                    });
                }
                validateWorkflowManagedTimestampType(
                    kafkaRef ?? "default",
                    s3Config.kafkaTopic,
                    "CreateTime",
                    "BYOC import topics"
                );
            }

            for (const [replayerName, rc] of Object.entries(data.traffic.replayers ?? {})) {
                if (!(rc.toTarget in data.targetClusters)) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: `Replayer '${replayerName}' references unknown target '${rc.toTarget}'. Available: ${Object.keys(data.targetClusters).join(', ')}`,
                        path: ['traffic', 'replayers', replayerName, 'toTarget']
                    });
                }

                for (let j = 0; j < (rc.dependsOnSnapshotMigrations?.length ?? 0); j++) {
                    const dep = rc.dependsOnSnapshotMigrations![j];
                    if (!(dep.source in data.sourceClusters)) {
                        ctx.addIssue({
                            code: z.ZodIssueCode.custom,
                            message: `Replayer '${replayerName}' dependsOnSnapshotMigrations[${j}] references unknown source '${dep.source}'. Available: ${Object.keys(data.sourceClusters).join(', ')}`,
                            path: ['traffic', 'replayers', replayerName, 'dependsOnSnapshotMigrations', j, 'source']
                        });
                    } else if (!data.snapshotMigrationConfigs.some(mc =>
                        mc.fromSource === dep.source
                        && mc.toTarget === rc.toTarget
                        && mc.fromSnapshot === dep.snapshot
                    )) {
                        // The transformer resolves dependencies by exact match;
                        // an unmatched entry would silently drop the ordering.
                        ctx.addIssue({
                            code: z.ZodIssueCode.custom,
                            message: `Replayer '${replayerName}' dependsOnSnapshotMigrations[${j}] does not match any snapshot migration ` +
                                `from source '${dep.source}' snapshot '${dep.snapshot}' to target '${rc.toTarget}'. ` +
                                `Add a matching snapshotMigrationConfigs entry or remove this dependency.`,
                            path: ['traffic', 'replayers', replayerName, 'dependsOnSnapshotMigrations', j]
                        });
                    }
                }

                if (data.targetClusters[rc.toTarget]?.collectionRouted && !hasRequestTransform(rc.replayerConfig)) {
                    ctx.addIssue({
                        code: z.ZodIssueCode.custom,
                        message: `Replayer '${replayerName}' targets '${rc.toTarget}', which is collectionRouted, so it needs ` +
                            `a request transform that adds the x-amz-aoss-collection-name header to each request.`,
                        path: ['traffic', 'replayers', replayerName, 'toTarget']
                    });
                }

                // The rewrite reads Elasticsearch and OpenSearch document API responses. An S3 source's
                // sourceLabel needn't name a configured source, so an unknown source isn't rejected.
                if (rc.replayerConfig?.preserveSourceGeneratedIds) {
                    const sourceName = proxies[rc.fromCapturedTraffic]?.source
                        ?? s3Sources[rc.fromCapturedTraffic]?.sourceLabel;
                    const sourceVersion = sourceName ? data.sourceClusters[sourceName]?.version : undefined;
                    if (isSolrVersion(sourceVersion)) {
                        ctx.addIssue({
                            code: z.ZodIssueCode.custom,
                            message: `Replayer '${replayerName}' sets preserveSourceGeneratedIds, which supports only ` +
                                `Elasticsearch and OpenSearch sources, but its source '${sourceName}' is ${sourceVersion}.`,
                            path: ['traffic', 'replayers', replayerName, 'replayerConfig', 'preserveSourceGeneratedIds']
                        });
                    }
                }

                // When the target has sigv4 or basic auth, the workflow auto-derives the replayer's auth
                // at deploy time. Setting removeAuthHeader alongside that causes a dual-auth startup crash.
                const targetCluster = data.targetClusters[rc.toTarget];
                if (targetCluster && rc.replayerConfig && rc.replayerConfig.removeAuthHeader === true) {
                    const targetHasSigv4 = targetCluster.authConfig && HTTP_AUTH_SIGV4.safeParse(targetCluster.authConfig).success;
                    const targetHasBasicAuth = targetCluster.authConfig && HTTP_AUTH_BASIC.safeParse(targetCluster.authConfig).success;
                    if (targetHasSigv4 || targetHasBasicAuth) {
                        const targetAuthType = targetHasSigv4 ? 'sigv4' : 'basic';
                        ctx.addIssue({
                            code: z.ZodIssueCode.custom,
                            message: `Replayer '${replayerName}' sets 'removeAuthHeader' but target '${rc.toTarget}' uses ${targetAuthType} auth. ` +
                                `The replayer cannot use both — the target's auth is applied automatically. Remove 'removeAuthHeader' from replayerConfig.`,
                            path: ['traffic', 'replayers', replayerName, 'replayerConfig', 'removeAuthHeader']
                        });
                    }
                }
            }
        }

        for (const [sourceName, reasons] of sourcesRequiringEndpoint.entries()) {
            const source = data.sourceClusters[sourceName];
            if (typeof source.endpoint === 'string' && source.endpoint.trim()) {
                continue;
            }
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `Source endpoint is required because ${Array.from(reasons).join(', ')} references this source.`,
                path: ['sourceClusters', sourceName, 'endpoint']
            });
        }
    })
);

export const OVERALL_MIGRATION_CONFIG = z.preprocess(
    normalizeLegacySnapshotMigrationSlices,
    OVERALL_MIGRATION_CONFIG_OBJECT,
);
