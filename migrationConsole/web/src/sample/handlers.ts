import { projectConfigYaml } from "@opensearch-migrations/config-edit-core";
import { http, HttpResponse, sse } from "msw";

import type { AdmissionPreflight, ConfigurationDocument, ConfigReview } from "../api/client";
import { savedFieldChanges } from "../features/configuration/browserDraft";
import { configurationYaml, manageSnapshot } from "../test/fixtures";
import { editorHandlers } from "../test/editorHandlers";

const submitted = configurationYaml("source-creds");
const storageKey = "workflow-web:sample-document";

export function sampleHandlers(storage: Storage) {
  const saved = storage.getItem(storageKey);
  let document: ConfigurationDocument = saved ? JSON.parse(saved) as ConfigurationDocument : {
    modelVersion: "1", persistedRevision: "sample-initial", rawYaml: submitted,
  };
  const conflict = () => HttpResponse.json({
    detail: { message: "The sample configuration has changed.", current: document },
  }, { status: 409 });
  const changes = () => savedFieldChanges(submitted, document.rawYaml);

  return [
    http.get("*/api/v1/system/health", () => HttpResponse.json({
      status: "ok", apiVersion: "v1", deployment: {
        id: "workflow-web-sample", cluster: "Sample cluster", namespace: manageSnapshot.namespace,
      },
    })),
    http.get("*/api/v1/manage/state", () => HttpResponse.json({
      ...manageSnapshot, revision: document.persistedRevision, configurationPending: changes().length > 0,
    })),
    sse<{ heartbeat: object }>("*/api/v1/manage/events", ({ client }) => client.send({ event: "heartbeat", data: {} })),
    sse("*/api/v1/operations/events", ({ client }) => client.send({ data: {} })),
    http.get("*/api/v1/config/document", () => HttpResponse.json(document)),
    http.put("*/api/v1/config/document", async ({ request }) => {
      const body = await request.json() as { expectedPersistedRevision: string; rawYaml: string };
      if (body.expectedPersistedRevision !== document.persistedRevision) return conflict();
      document = { ...document, rawYaml: body.rawYaml, persistedRevision: crypto.randomUUID() };
      storage.setItem(storageKey, JSON.stringify(document));
      return HttpResponse.json(document);
    }),
    http.post("*/api/v1/config/review", async ({ request }) => {
      const body = await request.json() as { expectedPersistedRevision: string };
      if (body.expectedPersistedRevision !== document.persistedRevision) return conflict();
      const { validation } = projectConfigYaml(document.rawYaml).editState;
      return HttpResponse.json<ConfigReview>({
        persistedRevision: document.persistedRevision,
        valid: validation.valid,
        validationMessages: validation.errors,
        changes: changes().map(({ path, label }) => ({ resourceLabel: "Configuration", label, path, kind: "field" })),
      });
    }),
    http.post("*/api/v1/config/preflight", () => HttpResponse.json<AdmissionPreflight>({
      checkedResources: 0, allowed: false, issues: [{
        kind: "Workflow", name: manageSnapshot.workflowName, source: "sample",
        blocking: true, classification: "warning",
        message: "You can review changes here. Submitting them requires a connected cluster.",
      }],
    })),
    ...editorHandlers,
  ];
}
