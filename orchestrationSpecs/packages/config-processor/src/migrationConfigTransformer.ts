import {
    ARGO_METADATA_OPTIONS,
    ARGO_REPLAYER_OPTIONS,
    ARGO_RFS_OPTIONS,
    DENORMALIZED_REPO_CONFIG,
    DEFAULT_RESOURCES,
    DEFAULT_KAFKA_TOPIC_SPEC_OVERRIDES,
    DEFAULT_OTEL_METRICS_COLLECTOR_ENDPOINT,
    OVERALL_MIGRATION_CONFIG,
    REPO_CONFIG,
    SOURCE_CLUSTER_REPOS_RECORD,
    USER_SNAPSHOT_MIGRATION_SLICE_CONFIG,
    ARGO_MIGRATION_CONFIG_PRE_ENRICH, KAFKA_CLUSTER_CONFIG, KAFKA_CLUSTER_CREATION_CONFIG, CAPTURE_CONFIG,
    PER_SOURCE_CREATE_SNAPSHOTS_CONFIG,
    SOURCE_CLUSTER_CONFIG,
    FieldMeta, ChecksumDependency,
    USER_CREATE_SNAPSHOT_OPTIONS,
    USER_PROXY_PROCESS_OPTIONS, USER_PROXY_WORKFLOW_OPTIONS,
    USER_RFS_PROCESS_OPTIONS,
    RFS_MEMORY_GROWTH_FACTOR,
    ARGO_PROXY_OPTIONS,
    TRANSFORM_PIPELINE,
    TRANSFORM_CONTEXT_VALUE,
    DEPLOYMENT_DEFAULTS_CONFIG,
    repeatRoundLabelPattern,
    FAILED_DOCUMENT_STREAM_CONFIG,
    parseK8sQuantity,
} from '@opensearch-migrations/schemas';
import {validateNoExtraConfigKeys} from "@opensearch-migrations/config-edit-core";
import {InputValidationElement, InputValidationError, StreamSchemaTransformer} from './streamSchemaTransformer';
import { z } from 'zod';
import {promises as dns} from "dns";
import {createHash} from "crypto";
import { generateSemaphoreKey, resolveSerializeSnapshotCreation } from './semaphoreUtils';
import { crdName } from './crdNaming';
import {validateInputAgainstUnifiedSchema} from "./unifiedSchemaValidator";
import {FileSourceRegistry} from "./fileSourceUtils";
import {planSnapshotSequences} from "./snapshotSequencePlanner";
import {expandBackfillPolicies, ExpandedUserConfig} from "./expandBackfillPolicies";
import {
    KAFKA_VERSION,
    kafkaClusterNameForReference,
    normalizeKafkaClusterConfig,
    resolveKafkaClusters,
    resolveWorkflowManagedKafkaAuth,
    WorkflowManagedKafkaClusterConfig,
} from "./kafkaConfigResolution";

type InputConfig = z.infer<typeof OVERALL_MIGRATION_CONFIG>;
type OutputConfig = z.infer<typeof ARGO_MIGRATION_CONFIG_PRE_ENRICH>;
type UserTrafficConfig = NonNullable<InputConfig["traffic"]>;
type UserReplayerConfig = NonNullable<NonNullable<UserTrafficConfig["replayers"]>[string]["replayerConfig"]>;
type SolrBackupNormalizedConfig = {
    externalBackupName?: string;
    collectionAllowlist: string[];
    topology?: "cloud" | "standalone";
    otelTraceExportEnabled?: boolean;
    otelMetricsExportEnabled?: boolean;
    otelTraceCollectorEndpoint?: string;
    otelMetricsCollectorEndpoint?: string;
    jvmArgs?: string;
    loggingConfigurationOverrideConfigMap?: string;
};
type SolrExternalBackupNormalizedConfig = SolrBackupNormalizedConfig & {
    externalBackupName: string;
};
type WorkflowGeneratedSnapshotConfig = {
    createSnapshotConfig: z.infer<typeof USER_CREATE_SNAPSHOT_OPTIONS>;
};
type WorkflowExternalSnapshotConfig = {
    externallyManagedSnapshotName: string;
};
type WorkflowSnapshotNameConfig = WorkflowGeneratedSnapshotConfig | WorkflowExternalSnapshotConfig;
type NormalizedSnapshotDefinition = {
    repoName: string;
    config: WorkflowSnapshotNameConfig;
    solrBackupConfig?: SolrBackupNormalizedConfig;
};
type NormalizedSnapshotInfo = {
    repos?: z.infer<typeof SOURCE_CLUSTER_REPOS_RECORD>;
    snapshots: Record<string, NormalizedSnapshotDefinition>;
    serializeSnapshotCreation?: boolean;
};
type NormalizedSourceCluster = Omit<z.infer<typeof SOURCE_CLUSTER_CONFIG>, "snapshotInfo"> & {
    snapshotInfo?: NormalizedSnapshotInfo;
};
type ClusterAuthConfig = z.infer<typeof SOURCE_CLUSTER_CONFIG>["authConfig"];
export type NormalizedUserConfig = Omit<InputConfig, "sourceClusters" | "traffic"> & {
    sourceClusters: Record<string, NormalizedSourceCluster>;
    traffic?: Omit<UserTrafficConfig, "kafkaClusters"> & {
        kafkaClusters: Record<string, z.infer<typeof KAFKA_CLUSTER_CONFIG>>;
    };
};

/** A validated config with repeat entries expanded, plus the original input every round revalidates. */
export type ValidatedUserConfig = ExpandedUserConfig & {backfillMaterializationConfig?: string};

export {KAFKA_VERSION} from "./kafkaConfigResolution";

/** Keys of the unreleased pre-flat successive-backfill design, rejected instead of being split into slices. */
const RETIRED_SNAPSHOT_MIGRATION_KEYS = ["backfill", "snapshotSequence"] as const;

function rejectRetiredSnapshotMigrationKeys(data: unknown): void {
    const migrations = (data as {snapshotMigrationConfigs?: unknown} | null)?.snapshotMigrationConfigs;
    if (!Array.isArray(migrations)) {
        return;
    }
    const elements = migrations.flatMap((migration, index) =>
        migration && typeof migration === "object" && !Array.isArray(migration)
            ? RETIRED_SNAPSHOT_MIGRATION_KEYS.filter(key => Object.hasOwn(migration, key)).map(key =>
                new InputValidationElement(["snapshotMigrationConfigs", String(index), key],
                    `Unrecognized key '${key}'. Successive backfills are configured with 'repeat' or ` +
                    `'previousSnapshot' on individual snapshotMigrationConfigs entries.`))
            : []);
    if (elements.length > 0) {
        throw new InputValidationError(elements);
    }
}

async function rewriteLocalStackEndpointForRuntime(s3Endpoint: string): Promise<string> {
    // Determine protocol based on localstack vs localstacks
    const isSecure = /^localstacks:\/\//i.test(s3Endpoint);
    const protocol = isSecure ? 'https://' : 'http://';

    // Extract hostname and port - first normalize to http(s):// for parsing
    const normalizedEndpoint = s3Endpoint.replace(/^localstacks?:\/\//i, protocol);
    const url = new URL(normalizedEndpoint);
    const port = url.port ? `:${url.port}` : '';
    let result;
    try {
        result = await dns.lookup(url.hostname);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (![
            "EAI_AGAIN",
            "ENODATA",
            "ENOTFOUND",
            "EREFUSED",
            "ESERVFAIL",
            "ETIMEOUT",
        ].includes(code ?? "")) {
            throw error;
        }
        // The CLI may run outside Kubernetes while this hostname is intended
        // for workload DNS. Keep it resolvable in the eventual pod.
        return `${protocol}${url.hostname}${port}`;
    }
    let s3Ip = result.address;
    if (result.family === 6) {
        s3Ip = `[${s3Ip}]`;
    }
    return `${protocol}${s3Ip}${port}`;
}

async function rewriteRepoEndpointIfLocalStack(
    snapshotRepo: z.infer<typeof REPO_CONFIG>,
    repoName: string,
    resolveLocalStackDns: boolean
): Promise<z.infer<typeof DENORMALIZED_REPO_CONFIG>>
{
    // The localstack:// rewrite below is an S3 addressing workaround, not a
    // generic emulator feature: resolving the host to an IP forces the AWS SDK
    // out of virtual-host-style addressing. See MetadataMigration/DEVELOPER_GUIDE.md.
    //
    // Path-style emulators need none of this. fake-gcs-server is reached through
    // a plain http:// endpoint (see the gcs/ chart templates), and GcsRepo.create
    // infers "emulator" from a non-empty endpoint and installs NoCredentials.
    // So the check below is a no-op for gs:// URIs and useLocalStack stays false,
    // not because GCS lacks an emulator, but because it does not need the rewrite.
    const useLocalStack = /^localstacks?:\/\//i.test(snapshotRepo.endpoint ?? "");
    if (snapshotRepo.endpoint && useLocalStack) {
        snapshotRepo.endpoint = resolveLocalStackDns
            ? await rewriteLocalStackEndpointForRuntime(snapshotRepo.endpoint)
            : snapshotRepo.endpoint.replace(
                /^localstack:\/\//i,
                "http://"
            ).replace(
                /^localstacks:\/\//i,
                "https://"
            );
    }
    return { ...snapshotRepo, useLocalStack, repoName };
}

async function rewriteRepoRecordEndpointIfLocalStack(
    snapshotRepos: z.infer<typeof SOURCE_CLUSTER_REPOS_RECORD>,
    resolveLocalStackDns: boolean
): Promise<z.infer<typeof SOURCE_CLUSTER_REPOS_RECORD>>
{
    const entries = Object.entries(snapshotRepos);
    const rewrittenEntries = await Promise.all(
        entries.map(async ([repoName, repoConfig]) => {
            const rewritten = await rewriteRepoEndpointIfLocalStack(
                repoConfig,
                repoName,
                resolveLocalStackDns
            );
            return [repoName, rewritten] as const;
        })
    );
    return Object.fromEntries(rewrittenEntries);
}

/** Retained as the normalization boundary used by callers before validation. */
export function setNamesInUserConfig(userConfig: InputConfig): InputConfig {
    return userConfig;
}

function makeProxyServiceEndpoint(proxyName: string, listenPort: number, hasTls: boolean): string {
    return `${hasTls ? "https" : "http"}://${proxyName}:${listenPort}`;
}

function defaultProxyTlsConfig(proxyName: string) {
    const awsRegion = process.env.PROXY_DEFAULT_AWS_REGION;
    const dnsNames = [
        proxyName,
        `${proxyName}.ma`,
        `${proxyName}.ma.svc.cluster.local`,
    ];
    if (awsRegion) {
        dnsNames.push(`*.elb.${awsRegion}.amazonaws.com`);
    }
    return {
        mode: "certManager" as const,
        issuerRef: {
            name: "migrations-ca",
            kind: "ClusterIssuer" as const,
        },
        dnsNames,
        duration: "2160h",
        renewBefore: "360h",
    };
}

type TransformPipeline = z.infer<typeof TRANSFORM_PIPELINE>;
type TransformContextValue = z.infer<typeof TRANSFORM_CONTEXT_VALUE>;

const PROVIDER_BY_LANGUAGE = {
    javascript: "JsonJSTransformerProvider",
    python: "JsonPythonTransformerProvider",
} as const;

const CAPTURE_PROXY_SSL_TRUST_CERT_PEM_ENV_VAR = "CAPTURE_PROXY_SSL_TRUST_CERT_PEM";

function lowerTransformPipeline(
    pipeline: TransformPipeline | undefined,
    fileSourceRegistry: FileSourceRegistry
) {
    if (pipeline === undefined || pipeline.length === 0) {
        return undefined;
    }

    return JSON.stringify(pipeline.map(transform => {
        const lowered = lowerTransformSpec(transform, fileSourceRegistry);
        return {
            [lowered.providerName]: lowered.config
        };
    }));
}

function lowerTransformSpec(
    transform: TransformPipeline[number],
    fileSourceRegistry: FileSourceRegistry
): {providerName: string; config: unknown} {
    if ("transformName" in transform && transform.transformName !== undefined) {
        return {
            providerName: transform.transformName,
            config: lowerNamedTransformContext(transform.context, fileSourceRegistry)
        };
    }

    if (!("entryPoint" in transform) || transform.entryPoint === undefined) {
        throw new Error("Transform spec is missing entryPoint or transformName after schema validation.");
    }

    const entryPoint = transform.entryPoint;
    const scriptConfig: Record<string, unknown> =
        "javascript" in entryPoint ? {
            initializationScript: entryPoint.javascript
        } :
        "javascriptFile" in entryPoint ? {
            initializationScriptFile: fileSourceRegistry.resolveFileRef(entryPoint.javascriptFile)
        } :
        "python" in entryPoint ? {
            initializationScript: entryPoint.python
        } : {
            initializationScriptFile: fileSourceRegistry.resolveFileRef(entryPoint.pythonFile)
        };

    lowerScriptTransformContext(scriptConfig, transform.context, fileSourceRegistry);

    return {
        providerName: "javascript" in entryPoint || "javascriptFile" in entryPoint
            ? PROVIDER_BY_LANGUAGE.javascript
            : PROVIDER_BY_LANGUAGE.python,
        config: scriptConfig
    };
}

function lowerNamedTransformContext(
    context: TransformPipeline[number]["context"],
    fileSourceRegistry: FileSourceRegistry
) {
    if (context === undefined) {
        return {};
    }
    if (typeof context === "string") {
        return context;
    }

    const config: Record<string, unknown> = {};
    const dirs = context.valueDirectories?.map(directory => ({
        path: fileSourceRegistry.resolveDirectory(directory)
    })) ?? [];
    if (dirs.length > 0) {
        config.providerConfigDirs = dirs;
    }

    const providerConfigFiles = lowerFileBackedContextValues(context.values ?? {}, fileSourceRegistry);
    if (Object.keys(providerConfigFiles.files).length > 0) {
        config.providerConfigFiles = providerConfigFiles.files;
    }
    Object.assign(config, providerConfigFiles.literalValues);
    return config;
}

function lowerScriptTransformContext(
    scriptConfig: Record<string, unknown>,
    context: TransformPipeline[number]["context"],
    fileSourceRegistry: FileSourceRegistry
) {
    if (context === undefined) {
        return;
    }
    if (typeof context === "string") {
        scriptConfig.bindingsObject = JSON.stringify(context);
        return;
    }

    const dirs = context.valueDirectories?.map(directory => ({
        path: fileSourceRegistry.resolveDirectory(directory)
    })) ?? [];
    if (dirs.length > 0) {
        scriptConfig.bindingsObjectDirs = dirs;
    }

    const loweredValues = lowerFileBackedContextValues(context.values ?? {}, fileSourceRegistry);
    if (Object.keys(loweredValues.files).length > 0) {
        scriptConfig.bindingsObjectFiles = loweredValues.files;
    }
    if (Object.keys(loweredValues.literalValues).length > 0) {
        scriptConfig.bindingsObject = loweredValues.literalValues;
    }
}

function lowerFileBackedContextValues(
    values: Record<string, TransformContextValue>,
    fileSourceRegistry: FileSourceRegistry
) {
    const files: Record<string, {path: string}> = {};
    const literalValues: Record<string, unknown> = {};
    for (const [key, contextValue] of Object.entries(values)) {
        if ("value" in contextValue) {
            literalValues[key] = contextValue.value;
        } else {
            files[key] = {
                path: fileSourceRegistry.resolveFileRef(contextValue.fromFile)
            };
        }
    }
    return {files, literalValues};
}

type CollectionRouting = Pick<z.infer<typeof USER_SNAPSHOT_MIGRATION_SLICE_CONFIG>,
    "staticCollectionRouting" | "regexCollectionRouting">;

/** Both lists travel to the Java tools together as one JSON object, matching their --collection-routing argument. */
function collectionRoutingFields(routing: CollectionRouting | undefined): {collectionRouting?: string} {
    const {staticCollectionRouting, regexCollectionRouting} = routing ?? {};
    if (staticCollectionRouting === undefined && regexCollectionRouting === undefined) {
        return {};
    }
    return {
        collectionRouting: JSON.stringify({
            ...(staticCollectionRouting === undefined ? {} : {staticCollectionRouting}),
            ...(regexCollectionRouting === undefined ? {} : {regexCollectionRouting}),
        })
    };
}

function prepareMetadataConfig(
    config: z.infer<typeof USER_SNAPSHOT_MIGRATION_SLICE_CONFIG>["metadataMigrationConfig"],
    skipApprovals: boolean,
    collectionRouting?: CollectionRouting
) {
    if (config === undefined) {
        return undefined;
    }

    const {metadataTransforms, ...rest} = config;
    const fileSourceRegistry = new FileSourceRegistry();
    const generatedConfig = lowerTransformPipeline(metadataTransforms, fileSourceRegistry);
    return ARGO_METADATA_OPTIONS.parse({
        ...rest,
        logLevels: {
            root: rest.logLevels?.root ?? "info",
        },
        resources: rest.resources,
        skipEvaluateApproval: rest.skipEvaluateApproval ?? skipApprovals,
        skipMigrateApproval: rest.skipMigrateApproval ?? skipApprovals,
        ...fileSourceRegistry.resolvedFields,
        ...collectionRoutingFields(collectionRouting),
        ...(generatedConfig === undefined ? {} : {transformerConfig: generatedConfig}),
    });
}

function trimToUndefined(value: unknown): string | undefined {
    const trimmed = typeof value === "string" ? value.trim() : undefined;
    return trimmed ? trimmed : undefined;
}

/**
 * Resolve the failed-document-stream S3 region/endpoint before the workflow is created, so the
 * destination is recorded in run history rather than discovered from pod env at runtime.
 *
 * The user explicitly selects either an S3 destination or the disabled mode. The workflow-facing
 * representation remains flat because it is passed directly to the RFS command.
 */
export function resolveFailedDocumentStreamS3(
    config: z.infer<typeof FAILED_DOCUMENT_STREAM_CONFIG>,
    repoConfig: { awsRegion?: string; endpoint?: string } | undefined,
    deploymentDefaults: z.infer<typeof DEPLOYMENT_DEFAULTS_CONFIG>
): Record<string, string | number | boolean | undefined> {
    if (config.type === "disabled") {
        return {
            failedDocumentStreamS3Bucket: undefined,
            disableFailedDocumentStream: true,
            failedDocumentStreamS3Region: undefined,
            failedDocumentStreamS3Endpoint: undefined,
        };
    }

    const bucket = config.bucket.trim();
    const userRegion = trimToUndefined(config.region);
    const userEndpoint = trimToUndefined(config.endpoint);
    const region = userRegion
        ?? trimToUndefined(repoConfig?.awsRegion)
        ?? trimToUndefined(deploymentDefaults.defaultS3Region);
    const endpoint = userEndpoint
        ?? trimToUndefined(repoConfig?.endpoint)
        ?? trimToUndefined(deploymentDefaults.defaultS3Endpoint);

    if (!region) {
        throw new Error(
            `failed document stream S3 bucket '${bucket}' was set but no region could be determined. ` +
            `Set documentBackfillConfig.failedDocumentStream.region, the snapshot repo's awsRegion, ` +
            `or the deployment default region.`
        );
    }

    return {
        failedDocumentStreamS3Prefix: config.prefix,
        failedDocumentStreamS3Bucket: bucket,
        disableFailedDocumentStream: false,
        failedDocumentStreamS3Region: region,
        failedDocumentStreamS3Endpoint: endpoint,
        failedDocumentStreamMaxBufferBytes: config.maxBufferBytes,
    };
}

/**
 * Precompute the memory-tier table for memory-tier scaling: [start, start×f, start×f², …] with the
 * last entry clamped to exactly maxMemory, where start is the (already defaulted) RFS container
 * memory. Computed here so neither Argo expressions nor bash ever do quantity arithmetic; workers
 * and the fleet monitor only ever see the resolved per-tier quantities. A fixed-memory backfill
 * uses its configured container limit as the only tier.
 */
export function resolveMemoryScalingTierTable(
    memoryScaling: { growthFactor?: number; maxMemory: string } | undefined,
    resources: { requests?: { memory?: string }; limits?: { memory?: string } } | undefined
): string[] {
    const startQuantity = resources?.requests?.memory;
    const limitQuantity = resources?.limits?.memory;
    const baseLimit = limitQuantity ?? startQuantity ?? DEFAULT_RESOURCES.RFS.limits.memory;
    if (memoryScaling === undefined) {
        return [baseLimit];
    }
    if (!startQuantity) {
        throw new Error("memoryScaling requires resources.requests.memory as the tier-0 starting size.");
    }
    const startBytes = parseK8sQuantity(startQuantity);
    if (startBytes <= 0) throw new Error("memoryScaling requires a positive starting memory size.");
    const maxBytes = parseK8sQuantity(memoryScaling.maxMemory);
    const growthFactor = RFS_MEMORY_GROWTH_FACTOR.parse(memoryScaling.growthFactor);
    if (maxBytes === parseK8sQuantity(baseLimit)) return [baseLimit];
    if (limitQuantity !== undefined && parseK8sQuantity(limitQuantity) !== startBytes) {
        throw new Error(
            `memoryScaling requires resources requests.memory (${startQuantity}) == limits.memory `
            + `(${limitQuantity}); each tier sets both to the same tier value.`);
    }
    if (maxBytes < startBytes) {
        throw new Error(
            `memoryScaling.maxMemory (${memoryScaling.maxMemory}) must be at least the starting size `
            + `resources.requests.memory (${startQuantity}).`);
    }
    const MEBI = 1024 * 1024;
    // Keep the operator's quantities at both ends. Only intermediate tiers round up to whole Mi.
    const tierTable: string[] = [startQuantity];
    let lastBytes = startBytes;
    for (let bytes = startBytes * growthFactor; bytes < maxBytes; bytes *= growthFactor) {
        const mib = Math.ceil(bytes / MEBI);
        const rounded = mib * MEBI;
        if (rounded >= maxBytes) break;
        if (rounded > lastBytes) {
            tierTable.push(`${mib}Mi`);
            lastBytes = rounded;
        }
    }
    if (maxBytes > startBytes) {
        tierTable.push(memoryScaling.maxMemory);
    }
    return tierTable;
}

function prepareDocumentBackfillConfig(
    config: z.infer<typeof USER_SNAPSHOT_MIGRATION_SLICE_CONFIG>["documentBackfillConfig"],
    repoConfig: { awsRegion?: string; endpoint?: string } | undefined,
    deploymentDefaults: z.infer<typeof DEPLOYMENT_DEFAULTS_CONFIG>,
    skipApprovals: boolean,
    collectionRouting?: CollectionRouting
) {
    if (config === undefined) {
        return undefined;
    }

    const {documentTransforms, failedDocumentStream, memoryScaling, ...rest} = config;
    const memoryScalingTierTable = resolveMemoryScalingTierTable(memoryScaling, rest.resources);
    const fileSourceRegistry = new FileSourceRegistry();
    const generatedConfig = lowerTransformPipeline(documentTransforms, fileSourceRegistry);
    return ARGO_RFS_OPTIONS.parse({
        ...rest,
        ...(memoryScalingTierTable.length > 1 && rest.otelMetricsCollectorEndpoint === DEFAULT_OTEL_METRICS_COLLECTOR_ENDPOINT
            ? {otelMetricsCollectorEndpoint: "http://otel-collector-local:4317"} : {}),
        logLevels: {
            root: rest.logLevels?.root ?? "info",
            bulkRequestTrace: rest.logLevels?.bulkRequestTrace ?? "off",
            failedRequests: rest.logLevels?.failedRequests ?? "warn",
        },
        ...resolveFailedDocumentStreamS3(failedDocumentStream, repoConfig, deploymentDefaults),
        memoryScalingTierTable,
        skipApproval: rest.skipApproval ?? skipApprovals,
        ...fileSourceRegistry.resolvedFields,
        ...collectionRoutingFields(collectionRouting),
        ...(generatedConfig === undefined ? {} : {docTransformerConfig: generatedConfig}),
    });
}

function prepareReplayerConfig(
    config: UserReplayerConfig | undefined
) {
    const configuredLogLevels = config && "logLevels" in config ? config.logLevels : undefined;
    const {requestTransforms, tupleTransforms, tupleOutput, ...rest} = config ?? {};
    const fileSourceRegistry = new FileSourceRegistry();
    const generatedRequestConfig = lowerTransformPipeline(requestTransforms, fileSourceRegistry);
    const generatedTupleConfig = lowerTransformPipeline(tupleTransforms, fileSourceRegistry);

    return ARGO_REPLAYER_OPTIONS.parse({
        ...rest,
        ...(tupleOutput?.type === "s3" ? {
            tupleS3Bucket: tupleOutput.bucket,
            tupleS3Region: tupleOutput.region,
            tupleS3Prefix: tupleOutput.prefix,
            tupleS3Endpoint: tupleOutput.endpoint,
        } : {}),
        logLevels: {
            root: configuredLogLevels?.root ?? "info",
        },
        ...fileSourceRegistry.resolvedFields,
        ...(generatedRequestConfig === undefined ? {} : {transformerConfig: generatedRequestConfig}),
        ...(generatedTupleConfig === undefined ? {} : {tupleTransformerConfig: generatedTupleConfig}),
    });
}

function flattenSuppressCaptureForHeaderMatch(value: unknown): string[] | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    if (typeof value !== "object" || Array.isArray(value)) {
        return [];
    }
    return Object.entries(value).flatMap(([headerName, pattern]) => [headerName, String(pattern)]);
}

function prepareProxyConfig(
    config: z.infer<typeof CAPTURE_CONFIG>["proxyConfig"]
) {
    const fileSourceRegistry = new FileSourceRegistry();
    const {
        suppressCaptureForHeaderMatch,
        ...configWithoutHeaderMatch
    } = config;
    const loweredHeaderMatch = flattenSuppressCaptureForHeaderMatch(suppressCaptureForHeaderMatch);
    const loweredConfig = {
        ...configWithoutHeaderMatch,
        ...(loweredHeaderMatch === undefined ? {} : {suppressCaptureForHeaderMatch: loweredHeaderMatch}),
    };
    const tls = loweredConfig.tls;
    const logLevels = {
        root: config.logLevels?.root ?? "info",
    };

    if (tls !== undefined && "clientAuth" in tls && tls.clientAuth !== undefined) {
        const {clientAuth} = tls;
        const trustCertConfig = clientAuth.trustedClientCaFile !== undefined
            ? {
                sslTrustCertFile: fileSourceRegistry.resolveFileRef(clientAuth.trustedClientCaFile)
            }
            : {
                sslTrustCertPem: clientAuth.trustedClientCaPem,
                sslTrustCertPemEnvVar: CAPTURE_PROXY_SSL_TRUST_CERT_PEM_ENV_VAR
            };
        return ARGO_PROXY_OPTIONS.parse({
            ...loweredConfig,
            logLevels,
            ...trustCertConfig,
            requireClientAuth: true,
            ...fileSourceRegistry.resolvedFields,
        });
    }

    return ARGO_PROXY_OPTIONS.parse({
        ...loweredConfig,
        logLevels,
        ...fileSourceRegistry.resolvedFields,
    });
}

function proxyDeploymentChecksumConfig(config: Record<string, unknown>): Record<string, unknown> {
    const result = {...config};
    const tls = result.tls;
    if (tls && typeof tls === "object" && !Array.isArray(tls)) {
        const tlsRecord = tls as Record<string, unknown>;
        const clientAuth = tlsRecord.clientAuth;
        if (clientAuth && typeof clientAuth === "object" && !Array.isArray(clientAuth)) {
            const clientAuthRecord = {...clientAuth as Record<string, unknown>};
            delete clientAuthRecord.consoleClientSecretName;
            result.tls = {
                ...tlsRecord,
                clientAuth: clientAuthRecord,
            };
        }
    }
    return result;
}

function normalizeTrafficConfig(traffic: InputConfig["traffic"]): InputConfig["traffic"] {
    // Drop user-schema sentinel placeholders that are equivalent to omission so
    // AJV validates the canonical user config rather than Zod's empty-string defaults.
    if (!traffic) {
        return traffic;
    }

    const normalizedProxies: NonNullable<InputConfig["traffic"]>["proxies"] = {};
    for (const [key, proxy] of Object.entries(traffic.proxies ?? {})) {
        let normalized = proxy;

        // Secure-by-default: inject self-signed TLS when no TLS config is specified.
        // Users can opt out with tls.mode: "plaintext".
        if (!normalized.proxyConfig?.tls) {
            normalized = {
                ...normalized,
                proxyConfig: {
                    ...normalized.proxyConfig,
                    tls: defaultProxyTlsConfig(key),
                },
            };
        }

        // Strip plaintext mode so Argo sees no TLS. This preserves existing HTTP behavior.
        if (normalized.proxyConfig?.tls &&
            'mode' in normalized.proxyConfig.tls &&
            normalized.proxyConfig.tls.mode === "plaintext") {
            const {tls: _, ...proxyConfigWithoutTls} = normalized.proxyConfig;
            normalized = {...normalized, proxyConfig: proxyConfigWithoutTls};
        }

        normalizedProxies[key] = normalized;
    }

    const normalizedS3Sources: NonNullable<InputConfig["traffic"]>["s3Sources"] = {};
    for (const [key, s3] of Object.entries(traffic.s3Sources ?? {})) {
        normalizedS3Sources[key] = s3;
    }

    return {
        ...traffic,
        proxies: normalizedProxies,
        s3Sources: normalizedS3Sources,
    };
}

function normalizeSnapshotInfo(
    snapshotInfo: z.infer<typeof SOURCE_CLUSTER_CONFIG>["snapshotInfo"]
): NormalizedSnapshotInfo | undefined {
    if (!snapshotInfo) {
        return undefined;
    }
    if ("snapshots" in snapshotInfo) {
        return snapshotInfo;
    }

    return {
        repos: snapshotInfo.repos,
        serializeSnapshotCreation: snapshotInfo.serializeSnapshotCreation,
        snapshots: Object.fromEntries(
            Object.entries(snapshotInfo.backups).map(([label, backup]) => {
                if ("createBackupConfig" in backup) {
                    const {
                        repoName,
                        createBackupConfig,
                    } = backup;
                    const {
                        collectionAllowlist,
                        topology,
                        ...createBackupOptions
                    } = createBackupConfig;
                    const normalizedCollectionAllowlist = collectionAllowlist ?? [];
                    return [
                        label,
                        {
                            repoName,
                            config: {
                                createSnapshotConfig: {
                                    ...createBackupOptions,
                                    solrCollections: normalizedCollectionAllowlist,
                                    ...(topology ? {solrTopology: topology} : {}),
                                },
                            },
                            solrBackupConfig: {
                                collectionAllowlist: normalizedCollectionAllowlist,
                                ...(topology ? {topology} : {}),
                            },
                        },
                    ];
                }

                const {
                    externalBackupName,
                    repoName,
                    collectionAllowlist,
                    ...solrBackupOptions
                } = backup;
                return [
                    label,
                    {
                        repoName,
                        config: {
                            externallyManagedSnapshotName: externalBackupName,
                        },
                        solrBackupConfig: {
                            ...solrBackupOptions,
                            externalBackupName,
                            collectionAllowlist: collectionAllowlist ?? [],
                        },
                    },
                ];
            })
        ),
    };
}

function normalizeSourceClusters(
    sourceClusters: InputConfig["sourceClusters"]
): NormalizedUserConfig["sourceClusters"] {
    return Object.fromEntries(
        Object.entries(sourceClusters).map(([sourceName, sourceCluster]) => [
            sourceName,
            {
                ...sourceCluster,
                snapshotInfo: normalizeSnapshotInfo(sourceCluster.snapshotInfo),
            },
        ])
    );
}

function normalizeUserConfigForValidation(userConfig: InputConfig): InputConfig {
    const namedConfig = setNamesInUserConfig(userConfig);
    return {
        ...namedConfig,
        traffic: normalizeTrafficConfig(namedConfig.traffic),
        ...(namedConfig.traffic
            ? {
                traffic: {
                    ...normalizeTrafficConfig(namedConfig.traffic),
                    kafkaClusters: Object.fromEntries(
                        Object.entries(namedConfig.traffic.kafkaClusters ?? {}).map(([key, cluster]) => [
                            key,
                            normalizeKafkaClusterConfig(cluster)
                        ])
                    ),
                },
            }
            : {}),
    } as InputConfig;
}

export function normalizeUserConfig(userConfig: InputConfig): NormalizedUserConfig {
    const validationNormalized = normalizeUserConfigForValidation(userConfig);
    return {
        ...validationNormalized,
        traffic: validationNormalized.traffic
            ? {
                ...validationNormalized.traffic,
                kafkaClusters: validationNormalized.traffic.kafkaClusters ?? {},
            }
            : undefined,
        sourceClusters: normalizeSourceClusters(validationNormalized.sourceClusters),
    };
}

/** Build a NAMED_KAFKA_CLIENT_CONFIG from a kafka cluster reference and topic. */
function buildKafkaClientConfig(
    kafkaClusterKey: string,
    kafkaClusters: Record<string, z.infer<typeof KAFKA_CLUSTER_CONFIG>>,
    topic: string
) {
    const cluster = kafkaClusters[kafkaClusterKey];
    if (!cluster) {
        throw new Error(`Kafka cluster '${kafkaClusterKey}' not found in traffic.kafkaClusters`);
    }
    const topicDefinition = cluster.topics?.[topic];
    if (!topicDefinition) {
        throw new Error(
            `Kafka topic '${topic}' not found in traffic.kafkaClusters.${kafkaClusterKey}.topics`
        );
    }
    const authoredTopicSpec = topicDefinition.specOverrides ?? {};
    const topicSpecOverrides = {
        ...DEFAULT_KAFKA_TOPIC_SPEC_OVERRIDES,
        ...authoredTopicSpec,
        config: {
            ...DEFAULT_KAFKA_TOPIC_SPEC_OVERRIDES.config,
            ...(
                typeof authoredTopicSpec.config === "object"
                && authoredTopicSpec.config !== null
                && !Array.isArray(authoredTopicSpec.config)
                    ? authoredTopicSpec.config
                    : {}
            ),
        },
    };
    if ('existing' in cluster) {
        const auth = cluster.existing.auth ?? {type: "none" as const};
        return {
            enableMSKAuth: cluster.existing.enableMSKAuth,
            kafkaConnection: cluster.existing.kafkaConnection,
            kafkaTopic: topic,
            managedByWorkflow: false,
            listenerName: "",
            authType: auth.type,
            secretName: "secretName" in auth ? auth.secretName : "",
            caSecretName: "caSecretName" in auth ? auth.caSecretName : "",
            kafkaUserName: "kafkaUserName" in auth ? (auth.kafkaUserName ?? "") : "",
            topicSpecOverrides,
            label: kafkaClusterKey
        };
    }
    const auth = resolveWorkflowManagedKafkaAuth(cluster as WorkflowManagedKafkaClusterConfig);
    const listenerName = auth.type === "scram-sha-512" ? "tls" : "plain";
    const listenerPort = auth.type === "scram-sha-512" ? 9093 : 9092;
    // autoCreate — Strimzi creates a deterministic bootstrap service for the selected internal listener.
    return {
        enableMSKAuth: false,
        kafkaConnection: `${kafkaClusterKey}-kafka-bootstrap:${listenerPort}`,
        kafkaTopic: topic,
        managedByWorkflow: true,
        listenerName,
        authType: auth.type,
        secretName: auth.type === "scram-sha-512" ? `${kafkaClusterKey}-migration-app` : "",
        caSecretName: auth.type === "scram-sha-512" ? `${kafkaClusterKey}-cluster-ca-cert` : "",
        kafkaUserName: auth.type === "scram-sha-512" ? `${kafkaClusterKey}-migration-app` : "",
        topicSpecOverrides,
        label: kafkaClusterKey
    };
}

type WorkflowManagedTopicTimestampType = "LogAppendTime" | "CreateTime";

function defaultWorkflowManagedTopicTimestampType(
    kafkaConfig: ReturnType<typeof buildKafkaClientConfig>,
    requiredTimestampType: WorkflowManagedTopicTimestampType
) {
    if (!kafkaConfig.managedByWorkflow) {
        return kafkaConfig;
    }
    const topicSpecOverrides =
        kafkaConfig.topicSpecOverrides ?? DEFAULT_KAFKA_TOPIC_SPEC_OVERRIDES;
    const topicConfig = topicSpecOverrides.config ?? {};
    const configuredTimestampType = topicConfig["message.timestamp.type"];
    if (configuredTimestampType !== undefined) {
        if (configuredTimestampType !== requiredTimestampType) {
            throw new Error(
                `Workflow-managed topic '${kafkaConfig.kafkaTopic}' requires `
                + `'message.timestamp.type' to be '${requiredTimestampType}', but received `
                + `'${String(configuredTimestampType)}'.`
            );
        }
        return kafkaConfig;
    }
    return {
        ...kafkaConfig,
        topicSpecOverrides: {
            ...topicSpecOverrides,
            config: {
                ...topicConfig,
                "message.timestamp.type": requiredTimestampType,
            },
        },
    };
}

function isGenerateSnapshot(config: WorkflowSnapshotNameConfig): config is WorkflowGeneratedSnapshotConfig {
    return 'createSnapshotConfig' in config;
}

function isExternalSnapshot(config: WorkflowSnapshotNameConfig): config is WorkflowExternalSnapshotConfig {
    return 'externallyManagedSnapshotName' in config;
}

function isSolrSourceVersion(version: string | undefined): boolean {
    return typeof version === "string" && version.startsWith("SOLR ");
}

function needsSolrExternalPrepare(
    sourceCluster: Pick<NormalizedSourceCluster, "version">,
    snapshotDef: NormalizedSnapshotDefinition
): snapshotDef is NormalizedSnapshotDefinition & { solrBackupConfig: SolrExternalBackupNormalizedConfig } {
    return isSolrSourceVersion(sourceCluster.version)
        && snapshotDef.solrBackupConfig !== undefined
        && snapshotDef.solrBackupConfig.externalBackupName !== undefined
        && isExternalSnapshot(snapshotDef.config);
}

function solrCreateSnapshotConfigForBackup(snapshotDef: NormalizedSnapshotDefinition & { solrBackupConfig: SolrBackupNormalizedConfig }) {
    const {
        externalBackupName: _externalBackupName,
        collectionAllowlist,
        topology,
        ...runtimeOptions
    } = snapshotDef.solrBackupConfig;
    return {
        ...runtimeOptions,
        solrCollections: collectionAllowlist,
        ...(topology ? {solrTopology: topology} : {}),
    };
}

function solrCollectionAllowlistForSnapshot(snapshotDef: NormalizedSnapshotDefinition): string[] {
    return snapshotDef.solrBackupConfig?.collectionAllowlist ?? [];
}

function applySolrCollectionAllowlist<T extends {indexAllowlist?: string[]} | undefined>(
    config: T,
    collectionAllowlist: string[]
): T {
    if (config === undefined || collectionAllowlist.length === 0) {
        return config;
    }
    if ((config.indexAllowlist ?? []).length > 0) {
        return config;
    }
    return {
        ...config,
        indexAllowlist: collectionAllowlist,
    } as T;
}

type SnapshotMigrationEntry = NormalizedUserConfig["snapshotMigrationConfigs"][number];

/**
 * Return the migration entries with each successive-backfill sequence in chain order, at the position of its
 * first listed member, and record each member's sequence name. Validation guarantees that a sequence owns
 * its source and target, so the pair identifies it. Entries outside sequences keep their order.
 */
function orderSnapshotSequences(
    userConfig: ValidatedUserConfig,
    sequenceNames: Map<SnapshotMigrationEntry, string>,
): SnapshotMigrationEntry[] {
    const migrations = userConfig.snapshotMigrationConfigs;
    const pairOf = (mc: SnapshotMigrationEntry) => JSON.stringify([mc.fromSource, mc.toTarget]);
    const sequencePairs = new Set([
        ...migrations.filter(mc => mc.previousSnapshot !== undefined).map(pairOf),
        ...(userConfig.repeatSequences ?? []).map(sequence =>
            JSON.stringify([sequence.fromSource, sequence.toTarget])),
    ]);
    if (sequencePairs.size === 0) {
        return migrations;
    }
    const ordered: SnapshotMigrationEntry[] = [];
    const emitted = new Set<string>();
    for (const mc of migrations) {
        const pair = pairOf(mc);
        if (!sequencePairs.has(pair)) {
            ordered.push(mc);
            continue;
        }
        if (emitted.has(pair)) {
            continue;
        }
        emitted.add(pair);
        const members = migrations.filter(member => pairOf(member) === pair);
        const name = crdName(mc.fromSource, mc.toTarget);
        let current = members.find(member => member.previousSnapshot === undefined);
        while (current && !sequenceNames.has(current)) {
            sequenceNames.set(current, name);
            ordered.push(current);
            const predecessor: SnapshotMigrationEntry = current;
            current = members.find(member => member.previousSnapshot === predecessor.fromSnapshot);
        }
        if (members.some(member => !sequenceNames.has(member))) {
            throw new Error(`Snapshot sequence '${name}' is not a single chain of previousSnapshot links`);
        }
    }
    return ordered;
}

export interface MigrationConfigTransformerOptions {
    resolveLocalStackDns?: boolean;
}

export class MigrationConfigTransformer extends StreamSchemaTransformer<
    typeof OVERALL_MIGRATION_CONFIG,
    typeof ARGO_MIGRATION_CONFIG_PRE_ENRICH
> {
    constructor(
        private readonly deploymentDefaults: z.infer<typeof DEPLOYMENT_DEFAULTS_CONFIG> = {},
        private readonly options: MigrationConfigTransformerOptions = {}
    ) {
        super(OVERALL_MIGRATION_CONFIG, ARGO_MIGRATION_CONFIG_PRE_ENRICH);
    }

    validateInput(data: unknown): ValidatedUserConfig {
        return this.withFirstRound(this.validateUnexpandedInput(data), data);
    }

    /** Expand each repeat entry into its first round; a config without one is returned as is. */
    private withFirstRound(userConfig: NormalizedUserConfig, data: unknown): ValidatedUserConfig {
        const expanded = expandBackfillPolicies(userConfig);
        if (expanded === userConfig) {
            return userConfig;
        }
        // Retain the original input so every round applies the same validation, defaults, and
        // normalization. Re-parsing normalized options can change checksum field order.
        return {
            ...expanded,
            backfillMaterializationConfig: JSON.stringify({
                userConfig: data, deploymentDefaults: this.deploymentDefaults,
            }),
        };
    }

    /** Validate and normalize without expanding repeat entries into their rounds. */
    validateUnexpandedInput(data: unknown): NormalizedUserConfig {
        rejectRetiredSnapshotMigrationKeys(data);
        // First pass: zod schema validation (including refinements)
        const parsed = super.validateInput(data);
        const validationNormalized = normalizeUserConfigForValidation(parsed);

        // Second pass: unified schema validation against the normalized user-config shape.
        // Internal transformer normalization may add fields that are not user-facing.
        validateInputAgainstUnifiedSchema(validationNormalized);

        // Third pass: check for extra keys
        validateNoExtraConfigKeys(data, OVERALL_MIGRATION_CONFIG);

        return normalizeUserConfig(parsed);
    }

    async transform(input: ValidatedUserConfig): Promise<OutputConfig> {
        const processedInput = await this.preprocessInput(input);
        return await this.transformSync(processedInput);
    }

    async resolveForConsoleResources(rawData: unknown): Promise<{
        userConfig: NormalizedUserConfig;
        workflowConfig: OutputConfig;
    }> {
        const authored = this.validateUnexpandedInput(rawData);
        const firstRound = this.withFirstRound(authored, rawData);
        const submitted = await this.preprocessInput(firstRound);
        const workflowConfig = this.validateOutput(await this.transformSync(submitted));
        // The resource view lists what the user wrote, at the path they wrote it. A repeat entry's
        // snapshot definition is shown there, not the first round generated from it.
        const userConfig = firstRound === authored ? submitted : await this.preprocessInput(authored);
        return {userConfig, workflowConfig};
    }

    private async preprocessInput<T extends NormalizedUserConfig>(input: T): Promise<T> {
        const processedSourceClusters = {...input.sourceClusters};

        for (const [name, cluster] of Object.entries(input.sourceClusters)) {
            if (cluster.snapshotInfo !== undefined && cluster.snapshotInfo.repos !== undefined) {
                processedSourceClusters[name] = {
                    ...cluster,
                    snapshotInfo: {
                        ...cluster.snapshotInfo,
                        repos: await rewriteRepoRecordEndpointIfLocalStack(
                            cluster.snapshotInfo.repos,
                            this.options.resolveLocalStackDns ?? true
                        )
                    }
                };
            }
        }

        return { ...input, sourceClusters: processedSourceClusters };
    }

    private async transformSync(userConfig: ValidatedUserConfig): Promise<OutputConfig> {
        if (userConfig.snapshotMigrationConfigs.some(migration => migration.repeat)) {
            throw new Error("Repeated backfills must be validated from their original user configuration");
        }
        const kafkaClusters = this.buildKafkaClusters(userConfig);
        const proxies = this.buildProxies(userConfig, userConfig.skipApprovals ?? false);
        const s3TrafficLoaders = this.buildS3TrafficLoaders(userConfig);
        const snapshots = this.buildSnapshots(userConfig);
        const snapshotMigrations = await this.buildSnapshotMigrations(userConfig);
        const trafficReplays = this.buildTrafficReplays(userConfig);

        // Compute config checksums with dependency chaining
        const cs = MigrationConfigTransformer.configChecksum;
        const csDep = MigrationConfigTransformer.checksumForDependency;
        const PROXY_SCHEMA = z.object({...USER_PROXY_WORKFLOW_OPTIONS.shape, ...USER_PROXY_PROCESS_OPTIONS.shape});
        const RFS_SCHEMA = USER_RFS_PROCESS_OPTIONS;
        const kafkaChecksums = new Map(kafkaClusters.map(k => [
            k.name,
            cs(MigrationConfigTransformer.kafkaClusterContract(k as Record<string, unknown>))
        ]));

        const proxiesWithChecksums = proxies.map(p => {
            const proxyChecksumConfig = proxyDeploymentChecksumConfig(p.proxyConfig as Record<string, unknown>);
            const kafkaChecksum = kafkaChecksums.get(p.kafkaConfig.label) ?? '';
            const kafkaIdentity = MigrationConfigTransformer.kafkaClientIdentity(p.kafkaConfig as Record<string, unknown>);
            const sourceConnectionIdentityWithoutAuth =
                MigrationConfigTransformer.clusterConnectionIdentityWithoutAuth(p.sourceConnectionIdentity);
            const topicConfigChecksum = cs(
                kafkaIdentity,
                p.kafkaConfig.kafkaTopic,
                p.kafkaConfig.topicSpecOverrides,
                kafkaChecksum
            );
            const sourceConnectionIdentityChecksum = cs(sourceConnectionIdentityWithoutAuth);
            return {
                ...p,
                kafkaConfig: { ...p.kafkaConfig, configChecksum: kafkaChecksum },
                configChecksum: cs(
                    sourceConnectionIdentityWithoutAuth,
                    proxyChecksumConfig,
                    topicConfigChecksum
                ),
                topicConfigChecksum,
                checksumForSnapshot: csDep(
                    PROXY_SCHEMA,
                    proxyChecksumConfig,
                    'snapshot',
                    sourceConnectionIdentityChecksum,
                    topicConfigChecksum
                ),
                checksumForReplayer: csDep(
                    PROXY_SCHEMA,
                    proxyChecksumConfig,
                    'replayer',
                    sourceConnectionIdentityChecksum,
                    topicConfigChecksum
                ),
            };
        });
        const proxyChecksums = new Map(proxiesWithChecksums.map(p => [p.name, p.configChecksum]));
        const proxyChecksumForSnapshot = new Map(proxiesWithChecksums.map(p => [p.name, p.checksumForSnapshot]));
        const proxyChecksumForReplayer = new Map(proxiesWithChecksums.map(p => [p.name, p.checksumForReplayer]));

        const s3LoadersWithChecksums = s3TrafficLoaders.map(s => {
            const kafkaCs = kafkaChecksums.get(s.kafkaConfig.label) ?? '';
            const kafkaIdentity = MigrationConfigTransformer.kafkaClientIdentity(s.kafkaConfig as Record<string, unknown>);
            const topicConfigChecksum = cs(
                kafkaIdentity,
                s.kafkaConfig.kafkaTopic,
                s.kafkaConfig.topicSpecOverrides,
                kafkaCs
            );
            // Replayer & topic checksums are derived from the loader's identity:
            // s3Uri + topic + kafka cluster. Editing the URI would force a reset
            // of the CapturedTraffic resource (VAP-protected); the resulting
            // checksum change is what flags the replayer to re-evaluate.
            const checksum = cs(s.s3Uri, topicConfigChecksum);
            return {
                ...s,
                kafkaConfig: { ...s.kafkaConfig, configChecksum: kafkaCs },
                topicConfigChecksum,
                checksumForReplayer: checksum,
                configChecksum: checksum,
            };
        });
        const s3LoaderChecksumForReplayer = new Map(s3LoadersWithChecksums.map(s => [s.name, s.checksumForReplayer]));

        const snapshotsWithChecksums = snapshots.map(s => ({
            ...s,
            createSnapshotConfig: s.createSnapshotConfig.map((item: z.infer<typeof PER_SOURCE_CREATE_SNAPSHOTS_CONFIG>) => {
                const enrichedDeps = (item.dependsOnProxySetups ?? []).map((dep: {name: string}) => ({
                    ...dep,
                    configChecksum: proxyChecksumForSnapshot.get(dep.name) ?? '',
                }));
                const sourceConnectionIdentity =
                    MigrationConfigTransformer.sourceClusterConnectionIdentity(
                        s.sourceConfig as Record<string, unknown>
                    );
                const repoIdentity = MigrationConfigTransformer.repoIdentity(item.repo as Record<string, unknown>);
                return {
                    ...item,
                    dependsOnProxySetups: enrichedDeps,
                    dependsOn: enrichedDeps.map(d => d.name),
                    configChecksum: cs(
                        sourceConnectionIdentity,
                        item.config,
                        item.solrExternalBackupName ?? '',
                        repoIdentity,
                        ...enrichedDeps.map(d => d.configChecksum)
                    ),
                };
            }),
        }));
        const snapshotChecksums = new Map<string, string>();
        for (const s of snapshotsWithChecksums) {
            for (const item of s.createSnapshotConfig) {
                snapshotChecksums.set([s.sourceConfig.label, item.label].join('-'), item.configChecksum!);
            }
        }

        const migrationsWithChecksums = snapshotMigrations.map(m => {
            const snapshotConfigChecksum = snapshotChecksums.get([m.sourceLabel, m.label].join('-')) ?? '';
            const sourceConnectionIdentityWithoutAuth =
                MigrationConfigTransformer.clusterConnectionIdentityWithoutAuth(m.sourceConnectionIdentity);
            const targetConnectionIdentity = m.targetConnectionIdentity;
            const snapshotRepoIdentity = MigrationConfigTransformer.repoIdentity(
                (m.snapshotConfig.repoConfig ?? {}) as Record<string, unknown>
            );
            const replayerMaterialPart = m.documentBackfillConfig
                ? csDep(RFS_SCHEMA, m.documentBackfillConfig as Record<string, unknown>, 'replayer')
                : '';
            const workloadIdentityMaterialPart = m.documentBackfillConfig
                ? MigrationConfigTransformer.checksumForChangeRestriction(
                    RFS_SCHEMA,
                    m.documentBackfillConfig as Record<string, unknown>,
                    'impossible'
                )
                : '';
            return {
                ...m,
                snapshotConfigChecksum,
                resourceName: crdName(m.sourceLabel, m.targetConfig.label, m.label, m.migrationLabel),
                configChecksum: cs(
                    sourceConnectionIdentityWithoutAuth,
                    m.metadataMigrationConfig,
                    m.documentBackfillConfig,
                    targetConnectionIdentity,
                    snapshotConfigChecksum,
                    m.snapshotNameResolution,
                    snapshotRepoIdentity,
                    ...(m.delta ? [m.delta] : [])
                ),
                checksumForReplayer: cs(targetConnectionIdentity, replayerMaterialPart),
                workloadIdentityChecksum: cs(
                    sourceConnectionIdentityWithoutAuth,
                    targetConnectionIdentity,
                    m.snapshotNameResolution,
                    snapshotRepoIdentity,
                    snapshotConfigChecksum,
                    m.migrationLabel,
                    workloadIdentityMaterialPart,
                    ...(m.delta ? [m.delta] : [])
                ),
            };
        });

        const repeatPolicies = new Map((userConfig.repeatSequences ?? []).map(sequence =>
            [sequence.name, sequence.policy] as const));
        const sequencePlan = planSnapshotSequences(snapshotsWithChecksums, migrationsWithChecksums, repeatPolicies);
        for (const plan of sequencePlan.snapshotSequences ?? []) {
            if (plan.repeat && userConfig.backfillMaterializationConfig) {
                plan.materializationConfig = userConfig.backfillMaterializationConfig;
            }
        }

        const replaysWithChecksums = trafficReplays.map((r, replayIndex) => {
            // Resolve the upstream checksum from either the proxy or the s3 loader.
            // (One and only one will exist; super-refine guarantees no name collisions.)
            const fromCapturedTrafficChecksum =
                proxyChecksumForReplayer.get(r.fromCapturedTraffic) ??
                s3LoaderChecksumForReplayer.get(r.fromCapturedTraffic) ??
                '';
            // A replay to a repeated backfill's target waits for the whole policy, whose later rounds
            // do not exist yet; the workflow runs it after the final round.
            const snapshotSequenceName = (userConfig.repeatSequences ?? [])
                .find(sequence => sequence.toTarget === r.toTarget.label)?.name;
            const sequence = sequencePlan.snapshotSequences?.find(plan => plan.name === snapshotSequenceName);
            if (sequence) sequence.replayIndices = [...(sequence.replayIndices ?? []), replayIndex];
            return ({
                ...r,
                ...(snapshotSequenceName ? {snapshotSequenceName} : {}),
                dependsOn: [
                    r.fromCapturedTraffic,
                    ...migrationsWithChecksums
                        .filter(migration => snapshotSequenceName && migration.sequenceName === snapshotSequenceName)
                        .map(migration => migration.resourceName),
                    ...((r.dependsOnSnapshotMigrations ?? []).flatMap(dep =>
                        migrationsWithChecksums
                            .filter(m =>
                                m.sourceLabel === dep.source &&
                                m.targetConfig.label === r.toTarget.label &&
                                m.label === dep.snapshot
                            )
                            .map(m => [m.sourceLabel, m.targetConfig.label, m.label, m.migrationLabel].join('-'))
                    ))
                ],
                kafkaConfig: { ...r.kafkaConfig, configChecksum: kafkaChecksums.get(r.kafkaConfig.label) ?? '' },
                fromCapturedTrafficConfigChecksum: fromCapturedTrafficChecksum,
                configChecksum: cs(r.replayerConfig, r.targetConnectionIdentity, fromCapturedTrafficChecksum),
                dependsOnSnapshotMigrations: (r.dependsOnSnapshotMigrations ?? []).flatMap(dep =>
                    migrationsWithChecksums
                        .filter(m =>
                            m.sourceLabel === dep.source &&
                            m.targetConfig.label === r.toTarget.label &&
                            m.label === dep.snapshot
                        )
                        .map(m => ({
                            ...dep,
                            migrationLabel: m.migrationLabel,
                            configChecksum: m.checksumForReplayer,
                            resourceName: m.resourceName,
                        }))
                ),
            });
        });

        const kafkasWithChecksums = kafkaClusters.map(k => ({
            ...k,
            configChecksum: kafkaChecksums.get(k.name),
        }));

        const output = {
            requireBeginApproval: userConfig.requireBeginApproval ?? false,
            ...(kafkasWithChecksums.length > 0 ? { kafkaClusters: kafkasWithChecksums } : {}),
            ...(proxiesWithChecksums.length > 0 ? { proxies: proxiesWithChecksums } : {}),
            ...(s3LoadersWithChecksums.length > 0 ? { s3TrafficLoaders: s3LoadersWithChecksums } : {}),
            ...(sequencePlan.snapshots.length > 0 ? { snapshots: sequencePlan.snapshots } : {}),
            ...(migrationsWithChecksums.length > 0 ? { snapshotMigrations: migrationsWithChecksums } : {}),
            ...(sequencePlan.snapshotSequences ? {snapshotSequences: sequencePlan.snapshotSequences} : {}),
            ...(replaysWithChecksums.length > 0 ? { trafficReplays: replaysWithChecksums } : {})
        };

        try {
            return ARGO_MIGRATION_CONFIG_PRE_ENRICH.parse(output);
        } catch (error) {
            throw new Error("Error while safely parsing the transformed workflow " +
                "as a configuration for the argo workflow.", { cause: error });
        }
    }

    /** Build explicitly configured workflow-managed Kafka clusters. */
    private buildKafkaClusters(userConfig: NormalizedUserConfig) {
        const kafkaClusters = resolveKafkaClusters(userConfig);
        return Object.entries(kafkaClusters)
            .filter(([_, config]) => 'autoCreate' in config)
            .map(([name, config]) => ({
                name,
                version: KAFKA_VERSION,
                config: {
                    ...(config as any).autoCreate,
                    auth: resolveWorkflowManagedKafkaAuth(config as WorkflowManagedKafkaClusterConfig),
                },
                topics: Object.keys(config.topics ?? {})
            }));
    }

    /** Denormalize each proxy with source endpoint and kafka client config. */
    private buildProxies(userConfig: NormalizedUserConfig, globalSkipApprovals: boolean) {
        const kafkaClusters = resolveKafkaClusters(userConfig);
        return Object.entries(userConfig.traffic?.proxies || {}).map(([proxyName, proxy]) => {
            const sourceCluster = userConfig.sourceClusters[proxy.source];
            if (!sourceCluster) {
                throw new Error(`Proxy '${proxyName}' references unknown source cluster '${proxy.source}'`);
            }
            const topic = proxy.kafkaTopic;
            const sourceConnectionIdentity = MigrationConfigTransformer.sourceClusterConnectionIdentity({
                ...sourceCluster,
                label: proxy.source,
            });
            const kafkaConfig = buildKafkaClientConfig(
                kafkaClusterNameForReference(proxy),
                kafkaClusters,
                topic
            );
            return {
                name: proxyName,
                kafkaConfig: proxy.proxyConfig.noCapture === true
                    ? kafkaConfig
                    : defaultWorkflowManagedTopicTimestampType(kafkaConfig, "LogAppendTime"),
                sourceConfig: { ...sourceCluster, label: proxy.source },
                sourceConnectionIdentity,
                proxyConfig: prepareProxyConfig(proxy.proxyConfig),
                skipApproval: proxy.skipApproval ?? globalSkipApprovals,
            };
        });
    }

    private getSourceAttachedProxy(userConfig: NormalizedUserConfig, sourceName: string) {
        const matchingProxies = Object.entries(userConfig.traffic?.proxies || {})
            .filter(([_, proxy]) => proxy.source === sourceName);

        if (matchingProxies.length === 0) {
            return undefined;
        }
        if (matchingProxies.length > 1) {
            const proxyNames = matchingProxies.map(([proxyName]) => proxyName).join(", ");
            throw new InputValidationError([
                new InputValidationElement(
                    ["traffic", "proxies"],
                    `Source '${sourceName}' maps to multiple proxies (${proxyNames}). ` +
                    `Console test routing requires exactly zero or one proxy per source.`
                )
            ]);
        }

        const [proxyName, proxy] = matchingProxies[0];
        const hasTls = proxy.proxyConfig.tls !== undefined;
        return {
            name: proxyName,
            endpoint: makeProxyServiceEndpoint(proxyName, proxy.proxyConfig.listenPort, hasTls),
            allowInsecure: hasTls,
        };
    }

    /** Build snapshot creation configs grouped by source cluster. */
    private buildSnapshots(userConfig: ValidatedUserConfig) {
        // Build a map of source → proxy names for dependsOnProxySetups
        const proxyNamesBySource = new Map<string, string[]>();
        for (const [proxyName, proxy] of Object.entries(userConfig.traffic?.proxies || {})) {
            const source = proxy.source;
            if (!proxyNamesBySource.has(source)) proxyNamesBySource.set(source, []);
            proxyNamesBySource.get(source)!.push(proxyName);
        }

        const results: any[] = [];
        for (const [sourceName, sourceCluster] of Object.entries(userConfig.sourceClusters)) {
            const snapshotInfo = sourceCluster.snapshotInfo;
            const createConfigs: any[] = [];

            for (const [snapshotName, snapshotDef] of Object.entries(snapshotInfo?.snapshots || {})) {
                const snapshotConfig = snapshotDef.config;
                // Only generated snapshots and Solr external-backup prepare/validation flow
                // through the snapshot-creation path. ES/OS externally-managed snapshots are
                // handled entirely on the migration side and need no DataSnapshot CR.
                if (!isGenerateSnapshot(snapshotConfig) && !needsSolrExternalPrepare(sourceCluster, snapshotDef)) continue;

                const repoConfig = snapshotInfo?.repos?.[snapshotDef.repoName];
                if (!repoConfig) {
                    throw new Error(`Snapshot '${snapshotName}' in source '${sourceName}' references repo '${snapshotDef.repoName}' which is not defined`);
                }

                const proxyDeps = proxyNamesBySource.get(sourceName);

                // Every round of a repeat policy shares its template's key, which the initial submission creates.
                const repeatSequence = (userConfig.repeatSequences ?? []).find(sequence =>
                    sequence.fromSource === sourceName &&
                    repeatRoundLabelPattern(sequence.templateSnapshot).test(snapshotName));
                const semaphore = this.generateSemaphoreConfig(
                    sourceCluster.version,
                    sourceName,
                    repeatSequence?.templateSnapshot ?? snapshotName,
                    snapshotInfo?.serializeSnapshotCreation
                );

                const dependsOnProxySetups = (proxyDeps ?? []).map(name => ({
                    name,
                    configChecksum: ''
                }));

                if (isGenerateSnapshot(snapshotConfig)) {
                    const { snapshotPrefix: _sp, ...createSnapshotOpts } = snapshotConfig.createSnapshotConfig;
                    createConfigs.push({
                        label: snapshotName,
                        snapshotPrefix: snapshotConfig.createSnapshotConfig.snapshotPrefix || snapshotName,
                        sourceConnectionIdentity: MigrationConfigTransformer.sourceClusterConnectionIdentity({
                            ...sourceCluster,
                            label: sourceName,
                        }),
                        config: {
                            ...createSnapshotOpts,
                        },
                        repo: repoConfig,
                        ...semaphore,
                        dependsOnProxySetups,
                    });
                } else if (needsSolrExternalPrepare(sourceCluster, snapshotDef)) {
                    // Solr external prepare. Build a create-config whose `config` carries
                    // mode:"import" plus optional Solr collection scoping, and record the external
                    // backup name so the workflow uses it verbatim. No backup runs.
                    const solrBackupConfig = solrCreateSnapshotConfigForBackup(snapshotDef);
                    createConfigs.push({
                        label: snapshotName,
                        snapshotPrefix: snapshotName,
                        sourceConnectionIdentity: MigrationConfigTransformer.sourceClusterConnectionIdentity({
                            ...sourceCluster,
                            label: sourceName,
                        }),
                        config: {
                            ...solrBackupConfig,
                            mode: "import" as const,
                        },
                        repo: repoConfig,
                        solrExternalBackupName: snapshotDef.solrBackupConfig.externalBackupName,
                        ...semaphore,
                        dependsOnProxySetups,
                    });
                } else {
                    throw new Error(`Unexpected snapshot config for '${snapshotName}' in source '${sourceName}'`);
                }
            }

            if (createConfigs.length > 0) {
                const { snapshotInfo: _si, ...restOfSource } = sourceCluster;
                const proxy = this.getSourceAttachedProxy(userConfig, sourceName);
                results.push({
                    createSnapshotConfig: createConfigs,
                    sourceConfig: {
                        ...restOfSource,
                        label: sourceName,
                        ...(proxy ? {proxy} : {})
                    }
                });
            }
        }
        return results;
    }

    /** Build one resolved SnapshotMigration config for each authored slice. */
    private async buildSnapshotMigrations(userConfig: ValidatedUserConfig) {
        const results: any[] = [];
        const sequenceNames = new Map<SnapshotMigrationEntry, string>();
        const previousResults = new Map<SnapshotMigrationEntry, any>();

        for (const mc of orderSnapshotSequences(userConfig, sequenceNames)) {
            const {
                fromSource,
                toTarget,
                fromSnapshot,
                slice: migrationLabel,
            } = mc;

            const sourceCluster = userConfig.sourceClusters[fromSource];
            const targetCluster = userConfig.targetClusters[toTarget];
            if (!sourceCluster) {
                throw new Error(`Migration references unknown source cluster '${fromSource}'`);
            }
            if (!targetCluster) {
                throw new Error(`Migration references unknown target cluster '${toTarget}'`);
            }

            const { snapshotInfo: _si, ...restOfSource } = sourceCluster;

            const snapshotDef = sourceCluster.snapshotInfo?.snapshots[fromSnapshot];
            if (!snapshotDef) {
                throw new Error(`Migration references snapshot '${fromSnapshot}' not defined in source '${fromSource}'`);
            }

            const globallyUniqueSnapshotName = `${fromSource}-${fromSnapshot}`;
            const repoConfig = sourceCluster.snapshotInfo?.repos?.[snapshotDef.repoName];

            const snapshotConfig = snapshotDef.config;
            let snapshotNameResolution:
                | { externalSnapshotName: string }
                | { dataSnapshotResourceName: string }
                | { dataSnapshotResourceName: string; externalSnapshotName: string };
            if (needsSolrExternalPrepare(sourceCluster, snapshotDef)) {
                // Solr external prepare creates a DataSnapshot CR (so the migration waits for
                // validation/schema capture), but the snapshot name used is the external,
                // pre-existing one -- not a workflow-generated name.
                snapshotNameResolution = {
                    dataSnapshotResourceName: globallyUniqueSnapshotName,
                    externalSnapshotName: snapshotDef.solrBackupConfig.externalBackupName,
                };
            } else if (isExternalSnapshot(snapshotConfig)) {
                snapshotNameResolution = {
                    externalSnapshotName: snapshotConfig.externallyManagedSnapshotName,
                };
            } else {
                snapshotNameResolution = { dataSnapshotResourceName: globallyUniqueSnapshotName };
            }

            const sequenceName = sequenceNames.get(mc);
            const skipApprovals = mc.skipApprovals ?? userConfig.skipApprovals ?? false;
            const solrCollectionAllowlist = isSolrSourceVersion(sourceCluster.version)
                ? solrCollectionAllowlistForSnapshot(snapshotDef)
                : [];
            const sourceConnectionIdentity = MigrationConfigTransformer.sourceClusterConnectionIdentity({
                ...sourceCluster,
                label: fromSource,
            });
            const targetConnectionIdentity = MigrationConfigTransformer.targetClusterConnectionIdentity({
                ...targetCluster,
                label: toTarget,
            });
            const metadataMigrationConfig = prepareMetadataConfig(
                applySolrCollectionAllowlist(mc.metadataMigrationConfig, solrCollectionAllowlist),
                skipApprovals,
                mc
            );
            const documentBackfillConfig = prepareDocumentBackfillConfig(
                applySolrCollectionAllowlist(mc.documentBackfillConfig, solrCollectionAllowlist),
                repoConfig,
                this.deploymentDefaults,
                skipApprovals,
                mc
            );
            const current = {
                    label: fromSnapshot,
                    migrationLabel,
                    snapshotNameResolution,
                    snapshotConfigChecksum: '',
                    metadataMigrationConfig,
                    // A delta applies updates and deletes by document ID, so every round preserves source IDs.
                    documentBackfillConfig: sequenceName && documentBackfillConfig
                        ? {...documentBackfillConfig, serverGeneratedIds: "NEVER"}
                        : documentBackfillConfig,
                    sourceConnectionIdentity,
                    targetConnectionIdentity,
                    sourceVersion: sourceCluster.version || "",
                    sourceLabel: fromSource,
                    ...(sourceCluster.endpoint ? {sourceEndpoint: sourceCluster.endpoint} : {}),
                    ...(sourceCluster.allowInsecure !== undefined ? {sourceAllowInsecure: sourceCluster.allowInsecure} : {}),
                    ...(sourceCluster.authConfig ? {sourceAuth: sourceCluster.authConfig} : {}),
                    targetConfig: { ...targetCluster, label: toTarget },
                    snapshotConfig: {
                        label: fromSnapshot,
                        ...(repoConfig ? {
                            repoConfig: {
                                ...repoConfig,
                                repoName: snapshotDef.repoName
                            }
                        } : {})
                    },
                    ...(sequenceName ? {sequenceName} : {}),
                };
            const previous = mc.previousSnapshot === undefined
                ? undefined
                : [...previousResults.entries()].find(([entry]) =>
                    entry.fromSource === fromSource && entry.toTarget === toTarget &&
                    entry.slice === migrationLabel && entry.fromSnapshot === mc.previousSnapshot)?.[1];
            if (sequenceName && previous) {
                Object.assign(current, {
                    delta: {previousSnapshotNameResolution: previous.snapshotNameResolution},
                    previousMigrationResourceName: crdName(fromSource, toTarget, mc.previousSnapshot!, migrationLabel),
                });
            }
            previousResults.set(mc, current);
            results.push(current);
        }
        return results;
    }

    /** Build traffic replay configs by resolving captured-traffic source → kafka chain.
     * The source can be either a live capture proxy or a one-time S3 load — both
     * appear identical to the replayer (kafka cluster + topic). */
    private buildTrafficReplays(userConfig: NormalizedUserConfig) {
        const kafkaClusters = resolveKafkaClusters(userConfig);
        const proxies = userConfig.traffic?.proxies ?? {};
        const s3Sources = userConfig.traffic?.s3Sources ?? {};

        return Object.entries(userConfig.traffic?.replayers || {}).map(([name, replayer]) => {
            const sourceName = replayer.fromCapturedTraffic;
            const proxy = proxies[sourceName];
            const s3Source = s3Sources[sourceName];

            if (!proxy && !s3Source) {
                throw new Error(`Replayer references unknown captured-traffic source '${sourceName}'`);
            }

            const targetCluster = userConfig.targetClusters[replayer.toTarget];
            if (!targetCluster) {
                throw new Error(`Replayer references unknown target cluster '${replayer.toTarget}'`);
            }

            // proxy and s3Source share the same shape for what the replayer cares about:
            // a kafka cluster reference, a topic name, and a sourceLabel.
            const kafkaCluster = kafkaClusterNameForReference(proxy ?? s3Source ?? {});
            const topic = proxy?.kafkaTopic ?? s3Source!.kafkaTopic;
            const sourceLabel = proxy?.source ?? s3Source!.sourceLabel;

            const replayerConfig = prepareReplayerConfig(
                replayer.replayerConfig
            );
            const targetConnectionIdentity = MigrationConfigTransformer.targetClusterConnectionIdentity({
                ...targetCluster,
                label: replayer.toTarget,
            });

            return {
                name,
                sourceLabel,
                fromCapturedTraffic: sourceName,
                fromCapturedTrafficSourceKind: proxy ? "proxy" : "s3",
                kafkaClusterName: kafkaCluster,
                kafkaConfig: buildKafkaClientConfig(kafkaCluster, kafkaClusters, topic),
                toTarget: { ...targetCluster, label: replayer.toTarget },
                targetConnectionIdentity,
                replayerConfig,
                ...(replayer.dependsOnSnapshotMigrations ? { dependsOnSnapshotMigrations: replayer.dependsOnSnapshotMigrations } : {}),
            };
        });
    }

    /** Build one denormalized loader entry per traffic.s3Sources item. */
    private buildS3TrafficLoaders(userConfig: NormalizedUserConfig) {
        const kafkaClusters = resolveKafkaClusters(userConfig);
        const s3Sources = userConfig.traffic?.s3Sources ?? {};
        return Object.entries(s3Sources).map(([name, s3]) => {
            const kafkaCluster = kafkaClusterNameForReference(s3);
            const topic = s3.kafkaTopic;
            return {
                name,
                sourceLabel: s3.sourceLabel,
                s3Uri: s3.s3Uri,
                awsRegion: s3.awsRegion,
                ...(s3.endpoint ? { endpoint: s3.endpoint } : {}),
                kafkaClusterName: kafkaCluster,
                kafkaConfig: defaultWorkflowManagedTopicTimestampType(
                    buildKafkaClientConfig(kafkaCluster, kafkaClusters, topic),
                    "CreateTime"
                ),
            };
        });
    }

    private generateSemaphoreConfig(
        sourceVersion: string,
        sourceName: string,
        snapshotName: string,
        serializeSnapshotCreationOverride: boolean | undefined
    ) {
        const serialize = resolveSerializeSnapshotCreation(sourceVersion, serializeSnapshotCreationOverride);
        return {
            semaphoreConfigMapName: 'concurrency-config',
            semaphoreKey: generateSemaphoreKey(serialize, sourceName, snapshotName)
        };
    }

    /**
     * Pick only the fields from `data` whose schema annotation includes `dep` in checksumFor,
     * then hash them (plus any extra upstream checksums).
     */
    static checksumForDependency(
        schema: z.ZodObject<any>,
        data: Record<string, unknown>,
        dep: ChecksumDependency,
        ...upstreamChecksums: (string | undefined)[]
    ): string {
        const picked: Record<string, unknown> = {};
        for (const [key, fieldSchema] of Object.entries(schema.shape)) {
            const meta = (fieldSchema as z.ZodType).meta() as FieldMeta | undefined;
            if (meta?.checksumFor?.includes(dep)) {
                picked[key] = data[key];
            }
        }
        return MigrationConfigTransformer.configChecksum(picked, ...upstreamChecksums);
    }

    /**
     * Pick only fields whose schema annotation matches a change restriction.
     * Used for stable workload identity, where gated fields must not create
     * parallel Kubernetes workloads.
     */
    static checksumForChangeRestriction(
        schema: z.ZodObject<any>,
        data: Record<string, unknown>,
        restriction: NonNullable<FieldMeta["changeRestriction"]>,
        ...upstreamChecksums: (string | undefined)[]
    ): string {
        const picked: Record<string, unknown> = {};
        for (const [key, fieldSchema] of Object.entries(schema.shape)) {
            const meta = (fieldSchema as z.ZodType).meta() as FieldMeta | undefined;
            if (meta?.changeRestriction === restriction) {
                picked[key] = data[key];
            }
        }
        return MigrationConfigTransformer.configChecksum(picked, ...upstreamChecksums);
    }

    static authIdentity(authConfig?: ClusterAuthConfig): Record<string, string> {
        const emptyAuthIdentity = {
            authType: "none",
            authBasicSecretName: "",
            authSigv4Region: "",
            authSigv4Service: "",
            authMtlsClientSecretName: "",
            authMtlsCaCertHash: "",
        };
        if (!authConfig) {
            return emptyAuthIdentity;
        }
        if ("basic" in authConfig) {
            return {
                ...emptyAuthIdentity,
                authType: "basic",
                authBasicSecretName: authConfig.basic.secretName,
            };
        }
        if ("sigv4" in authConfig) {
            return {
                ...emptyAuthIdentity,
                authType: "sigv4",
                authSigv4Region: authConfig.sigv4.region,
                authSigv4Service: authConfig.sigv4.service ?? "es",
            };
        }
        return {
            ...emptyAuthIdentity,
            authType: "mtls",
            authMtlsClientSecretName: authConfig.mtls.clientSecretName,
            authMtlsCaCertHash: MigrationConfigTransformer.identityHash(authConfig.mtls.caCert),
        };
    }

    static targetClusterConnectionIdentity(clusterConfig: Record<string, unknown>): Record<string, unknown> {
        const authIdentity = MigrationConfigTransformer.authIdentity(clusterConfig.authConfig as ClusterAuthConfig);
        return {
            label: clusterConfig.label,
            endpoint: clusterConfig.endpoint ?? "",
            allowInsecure: clusterConfig.allowInsecure ?? false,
            solrContextPath: clusterConfig.solrContextPath ?? "",
            ...authIdentity,
        };
    }

    static sourceClusterConnectionIdentity(clusterConfig: Record<string, unknown>): Record<string, unknown> {
        const {label, ...identityWithoutVersion} =
            MigrationConfigTransformer.targetClusterConnectionIdentity(clusterConfig);
        return {
            label,
            version: clusterConfig.version ?? "",
            ...identityWithoutVersion,
        };
    }

    static clusterConnectionIdentityWithoutAuth(
        connectionIdentity: Record<string, unknown>
    ): Record<string, unknown> {
        // Preserve the legacy no-auth hash shape so existing proxies do not redeploy
        // once when source auth is removed from their deployment contract.
        return {
            label: connectionIdentity.label ?? "",
            version: connectionIdentity.version ?? "",
            endpoint: connectionIdentity.endpoint ?? "",
            allowInsecure: connectionIdentity.allowInsecure ?? false,
            solrContextPath: connectionIdentity.solrContextPath ?? "",
            authType: "none",
            authBasicSecretName: "",
            authSigv4Region: "",
            authSigv4Service: "",
            authMtlsClientSecretName: "",
            authMtlsCaCertHash: "",
        };
    }

    static kafkaClusterContract(kafkaCluster: Record<string, unknown>): Record<string, unknown> {
        const config = (kafkaCluster.config ?? {}) as Record<string, unknown>;
        return {
            name: kafkaCluster.name ?? "",
            version: kafkaCluster.version ?? "",
            auth: config.auth ?? {},
            clusterSpecOverrides: config.clusterSpecOverrides ?? {},
            nodePoolSpecOverrides: config.nodePoolSpecOverrides ?? {},
        };
    }

    static kafkaClientIdentity(kafkaConfig: Record<string, unknown>): Record<string, unknown> {
        return {
            kafkaClusterName: kafkaConfig.label ?? "",
            kafkaBrokers: kafkaConfig.kafkaConnection ?? "",
            kafkaManagedByWorkflow: kafkaConfig.managedByWorkflow ?? false,
            kafkaAuthType: kafkaConfig.authType ?? "none",
            kafkaEnableMSKAuth: kafkaConfig.enableMSKAuth ?? false,
            kafkaSecretName: kafkaConfig.secretName ?? "",
            kafkaCaSecretName: kafkaConfig.caSecretName ?? "",
            kafkaUserName: kafkaConfig.kafkaUserName ?? "",
        };
    }

    static repoIdentity(repoConfig: Record<string, unknown>): Record<string, unknown> {
        return {
            repoName: repoConfig.repoName ?? "",
            repoPathUri: repoConfig.repoPathUri ?? "",
            awsRegion: repoConfig.awsRegion ?? "",
            endpoint: repoConfig.endpoint ?? "",
            s3RoleArn: repoConfig.s3RoleArn ?? "",
            useLocalStack: repoConfig.useLocalStack ?? false,
        };
    }

    static identityHash(value: unknown): string {
        return "sha256:" + createHash('sha256')
            .update(JSON.stringify(value))
            .digest('hex');
    }

    static configChecksum(...parts: unknown[]): string {
        return createHash('sha256')
            .update(JSON.stringify(parts))
            .digest('hex')
            .slice(0, 16);
    }
}
