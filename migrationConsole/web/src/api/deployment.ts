import type { components } from "./schema.generated";

export type Deployment = components["schemas"]["DeploymentV1"];
export const DEPLOYMENT_CHECK = "workflow-deployment-check";
export const DEPLOYMENT_HEADER = "X-Workflow-Deployment";
const targetKey = "workflow-web:deployment";

// Bound once for this document. A switch starts a fresh document so delayed
// callbacks, pending saves and stream cleanup still carry their original ID.
let bound: Deployment | undefined;
let paused = false;
let switching = false;

export function switchingDeployment() {
  return switching;
}

export function switchToDeployment(target: Deployment) {
  rememberDeployment(target);
  switching = true;
  location.reload();
}

export function rememberedDeployment(): Deployment | null {
  const value = sessionStorage.getItem(targetKey);
  return value === null ? null : JSON.parse(value) as Deployment;
}

export function rememberDeployment(target: Deployment) {
  sessionStorage.setItem(targetKey, JSON.stringify(target));
}

export function bindDeployment(target: Deployment) {
  if (bound && target.id !== bound.id) throw new Error("This view belongs to another deployment.");
  bound = target;
  paused = false;
}

export function pauseDeployment() {
  paused = true;
}

export function deploymentStorageKey(key: string) {
  return bound ? `${key}:${bound.id}` : key;
}

export function deploymentUrl(path: string) {
  if (!bound) return path;
  const url = new URL(path, location.origin);
  url.searchParams.set("deploymentId", bound.id);
  return url.pathname + url.search;
}

export async function deploymentFetch(request: Request) {
  const health = new URL(request.url).pathname === "/api/v1/system/health";
  if (!health) {
    if (!bound || paused) throw new Error("Waiting for the tab’s deployment to be verified.");
    request.headers.set(DEPLOYMENT_HEADER, bound.id);
  }
  const response = await globalThis.fetch(request, { cache: "no-store" });
  if (response.status === 409 && response.headers.has(DEPLOYMENT_HEADER)) {
    paused = true;
    globalThis.dispatchEvent(new Event(DEPLOYMENT_CHECK));
  }
  return response;
}
