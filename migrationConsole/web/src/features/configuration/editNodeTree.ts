import {
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  type ParsedNode,
} from "yaml";

import {
  type EditNode,
  type EditOperation,
} from "@opensearch-migrations/config-edit-core";
import { humanizeFieldLabel } from "./fieldLabels";
import { fieldValidationProblem } from "./fieldValidation";
import {
  resourceAddPlacement,
  type ResourceAddOption,
  type ResourceRenameOption,
} from "./resourceAdds";



export interface EditRow {
  node: EditNode;
  depth: number;
}


export type ValidationErrorEmphasis = "item" | "ancestor" | null;


export interface AddContext {
  command: EditNode;
  parent: EditNode;
}


export interface ReferenceAddContext extends AddContext {
  option: ResourceAddOption;
  sourcePath: string[];
}


export function nodeChildren(node: EditNode): EditNode[] {
  return node.children ?? [];
}


export function propertyChildren(node: EditNode): EditNode[] {
  return nodeChildren(node).filter((child) => child.valueKind !== "command");
}


export function addCommands(node: EditNode): EditNode[] {
  return nodeChildren(node).filter(
    (child) => child.valueKind === "command",
  );
}


export function addCommand(node: EditNode): EditNode | null {
  return addCommands(node)[0] ?? null;
}


export function editPathsOverlap(left: string[], right: string[]): boolean {
  return left.every((part, index) => right[index] === part)
    || right.every((part, index) => left[index] === part);
}


export function contentScope(scope: EditNode | null): EditNode | null {
  if (!scope?.displayOnlyChildAsScope) return scope;
  const children = propertyChildren(scope);
  return children.length === 1 ? children[0] : scope;
}


export function topLevelAddContexts(nodes: EditNode[]): AddContext[] {
  const result: AddContext[] = [];
  const visit = (node: EditNode) => {
    if (resourceAddPlacement(node)) {
      const command = addCommand(node);
      if (command) result.push({ command, parent: node });
    }
    propertyChildren(node).forEach(visit);
  };
  nodes.forEach(visit);
  return result;
}


export function referenceSourcePaths(node: EditNode): string[][] {
  if (node.inputHint?.kind !== "reference") return [];
  const hint = hintRecord(node.inputHint);
  const paths: string[][] = [];
  if (
    Array.isArray(hint.sourcePath)
    && hint.sourcePath.every((segment) => typeof segment === "string")
  ) {
    paths.push(hint.sourcePath);
  }
  if (Array.isArray(hint.sourcePaths)) {
    hint.sourcePaths.forEach((path) => {
      if (
        Array.isArray(path)
        && path.every((segment) => typeof segment === "string")
      ) {
        paths.push(path);
      }
    });
  }
  return paths;
}


export function referenceAddContexts(
  node: EditNode,
  topLevelAdds: AddContext[],
  resourceAddOptions: ResourceAddOption[],
): ReferenceAddContext[] {
  return referenceSourcePaths(node).flatMap((sourcePath) => {
    const collectionPath = sourcePath.join(".");
    const option = resourceAddOptions.find(
      (candidate) => candidate.placement.collectionPath === collectionPath,
    );
    const context = option
      ? topLevelAdds.find(
        (candidate) => candidate.command.id === option.id,
      )
      : undefined;
    return option && context
      ? [{ ...context, option, sourcePath }]
      : [];
  });
}


export function provisionalReferenceName(
  node: EditNode,
  context: ReferenceAddContext,
): string {
  const existingNames = new Set(
    propertyChildren(context.parent)
      .map((child) => child.path.at(-1))
      .filter((name): name is string => typeof name === "string"),
  );
  const resourceSlug = context.option.placement.resourceType
    .toLocaleLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+/g, "")
    .replaceAll(/-+$/g, "");
  const ownerName = node.path.at(-2) ?? "";
  const preferredBase = (
    context.option.placement.resourceType.toLocaleLowerCase().includes("topic")
    && ownerName
  )
    ? ownerName
    : resourceSlug || "resource";
  for (let suffix = 1; suffix < 10_000; suffix += 1) {
    const candidate = suffix === 1
      ? preferredBase
      : `${preferredBase}-${suffix}`;
    if (
      !existingNames.has(candidate)
      && !fieldValidationProblem(
        candidate,
        context.option.pattern,
        context.option.validationMessage,
      )
    ) {
      return candidate;
    }
  }
  return `resource-${Date.now()}`;
}


export function resourceRenameOptions(nodes: EditNode[]): ResourceRenameOption[] {
  const result: ResourceRenameOption[] = [];
  const visit = (node: EditNode) => {
    const placement = resourceAddPlacement(node);
    if (placement) {
      propertyChildren(node).forEach((entry) => {
        const rename = entry.rename;
        if (!rename) return;
        result.push({
          collisionScope: rename.collisionScope,
          conflictingNames: rename.conflictingNames,
          currentName: rename.currentName,
          editTargetStable: rename.operation === "set",
          editTargetId: entry.id,
          label: rename.displayPrefix
            ? `${rename.displayPrefix}${rename.currentName || "<NAME>"}`
            : rename.currentName,
          labelPrefix: rename.displayPrefix,
          operation: rename.operation,
          path: rename.path,
          pattern: rename.pattern,
          placement,
          resourceNamePrefix: rename.displayPrefix,
          validationMessage: rename.message,
        });
      });
    }
    propertyChildren(node).forEach(visit);
  };
  nodes.forEach(visit);
  return result;
}


export function allNodeIds(nodes: EditNode[]): Set<string> {
  const result = new Set<string>();
  const visit = (node: EditNode) => {
    result.add(node.id);
    nodeChildren(node).forEach(visit);
  };
  nodes.forEach(visit);
  return result;
}


export function fieldName(node: EditNode, parent: EditNode | null = null): string {
  const prefix = node.label.split(":", 1)[0].replace(/^\+ Add /, "");
  if (
    node.valueKind === "command"
    || node.labelIsName
    || (parent?.valueKind === "record" || parent?.valueKind === "array")
  ) {
    return prefix || node.path.at(-1) || "Configuration";
  }
  return humanizeFieldLabel(
    prefix || node.path.at(-1) || "Configuration",
  );
}


export function previousValueLabel(value: unknown): string {
  if (typeof value === "string") return value || "(empty string)";
  if (value === null) return "null";
  if (value === undefined) return "unset";
  try {
    return JSON.stringify(value) ?? "(value unavailable)";
  } catch {
    return "(value unavailable)";
  }
}


export function draftChangeTitle(node: EditNode): string {
  const change = node.draftChange;
  if (change?.kind === "added") return "Added in this edit. Previously unset.";
  if (change) {
    return change.previousValuePresent
      ? `Changed in this edit. Previous value: ${previousValueLabel(change.previousValue)}.`
      : "Changed in this edit. Previously unset.";
  }
  if (node.draftChangeCount) {
    return `${node.draftChangeCount} changed ${
      node.draftChangeCount === 1 ? "field" : "fields"
    } in this section.`;
  }
  return "";
}


export function nodeHasIssue(node: EditNode): boolean {
  return ["required", "error", "warning", "gated", "blocked"]
    .includes(node.status ?? "");
}


export function nodeHasValidationError(node: EditNode): boolean {
  const counts = node.statusCounts;
  return (
    (counts?.errors ?? 0)
    + (counts?.required ?? 0)
    + (counts?.gated ?? 0)
    + (counts?.blocked ?? 0)
  ) > 0 || ["required", "error", "gated", "blocked"]
    .includes(node.status ?? "");
}


export function nodeTreeHasValidationError(node: EditNode): boolean {
  return nodeHasValidationError(node)
    || propertyChildren(node).some(nodeTreeHasValidationError);
}


export function nodeTreeHasAuthoredValue(node: EditNode): boolean {
  return Boolean(node.valueAuthored)
    || propertyChildren(node).some(nodeTreeHasAuthoredValue);
}


export function validationErrorEmphasis(
  node: EditNode,
): ValidationErrorEmphasis {
  const selfHasError = nodeHasValidationError(node);
  const childHasError = propertyChildren(node).some(
    nodeTreeHasValidationError,
  );
  if (!selfHasError && !childHasError) return null;
  const hasOwnDiagnostic = (node.diagnostics ?? []).some((diagnostic) =>
    ["required", "error", "gated", "blocked"]
      .includes(diagnostic.severity));
  return selfHasError && (hasOwnDiagnostic || !childHasError)
    ? "item"
    : "ancestor";
}


export function scopeActionMessage(message: string): string {
  const normalized = message.toLocaleLowerCase();
  const compact = normalized.replaceAll(/[^a-z]/g, "");
  if (
    compact.includes("metadata")
    && compact.includes("documentbackfill")
    && (
      normalized.includes("at least one")
      || normalized.startsWith("add metadata migration")
    )
  ) {
    return "Add at least one migration path: metadata migration, document backfill, or both.";
  }
  return message;
}


export function visibleNode(
  node: EditNode,
  showOptional: boolean,
  showExpert: boolean,
  retainedOptionalIds: ReadonlySet<string> = new Set(),
): boolean {
  if (
    node.expert
    && !showExpert
    && !nodeTreeHasAuthoredValue(node)
    && !nodeHasIssue(node)
  ) {
    return false;
  }
  if (
    node.presence === "optional"
    && !showOptional
    && !node.essential
    && !node.valueAuthored
    && !node.draftChange
    && !retainedOptionalIds.has(node.id)
    && !nodeHasIssue(node)
  ) {
    return propertyChildren(node).some((child) =>
      visibleNode(child, showOptional, showExpert, retainedOptionalIds));
  }
  return true;
}


export function treeRows(
  nodes: EditNode[],
  expanded: ReadonlySet<string>,
  showOptional: boolean,
  showExpert: boolean,
  retainedOptionalIds: ReadonlySet<string> = new Set(),
): EditRow[] {
  const rows: EditRow[] = [];
  const visit = (node: EditNode, depth: number) => {
    if (node.valueKind === "command") return;
    if (!visibleNode(
      node,
      showOptional,
      showExpert,
      retainedOptionalIds,
    )) return;
    rows.push({ node, depth });
    if (expanded.has(node.id)) {
      nodeChildren(node).forEach((child) => visit(child, depth + 1));
    }
  };
  nodes.forEach((node) => visit(node, 1));
  return rows;
}

export const AUTO_EXPAND_SUBTREE_LIMIT = 12;


export function visibleSubtreeSize(
  node: EditNode,
  showOptional: boolean,
  showExpert: boolean,
  limit = Number.POSITIVE_INFINITY,
): number {
  if (!visibleNode(node, showOptional, showExpert)) return 0;
  let size = 1;
  for (const child of propertyChildren(node)) {
    size += visibleSubtreeSize(
      child,
      showOptional,
      showExpert,
      limit - size,
    );
    if (size > limit) break;
  }
  return size;
}


export function shouldAutoExpand(
  node: EditNode,
  showOptional: boolean,
  showExpert: boolean,
): boolean {
  const visibleChildren = propertyChildren(node).filter((child) =>
    visibleNode(child, showOptional, showExpert));
  if (visibleChildren.length === 0) return false;
  if (node.collapsed === true && !nodeTreeHasAuthoredValue(node)) return false;
  if (visibleChildren.length > AUTO_EXPAND_SUBTREE_LIMIT) return false;
  return !node.expert || visibleSubtreeSize(
      node,
      showOptional,
      showExpert,
      AUTO_EXPAND_SUBTREE_LIMIT,
    ) <= AUTO_EXPAND_SUBTREE_LIMIT;
}


export function descendantNodeIds(node: EditNode): Set<string> {
  const result = new Set<string>();
  const visit = (current: EditNode) => {
    propertyChildren(current).forEach((child) => {
      result.add(child.id);
      visit(child);
    });
  };
  visit(node);
  return result;
}


export function findNode(nodes: EditNode[], nodeId: string | null): EditNode | null {
  if (!nodeId) return null;
  const stack = [...nodes];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.id === nodeId) return node;
    stack.push(...nodeChildren(node));
  }
  return null;
}


export function findParent(nodes: EditNode[], nodeId: string): EditNode | null {
  const stack = [...nodes];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (nodeChildren(node).some((child) => child.id === nodeId)) return node;
    stack.push(...nodeChildren(node));
  }
  return null;
}

export function yamlRangeForPath(
  rawYaml: string,
  path: string[] | undefined,
): { start: number; end: number } | null {
  if (!path?.length) return null;
  const document = parseDocument(rawYaml);
  let node: ParsedNode | null = document.contents;
  for (let index = 0; index < path.length; index += 1) {
    const part = path[index];
    const last = index === path.length - 1;
    if (isMap(node)) {
      const pair = node.items.find((item) => (
        isScalar(item.key) && String(item.key.value) === part
      ));
      if (!pair) return null;
      if (last) {
        const keyRange = pair.key?.range;
        const valueRange = pair.value?.range;
        const start = keyRange?.[0] ?? valueRange?.[0];
        const end = valueRange?.[1] ?? keyRange?.[1];
        return typeof start === "number" && typeof end === "number"
          ? { start, end }
          : null;
      }
      node = pair.value;
      continue;
    }
    if (isSeq(node)) {
      const itemIndex = Number(part);
      if (
        !Number.isInteger(itemIndex)
        || !node.items[itemIndex]
      ) return null;
      node = node.items[itemIndex];
      if (last) {
        const range = node.range;
        return range
          ? { start: range[0], end: range[1] }
          : null;
      }
      continue;
    }
    return null;
  }
  return null;
}


export function findClosestNode(
  nodes: EditNode[],
  nodeId: string | null,
): EditNode | null {
  let candidate = nodeId;
  while (candidate) {
    const node = findNode(nodes, candidate);
    if (node) return node;
    const separator = candidate.lastIndexOf(".");
    if (separator < 0) return null;
    candidate = candidate.slice(0, separator);
  }
  return null;
}


export function editScope(nodes: EditNode[], nodeId: string | null): EditNode | null {
  const target = findClosestNode(nodes, nodeId);
  if (!target || nodeChildren(target).length > 0) return target;
  return findParent(nodes, target.id) ?? target;
}


export function initialExpanded(
  nodes: EditNode[],
  showOptional: boolean,
  showExpert: boolean,
): Set<string> {
  const result = new Set<string>();
  const visit = (node: EditNode) => {
    if (!visibleNode(node, showOptional, showExpert)) return;
    if (!shouldAutoExpand(node, showOptional, showExpert)) return;
    result.add(node.id);
    propertyChildren(node).forEach(visit);
  };
  nodes.forEach(visit);
  return result;
}


export function visibleExpandableIds(
  nodes: EditNode[],
  showOptional: boolean,
  showExpert: boolean,
): Set<string> {
  const result = new Set<string>();
  const visit = (node: EditNode) => {
    if (!visibleNode(node, showOptional, showExpert)) return;
    const children = propertyChildren(node);
    if (children.length > 0) result.add(node.id);
    children.forEach(visit);
  };
  nodes.forEach(visit);
  return result;
}


export function hintRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}


export function scalarString(value: unknown): string {
  if (
    typeof value === "string"
    || typeof value === "number"
    || typeof value === "boolean"
  ) {
    return String(value);
  }
  return "";
}


export function hintOptions(node: EditNode): {
  label: string;
  value: unknown;
  description?: string;
  editTargetId?: string;
}[] {
  const options = hintRecord(node.inputHint).options;
  if (!Array.isArray(options)) return [];
  return options.flatMap((option) => {
    const value = hintRecord(option);
    return typeof value.label === "string" && "value" in value
      ? [{
        label: value.label,
        value: value.value,
        description: typeof value.description === "string"
          ? value.description
          : undefined,
        editTargetId: typeof value.editTargetId === "string"
          ? value.editTargetId
          : undefined,
      }]
      : [];
  });
}


export function hintExamples(node: EditNode): string[] {
  const examples = hintRecord(node.inputHint).examples;
  return Array.isArray(examples) ? examples.map(String) : [];
}


export function regex101Url(value: string, samples: string[]): string {
  const params = new URLSearchParams({
    flavor: "java8",
    regex: value,
  });
  if (samples.length > 0) params.set("testString", samples.join("\n"));
  return `https://regex101.com/?${params.toString()}`;
}


export function runAddCommand(
  node: EditNode,
  parent: EditNode | null,
  name: string,
  commit: (operation: EditOperation) => Promise<boolean>,
  onAdded: (nodeId: string, parentId: string | null) => void,
): Promise<boolean> {
  const requiresName = node.command?.requiresName !== false;
  if (requiresName && !name) return Promise.resolve(false);
  const nextIndex = nextCollectionIndex(parent ?? node);
  const addedKey = parent?.valueKind === "array"
    ? String(nextIndex)
    : requiresName ? name : String(nextIndex);
  const addedPath = [
    ...node.path,
    addedKey,
  ];
  return commit({
    op: "add",
    path: node.path,
    value: requiresName ? { name } : {},
  }).then((applied) => {
    if (applied && node.command?.autoEditAdded !== false) {
      onAdded(`edit:${addedPath.join(".")}`, parent?.id ?? null);
    }
    return applied;
  });
}

export function nextCollectionIndex(node: EditNode): number {
  const children = propertyChildren(node);
  return node.valueKind === "array"
    ? children.filter((child) => child.valueKind !== "command").length
    : children.length;
}


