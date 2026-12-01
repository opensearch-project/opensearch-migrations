import { expect, test } from "vitest";

import {
  connectedPath,
  dependencyAnchorY,
  dependencyLaneX,
  edgeId,
  groupDependencyRoutes,
} from "./workflowRouting";


test("places incoming and outgoing anchors on the left edge thirds", () => {
  expect(dependencyAnchorY(100, 60, "incoming")).toBe(120);
  expect(dependencyAnchorY(100, 60, "outgoing")).toBe(140);
});


test("shares a trunk for a single source and lane", () => {
  const source = { sourceId: "parent", laneX: 24, sourceY: 10, targetHeight: 60 };
  const routes = groupDependencyRoutes([
    { ...source, targetId: "left", targetY: 80 },
    { ...source, targetId: "right", targetY: 120 },
  ]);

  expect(routes).toEqual([{
    sourceId: "parent",
    laneX: 24,
    targets: [{ targetId: "left", targetY: 80 }, { targetId: "right", targetY: 120 }],
  }]);
});


test("keeps the proxy and snapshot migration paths into replay distinguishable", () => {
  const edges = [
    { sourceId: "proxy", targetId: "snapshot", laneX: dependencyLaneX(2, 3), sourceY: 100, targetY: 200 },
    { sourceId: "proxy", targetId: "replay", laneX: dependencyLaneX(2, 5), sourceY: 100, targetY: 400 },
    { sourceId: "snapshot", targetId: "migration", laneX: dependencyLaneX(3, 4), sourceY: 220, targetY: 300 },
    { sourceId: "migration", targetId: "replay", laneX: dependencyLaneX(4, 5), sourceY: 320, targetY: 400 },
  ];
  const routes = groupDependencyRoutes(edges.map((edge) => ({ ...edge, targetHeight: 60 })));

  expect(routes).toEqual([
    { sourceId: "proxy", laneX: 30, targets: [{ targetId: "replay", targetY: 405 }] },
    { sourceId: "proxy", laneX: 34, targets: [{ targetId: "snapshot", targetY: 200 }] },
    { sourceId: "snapshot", laneX: 44, targets: [{ targetId: "migration", targetY: 300 }] },
    { sourceId: "migration", laneX: 54, targets: [{ targetId: "replay", targetY: 395 }] },
  ]);
});


test("limits long skips to eight pixels inside the source band", () => {
  expect(dependencyLaneX(0, 1)).toBe(14);
  expect(dependencyLaneX(0, 2)).toBe(12);
  expect(dependencyLaneX(0, 20)).toBe(6);
  expect(dependencyLaneX(10, 11)).toBe(114);
});


test("finds the complete upstream and downstream path", () => {
  const edges = [
    { sourceId: "root", targetId: "middle" },
    { sourceId: "middle", targetId: "selected" },
    { sourceId: "selected", targetId: "child-a" },
    { sourceId: "selected", targetId: "child-b" },
    { sourceId: "unrelated", targetId: "other" },
  ];

  const path = connectedPath(edges, "selected");

  expect([...path.nodeIds]).toEqual([
    "selected",
    "middle",
    "root",
    "child-a",
    "child-b",
  ]);
  expect(path.edgeIds).toEqual(new Set(edges.slice(0, 4).map(edgeId)));
});
