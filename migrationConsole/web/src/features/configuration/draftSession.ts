import {
  useQuery,
  type QueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";

import type { EditOperation } from "@opensearch-migrations/config-edit-core";
import { forgetParkedDraft, restoreDraft } from "./parkedDraft";

import {
  getConfigurationDocument,
  getConfigurationSchema,
  saveConfigurationDocument,
  type ConfigurationDocument,
} from "../../api/client";
import {
  BROWSER_CONFIG_DRAFT_QUERY_KEY,
  acknowledgeSavedBrowserConfigDraft,
  applyBrowserEditOperation,
  createBrowserConfigDraft,
  markBrowserConfigDraftStale,
  replaceBrowserConfigYaml,
  revertedBrowserConfigDraft,
  type BrowserConfigDraft,
} from "./browserDraft";

// The draft session: every read and write of the browser configuration draft
// in the query cache goes through this module. Components own their own
// presentation state (problem banners, dirty text fields, dialogs); this
// module owns the draft itself, so the rules that protect unsaved edits are
// enforced in one place.

export { BROWSER_CONFIG_DRAFT_QUERY_KEY } from "./browserDraft";

export const comparisonDocumentKey = (revision?: string) => ["saved-configuration-for-comparison", revision] as const;

export async function fetchFreshBrowserDraft(): Promise<BrowserConfigDraft> {
  const [document, schema] = await Promise.all([
    getConfigurationDocument(),
    getConfigurationSchema(),
  ]);
  return restoreDraft(document, schema);
}

// The one query over the draft, shared by the app shell and the editor.
export function useBrowserDraft(): UseQueryResult<BrowserConfigDraft> {
  return useQuery({
    queryKey: BROWSER_CONFIG_DRAFT_QUERY_KEY,
    queryFn: fetchFreshBrowserDraft,
    staleTime: Infinity,
  });
}

export function readBrowserDraft(
  queryClient: QueryClient,
): BrowserConfigDraft | undefined {
  return queryClient.getQueryData<BrowserConfigDraft>(
    BROWSER_CONFIG_DRAFT_QUERY_KEY,
  );
}

function writeBrowserDraft(
  queryClient: QueryClient,
  draft: BrowserConfigDraft,
): void {
  queryClient.setQueryData(BROWSER_CONFIG_DRAFT_QUERY_KEY, draft);
}

export function discardBrowserDraft(queryClient: QueryClient): void {
  forgetParkedDraft();
  queryClient.removeQueries({ queryKey: BROWSER_CONFIG_DRAFT_QUERY_KEY });
}

// Edits are applied one at a time, in order. Each operation waits for its
// predecessor and is skipped if the predecessor failed, so a field's blur
// commit always lands before the button click that follows it. There is one
// session per page, so the queue is module state.
let pendingCommit: Promise<boolean> | null = null;

// Resolves once the draft reflects every operation committed so far. Code
// that saves, submits, or exits must await this before reading the draft.
export async function waitForPendingDraftCommit(): Promise<boolean> {
  return pendingCommit ?? true;
}

export function commitDraftOperation(
  queryClient: QueryClient,
  operation: EditOperation,
  onProblem: (message: string) => void,
): Promise<boolean> {
  const previous = pendingCommit;
  const operationPromise = (async () => {
    if (previous && !await previous) return false;
    const current = readBrowserDraft(queryClient);
    if (!current) return false;
    onProblem("");
    try {
      writeBrowserDraft(
        queryClient,
        applyBrowserEditOperation(current, operation),
      );
      return true;
    } catch (error) {
      onProblem(error instanceof Error ? error.message : String(error));
      return false;
    }
  })();
  pendingCommit = operationPromise;
  void operationPromise.finally(() => {
    if (pendingCommit === operationPromise) {
      pendingCommit = null;
    }
  });
  return operationPromise;
}

// Applies a prepared batch (external-resource selections) outside the commit
// queue, exactly as the editor previously did. Throws when an operation is
// rejected; nothing is written in that case.
export function applyDraftOperations(
  queryClient: QueryClient,
  operations: EditOperation[],
): boolean {
  const current = readBrowserDraft(queryClient);
  if (!current) return false;
  const updated = operations.reduce(
    (working, operation) => applyBrowserEditOperation(working, operation),
    current,
  );
  writeBrowserDraft(queryClient, updated);
  return true;
}

// Folds raw-repair-mode text into the draft. Throws when the YAML cannot be
// projected; the cache is unchanged in that case.
export function replaceDraftYamlText(
  queryClient: QueryClient,
  rawYaml: string,
): BrowserConfigDraft | null {
  const current = readBrowserDraft(queryClient);
  if (!current) return null;
  const next = replaceBrowserConfigYaml(current, rawYaml);
  writeBrowserDraft(queryClient, next);
  return next;
}

// Saves the given draft and acknowledges the result against whatever the
// draft is by the time the server responds, so edits made during the save
// are replayed onto the new baseline rather than lost.
export async function persistBrowserDraft(
  queryClient: QueryClient,
  current: BrowserConfigDraft,
): Promise<BrowserConfigDraft> {
  const document = current.dirty
    ? await saveConfigurationDocument(
      current.persistedRevision,
      current.rawDocument,
    )
    : {
      modelVersion: "1" as const,
      persistedRevision: current.persistedRevision,
      rawYaml: current.savedRawDocument,
    };
  await waitForPendingDraftCommit();
  const latest = readBrowserDraft(queryClient) ?? current;
  let saved = acknowledgeSavedBrowserConfigDraft(document, current, latest);
  if (latest.remotePersistedRevision) {
    saved = markBrowserConfigDraftStale(saved, latest.remotePersistedRevision);
  }
  writeBrowserDraft(queryClient, saved);
  return saved;
}

// For a remote save, reload the same document the editor compared.
export function revertBrowserDraft(
  queryClient: QueryClient,
  remote?: ConfigurationDocument,
): BrowserConfigDraft | null {
  const current = readBrowserDraft(queryClient);
  if (!current || (current.baseStale && !remote)) return null;
  const next = remote
    ? createBrowserConfigDraft(remote, undefined, current.unifiedSchema)
    : revertedBrowserConfigDraft(current);
  forgetParkedDraft();
  writeBrowserDraft(queryClient, next);
  return next;
}

// Even a clean cached draft can have a focused field with uncommitted text.
export function acknowledgeExternalConfigurationSave(
  queryClient: QueryClient,
  savedRevision: string,
  editing: boolean,
): void {
  const current = readBrowserDraft(queryClient);
  if (!editing) {
    if (current && current.persistedRevision !== savedRevision) {
      discardBrowserDraft(queryClient);
    }
    return;
  }
  if (!current || current.persistedRevision === savedRevision) {
    return;
  }
  writeBrowserDraft(queryClient, markBrowserConfigDraftStale(current, savedRevision));
}
