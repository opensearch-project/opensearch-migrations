import {z} from "zod";
import {
    CLUSTER_VERSION_STRING,
    COMPLETE_SNAPSHOT_CONFIG,
    DEFAULT_RESOURCES,
    NAMED_TARGET_CLUSTER_CONFIG,
    ARGO_RFS_OPTIONS,
} from "@opensearch-migrations/schemas";
import {
    BaseExpression,
    expr,
    INTERNAL,
    selectInputsForRegister,
    makeParameterLoop,
    typeToken,
    WorkflowBuilder
} from "@opensearch-migrations/argo-workflow-builders";
import {MigrationConsole} from "./migrationConsole";
import {ResourceManagement} from "./resourceManagement";
import {DocumentBulkLoad, getRfsDeploymentName} from "./documentBulkLoad";
import {RfsCoordinatorCluster, getRfsCoordinatorClusterName, makeRfsCoordinatorConfig} from "./rfsCoordinatorCluster";
import {CommonWorkflowParameters, workflowScriptCommand, workflowScriptRootEnvVars} from "./commonUtils/workflowParameters";
import {makeRequiredImageParametersForKeys} from "./commonUtils/imageDefinitions";
import {CONTAINER_TEMPLATE_RETRY_STRATEGY} from "./commonUtils/resourceRetryStrategy";
import {minAvailableForSingleReplicaDependency, scalingFromOptions} from "./commonUtils/scalableWorkload";
import {RFS_MEMORY_TIER_LABEL} from "./commonUtils/resourceLabels";

export function getRfsTierPolicyConfigMapName(sessionName: BaseExpression<string>) {
    return expr.concat(sessionName, expr.literal("-rfs-tier-policy"));
}

export const RfsBackfill = WorkflowBuilder.create({
    k8sResourceName: "rfs-backfill",
    serviceAccountName: "argo-workflow-executor"
})

    .addParams(CommonWorkflowParameters)

    // Publishing the policy releases the monitor after all tier manifests have been applied.
    .addTemplate("renderTierPolicy", t => t
        .addRequiredInput("sessionName", typeToken<string>())
        .addRequiredInput("crdName", typeToken<string>())
        .addRequiredInput("crdUid", typeToken<string>())
        .addRequiredInput("configChecksum", typeToken<string>())
        .addRequiredInput("tierPolicyJson", typeToken<string>())
        .addInputsFromRecord(makeRequiredImageParametersForKeys(["MigrationConsole"]))
        .addContainer(c => c
            .addImageInfo(c.inputs.imageMigrationConsoleLocation, c.inputs.imageMigrationConsolePullPolicy)
            .addResources(DEFAULT_RESOURCES.SHELL_MIGRATION_CONSOLE_CLI)
            .addCommand(["/bin/bash", "-lc"])
            .addEnvVarsFromRecord({
                SESSION_NAME: c.inputs.sessionName,
                SNAPSHOT_MIGRATION_NAME: c.inputs.crdName,
                SM_UID: c.inputs.crdUid,
                CONFIG_CHECKSUM: c.inputs.configChecksum,
                TIER_POLICY_JSON: c.inputs.tierPolicyJson,
                TIER_POLICY_CONFIGMAP: getRfsTierPolicyConfigMapName(c.inputs.sessionName),
                RFS_MEMORY_TIER_LABEL: expr.literal(RFS_MEMORY_TIER_LABEL),
                ...workflowScriptRootEnvVars(t.inputs.workflowParameters.workflowScriptsRoot)
            })
            .addArgs([workflowScriptCommand("renderRfsTierPolicy.sh")])
        )
        .addRetryParameters(CONTAINER_TEMPLATE_RETRY_STRATEGY)
    )

    // Create the runtime once per SnapshotMigration, then wait while the monitor reconciles it.
    .addTemplate("setupAndRunRfsBackfill", t => t
        .addRequiredInput("sourceVersion", typeToken<z.infer<typeof CLUSTER_VERSION_STRING>>())
        .addRequiredInput("sourceLabel", typeToken<string>())
        .addRequiredInput("targetConfig", typeToken<z.infer<typeof NAMED_TARGET_CLUSTER_CONFIG>>())
        .addRequiredInput("snapshotConfig", typeToken<z.infer<typeof COMPLETE_SNAPSHOT_CONFIG>>())
        .addRequiredInput("sessionName", typeToken<string>())
        .addRequiredInput("documentBackfillConfig", typeToken<z.infer<typeof ARGO_RFS_OPTIONS>>())
        .addRequiredInput("migrationLabel", typeToken<string>())
        .addRequiredInput("crdName", typeToken<string>())
        .addRequiredInput("crdUid", typeToken<string>())
        .addRequiredInput("configChecksum", typeToken<string>())
        .addRequiredInput("checksumForReplayer", typeToken<string>())
        .addInputsFromRecord(makeRequiredImageParametersForKeys(["ReindexFromSnapshot", "MigrationConsole", "CoordinatorCluster"]))

        .addSteps(b => {
            const backfillConfig = expr.deserializeRecord(b.inputs.documentBackfillConfig);
            const createRfsCluster = expr.not(
                expr.get(backfillConfig, "useTargetClusterForWorkCoordination"));
            const rfsCoordinatorConfig = expr.ternary(
                createRfsCluster,
                expr.serialize(makeRfsCoordinatorConfig(getRfsCoordinatorClusterName(b.inputs.sessionName))),
                b.inputs.targetConfig
            );
            const scaling = scalingFromOptions(b.inputs.documentBackfillConfig);
            const tierTable = expr.getLoose(backfillConfig, "memoryScalingTierTable");
            const backfillSession = expr.serialize(expr.makeDict({
                sessionName: b.inputs.sessionName,
                deploymentName: getRfsDeploymentName(b.inputs.sessionName),
                memoryScaling: expr.mergeDicts(
                    expr.makeDict({tiers: expr.cast(tierTable).to<string[]>()}),
                    expr.ternary(expr.hasKey(backfillConfig, "maxTotalPods"),
                        expr.makeDict({max_total_pods: expr.getLoose(backfillConfig, "maxTotalPods")}),
                        expr.makeDict({}))),
            }));
            return b
                .addStep("setupRfsConsoleConfig", MigrationConsole, "getConsoleConfig", c =>
                    c.register({
                        ...selectInputsForRegister(b, c),
                        targetConfig: rfsCoordinatorConfig,
                        backfillSession
                    })
                )

                .addStep("applyRfsDoneCronJob", DocumentBulkLoad, "applyRfsDoneCronJob", c =>
                    c.register({
                        ...selectInputsForRegister(b, c),
                        sessionName: b.inputs.sessionName,
                        crdName: b.inputs.crdName,
                        crdUid: b.inputs.crdUid,
                        configChecksum: b.inputs.configChecksum,
                        checksumForReplayer: b.inputs.checksumForReplayer,
                        usesDedicatedCoordinator: expr.ternary(createRfsCluster, expr.literal("true"), expr.literal("false")),
                        fromSnapshotMigrationK8sLabel: b.inputs.migrationLabel,
                        consoleConfigContents: c.steps.setupRfsConsoleConfig.outputs.configContents,
                        podReplicas: expr.asString(scaling.podReplicas),
                        tierPolicyConfigMap: getRfsTierPolicyConfigMapName(b.inputs.sessionName),
                    })
                )

                .addStep("createRfsCoordinator", RfsCoordinatorCluster, "createRfsCoordinator", c =>
                        c.register({
                            clusterName: getRfsCoordinatorClusterName(b.inputs.sessionName),
                            coordinatorImage: b.inputs.imageCoordinatorClusterLocation,
                            ownerName: b.inputs.crdName,
                            ownerUid: b.inputs.crdUid,
                            minPodReplicas: minAvailableForSingleReplicaDependency(scaling.minPodReplicas),
                            sourceK8sLabel: b.inputs.sourceLabel,
                            targetK8sLabel: expr.jsonPathStrict(b.inputs.targetConfig, "label"),
                            snapshotK8sLabel: expr.jsonPathStrict(b.inputs.snapshotConfig, "label"),
                            fromSnapshotMigrationK8sLabel: b.inputs.migrationLabel
                        }),
                    {when: {templateExp: createRfsCluster}}
                )

                .addStep<"applyWorkerTiers", typeof DocumentBulkLoad, "startTierBackfillFromConfig", {tier: number, memoryOverride: string}>(
                    "applyWorkerTiers", DocumentBulkLoad, "startTierBackfillFromConfig", c =>
                    c.register({
                        ...selectInputsForRegister(b, c),
                        rfsCoordinatorConfig,
                        memoryTier: expr.toString(expr.get(c.item, "tier")),
                        tierMemoryOverride: expr.get(c.item, "memoryOverride"),
                    }), {loopWith: steps => makeParameterLoop(steps.applyRfsDoneCronJob.outputs.tierEntries)}
                )

                .addStep("renderTierPolicy", INTERNAL, "renderTierPolicy", c =>
                    c.register({
                        ...selectInputsForRegister(b, c),
                        sessionName: b.inputs.sessionName,
                        crdName: b.inputs.crdName,
                        crdUid: b.inputs.crdUid,
                        tierPolicyJson: c.steps.applyRfsDoneCronJob.outputs.tierPolicyJson,
                    })
                )

                .addStep("waitIndefinitelyForSnapshotMigration", ResourceManagement, "waitIndefinitelyForSnapshotMigration", c =>
                    c.register({
                        ...selectInputsForRegister(b, c),
                        resourceName: b.inputs.crdName,
                        configChecksum: b.inputs.configChecksum,
                        checksumField: expr.literal("configChecksum")
                    })
                );
        })
    )

    .getFullScope();
