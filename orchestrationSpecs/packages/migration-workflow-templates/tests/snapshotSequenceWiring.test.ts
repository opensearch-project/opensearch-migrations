import * as fs from "fs";
import * as path from "path";
import {renderWorkflowTemplate} from "@opensearch-migrations/argo-workflow-builders";
import {z} from "zod";
import {FullMigration} from "../src/workflowTemplates/fullMigration";
import {ResourceManagement} from "../src/workflowTemplates/resourceManagement";

const parameter = z.object({
    name: z.string(),
    value: z.union([z.string(), z.number(), z.boolean()]).optional(),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
});
const step = z.object({
    name: z.string(),
    template: z.string().optional(),
    when: z.string().optional(),
    withParam: z.string().optional(),
    arguments: z.object({parameters: z.array(parameter)}).optional(),
});
const template = z.object({
    name: z.string(),
    inputs: z.object({parameters: z.array(parameter)}).optional(),
    steps: z.array(z.array(step)).optional(),
    container: z.object({command: z.array(z.string()), args: z.array(z.string())}).optional(),
    resource: z.object({
        manifest: z.string(),
        successCondition: z.string().optional(),
        failureCondition: z.string().optional(),
    }).optional(),
});
const workflow = z.object({spec: z.object({templates: z.array(template)})});
const templates = [
    ...workflow.parse(renderWorkflowTemplate(FullMigration)).spec.templates,
    ...workflow.parse(renderWorkflowTemplate(ResourceManagement)).spec.templates,
];

function getTemplate(name: string) {
    const result = templates.find(candidate => candidate.name === name);
    if (!result) throw new Error(`Missing template ${name}`);
    return result;
}

function getStep(templateName: string, stepName: string) {
    const result = getTemplate(templateName).steps?.flat().find(candidate => candidate.name === stepName);
    if (!result) throw new Error(`Missing step ${templateName}/${stepName}`);
    return result;
}

describe("successive snapshot workflow execution", () => {
    it("passes every required input to the existing round templates", () => {
        for (const [stepName, templateName] of [
            ["createSnapshot", "createsinglesnapshot"],
            ["backfill", "runsinglesnapshotmigration"],
        ]) {
            const required = getTemplate(templateName).inputs?.parameters
                .filter(p => p.default === undefined && p.value === undefined).map(p => p.name) ?? [];
            const supplied = new Set(getStep("runsnapshotround", stepName).arguments?.parameters.map(p => p.name));
            expect(required.filter(name => !supplied.has(name))).toEqual([]);
        }
    });

    it("runs successive rounds outside the parent workflow before replay", () => {
        const sequence = getTemplate("runsnapshotsequence");
        expect(sequence.steps).toBeUndefined();
        expect(sequence.container?.command).toEqual(["python3"]);
        expect(sequence.container?.args.join(" ")).toContain("runSnapshotSequence.py");
        expect(getTemplate("runsnapshotsequenceandreplays").steps?.map(group => group.map(step => step.name)))
            .toEqual([["sequence"], ["replay"]]);
        expect(getStep("createsinglesnapshot", "createOrGetSnapshot").arguments?.parameters
            .find(p => p.name === "uniqueRunNonce")?.value).toContain("['resourceUid']");
    });

    it("keeps sequence resources out of the independent concurrent loops", () => {
        expect(getStep("createsnapshotsforsource", "createSnapshot").withParam).toContain("'sequenceName' in #");
        expect(getStep("main", "performSnapshotMigration").withParam).toContain("'sequenceName' in #");
        expect(getStep("main", "createTrafficReplayer").withParam).toContain("'snapshotSequenceName' in #");
        for (const [caller, stepName] of [
            ["main", "createTrafficReplayer"],
            ["runsnapshotsequenceandreplays", "replay"],
        ]) {
            expect(getStep(caller, stepName).arguments?.parameters.map(p => p.name))
                .not.toContain("snapshotSequenceName");
        }
    });

    it("uses the previous snapshot's resolved name and phase in the worker arguments", () => {
        const args = getStep("runsinglesnapshotmigration", "migrateFromSnapshot").arguments?.parameters;
        const backfill = args?.find(p => p.name === "documentBackfillConfig")?.value;
        expect(backfill).toContain("previousSnapshotName");
        expect(backfill).toContain("steps.readPreviousSnapshotName.outputs.parameters.snapshotName");
        expect(backfill).toContain("deltaMode");
        expect(getStep("runsinglesnapshotmigration", "readPreviousSnapshotName").when)
            .toContain("'delta', 'previousSnapshotNameResolution', 'dataSnapshotResourceName'");
    });

    it("does not skip an unapproved backfill on restart or accept a partially successful baseline", () => {
        const checkpoint = getTemplate("readsnapshotsequencecheckpoint").resource;
        expect(checkpoint?.successCondition).toBe("status.documentBackfill.phase == Completed");
        expect(checkpoint?.failureCondition)
            .toBe("status.documentBackfill.phase in (CompletedWithErrors, Failed)");
        for (const name of ["approveBackfill", "saveCheckpoint"]) {
            const condition = getStep("runsinglesnapshotmigration", name).when;
            expect(condition).toContain("sprig.dig('readCheckpoint', 'outputs', 'parameters', 'completedChecksum', '', steps)");
            expect(condition).not.toContain("steps.readCheckpoint.outputs");
        }
        expect(getTemplate("patchsnapshotsequencecheckpoint").resource?.manifest)
            .toContain("sequenceCompletionChecksum:");
        expect(getTemplate("patchsnapshotsequencecheckpoint").resource?.manifest)
            .toContain("checksumForReplayer:");
        expect(getStep("runsinglesnapshotmigration", "migrateFromSnapshot").arguments?.parameters
            .find(p => p.name === "checksumForReplayer")?.value)
            .toContain("'sequenceName' in");
        expect(getStep("runsinglesnapshotmigration", "approveBackfill").when)
            .toContain("skipApproval");
    });

    it("settles the checkpoint read on every terminal status the RFS monitor commits", () => {
        // A resubmit with an unchanged checksum skips the backfill and goes straight to this read, so a
        // terminal status that matches neither condition would leave it waiting instead of failing.
        const monitor = fs.readFileSync(
            path.resolve(__dirname, "../resources/scripts/rfsMonitorCronJob.sh"), "utf-8");
        expect(monitor).toContain(
            'if [ "$status" != "Completed" ] && [ "$status" != "CompletedWithErrors" ] && [ "$status" != "Failed" ]; then');
        // The terminal commit writes documentBackfill.phase (the console status) with status.phase in one patch.
        expect(monitor).toContain('replace_document_backfill "$(document_backfill "$status" "$status_message"');
        const checkpoint = getTemplate("readsnapshotsequencecheckpoint").resource!;
        const phases = (condition: string) => {
            const match = condition.match(/^status\.documentBackfill\.phase (?:== (\w+)|in \(([\w, ]+)\))$/);
            expect(match).not.toBeNull();
            return (match![1] ?? match![2]).split(",").map(phase => phase.trim());
        };
        const success = phases(checkpoint.successCondition!);
        const failure = phases(checkpoint.failureCondition!);
        expect(success).toEqual(["Completed"]);
        expect([...success, ...failure].sort()).toEqual(["Completed", "CompletedWithErrors", "Failed"]);
    });
});
