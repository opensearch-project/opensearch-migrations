import {renderWorkflowTemplate} from "@opensearch-migrations/argo-workflow-builders";
import {DocumentBulkLoad} from "../src/workflowTemplates/documentBulkLoad";

export function rawManifestFor(templateName: string): string {
    const rendered = renderWorkflowTemplate(DocumentBulkLoad as any) as any;
    const found = rendered.spec.templates.find((candidate: any) => candidate.name === templateName);
    const manifest = found?.resource?.manifest ?? found?.container?.env.find(
        (entry: any) => entry.name === "DEPLOYMENT_MANIFEST")?.value;
    expect(manifest).toBeDefined();
    return manifest;
}
