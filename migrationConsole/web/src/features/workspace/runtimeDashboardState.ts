export const PINNED_CURL_STORAGE_KEY =
  "workflow-manage-cluster-curl:pinned:v1";
export const CURL_WORKSPACE_STORAGE_KEY =
  "workflow-manage-cluster-curl:workspace:v1";
export const PINNED_RUNTIME_STATUS_STORAGE_KEY =
  "workflow-manage-runtime-status:pinned:v1";
export const RUNTIME_STATUS_WORKSPACE_STORAGE_KEY =
  "workflow-manage-runtime-status:workspace:v1";
export const RUNTIME_DASHBOARD_CHANGE_EVENT =
  "workflow-manage-runtime-dashboard-change";

import {
  browserPaneStorage,
  type PaneStorage,
} from "./paneStorage";


export interface RuntimeDashboardSnapshot {
  version: 1;
  curlExplorers: unknown[];
  runtimeStatuses: unknown[];
}


function storedArray(storage: PaneStorage, key: string): unknown[] {
  try {
    const value: unknown = JSON.parse(storage.get(key) ?? "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}


function encodeBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCodePoint(byte);
  return globalThis.btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}


function decodeBase64Url(value: string): string {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized.padEnd(
    normalized.length + (4 - normalized.length % 4) % 4,
    "=",
  );
  const binary = globalThis.atob(padded);
  const bytes = Uint8Array.from(
    binary,
    (character) => character.codePointAt(0) ?? 0,
  );
  return new TextDecoder().decode(bytes);
}


function currentSnapshot(storage: PaneStorage): RuntimeDashboardSnapshot {
  return {
    version: 1,
    curlExplorers: storedArray(storage, CURL_WORKSPACE_STORAGE_KEY),
    runtimeStatuses: storedArray(storage, RUNTIME_STATUS_WORKSPACE_STORAGE_KEY),
  };
}


export function runtimeDashboardUrlFor(
  snapshot: RuntimeDashboardSnapshot,
): string {
  const url = new URL("/runtime-dashboard", globalThis.location.origin);
  const encoded = encodeBase64Url(JSON.stringify(snapshot));
  url.hash = `v1=${encoded}`;
  return url.toString();
}


export function runtimeDashboardUrl(
  storage: PaneStorage = browserPaneStorage,
): string {
  return runtimeDashboardUrlFor(currentSnapshot(storage));
}


export function openRuntimeDashboard(): void {
  globalThis.open(
    runtimeDashboardUrl(browserPaneStorage),
    "_blank",
    "noopener,noreferrer",
  );
}


export function openRuntimeDashboardSnapshot(
  snapshot: RuntimeDashboardSnapshot,
): void {
  globalThis.open(
    runtimeDashboardUrlFor(snapshot),
    "_blank",
    "noopener,noreferrer",
  );
}


export async function copyRuntimeDashboardUrl(
  storage: PaneStorage = browserPaneStorage,
): Promise<void> {
  try {
    await globalThis.navigator.clipboard?.writeText(
      runtimeDashboardUrl(storage),
    );
  } catch {
    // The address bar still contains the complete restorable dashboard URL.
  }
}


// Builds the storage seed a dashboard tab starts from. A link's fragment
// describes the whole dashboard; without one, the tab copies the browser's
// saved workspace and is independent from then on. The browser's saved panes
// are never written here, so opening a link cannot overwrite them.
export function dashboardStorageSeed(): Record<string, string> {
  const fallback = () => ({
    [CURL_WORKSPACE_STORAGE_KEY]:
      browserPaneStorage.get(CURL_WORKSPACE_STORAGE_KEY) ?? "[]",
    [RUNTIME_STATUS_WORKSPACE_STORAGE_KEY]:
      browserPaneStorage.get(RUNTIME_STATUS_WORKSPACE_STORAGE_KEY) ?? "[]",
  });
  const match = /^#v1=(.+)$/.exec(globalThis.location.hash);
  if (!match) return fallback();
  try {
    const snapshot = JSON.parse(
      decodeBase64Url(match[1]),
    ) as Partial<RuntimeDashboardSnapshot>;
    if (snapshot.version !== 1) return fallback();
    const seed: Record<string, string> = {};
    if (Array.isArray(snapshot.curlExplorers)) {
      seed[CURL_WORKSPACE_STORAGE_KEY] =
        JSON.stringify(snapshot.curlExplorers);
    }
    if (Array.isArray(snapshot.runtimeStatuses)) {
      seed[RUNTIME_STATUS_WORKSPACE_STORAGE_KEY] =
        JSON.stringify(snapshot.runtimeStatuses);
      seed[PINNED_RUNTIME_STATUS_STORAGE_KEY] =
        JSON.stringify(snapshot.runtimeStatuses.filter((value) => (
          typeof value === "object"
          && value !== null
          && "pinned" in value
          && value.pinned === true
        )));
    }
    return seed;
  } catch {
    // An invalid fragment falls back to the browser's saved workspace.
    return fallback();
  }
}


export function notifyRuntimeDashboardChanged(): void {
  globalThis.dispatchEvent(new Event(RUNTIME_DASHBOARD_CHANGE_EVENT));
}


export function syncRuntimeDashboardUrl(
  storage: PaneStorage = browserPaneStorage,
): void {
  const url = new URL(runtimeDashboardUrl(storage));
  globalThis.history.replaceState(
    globalThis.history.state,
    "",
    `${url.pathname}${url.search}${url.hash}`,
  );
}
