import type { WorkflowGraphEdge } from "./workflowGraph";


export interface DependencyEdgeSpan extends WorkflowGraphEdge {
  laneX: number;
  sourceY: number;
  targetHeight: number;
  targetY: number;
}


export interface DependencyRoute {
  laneX: number;
  sourceId: string;
  targets: { targetId: string; targetY: number }[];
}


export interface ConnectedPath {
  edgeIds: Set<string>;
  nodeIds: Set<string>;
}


export function dependencyLaneX(sourceDepth: number, targetDepth: number): number {
  const skippedDepths = Math.max(0, targetDepth - sourceDepth - 1);
  return 14 + sourceDepth * 10 - Math.min(8, skippedDepths * 2);
}


export function edgeId(edge: WorkflowGraphEdge): string {
  return `${edge.sourceId}\n${edge.targetId}`;
}


export function dependencyAnchorY(
  top: number,
  height: number,
  direction: "incoming" | "outgoing",
): number {
  return top + height * (direction === "incoming" ? 1 / 3 : 2 / 3);
}


export function groupDependencyRoutes(
  edges: DependencyEdgeSpan[],
): DependencyRoute[] {
  const incoming = new Map<string, DependencyEdgeSpan[]>();
  for (const edge of edges) {
    const group = incoming.get(edge.targetId) ?? [];
    group.push(edge);
    incoming.set(edge.targetId, group);
  }
  const routes = new Map<string, DependencyRoute>();
  for (const group of incoming.values()) {
    // Let the outer lanes run below the inner arrowheads before turning right.
    group.sort((a, b) => b.laneX - a.laneX || b.sourceY - a.sourceY);
    const intervals = group.length - 1;
    const spacing = Math.min(10, group[0].targetHeight / (3 * Math.max(1, intervals)));
    group.forEach((edge, index) => {
      const key = `${edge.sourceId}\n${edge.laneX}`;
      const route: DependencyRoute = routes.get(key) ?? {
        sourceId: edge.sourceId,
        laneX: edge.laneX,
        targets: [],
      };
      route.targets.push({
        targetId: edge.targetId,
        targetY: edge.targetY + (index - intervals / 2) * spacing,
      });
      routes.set(key, route);
    });
  }
  return [...routes.values()].sort((a, b) => a.laneX - b.laneX);
}


export function connectedPath(
  edges: WorkflowGraphEdge[],
  selectedNodeId: string | null,
): ConnectedPath {
  if (!selectedNodeId) {
    return { edgeIds: new Set(), nodeIds: new Set() };
  }
  const outgoing = new Map<string, WorkflowGraphEdge[]>();
  const incoming = new Map<string, WorkflowGraphEdge[]>();
  for (const edge of edges) {
    const sourceEdges = outgoing.get(edge.sourceId) ?? [];
    sourceEdges.push(edge);
    outgoing.set(edge.sourceId, sourceEdges);
    const targetEdges = incoming.get(edge.targetId) ?? [];
    targetEdges.push(edge);
    incoming.set(edge.targetId, targetEdges);
  }

  const nodeIds = new Set([selectedNodeId]);
  const edgeIds = new Set<string>();
  const visit = (
    start: string,
    adjacency: Map<string, WorkflowGraphEdge[]>,
    next: (edge: WorkflowGraphEdge) => string,
  ) => {
    const queue = [start];
    for (const queuedNodeId of queue) {
      for (const edge of adjacency.get(queuedNodeId) ?? []) {
        edgeIds.add(edgeId(edge));
        const nodeId = next(edge);
        if (nodeIds.has(nodeId)) continue;
        nodeIds.add(nodeId);
        queue.push(nodeId);
      }
    }
  };
  visit(selectedNodeId, incoming, (edge) => edge.sourceId);
  visit(selectedNodeId, outgoing, (edge) => edge.targetId);
  return { edgeIds, nodeIds };
}
