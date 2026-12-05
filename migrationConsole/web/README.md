# Workflow Manage Web

This is the production React frontend for native `workflow manage`. FastAPI serves the
compiled bundle, `/api/v1/*`, API documentation, and event streams from one origin.
The browser only connects to this FastAPI port; it does not need direct access to Argo
or another cluster service.

## Try the editor with sample data

With Node.js 22.19 or later, run this from the repository root. The first run
installs the WebUI's locked npm dependencies.

```sh
npm --prefix migrationConsole/web run sample
```

Open `http://127.0.0.1:5174` and look for **Sample cluster / ma** in the header.
Choose **Edit configuration**, then **legacy** under **Sources**. Replace its
**Endpoint** with `updated.example` to see the validation message. Change it to
`https://updated.example:9200` and choose **Save and submit**. The review shows
the old and new endpoints. Submission stops at review in this preview.

The sample uses the real editor and browser test fixtures. Saved edits survive
reloads in that tab. Open the address in a fresh tab to start over. The preview
runs entirely on localhost and needs only Node.js and npm.

## Run the packaged application

The migration-console image contains both the FastAPI implementation and the compiled
React bundle. After installing the Migration Assistant chart, start the server in the
pod and run a local port-forward with:

```sh
../../deployment/k8s/workflowWeb.sh start \
  --kubectl-context kind-ma \
  --namespace ma
```

Open `http://127.0.0.1:8000`. API documentation is available at
`http://127.0.0.1:8000/api/docs`.

The header identifies the cluster and namespace. Each tab remembers its deployment
across reloads. If the port-forward changes targets, the tab pauses until you
choose **Switch**. Reconnect the previous target to return to its configuration
draft in the same tab.

The deployment ID is the Kubernetes UID of the installed `provider-config`
ConfigMap. It survives console pod replacement and Helm upgrades in place.
Deleting and recreating that ConfigMap gives the installation a new ID.
Set the Helm value `cluster.displayName` to override the displayed cluster
name. The defaults use the EKS cluster name or the launcher’s kubeconfig
cluster entry.
`GET /api/v1/system/health` returns the ID in `deployment.id`. API clients
must send that value in `X-Workflow-Deployment` on write requests.

`start` keeps the port-forward in the foreground and restarts it when `kubectl`
exits unexpectedly. Ctrl-C stops the retry loop but leaves the in-pod server
running. Its lifecycle can be inspected separately:

```sh
../../deployment/k8s/workflowWeb.sh status --kubectl-context kind-ma --namespace ma
../../deployment/k8s/workflowWeb.sh logs --kubectl-context kind-ma --namespace ma
../../deployment/k8s/workflowWeb.sh logs --kubectl-context kind-ma --namespace ma --follow
../../deployment/k8s/workflowWeb.sh stop --kubectl-context kind-ma --namespace ma
```

Override the browser-facing port with `--local-port` and the managed workflow with
`--workflow-name`. The chart does not start this provisional server automatically;
`workflowWeb.sh` does so with `kubectl exec` until the web process has a permanent
deployment model.

## Build the packaged application

Use the Gradle-managed Node.js version:

```sh
../../gradlew :migrationConsole:buildAndStageManageWeb
```

`:migrationConsole:syncDockerBuildContext` copies the resulting bundle into
`console_link/workflow/web/static`. The migration-console image build depends on that
task, so the Python server and its matching frontend are packaged together. The helper
checks for the staged `index.html` before it starts the server.

## Frontend development

For frontend development, run the API and Vite in separate terminals:

```sh
cd migrationConsole
pipenv install --deploy
pipenv run python -m console_link.workflow.web.server
```

```sh
cd migrationConsole/web
npm run dev
```

Vite listens on `http://127.0.0.1:5173` and proxies `/api` to port `8000`.
This two-port arrangement is only for source development and hot reload.

To exercise the compiled same-origin application against the current cluster:

```sh
workflow manage --web \
  --web-static-dir /path/to/repository/migrationConsole/web/dist
```

The image's staged application does not need `--web-static-dir`.

### Run the WebUI pull-request checks

From `migrationConsole/web`, with the frontend and console-link dependencies
installed, run:

```sh
npm run typecheck
npm run lint
npm test
npx playwright install --with-deps --only-shell chromium
npm run test:smoke
```

The smoke tests open the compiled application in Chromium with fixture API
responses. They exercise reconnecting a tab to a different deployment and saving
before the tab detects the switch. Use `npm run test:e2e` for the full browser
suite. A failed CI smoke run attaches `workflow-web-smoke-results`; open a
downloaded retry trace with `npx playwright show-trace path/to/trace.zip`.

## Module map

Where behavior lives in `src/`. Architecture background:
[`docs/manageWebApplicationDesign.md`](../../docs/manageWebApplicationDesign.md); the
configuration editor has its own deep reference,
[`docs/manageWebConfigEditorAnatomy.md`](../../docs/manageWebConfigEditorAnatomy.md).

| Module | Responsibility | Key invariant / note |
| --- | --- | --- |
| `app/App.tsx` | Application shell: header, navigation state, SSE wiring, polling, dialog mounting, edit-session entry/exit | Delegates all draft-cache changes to `draftSession.ts`. Large (~1,850 lines); `App.test.tsx` is the msw-backed integration suite |
| `api/client.ts` | Typed API client over the OpenAPI-generated schema; uniform error envelope (`ConfigApiError`) | `schema.generated.ts` is generated, not committed |
| `api/eventSource.ts`, `useManageEvents.ts`, `useOperationEvents.ts` | Server-sent-event subscriptions for manage state and operations | Reconnection marks data stale rather than clearing it |
| `components/` | `ModalDialog` (shared dialog scaffolding + focus management), `AppErrorBoundary` | New dialogs should use `ModalDialog`, not hand-rolled backdrops |
| `features/configuration/ConfigEditor.tsx` | The editing workspace: scope selection, property table, row animation, header actions, editor dialogs | See the anatomy doc before changing; honor its invariants |
| `features/configuration/draftSession.ts` | The draft session: the only module that reads or writes the draft in the query cache (shared query, commit queue, save with raced-edit replay, revert, remote-change policy) | New code must call this module instead of touching the cache; that is what upholds the no-silent-edit-loss rules |
| `features/configuration/editNodeTree.ts` | Pure functions over `EditNode` trees: navigation, row projection, labels, validation flags, schema hints, add/rename command helpers | No React, no state; safe to unit test directly |
| `features/configuration/editors/` | The per-value editor components (`valueEditors.tsx`) and the property-table row that composes them (`ConfigPropertyRow.tsx`) | Receive everything via props, including `commit`; never touch the draft cache |
| `features/configuration/browserDraft.ts` | Pure draft transitions (create, apply operation, save-acknowledge, revert, mark stale), applied by `draftSession.ts` | The raced-save replay (`acknowledgeSavedBrowserConfigDraft`) preserves edits made during an in-flight save |
| `features/configuration/editProjection.ts`, `resourceAdds.ts` | Overlay the local draft onto the observed resource graph while editing | Navigation identity is semantic keys, not array indices |
| `features/configuration/connectivityChecks.tsx`, `environmentDiagnostics.ts`, `ValidityDashboard.tsx` | Async environment validation (k8s references; source/target/repository connectivity) | Results carry a config nonce; stale probe results never replace newer edits |
| `features/configuration/ExternalResourceEditor.tsx` | ConfigMap/Secret/key/issuer pickers | Never displays Secret values |
| `features/tree/` | Resource tree: `resourceView.ts` (projection), `treeLayout.ts`, `ResourceTree.tsx` (rendering, keyboard model, inline add/rename) | Manual collapses survive polls; newly added resources still auto-reveal |
| `features/activity/` | Workflow dependency graph (`workflowGraph.ts` model, `workflowRouting.ts` edge routing, `WorkflowDependencyGraph.tsx`) and activity panel | Approval actions live in the graph because unapproved gates block downstream progress |
| `features/workspace/` | Selected-resource workspace, runtime status dock, cluster-curl dock, runtime dashboard state | Each dashboard tab owns its panes in tab-local storage mirrored into its URL fragment (never sent to the server); the main workspace's pinned panes stay in browser storage |
| `features/submission/SubmitConfigDialog.tsx` | Review + submit, pinned to one persisted revision | Submission names the exact revision reviewed; 409 means re-review |
| `features/actions/` | Approvals (`approvals.ts`, `ApprovalCenterDialog`), reset/cleanup dialogs | Gate operations carry gate revisions; resets execute a version-bound plan |
| `features/output/OutputPanel.tsx` | `workflow show` output with resource/stage/attempt context; approval review | — |
| `features/logviewer/` | Log discovery, bounded history, follow, severity classification (`logSeverity.ts`) | Log targets are server-issued tokens with TTLs |
| `features/status/` | Status keyword mapping and indicators | Matching is locale-independent (`toLowerCase`, not locale-aware) |
| `hooks/useEscapeCancel.ts` | Layered Escape handling for dialogs and inline forms | — |

## Generated API client

`openapi.json` and `src/api/schema.generated.ts` are local generated files and are not
checked into Git. Gradle treats the Python web contracts as inputs and keeps both files when
they are current, so repeat builds use the local outputs. Direct npm commands also generate
them when they are missing or older than the contract inputs.

Force regeneration after changing the FastAPI contract with:

```sh
npm run generate:api
```

Generation uses `migrationConsole/.venv` when available, then an active
virtualenv, configured system Python, or Pipenv. Set `MANAGE_WEB_PYTHON` to select another
Python interpreter with the console-link dependencies installed.
