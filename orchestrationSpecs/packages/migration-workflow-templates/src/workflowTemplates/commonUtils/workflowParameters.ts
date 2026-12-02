import {BaseExpression, FromParameterExpression, WorkflowParameterSource, configMapKey, defineParam, expr, InputParamDef, typeToken} from "@opensearch-migrations/argo-workflow-builders";

export const DEFAULT_WORKFLOW_SCRIPTS_ROOT = "/root/workflows/.workflowScripts";

export const CommonWorkflowParameters = {
    s3SnapshotConfigMap: defineParam({expression: "s3-snapshot-config"}),
    gcsSnapshotConfigMap: defineParam({expression: "gcs-snapshot-config"}),
    imageConfigMapName: defineParam({expression: "migration-image-config"}),
    migrationParentWorkflowName: defineParam({expression: ""}),
    migrationRunNumber: defineParam({expression: "0"}),
    workflowScriptsRoot: defineParam({expression: DEFAULT_WORKFLOW_SCRIPTS_ROOT})
} as const;

export const PROVIDER_CONFIG_MAP_NAME = "provider-config";

// Target cloud provider ("aws" | "gcp" | "azure"), used to select cloud-specific
// behavior such as the capture proxy's internal load-balancer annotation.
//
// This MUST be resolved as a TEMPLATE INPUT (via addInputsFromRecord on the entry
// template), NOT as a global workflow argument: Argo v4 does not evaluate
// valueFrom.configMapKeyRef on a Workflow's global spec.arguments when the workflow
// is submitted via workflowTemplateRef (the console CLI path) — it takes the static
// `value` fallback. configMapKeyRef IS honored on template `inputs`. This mirrors how
// image params resolve (defaultImagesMap): resolve at the top template's inputs, then
// thread the resolved value down the step chain via selectInputsForRegister.
//
// The expression ("aws") is a build-time fallback. The provider-config ConfigMap is
// rendered unconditionally by Helm with the cloudProvider key always present, because
// Argo v4 errors on a missing configMapKeyRef key even with optional:true.
export function cloudProviderResolvedInput(): { cloudProvider: InputParamDef<string, false> } {
    return {
        cloudProvider: defineParam({
            from: configMapKey(PROVIDER_CONFIG_MAP_NAME, "cloudProvider"),
            type: typeToken<string>(),
            expression: "aws",
        }),
    };
}

// Deployer-supplied AWS tags as a single "Key=Value,Key2=Value2" string, used to tag the AWS
// resources that workflow templates cause EKS Auto Mode to create -- today, the capture proxy's
// Network Load Balancer and its target group, listeners and security group.
//
// This has to travel through a ConfigMap rather than being baked in at build time because the tags
// are chosen per deployment (aws-bootstrap.sh --tags -> the chart's aws.resourceTags -> the
// provider-config ConfigMap). It resolves as a TEMPLATE INPUT for the same reason cloudProvider
// does -- see the note above.
//
// Empty string means "no tags configured": consumers must omit the annotation entirely rather than
// emit an empty one. The provider-config ConfigMap always renders the key (empty if unset) because
// Argo v4 errors on a missing configMapKeyRef key even with optional:true.
export function awsResourceTagsResolvedInput(): { awsResourceTags: InputParamDef<string, false> } {
    return {
        awsResourceTags: defineParam({
            from: configMapKey(PROVIDER_CONFIG_MAP_NAME, "awsResourceTags"),
            type: typeToken<string>(),
            expression: "",
        }),
    };
}

export const WORKFLOW_SCRIPTS_ROOT_ENV = "WORKFLOW_SCRIPTS_ROOT";

export function workflowScriptRootEnvVars(
    workflowScriptsRoot: BaseExpression<string>,
) {
    return {
        [WORKFLOW_SCRIPTS_ROOT_ENV]: workflowScriptsRoot
    } as const;
}

export function workflowScriptCommand(
    scriptName: string
): string {
    return `exec "\${${WORKFLOW_SCRIPTS_ROOT_ENV}}/${scriptName}"`;
}

/** Keep migration resources discoverable under the originating workflow when a child executes a round. */
export function migrationWorkflowName() {
    const parent = new FromParameterExpression<string, WorkflowParameterSource>(
        {kind: "workflow", parameterName: "migrationParentWorkflowName"});
    return expr.ternary(expr.isEmpty(parent), expr.getWorkflowValue("name"), parent);
}

export function workflowIdentityEnvVars() {
    // WORKFLOW_NAME groups logs under the root; PARENT_* identifies the executing workflow whose lifetime monitors follow.
    return {
        WORKFLOW_NAME: migrationWorkflowName(),
        WORKFLOW_UID: expr.getWorkflowValue("uid"),
        PARENT_WORKFLOW_NAME: expr.getWorkflowValue("name"),
        PARENT_WORKFLOW_UID: expr.getWorkflowValue("uid")
    } as const;
}
