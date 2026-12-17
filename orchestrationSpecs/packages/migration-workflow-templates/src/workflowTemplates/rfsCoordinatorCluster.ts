import {
    BaseExpression,
    expr,
    INTERNAL,
    makeDirectTypeProxy,
    makeStringTypeProxy,
    selectInputsForRegister,
    typeToken,
    WorkflowBuilder
} from "@opensearch-migrations/argo-workflow-builders";
import {OwnerReference} from "@opensearch-migrations/k8s-types";
import {migrationWorkflowName, CommonWorkflowParameters} from "./commonUtils/workflowParameters";
import {
    K8S_INFRA_READY_TIMEOUT_SECONDS,
    K8S_RESOURCE_RETRY_STRATEGY,
} from "./commonUtils/resourceRetryStrategy";
import {makePodDisruptionBudgetDefinition} from "./commonUtils/podDisruptionBudget";
import {workflowParameterAsNumber} from "./commonUtils/scalableWorkload";
import {
    COMPONENT_LABEL,
    COMPONENTS,
    MIGRATION_RESOURCE_UID_LABEL,
    workloadSelectorLabels,
} from "./commonUtils/resourceLabels";

export function getRfsCoordinatorClusterName(sessionName: BaseExpression<string>): BaseExpression<string> {
    return expr.concat(sessionName, expr.literal("-rfs-coordinator"));
}

function makeOwnerReferences(
    ownerName: BaseExpression<string>,
    ownerUid: BaseExpression<string>,
): OwnerReference[] {
    return [{
        apiVersion: "migrations.opensearch.org/v1alpha1",
        kind: "SnapshotMigration",
        name: makeStringTypeProxy(ownerName),
        uid: makeStringTypeProxy(ownerUid),
        controller: false,
        blockOwnerDeletion: true,
    }];
}

function createRfsCoordinatorSecretManifest(
    clusterName: BaseExpression<string>,
    ownerName: BaseExpression<string>,
    ownerUid: BaseExpression<string>,
) {
    return {
        apiVersion: "v1",
        kind: "Secret",
        metadata: {
            name: makeStringTypeProxy(expr.concat(clusterName, expr.literal("-creds"))),
            ownerReferences: makeOwnerReferences(ownerName, ownerUid),
            labels: workloadSelectorLabels(COMPONENTS.RFS_COORDINATOR, ownerUid)
        },
        type: "Opaque",
        stringData: {
            username: "admin",
            password: "myStrongPassword123!"
        }
    };
}

function createRfsCoordinatorServiceManifest(
    clusterName: BaseExpression<string>,
    ownerName: BaseExpression<string>,
    ownerUid: BaseExpression<string>,
) {
    return {
        apiVersion: "v1",
        kind: "Service",
        metadata: {
            name: makeStringTypeProxy(clusterName),
            ownerReferences: makeOwnerReferences(ownerName, ownerUid),
            labels: workloadSelectorLabels(COMPONENTS.RFS_COORDINATOR, ownerUid)
        },
        spec: {
            clusterIP: "None", // Headless service for direct pod communication in StatefulSet
            selector: workloadSelectorLabels(COMPONENTS.RFS_COORDINATOR, ownerUid),
            ports: [
                {
                    name: "https",
                    port: 9200,
                    targetPort: "https"
                }
            ]
        }
    };
}

// The coordinator's pods carry the same relationship labels as the RFS workers, so log filters
// such as --from-snapshot-migration return both.
type CoordinatorPodLabelInputs = {
    sourceK8sLabel: BaseExpression<string>,
    targetK8sLabel: BaseExpression<string>,
    snapshotK8sLabel: BaseExpression<string>,
    fromSnapshotMigrationK8sLabel: BaseExpression<string>,
    taskK8sLabel: BaseExpression<string>,
};

function createRfsCoordinatorStatefulSetManifest(
    clusterName: BaseExpression<string>,
    coordinatorImage: BaseExpression<string>,
    ownerName: BaseExpression<string>,
    ownerUid: BaseExpression<string>,
    podLabelInputs: CoordinatorPodLabelInputs,
) {
    const labels = {
        [COMPONENT_LABEL]: COMPONENTS.RFS_COORDINATOR,
        "workflows.argoproj.io/workflow": makeStringTypeProxy(migrationWorkflowName()),
        "migrations.opensearch.org/workflow": makeStringTypeProxy(migrationWorkflowName()),
        "migrations.opensearch.org/source": makeStringTypeProxy(podLabelInputs.sourceK8sLabel),
        "migrations.opensearch.org/target": makeStringTypeProxy(podLabelInputs.targetK8sLabel),
        "migrations.opensearch.org/snapshot": makeStringTypeProxy(podLabelInputs.snapshotK8sLabel),
        "migrations.opensearch.org/from-snapshot-migration": makeStringTypeProxy(podLabelInputs.fromSnapshotMigrationK8sLabel),
        "migrations.opensearch.org/task": makeStringTypeProxy(podLabelInputs.taskK8sLabel),
        [MIGRATION_RESOURCE_UID_LABEL]: makeStringTypeProxy(ownerUid),
    };
    return {
        apiVersion: "apps/v1",
        kind: "StatefulSet",
        metadata: {
            name: makeStringTypeProxy(clusterName),
            ownerReferences: makeOwnerReferences(ownerName, ownerUid),
            labels
        },
        spec: {
            serviceName: makeStringTypeProxy(clusterName),
            replicas: 1,
            persistentVolumeClaimRetentionPolicy: {
                whenDeleted: "Delete",
                whenScaled: "Retain"
            },
            selector: {
                matchLabels: workloadSelectorLabels(COMPONENTS.RFS_COORDINATOR, ownerUid)
            },
            template: {
                metadata: {
                    labels
                },
                spec: {
                    serviceAccountName: "argo-workflow-executor",
                    securityContext: {
                        fsGroup: 1000
                    },
                    containers: [
                        {
                            name: "opensearch",
                            image: coordinatorImage,
                            // Remove all plugins except opensearch-security before starting.
                            // The coordinator only needs core indexing for work coordination
                            // state tracking — the 25+ bundled plugins are unnecessary and
                            // dramatically slow startup under CPU contention.
                            command: ["bash", "-c",
                                "for dir in /usr/share/opensearch/plugins/*/; do " +
                                "p=$(basename \"$dir\"); " +
                                "[ \"$p\" = \"opensearch-security\" ] && continue; " +
                                "rm -rf \"$dir\"; " +
                                "done; " +
                                "exec /usr/share/opensearch/opensearch-docker-entrypoint.sh opensearch"
                            ],
                            ports: [
                                {
                                    name: "https",
                                    containerPort: 9200
                                }
                            ],
                            env: [
                                {
                                    name: "cluster.name",
                                    value: makeStringTypeProxy(clusterName)
                                },
                                {
                                    name: "discovery.type",
                                    value: "single-node"
                                },
                                {
                                    name: "DISABLE_PERFORMANCE_ANALYZER_AGENT_CLI",
                                    value: "true"
                                },
                                {
                                    name: "OPENSEARCH_INITIAL_ADMIN_USERNAME",
                                    valueFrom: {
                                        secretKeyRef: {
                                            name: makeStringTypeProxy(expr.concat(clusterName, expr.literal("-creds"))),
                                            key: "username",
                                            optional: false
                                        }
                                    }
                                },
                                {
                                    name: "OPENSEARCH_INITIAL_ADMIN_PASSWORD",
                                    valueFrom: {
                                        secretKeyRef: {
                                            name: makeStringTypeProxy(expr.concat(clusterName, expr.literal("-creds"))),
                                            key: "password",
                                            optional: false
                                        }
                                    }
                                },
                                {
                                    name: "OPENSEARCH_JAVA_OPTS",
                                    value: "-Xms1g -Xmx1g"
                                }
                            ],
                            resources: {
                                requests: {
                                    cpu: "1",
                                    memory: "2Gi"
                                },
                                limits: {
                                    cpu: "1",
                                    memory: "2Gi"
                                }
                            },
                            readinessProbe: {
                                exec: {
                                    command: [
                                        "sh",
                                        "-c",
                                        "curl -sk -u \"${OPENSEARCH_INITIAL_ADMIN_USERNAME}:${OPENSEARCH_INITIAL_ADMIN_PASSWORD}\" \"https://localhost:9200/_cluster/health?wait_for_status=yellow&timeout=10s\""
                                    ]
                                },
                                // Waits and gives JVM time to start before probing
                                initialDelaySeconds: 10,
                                // Check every 15s; matched with timeoutSeconds to prevent overlapping probes
                                periodSeconds: 15,
                                // Must be >= the curl internal timeout (10s) to allow the API to respond
                                timeoutSeconds: 15,
                                // 40 failures * 15s = 600s (10m). Provides a 10min window for the
                                // single-node cluster to reach 'yellow' status during bootstrap.
                                failureThreshold: 40
                            },
                            volumeMounts: [
                                {
                                    name: "data",
                                    mountPath: "/usr/share/opensearch/data"
                                }
                            ]
                        }
                    ]
                }
            },
            volumeClaimTemplates: [
                {
                    metadata: {
                        name: "data"
                    },
                    spec: {
                        accessModes: ["ReadWriteOnce"],
                        resources: {
                            requests: {
                                storage: "1Gi"
                            }
                        }
                    }
                }
            ]
        }
    };
}

export function makeRfsCoordinatorConfig(clusterName: BaseExpression<string>) {
    return expr.makeDict({
        endpoint: expr.concat(expr.literal("https://"), clusterName, expr.literal(":9200")),
        label: clusterName,
        allowInsecure: expr.literal(true),
        authConfig: expr.makeDict({
            basic: expr.makeDict({
                secretName: expr.concat(clusterName, expr.literal("-creds"))
            })
        })
    });
}

export const RfsCoordinatorCluster = WorkflowBuilder.create({
    k8sResourceName: "rfs-coordinator-cluster",
    serviceAccountName: "argo-workflow-executor"
})
    .addParams(CommonWorkflowParameters)

    .addTemplate("createRfsCoordinatorSecret", t => t
        .addRequiredInput("clusterName", typeToken<string>())
        .addRequiredInput("ownerName", typeToken<string>())
        .addRequiredInput("ownerUid", typeToken<string>())
        .addResourceTask(b => b
            .setDefinition({
                action: "apply",
                setOwnerReference: false,
                manifest: createRfsCoordinatorSecretManifest(
                    b.inputs.clusterName,
                    b.inputs.ownerName,
                    b.inputs.ownerUid
                )
            }))
        .addRetryParameters(K8S_RESOURCE_RETRY_STRATEGY)
    )

    .addTemplate("createRfsCoordinatorService", t => t
        .addRequiredInput("clusterName", typeToken<string>())
        .addRequiredInput("ownerName", typeToken<string>())
        .addRequiredInput("ownerUid", typeToken<string>())
        .addResourceTask(b => b
            .setDefinition({
                action: "apply",
                setOwnerReference: false,
                manifest: createRfsCoordinatorServiceManifest(
                    b.inputs.clusterName,
                    b.inputs.ownerName,
                    b.inputs.ownerUid
                )
            }))
        .addRetryParameters(K8S_RESOURCE_RETRY_STRATEGY)
    )

    .addTemplate("createRfsCoordinatorStatefulSet", t => t
        .addRequiredInput("clusterName", typeToken<string>())
        .addRequiredInput("coordinatorImage", typeToken<string>())
        .addRequiredInput("ownerName", typeToken<string>())
        .addRequiredInput("ownerUid", typeToken<string>())
        .addRequiredInput("sourceK8sLabel", typeToken<string>())
        .addRequiredInput("targetK8sLabel", typeToken<string>())
        .addRequiredInput("snapshotK8sLabel", typeToken<string>())
        .addRequiredInput("fromSnapshotMigrationK8sLabel", typeToken<string>())
        .addOptionalInput("taskK8sLabel", c => "reindexFromSnapshot")
        .addResourceTask(b => b
            .setDefinition({
                action: "apply",
                activeDeadlineSeconds: K8S_INFRA_READY_TIMEOUT_SECONDS,
                setOwnerReference: false,
                successCondition: "status.readyReplicas > 0",
                manifest: createRfsCoordinatorStatefulSetManifest(
                    b.inputs.clusterName,
                    b.inputs.coordinatorImage,
                    b.inputs.ownerName,
                    b.inputs.ownerUid,
                    b.inputs
                )
            }))
        .addRetryParameters(K8S_RESOURCE_RETRY_STRATEGY)
    )

    .addTemplate("createRfsCoordinatorPodDisruptionBudget", t => t
        .addRequiredInput("clusterName", typeToken<string>())
        .addRequiredInput("minPodReplicas", typeToken<number>())
        .addRequiredInput("ownerName", typeToken<string>())
        .addRequiredInput("ownerUid", typeToken<string>())
        .addResourceTask(b => b
            .setDefinition(makePodDisruptionBudgetDefinition({
                name: b.inputs.clusterName,
                minAvailable: workflowParameterAsNumber(b.inputs.minPodReplicas),
                matchLabels: workloadSelectorLabels(COMPONENTS.RFS_COORDINATOR, b.inputs.ownerUid),
                labels: workloadSelectorLabels(COMPONENTS.RFS_COORDINATOR, b.inputs.ownerUid),
                ownerReferences: makeOwnerReferences(b.inputs.ownerName, b.inputs.ownerUid),
            }))
        )
        .addRetryParameters(K8S_RESOURCE_RETRY_STRATEGY)
    )

    .addTemplate("createRfsCoordinator", t => t
        .addRequiredInput("clusterName", typeToken<string>())
        .addRequiredInput("coordinatorImage", typeToken<string>())
        .addRequiredInput("ownerName", typeToken<string>())
        .addRequiredInput("ownerUid", typeToken<string>())
        .addRequiredInput("minPodReplicas", typeToken<number>())
        .addRequiredInput("sourceK8sLabel", typeToken<string>())
        .addRequiredInput("targetK8sLabel", typeToken<string>())
        .addRequiredInput("snapshotK8sLabel", typeToken<string>())
        .addRequiredInput("fromSnapshotMigrationK8sLabel", typeToken<string>())
        .addOptionalInput("groupName_view", c => "Start RFS OpenSearch cluster for worker coordination")
        .addSteps(b => b
            .addStep("createSecret", INTERNAL, "createRfsCoordinatorSecret", c =>
                c.register({
                    clusterName: b.inputs.clusterName,
                    ownerName: b.inputs.ownerName,
                    ownerUid: b.inputs.ownerUid
                }))
            .addStepGroup(g => g
                .addStep("createService", INTERNAL, "createRfsCoordinatorService", c =>
                    c.register({
                        clusterName: b.inputs.clusterName,
                        ownerName: b.inputs.ownerName,
                        ownerUid: b.inputs.ownerUid
                    }))
                .addStep("createPodDisruptionBudget", INTERNAL, "createRfsCoordinatorPodDisruptionBudget", c =>
                    c.register({
                        clusterName: b.inputs.clusterName,
                        minPodReplicas: b.inputs.minPodReplicas,
                        ownerName: b.inputs.ownerName,
                        ownerUid: b.inputs.ownerUid
                    }))
                .addStep("createStatefulSet", INTERNAL, "createRfsCoordinatorStatefulSet", c =>
                    c.register({
                        ...selectInputsForRegister(b, c),
                    }))
            )
        )
    )

    .addTemplate("deleteRfsCoordinatorStatefulSet", t => t
        .addRequiredInput("clusterName", typeToken<string>())
        .addResourceTask(b => b
            .setDefinition({
                action: "delete",
                flags: ["--ignore-not-found"],
                manifest: {
                    apiVersion: "apps/v1",
                    kind: "StatefulSet",
                    metadata: {
                        name: makeStringTypeProxy(b.inputs.clusterName)
                    }
                }
            }))
        .addRetryParameters(K8S_RESOURCE_RETRY_STRATEGY)
    )

    .addTemplate("deleteRfsCoordinatorService", t => t
        .addRequiredInput("clusterName", typeToken<string>())
        .addResourceTask(b => b
            .setDefinition({
                action: "delete",
                flags: ["--ignore-not-found"],
                manifest: {
                    apiVersion: "v1",
                    kind: "Service",
                    metadata: {
                        name: makeStringTypeProxy(b.inputs.clusterName)
                    }
                }
            }))
        .addRetryParameters(K8S_RESOURCE_RETRY_STRATEGY)
    )

    .addTemplate("deleteRfsCoordinatorSecret", t => t
        .addRequiredInput("clusterName", typeToken<string>())
        .addResourceTask(b => b
            .setDefinition({
                action: "delete",
                flags: ["--ignore-not-found"],
                manifest: {
                    apiVersion: "v1",
                    kind: "Secret",
                    metadata: {
                        name: makeStringTypeProxy(expr.concat(b.inputs.clusterName, expr.literal("-creds")))
                    }
                }
            }))
        .addRetryParameters(K8S_RESOURCE_RETRY_STRATEGY)
    )

    .addTemplate("deleteRfsCoordinator", t => t
        .addRequiredInput("clusterName", typeToken<string>())
        .addOptionalInput("groupName_view", c => "Stop RFS OpenSearch cluster for worker coordination")
        .addSteps(b => b
            .addStepGroup(g => g
                .addStep("deleteStatefulSet", INTERNAL, "deleteRfsCoordinatorStatefulSet", c =>
                    c.register({clusterName: b.inputs.clusterName}))
                .addStep("deleteService", INTERNAL, "deleteRfsCoordinatorService", c =>
                    c.register({clusterName: b.inputs.clusterName}))
            )
            .addStepGroup(g => g
                .addStep("deleteSecret", INTERNAL, "deleteRfsCoordinatorSecret", c =>
                    c.register({clusterName: b.inputs.clusterName}))
            )
        )
    )

    .getFullScope();
