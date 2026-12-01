import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";

import { manageSnapshot } from "./fixtures";


const defaultRawConfig = `sourceClusters:
  legacy:
    endpoint: https://legacy.example.com:9200
    version: ES 7.10
targetClusters:
  target:
    endpoint: https://target.example.com:9200
snapshotMigrationConfigs: []
`;


export const server = setupServer(
  http.get("*/api/v1/system/health", () =>
    HttpResponse.json({
      status: "ok",
      apiVersion: "v1",
      deployment: { id: "stage-installation", cluster: "staging", namespace: "ma" },
    }),
  ),
  http.get("*/api/v1/manage/state", () =>
    HttpResponse.json(manageSnapshot),
  ),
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
  http.post("*/api/v1/nodes/:nodeId/cluster-curl", ({ params }) =>
    HttpResponse.json({
      nodeId: params.nodeId,
      clusterName: String(params.nodeId).split(":").at(-1) ?? "cluster",
      observedAt: "2026-09-20T12:00:00Z",
      method: "GET",
      path: "/_cat/indices?pretty&v",
      success: true,
      output: "green open test",
      error: null,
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
  http.get("*/api/v1/approvals/review", ({ request }) => {
    const targetId = new URL(request.url).searchParams.get("targetId") ?? "";
    return HttpResponse.json({
      targetId,
      nodeId: "approval-node",
      gateName: "evaluatemetadata.source-target-snapshot-main",
      gateRevision: "11",
      workflowName: "migration",
      resourceId: "resource:snapshotmigrations:migration-0",
      resourceKind: "SnapshotMigration",
      resourceName: "migration-0",
      stage: "Metadata evaluation",
      effect: (
        "Approving allows metadata evaluation to complete and advances "
        + "to metadata migration."
      ),
      reason: null,
      snapshotRevision: manageSnapshot.revision,
    });
  }),
  http.post("*/api/v1/resets/plan", () =>
    HttpResponse.json({
      token: "reset-token",
      requestTargetId: "reset:captureproxies:capture",
      targets: [{
        plural: "captureproxies",
        type: "captureproxy",
        name: "capture",
        path: "captureproxy.capture",
        phase: "Ready",
        dependsOn: [],
      }],
      messages: [],
      warnings: [],
    }),
  ),
  http.get("*/api/v1/config/document", () =>
    HttpResponse.json({
      modelVersion: "1",
      persistedRevision: "config-base-1",
      rawYaml: defaultRawConfig,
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
  http.put("*/api/v1/config/document", async ({ request }) => {
    const body = await request.json() as {
      rawYaml: string;
    };
    return HttpResponse.json({
      modelVersion: "1",
      persistedRevision: "config-base-saved",
      rawYaml: body.rawYaml,
    });
  }),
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
  http.post("*/api/v1/config/connectivity/checks", async ({ request }) => {
    const body = await request.json() as {
      configNonce: string;
      targetIds: string[];
    };
    return HttpResponse.json({
      id: "operation-connectivity",
      kind: "connectivity-check",
      label: "Check configured connections",
      status: "queued",
      targetIds: body.targetIds,
      createdAt: "2026-09-16T13:00:00Z",
      updatedAt: "2026-09-16T13:00:00Z",
      message: "Queued",
      result: {},
    }, { status: 202 });
  }),
  http.post("*/api/v1/config/review", async ({ request }) => {
    const body = await request.json() as {
      expectedPersistedRevision: string;
    };
    return HttpResponse.json({
      persistedRevision: body.expectedPersistedRevision,
      valid: true,
      validationMessages: [],
      changes: [],
    });
  }),
  http.post("*/api/v1/config/preflight", () =>
    HttpResponse.json({
      checkedResources: 0,
      allowed: true,
      issues: [],
    }),
  ),
  http.get("*/api/v1/outputs", ({ request }) => {
    const targetId = new URL(request.url).searchParams.get("targetId") ?? "";
    return HttpResponse.json({
      targetId,
      resourceId: "resource:snapshotmigrations:migration-0",
      outputs: [{
        id: "managed-output:fixture",
        targetId,
        resourceId: "resource:snapshotmigrations:migration-0",
        resourcePlural: "snapshotmigrations",
        resourceName: "migration-0",
        outputName: "metadataEvaluate",
        stage: "Evaluate",
        stageOrder: 0,
        attempt: "migration",
        timestamp: "2026-08-13T12:00:00Z",
        source: "s3://outputs/evaluate.json",
        contentType: "application/json",
      }],
    });
  }),
  http.get("*/api/v1/outputs/content", () =>
    HttpResponse.json({
      descriptor: {
        id: "managed-output:fixture",
        targetId: "output:snapshotmigrations:migration-0:metadataEvaluate",
        resourceId: "resource:snapshotmigrations:migration-0",
        resourcePlural: "snapshotmigrations",
        resourceName: "migration-0",
        outputName: "metadataEvaluate",
        stage: "Evaluate",
        stageOrder: 0,
        attempt: "migration",
        timestamp: "2026-08-13T12:00:00Z",
        source: "s3://outputs/evaluate.json",
        contentType: "application/json",
      },
      content: "{\"documents\":12}",
      inline: true,
      size: 16,
      message: null,
    }),
  ),
  http.get("*/api/v1/nodes/:nodeId/log-targets", ({ params }) =>
    HttpResponse.json({
      nodeId: params.nodeId,
      subjectLabel: "capture",
      subjectKind: "resource",
      capabilityTargetId: "logs:captureproxies:capture",
      targets: [{
        id: "log-target-all",
        label: "All matching containers",
        kind: "aggregate",
        podName: null,
        podUid: null,
        container: null,
        restartCount: null,
        previous: false,
        supportsFollow: true,
      }, {
        id: "log-target-previous",
        label: "capture-0 / capture-proxy (previous)",
        kind: "container",
        podName: "capture-0",
        podUid: "pod-uid",
        container: "capture-proxy",
        restartCount: 0,
        previous: true,
        supportsFollow: false,
      }],
      message: null,
      externalLogsUrl: (
        "https://console.aws.amazon.com/cloudwatch/home?region=us-east-2"
        + "#logsV2:log-groups/log-group/"
        + "$252Fmigration-assistant-dev-us-east-2$252Flogs"
      ),
    }),
  ),
  http.post("*/api/v1/log-streams", () =>
    HttpResponse.json({
      id: "log-stream-fixture",
      target: {
        id: "log-target-all",
        label: "All matching containers",
        kind: "aggregate",
        podName: null,
        podUid: null,
        container: null,
        restartCount: null,
        previous: false,
        supportsFollow: true,
      },
      state: "following",
      page: {
        events: [{
          sequence: 1,
          receivedAt: "2026-08-13T20:00:01Z",
          timestamp: "2026-08-13T20:00:00Z",
          podName: "capture-0",
          podUid: "pod-uid",
          container: "capture-proxy",
          restartCount: 0,
          previous: false,
          message: "proxy is ready",
          kind: "log",
        }],
        beforeCursor: "cursor-1",
        afterCursor: "cursor-1",
        atAvailableStart: true,
        atBufferEnd: true,
        historyTruncated: true,
        state: "following",
      },
    }, { status: 201 }),
  ),
  http.get("*/api/v1/log-streams/:streamId/pages", () =>
    HttpResponse.json({
      events: [],
      beforeCursor: null,
      afterCursor: null,
      atAvailableStart: true,
      atBufferEnd: true,
      historyTruncated: true,
      state: "following",
    }),
  ),
  http.delete("*/api/v1/log-streams/:streamId", ({ params }) =>
    HttpResponse.json({
      id: params.streamId,
      state: "stopped",
      message: null,
    }),
  ),
  http.post("*/api/v1/external-resources", () =>
    HttpResponse.json({
      nodeId: "edit:traffic.transform.configMap",
      displayName: "Transform ConfigMap",
      rows: [{
        name: "transform-code",
        kind: "ConfigMap",
        group: "",
        version: "v1",
        keys: ["main.js", "settings.json"],
        status: "matching",
        message: "",
        current: true,
      }, {
        name: "near-match",
        kind: "ConfigMap",
        group: "",
        version: "v1",
        keys: ["README"],
        status: "warn",
        message: "No JavaScript-looking key",
        current: false,
      }],
    }),
  ),
  http.post("*/api/v1/external-resources/details", () =>
    HttpResponse.json({
      nodeId: "edit:traffic.transform.configMap",
      displayName: "Transform ConfigMap",
      name: "transform-code",
      kind: "ConfigMap",
      resourceType: null,
      keys: ["main.js", "settings.json"],
      fieldValues: {
        name: "transform-code",
        contents: "export default () => true;",
      },
      hiddenFields: [],
      missing: false,
      message: null,
    }),
  ),
  http.post("*/api/v1/external-resources/save", () =>
    HttpResponse.json({
      name: "transform-code",
      kind: "ConfigMap",
      message: "ConfigMap updated: transform-code",
    }),
  ),
);
