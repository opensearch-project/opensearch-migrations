import { useLayoutEffect, useState } from "react";
import type { ConfigurationDocument, ConfigurationSchema } from "../../api/client";
import { deploymentStorageKey } from "../../api/deployment";
import {
  createBrowserConfigDraft, markBrowserConfigDraftStale, replaceBrowserConfigYaml,
  type BrowserConfigDraft,
} from "./browserDraft";

// Save only the authored YAML and unfinished editor fields in this tab. The
// projection and schema can be rebuilt from the two documents on return.
type Fields = Record<string, unknown>;
interface ParkedDraft {
  base: ConfigurationDocument;
  raw: string;
  fields: Fields;
}
const key = () => deploymentStorageKey("workflow-web:parked-draft");
let parked: ParkedDraft | null = null;
let restoredFields: Fields = {};
const fields = new Map<string, unknown>();

export function forgetParkedDraft() {
  parked = null;
  restoredFields = {};
  sessionStorage.removeItem(key());
}

export function parkDraft(draft: BrowserConfigDraft | undefined) {
  if (!draft) return; // The editor may still be restoring an earlier snapshot.
  const values = { ...restoredFields, ...Object.fromEntries(fields) };
  if (!draft.dirty && !values.editContext) {
    sessionStorage.removeItem(key());
    return;
  }
  const base: ConfigurationDocument = {
    modelVersion: "1", persistedRevision: draft.persistedRevision, rawYaml: draft.savedRawDocument,
  };
  const raw = draft.rawYaml !== undefined && typeof values.rawRepair === "string"
    ? values.rawRepair : draft.rawDocument;
  sessionStorage.setItem(key(), JSON.stringify({ base, raw, fields: values }));
}

export function restoreDraft(document: ConfigurationDocument, schema: ConfigurationSchema) {
  const draft = createBrowserConfigDraft(parked?.base ?? document, undefined, schema.unifiedSchema);
  if (!parked) return draft;
  const restored = draft.rawDocument === parked.raw ? draft : replaceBrowserConfigYaml(draft, parked.raw);
  parked = null;
  return restored.persistedRevision === document.persistedRevision
    ? restored : markBrowserConfigDraftStale(restored, document.persistedRevision);
}

// Keep mounted editor buffers in memory. Only checkpoint them to tab storage
// when leaving the document. This includes text that has not passed validation.
export function prepareEditorRestore() {
  parked = JSON.parse(sessionStorage.getItem(key()) ?? "null") as ParkedDraft | null;
  restoredFields = { ...parked?.fields };
}

export function useParkedField(name: string, value: unknown) {
  useLayoutEffect(() => {
    delete restoredFields[name];
    fields.set(name, value);
    return () => { fields.delete(name); };
  }, [name, value]);
}

export function parkedField<T>(name: string, initial: T): T {
  return Object.hasOwn(restoredFields, name) ? restoredFields[name] as T : initial;
}

export function useParkedState<T>(name: string, initial: T) {
  const [value, setValue] = useState<T>(() => parkedField(name, initial));
  useParkedField(name, value === initial ? undefined : value);
  return [value, setValue] as const;
}
