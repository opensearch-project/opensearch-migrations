import { createContext, useContext } from "react";

// Where dock panes persist their state. The main workspace uses browser
// storage, so pinned panes survive reloads and stay consistent across the
// application's own views. A standalone dashboard tab instead owns its state
// in memory and mirrors it into its URL fragment, so every dashboard tab is
// independent and opening a shared link can never overwrite another
// dashboard's saved panes.
export interface PaneStorage {
  // Shared storage is visible to other tabs and emits storage events.
  readonly shared: boolean;
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}


export const browserPaneStorage: PaneStorage = {
  shared: true,
  get(key) {
    try {
      return globalThis.localStorage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      globalThis.localStorage?.setItem(key, value);
    } catch {
      // Persistence is a convenience; panes keep working from memory.
    }
  },
  remove(key) {
    try {
      globalThis.localStorage?.removeItem(key);
    } catch {
      // Ignored for the same reason as set().
    }
  },
};


export function memoryPaneStorage(
  initial: Readonly<Record<string, string>> = {},
): PaneStorage {
  const values = new Map(Object.entries(initial));
  return {
    shared: false,
    get: (key) => values.get(key) ?? null,
    set: (key, value) => void values.set(key, value),
    remove: (key) => void values.delete(key),
  };
}


// Mount docks inside <PaneStorageContext.Provider value={...}> to redirect
// their persistence; without a provider they use the browser's storage.
export const PaneStorageContext =
  createContext<PaneStorage>(browserPaneStorage);


export function usePaneStorage(): PaneStorage {
  return useContext(PaneStorageContext);
}
