export {DUPLICATE_RESOURCE_IDENTITY_ISSUE} from "@opensearch-migrations/schemas/browser";
export {
    annotateDraftChanges,
    applyEditOperation,
    applyEditOperationToObject,
    buildEditStateFromObject,
    buildEditStateFromObjectWithValidation,
    emptyWorkflowConfigForEditing,
    inputSchemaValidationError,
    projectConfigYaml,
    rawRepairState,
    syntaxValidation,
    validationForConfig,
    validationFromError,
    validationSuccess,
} from "./editConfig";
export type {
    ConfigEditCoreOptions,
    ConfigYamlProjectionV1,
} from "./editConfig";
export {
    configureEditModelUnifiedSchema,
} from "./schemaEditModel";
export {
    createdExternalResourceOperations,
    externalResourceSelectionOperations,
} from "./externalResourceOperations";
export type {
    ExternalResourceSelectionValue,
} from "./externalResourceOperations";
export type {
    EditApplyResultV1,
    EditDiagnostic,
    EditDiagnosticCode,
    EditInputHint,
    EditNode,
    EditNodeRename,
    EditNodeStatus,
    EditOperation,
    EditStateV1,
    JsonSchema,
    SchemaEditContext,
} from "./schemaEditModel";
export {
    jsonOptionalObjectNeedsToggle,
    zodOptionalObjectNeedsToggle,
    OPTIONAL_OBJECT_DISABLED,
    OPTIONAL_OBJECT_ENABLED,
} from "./schemaEditModel";
export {
    formatInputValidationError,
    InputValidationElement,
    InputValidationError,
    parseWithValidation,
    stripComments,
} from "./inputValidation";
export {
    validateNoExtraConfigKeys,
} from "./extraKeyValidation";
export {
    DEFAULT_AUTO_CREATE_CONFIG,
    DEFAULT_KAFKA_CLUSTER_NAME,
    KAFKA_VERSION,
    kafkaClusterNameForReference,
    looseKafkaEntriesForConfig,
    normalizeKafkaClusterConfig,
    resolveKafkaClusters,
    resolveWorkflowManagedKafkaAuth,
} from "./kafkaConfigResolution";
export type {
    KafkaClusterConfig,
    WorkflowManagedKafkaClusterConfig,
} from "./kafkaConfigResolution";
export {
    buildValidationElements,
    validateInputAgainstUnifiedSchema,
} from "./unifiedSchemaValidator";
export {
    buildConfigDependencyGraph,
} from "./configDependencies";
export type {
    ConfigReferenceEdge,
} from "./configDependencies";
export {
    configReferences,
    configRemovalImpact,
    groupSnapshotMigrationNavigation,
    projectConfigResourceGraph,
} from "./resourceGraph";
export type {
    ConfigReference,
    ConfigRemovalImpactEntry,
    ResourceGraphDiagnostic,
    ResourceGraphDraft,
    ResourceGraphEditCapability,
    ResourceGraphNode,
    ResourceGraphRelationship,
    ResourceGraphSnapshot,
} from "./resourceGraph";
