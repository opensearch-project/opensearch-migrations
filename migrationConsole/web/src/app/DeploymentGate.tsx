import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getHealth } from "../api/client";
import {
  bindDeployment, DEPLOYMENT_CHECK, pauseDeployment, rememberedDeployment, rememberDeployment,
  switchToDeployment, type Deployment,
} from "../api/deployment";
import { readBrowserDraft } from "../features/configuration/draftSession";
import { parkDraft, prepareEditorRestore } from "../features/configuration/parkedDraft";

function label(target: Deployment) {
  return `${target.cluster} / ${target.namespace}`;
}

export function DeploymentGate({ children }: { readonly children: ReactNode }) {
  const client = useQueryClient();
  const [expected, setExpected] = useState(rememberedDeployment);
  const [started, setStarted] = useState(false);
  const [problem, setProblem] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const health = useQuery({
    queryKey: ["system-health"], queryFn: getHealth,
    refetchInterval: 5000, refetchOnWindowFocus: "always", retry: false,
  });
  const target = health.data?.deployment;
  const mismatch = !!target && !!expected && target.id !== expected.id;

  useLayoutEffect(() => {
    if (health.isError || !target) {
      pauseDeployment();
      return;
    }
    if (mismatch) {
      pauseDeployment();
      dialog.current?.showModal();
      return;
    }
    bindDeployment(target);
    if (expected !== target) {
      rememberDeployment(target);
      setExpected(target);
    }
    if (!started) {
      prepareEditorRestore();
      setStarted(true);
    }
  }, [target, mismatch, expected, started, health.dataUpdatedAt, health.isError]);

  useEffect(() => {
    const check = () => { void client.invalidateQueries({ queryKey: ["system-health"] }); };
    globalThis.addEventListener(DEPLOYMENT_CHECK, check);
    return () => globalThis.removeEventListener(DEPLOYMENT_CHECK, check);
  }, [client]);

  const checkpoint = useCallback(() => {
    if (started) parkDraft(readBrowserDraft(client));
  }, [started, client]);
  useEffect(() => {
    globalThis.addEventListener("pagehide", checkpoint);
    return () => globalThis.removeEventListener("pagehide", checkpoint);
  }, [checkpoint]);

  function switchDeployment(next: Deployment) {
    try {
      checkpoint();
      switchToDeployment(next);
    } catch {
      setProblem("This tab could not keep its draft in browser storage. Reconnect the previous deployment to continue editing.");
    }
  }

  return (
    <>
      {started && expected && (
        <div className="deployment-session" hidden={mismatch}>
          <header className="deployment-target" title={expected.id}>{label(expected)}</header>
          <div className="deployment-view">{children}</div>
        </div>
      )}
      {!(started && expected) && !mismatch && (
        <main className="shell-loading">
          <output>
            {health.isError ? "Waiting for a verified deployment. Reconnecting…" : "Connecting to the deployment…"}
          </output>
        </main>
      )}
      {mismatch && expected && target ? (
        <dialog aria-labelledby="deployment-change-title" className="confirmation-dialog deployment-change"
          onCancel={(event) => event.preventDefault()} ref={dialog}>
          <h2 id="deployment-change-title">Deployment changed</h2>
          <p>This tab was connected to <strong>{label(expected)}</strong>. This address now serves <strong>{label(target)}</strong>.</p>
          {label(expected) === label(target) && <p>Previous deployment ID {expected.id}. Current deployment ID {target.id}.</p>}
          <p>Your previous view is paused. Its draft stays with {label(expected)}.</p>
          {problem && <p role="alert">{problem}</p>}
          <button disabled={health.isError} type="button" onClick={() => switchDeployment(target)}>Switch to {label(target)}</button>
        </dialog>
      ) : null}
    </>
  );
}
