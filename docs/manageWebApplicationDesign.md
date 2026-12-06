# Workflow Manage Web Application

This document describes the design of the browser interface for `workflow manage`: what
it does, how responsibility is divided across its layers, the contracts that hold it
together, and the constraints future changes should preserve. It is not an API
specification; the server publishes its exact API at `/api/docs` on the running
application.

Related documents:

- [ConfigEditor Anatomy](manageWebConfigEditorAnatomy.md) — deep reference for the
  configuration editor component, its draft session, and its invariants.
- [Manage External Configuration References](manageExternalConfigurationReferencesDesign.md)
  — how Secret, ConfigMap, image, and issuer references are modeled, validated, and
  edited.
- [Module map](../migrationConsole/web/README.md#module-map) — file-by-file
  responsibilities in the React application.
- [`migrationConsole/web/README.md`](../migrationConsole/web/README.md) — how to run,
  build, and develop the application.

## Product Shape

The application provides, in one browser interface:

- a resource tree for understanding the migration;
- schema-guided workflow configuration editing;
- visibility into deployed, submitted, and pending state;
- workflow actions such as submit, approve, and reset;
- streaming access to logs, managed output, and runtime status.

Selection, forms, dialogs, tabs, progress, and streaming content behave like normal web
controls. The application runs on demand in the migration-console pod; the user reaches
it through `kubectl port-forward` and a local browser. The `workflow manage` CLI remains
available for status and operational actions.

## Architecture

A React and TypeScript frontend built with Vite, a FastAPI server in the Python
migration-console package, and a shared TypeScript editing core. Ordinary configuration
editing happens in browser memory, not on the server:

```text
Browser
  React + TypeScript
  config-edit-core (shared TypeScript package)
    - in-memory draft
    - schema validation
    - resource graph and references
    - comparison and removal impact
        |
        | load/save documents, diagnostics, commands, events
        v
FastAPI manage server
  revisioned configuration persistence
  presentation-neutral application services
        |
        +--> authoritative config-processor checks (Node subprocess)
        +--> Kubernetes API
        `--> Argo workflow state and operations
```

- Ordinary field and structural edits run in browser memory through the shared
  `config-edit-core` package. They do not make a FastAPI request.
- FastAPI loads and atomically saves revisioned configuration documents backed by a
  ConfigMap. Every save carries the persisted revision the browser originally loaded, so
  an external change is reported as a conflict instead of silently overwritten.
- Unsaved drafts exist only in browser memory and are discarded on reload or when edit
  mode is left without saving. The server keeps no process-local edit session.
- Environment-dependent validation (Kubernetes references; source, target, and
  snapshot-repository connectivity) runs asynchronously and is tied to a configuration
  nonce so stale results cannot replace newer edits.
- Save and submit repeat authoritative validation server-side. Submission names the exact
  persisted revision that was reviewed and fails if the saved configuration changed.
- Kubernetes resources, Argo, and the saved workflow configuration are the durable
  sources of truth. Tracked operations, event cursors, log sessions, and observation
  caches are intentionally ephemeral.

The Python server serves the compiled application, REST API, API documentation, and
server-sent events from one origin and one port. Request/response APIs cover state,
configuration, and commands; server-sent events cover workflow status, operations, and
logs. A single server process matches the on-demand deployment model.

### Why editing is browser-local

Routine editing does not require server authority. The workflow schema, edit operations,
defaults, references, and most validation are implemented in TypeScript and shared
directly by the CLI, server, and browser. Applying an edit in an already-loaded
JavaScript context takes milliseconds; routing the same operation through an HTTP
request, a one-shot Node config-processor subprocess, and Kubernetes annotation takes
hundreds of milliseconds and would force the interface to lock while it waits.

The browser provides immediate feedback, but it is not a trust boundary. FastAPI and the
config-processor repeat validation before saving or submitting because:

- browser code or state can be stale;
- configuration may have been edited outside the web application;
- Kubernetes resources and admission policies can change while editing;
- environment-dependent checks cannot be performed authoritatively in the browser; and
- the exact saved or submitted document must be checked, not an earlier local projection.

## Ownership Boundaries

**`orchestrationSpecs` TypeScript** (`config-edit-core`, `config-processor`, `schemas`)
owns: user schemas, the browser-safe edit model, local draft operations, resource
construction, field metadata, reference hints, dependency and removal analysis,
resource-graph projection, workflow transformation, and admission preflight. CLI and web
entry points share these capabilities. `config-edit-core` must not depend on Node.js
filesystem, stream, DNS, process-environment, or Kubernetes APIs — it runs in the
browser.

**React** owns: the browser-local draft lifecycle, presentation, interaction, local view
preferences, accessibility, semantic navigation, and rendering. It uses the shared
TypeScript package rather than maintaining separate orchestration policy, and renders
semantic data from the server rather than parsing workflow YAML or inferring domain
rules from labels. React must not duplicate schema, reference, rename, dependency, or
removal semantics; missing schema metadata is fixed in the owning package, not patched
by frontend label matching.

**The Python application layer**
(`console_link/workflow/application/`) owns: revisioned configuration persistence,
Kubernetes and Argo observation, Kubernetes-reference diagnostics, connectivity
inventory and probe orchestration, output, approvals, reset plans, logs, submissions,
runtime status, bounded cluster API execution, and tracked operations. It must not
depend on FastAPI or any terminal presentation; its dependencies on Kubernetes, Argo,
the config-processor, and artifact stores are injectable.

**FastAPI** (`console_link/workflow/web/`) owns: versioned transport contracts,
expected-revision enforcement, error envelopes, static serving, and HTTP/event-stream
lifecycle. API routes do not construct shell commands.

## State Durability

Kubernetes and the configured artifact store are the durable sources of truth. The
application introduces no database, local durable store, or authoritative FastAPI state.

| Durability | State | Purpose |
| --- | --- | --- |
| Durable and authoritative | Kubernetes CRs, pods, and Argo workflow state | Current deployed resources and workflow progress |
| Durable and authoritative | Saved pending YAML in the ConfigMap-backed config store | Configuration that survives a manage-server restart |
| Durable and authoritative | Managed artifacts in the configured artifact store | Workflow output |
| Ephemeral FastAPI process state | Latest derived observation and stale/error metadata | Avoid repeating Kubernetes, Argo, and config-processor work for every request and SSE subscriber |
| Ephemeral FastAPI process state | Reset plans and the bounded operation registry | Coordinate consequential actions |
| Ephemeral FastAPI process state | Background task handles, SSE queues/event IDs, and bounded log buffers/cursors | Deliver responsive progress and streaming behavior |
| Ephemeral browser state | TanStack Query cache and normalized snapshot | Render and reconcile remote observations efficiently |
| Ephemeral browser state | Unsaved configuration draft and local edit sequence | Apply ordinary edits without a server round trip |
| Ephemeral browser state | Selection, focus, expansion, tabs, scroll anchors, and open controls | Preserve the user's interaction context |

After a FastAPI restart, the application reconstructs current state from Kubernetes,
Argo, the config store, and the artifact store. Browser-local unsaved edits are
unaffected unless the page itself reloads; recent operation history and stream positions
may be lost. An in-memory operation status never overrides contradictory observed
cluster state. If operation history ever needs to survive server restarts, it should be
represented through a Kubernetes resource or status contract rather than an
application-local database.

## Contracts

Contracts are versioned. Breaking changes create a new format version or API version;
they do not silently reinterpret fields. FastAPI and Pydantic own transport envelopes;
the OpenAPI document generates the TypeScript API client. The config-processor is the
source of truth for the edit-model types (`EditStateV1`, `EditNode`, `EditOperation`);
FastAPI treats the versioned edit payload as structured JSON inside a typed envelope
rather than maintaining a parallel Pydantic copy.

### Manage snapshot

The manage state is a normalized wire representation of a tree: `rootIds` lists ordered
top-level nodes, each node's ordered `childIds` continues the traversal through
`nodes[id]`, and `parentId` supports upward navigation. Storing each node once provides
direct lookup by stable ID and lets a status update replace only that node; a
recursively nested payload would recreate every containing ancestor when a descendant
changes, disturbing selection, expansion, focus, and scroll state.

The snapshot always retains:

- stable semantic IDs derived from domain identity (resource type and name, edit path,
  workflow node ID, output reference) — never array position or display label;
- normalized parent/child relationships;
- plain-text labels with no markup;
- exact-node capabilities;
- no raw Kubernetes or Argo objects;
- no Secret values.

Capabilities are discriminated objects (`edit`, `approve`, `reset`, `logs`, `output`,
…), each carrying its server-issued target ID. A capability belongs only to the node on
which it is displayed; the browser never searches ancestors for a command, and group
operations exist only where the server provides an explicit group capability.

Active and recent operations are not tree nodes. The browser queries operations
separately and relates an operation to tree nodes through its affected-node IDs, so an
operation update never changes the manage-state revision.

### Revisions and concurrency

Separate revision domains protect separate things:

| Revision | Protects |
| --- | --- |
| Manage state revision | Live workflow/resource observation |
| Persisted config revision | Saved pending config in the ConfigMap-backed store |
| Browser draft sequence | Ordering of unsaved edits and save acknowledgements in one page |
| Reset plan token | Exact resources and resource versions reviewed by the user |
| Gate revision | The approval gate state the user reviewed |
| Operation revision | Latest known operation state |
| Log cursor | Position in one identified pod/container/restart stream |

Revisions are cache and concurrency tokens, not durable records. Mutation requests
include the revision they were based on; a stale request returns HTTP 409 with enough
information to refetch or reopen review. An edit or reset is never silently applied
against a different base.

### Configuration document

The browser loads one revisioned YAML document and keeps unsaved edits in page memory:

```ts
interface ConfigurationDocument {
  rawYaml: string;
  persistedRevision: string;
  modelVersion: string;
}
```

Saving sends the exact browser document and the saved base revision
(`expectedPersistedRevision`). The server confirms the expected revision is still
current, parses and validates the exact submitted YAML, persists it atomically (the
ConfigMap `resourceVersion` enforces the optimistic lock server-side, so the
read-check-write sequence is not vulnerable to a concurrent update), returns the new
persisted revision, and publishes a configuration invalidation event. Incomplete,
not-yet-deployable configuration is saveable; validation errors block submission, not
saving.

When the saved configuration changes remotely:

| Browser state | Behavior |
| --- | --- |
| Outside edit mode | Reload automatically |
| Editing | Keep the draft and mark its base stale — even when the draft has no committed changes, because a focused field can still hold uncommitted text. The editor shows a field-level summary of what changed remotely; the user keeps editing, but saving and submitting are blocked until they explicitly reload the compared version. |

Silent overwrite is never acceptable in either direction.

### Error envelope

Expected failures use one problem-details shape (`type`, `title`, `status`, `detail`,
`retryable`, `context`) and are not HTTP 500 responses. Unexpected exceptions receive a
correlation ID in the response, with full details only in server logs.

### State updates

The server returns complete normalized snapshots; the frontend reconciles them by node
ID and preserves object identity for unchanged nodes. React keys use `node.id`;
selection, expansion, focus, and scroll anchors are separate interaction state. An SSE
stream carries invalidation and operation events (`state-invalidated`,
`operation-upserted`, `operation-removed`, `heartbeat`); on invalidation the browser
refetches and reconciles. SSE event IDs are monotonic within the process; reconnect uses
`Last-Event-ID`, and a history gap causes a snapshot refetch. Fine-grained state patches
are a future option if profiling shows snapshot refetch is a problem.

## Application Services

The Python application layer under `console_link/workflow/application/` is
presentation-neutral; FastAPI routes in `workflow/web/app.py` are thin wrappers over it.

| Module | Responsibility |
| --- | --- |
| `manage_state.py`, `snapshot_navigation.py` | Build the normalized manage snapshot: resources, workflow progress, diagnostics, dependencies, capabilities |
| `observations.py` | One managed observation loop per process with bounded retry/backoff; publishes invalidation only when semantic state changes; keeps the last good snapshot with stale/error metadata |
| `config_documents.py` | Atomic, revision-checked load and save of the configuration document |
| `config_review.py`, `config_submission.py` | Authoritative validation, review, admission preflight, and submission of an exact saved revision |
| `external_resources.py` | Kubernetes-dependent inventory, validation, and mutation for referenced Secrets, ConfigMaps, images, and issuers; stateless per request |
| `connectivity.py` | Source, target, and snapshot-repository connectivity probes, run in the migration execution context |
| `actions.py` | Exact-target approvals with gate-revision checks |
| `resets.py` | Version-bound reset planning and execution; stale or modified plans are rejected |
| `outputs.py` | Managed-output descriptors and bounded content reads with resource/stage/attempt context |
| `operations.py` | Bounded in-process operation registry with TTL; action routes return HTTP 202 with the tracked operation |
| `logs.py` | Server-issued log targets with TTLs, bounded history, pagination, and cancellable follow |
| `runtime_status.py` | Typed runtime status for snapshots, backfill, Kafka clusters, and captured topics |
| `cluster_curl.py` | Bounded cluster API execution for the request workspace |

Blocking Kubernetes, Argo, and config-processor work runs in threads with timeouts, off
the async event loop.

## Main User Experience

The application opens directly into the working interface:

```text
+------------------------------------------------------------------+
| Workflow, namespace, current state                    Review Submit|
+----------------------+-------------------------------------------+
| Resource tree        | Selected item                              |
|                      | Overview | Configuration | Activity        |
|                      | Logs | Output                              |
|                      |                                           |
+----------------------+-------------------------------------------+
| Active and recent operations                                     |
+------------------------------------------------------------------+
```

### Resource tree

The tree is the primary navigation. It supports normal mouse and keyboard selection,
explicit expand/collapse controls, filtering, and stable selection across refreshes.
While editing, the local draft overlays the latest server resource graph, so a newly
added, renamed, or removed resource is visible before any server round trip.

Selecting a node changes the detail pane. Destructive or consequential actions live in
the detail pane or an action menu for that exact node. Status and error text are never
hidden action entry points.

### Details and configuration

The detail pane separates overall status and diagnostics; deployed, submitted, and
pending values; workflow activity; logs; and generated or retained output.

Configuration editing retains tree navigation where it helps users understand structure,
while using ordinary form controls for the selected field. Schema metadata drives
labels, descriptions, controls, optional/expert fields, and external-resource pickers.
External references show the information needed to make a choice — a ConfigMap-backed
file selection makes both the ConfigMap and its available keys visible — without ever
exposing Secret values.

Ordinary edits apply instantly with no server wait and no global lock. Remote
diagnostics continue in the background; Secret/ConfigMap inventory locks only the
picker; save disables only the conflicting save/revert/submit controls; logs and status
refresh never lock editing. A save captures the local draft sequence, and the user may
keep editing while it is in flight — edits made during a save remain dirty on top of the
new saved baseline.

### Review and submit

Before submit, the application shows a review of pending changes and validation results
for the exact saved revision. Review runs the config-processor's best-effort admission
preflight against the pinned Kubernetes API: server dry-run plus projected-field policy
classification produce a structured report. Explicit impossible changes,
completed-resource seals, and definite CRD schema errors block direct submit;
approval-gated, deleting, unavailable, and otherwise state-dependent results are
warnings, because the workflow or cluster may make them valid later. Submission prepares
and preflights the exact bundle before replacing Argo state, then commits it without
regenerating. The review calls out checksum-only reconciles separately from projected
field changes so a package checksum migration cannot look like an unexplained
deployment.

### Approvals and reset

Approval dialogs identify the exact gate, the owning resource or stage, the current
reason for waiting, and the expected effect; approvals carry the reviewed gate revision.
Reset uses a dry-run plan followed by confirmation of the exact targets; execution
verifies the plan token against current resource versions.

An impossible admission update is not retried inside its old Argo workflow. Its recovery
action composes two existing boundaries as one tracked operation: execute the reviewed,
version-bound reset plan, then submit the saved configuration as a new workflow. The
initializer recreates deleted root CRs and enriches the replacement workflow with their
new UIDs. Ordinary orphan cleanup remains a reset-only operation.

Both actions appear in the operation area while the backend and cluster converge. A
consequential action opens an exact-target review, starts a tracked operation, appears
immediately in activity, updates through SSE, remains visible in waiting or failed
states, and links back to affected nodes. A toast is never the sole durable record of an
operation.

### Logs and output

Logs stream in the application with explicit container selection, bounded history,
honest pagination, and a Stop control. Log targets are server-issued tokens with TTLs;
the browser never names pods or containers directly. Output appears in a dedicated view
with resource, stage, and attempt context.

## Deployment Shape

The frontend is compiled during the migration-console build and copied into the same
image; FastAPI serves the static files and the API. The lifecycle is:

1. Start the manage web server in the migration-console pod
   (`deployment/k8s/workflowWeb.sh start`).
2. Start or reuse a managed `kubectl port-forward`.
3. Open the local browser.
4. Stop the server when the management session is over.

The server binds to loopback by default and makes wider binding explicit; requests not
addressed to loopback are rejected. It does not need authentication in the
port-forward-only model, but it still avoids CORS, arbitrary shell-command APIs, and
returning Secret values.

## Testing

- **Shared TypeScript** (`orchestrationSpecs`): unit tests for `config-edit-core` edit
  operations, dependency/removal analysis, and projection; config-processor suites for
  validation, transformation, and submission preflight, including browser/CLI parity
  tests.
- **Python** (`tests/workflow-tests`): application-service tests with fake Kubernetes
  and Argo, API tests over the FastAPI app, and contract fixtures. Cluster integration
  suites run only against their dedicated configured test context.
- **React** (`migrationConsole/web`): component and hook unit tests, plus an msw-backed
  integration suite (`App.test.tsx`) that exercises the full edit/save/submit/approve
  flows against a fake API.
- **End to end**: Playwright flows in `migrationConsole/web/e2e` against a live server.
- Cross-language fixture tests keep Python transport changes from corrupting the
  config-processor edit payload.

## Scope Exclusions

- authentication, ingress, multi-user coordination, or permanent multi-user hosting;
- a durable application database;
- exposing raw Kubernetes or Argo objects, Secret values, markup, or arbitrary command
  arguments to the browser;
- moving Kubernetes credentials or clients into the browser;
- treating a saved draft as deployable without authoritative submission validation;
- storing workflow drafts in browser local storage;
- collaborative multi-tab editing.

## Future Directions

- Tree virtualization, if measured tree sizes require it, using a proven library while
  retaining stable keys and an accessible tree strategy.
- Incremental resource-graph patches, only if full snapshot refresh is measured to be a
  problem.
- Automatic three-way rebasing for saved-configuration conflicts (today the user chooses
  between reloading and keeping the local draft).
- A permanent deployment model for the web process; today `workflowWeb.sh` starts it on
  demand with `kubectl exec`.
- WebSockets, if a genuinely bidirectional use case appears; SSE covers current needs.
- Durable operation history via a Kubernetes resource or status contract, if operation
  history ever needs to survive server restarts.
