import { http, HttpResponse } from "msw";

// Cluster-independent fixtures shared by the sample editor and component tests.
export const editorHandlers = [
  http.get("*/api/v1/nodes/:nodeId/runtime-status", ({ params }) =>
    HttpResponse.json({
      nodeId: params.nodeId,
      observedAt: "2026-08-30T14:00:00Z",
      pollAfterMs: null,
      sections: [{
        key: "fixture",
        title: "Runtime status",
        state: "unsupported",
        summary: "Resource-specific runtime status is not implemented yet.",
        source: "not available",
      }],
    }),
  ),
  http.get("*/api/v1/operations", () =>
    HttpResponse.json({ operations: [] }),
  ),
  http.get("*/api/v1/approval-gates", () =>
    HttpResponse.json({
      workflowName: "migration",
      gates: [],
    }),
  ),
  http.get("*/api/v1/config/schema", () =>
    HttpResponse.json({
      unifiedSchema: {
        type: "object",
        properties: {},
      },
    }),
  ),
  http.post("*/api/v1/config/diagnostics", async ({ request }) => {
    const body = await request.json() as {
      draftNonce: string;
    };
    return HttpResponse.json({
      draftNonce: body.draftNonce,
      status: "valid",
      diagnostics: [],
    });
  }),
  http.post("*/api/v1/config/connectivity/inventory", async ({ request }) => {
    const body = await request.json() as { configNonce: string };
    return HttpResponse.json({
      configNonce: body.configNonce,
      targets: [],
    });
  }),
];
