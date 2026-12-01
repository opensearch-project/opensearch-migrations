import * as fs from "fs";
import * as path from "path";
import {renderWorkflowTemplate} from "@opensearch-migrations/argo-workflow-builders";
import {CreateSnapshot} from "../src/workflowTemplates/createSnapshot";
import {DocumentBulkLoad} from "../src/workflowTemplates/documentBulkLoad";
import {MetadataMigration} from "../src/workflowTemplates/metadataMigration";
import {Replayer} from "../src/workflowTemplates/replayer";
import {RfsCoordinatorCluster} from "../src/workflowTemplates/rfsCoordinatorCluster";
import {S3TrafficLoader} from "../src/workflowTemplates/s3TrafficLoader";
import {SetupCapture} from "../src/workflowTemplates/setupCapture";
import {SetupKafka} from "../src/workflowTemplates/setupKafka";
import {
    COMPONENT_LABEL,
    COMPONENTS,
    MIGRATION_RESOURCE_UID_LABEL,
} from "../src/workflowTemplates/commonUtils/resourceLabels";

const RESOURCE_UID_LABEL = MIGRATION_RESOURCE_UID_LABEL;

function template(workflow: unknown, name: string): any {
    const rendered = renderWorkflowTemplate(workflow as any) as any;
    const result = rendered.spec.templates.find((candidate: any) => candidate.name === name);
    expect(result).toBeDefined();
    return result;
}

function resourceManifest(workflow: unknown, name: string): string {
    const result = template(workflow, name);
    expect(result.resource?.manifest).toBeDefined();
    return result.resource.manifest;
}

function countOccurrences(value: string, search: string): number {
    return value.split(search).length - 1;
}

describe("migration resource log ownership", () => {
    it.each([
        [CreateSnapshot, "runcreatesnapshot", "{{inputs.parameters.dataSnapshotUid}}", COMPONENTS.SNAPSHOT_CREATE],
        [MetadataMigration, "runmetadata", "{{inputs.parameters.crdUid}}", COMPONENTS.METADATA_MIGRATION],
        [S3TrafficLoader, "loads3intotopic", "{{inputs.parameters.resourceUid}}", COMPONENTS.S3_TRAFFIC_LOADER],
    ])(
        "labels direct workload pods with their migration CR UID, task and component",
        (workflow, templateName, expectedUid, expectedComponent) => {
            const labels = template(workflow, templateName).metadata?.labels;
            expect(labels?.[RESOURCE_UID_LABEL]).toBe(expectedUid);
            expect(labels?.[COMPONENT_LABEL]).toBe(expectedComponent);
            expect(labels?.["migrations.opensearch.org/task"]).toBe("{{inputs.parameters.taskK8sLabel}}");
        },
    );

    it.each([
        [SetupCapture, "deployproxydeployment", "ownerUid"],
        [SetupCapture, "deployproxydeploymentwithtls", "ownerUid"],
        [Replayer, "createdeployment", "ownerUid"],
        [DocumentBulkLoad, "createrfsdeployment", "crdUid"],
        [RfsCoordinatorCluster, "createrfscoordinatorstatefulset", "ownerUid"],
    ])(
        "labels controller-created pods with their migration CR UID",
        (workflow, templateName, uidParameter) => {
            const manifest = resourceManifest(workflow, templateName);
            const expectedLabel =
                `${RESOURCE_UID_LABEL}: {{=toJSON(inputs.parameters.${uidParameter})}}`;
            // The workload's own labels, its selector and its pod template.
            expect(countOccurrences(manifest, expectedLabel)).toBe(3);
        },
    );

    it("propagates KafkaCluster ownership through Strimzi pod templates", () => {
        const nodePool = resourceManifest(SetupKafka, "deploykafkanodepool");
        const kafka = resourceManifest(SetupKafka, "deploykafkaclusterkraftnoauth");

        expect(countOccurrences(nodePool, RESOURCE_UID_LABEL)).toBe(2);
        expect(nodePool).toContain("inputs.parameters.ownerUid");
        expect(nodePool).toContain('"migrations.opensearch.org/workflow", workflow.name');
        expect(countOccurrences(kafka, RESOURCE_UID_LABEL)).toBe(2);
        expect(kafka).toContain("inputs.parameters.ownerUid");
        expect(kafka).toContain("migrations.opensearch.org/workflow: {{=toJSON(workflow.name)}}");
    });

    it.each([
        [CreateSnapshot, "applysnapshotdonecronjob", "applySnapshotMonitorCronJob.sh", "DATASNAPSHOT_UID",
            COMPONENTS.SNAPSHOT_MONITOR, "snapshot"],
        [DocumentBulkLoad, "applyrfsdonecronjob", "applyRfsMonitorCronJob.sh", "SM_UID",
            COMPONENTS.RFS_MONITOR, "reindexFromSnapshot"],
    ])(
        "labels monitor CronJob pods with their migration CR UID, task and component",
        (workflow, templateName, scriptName, uidVariable, component, task) => {
            const env = template(workflow, templateName).container?.env;
            expect(env).toContainEqual({name: "MIGRATION_RESOURCE_UID_LABEL", value: RESOURCE_UID_LABEL});
            expect(env).toContainEqual({name: "COMPONENT_LABEL", value: COMPONENT_LABEL});
            expect(env).toContainEqual({name: "MONITOR_COMPONENT", value: component});
            expect(env).toContainEqual({name: "MONITOR_TASK", value: task});
            const script = fs.readFileSync(
                path.resolve(__dirname, `../resources/scripts/${scriptName}`),
                "utf8",
            );
            expect(script).toContain(': "${MIGRATION_RESOURCE_UID_LABEL:?}"');
            expect(script).toContain('RESOURCE_UID_LABEL="${MIGRATION_RESOURCE_UID_LABEL}"');
            expect(script).toContain('--arg resourceuidkey "$RESOURCE_UID_LABEL"');
            // The CronJob, its jobTemplate and the jobTemplate's pod template: only the last reaches pods.
            expect(countOccurrences(
                script,
                `\${RESOURCE_UID_LABEL}: "\${${uidVariable}}"`,
            )).toBe(3);
            expect(countOccurrences(script, '${COMPONENT_LABEL}: "${MONITOR_COMPONENT}"')).toBe(3);
            expect(countOccurrences(script, 'migrations.opensearch.org/task: "${MONITOR_TASK}"')).toBe(3);
            expect(script).toContain('            migrations.opensearch.org/workflow: "${WORKFLOW_NAME}"');
        },
    );
});
