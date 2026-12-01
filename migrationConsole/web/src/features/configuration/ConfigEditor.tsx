import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronRight,
  ChevronsDown,
  LoaderCircle,
  Link2,
  Network,
  Pencil,
  Plus,
  Save,
  SquareArrowOutUpRight,
  Trash2,
  Unlink,
  Undo2,
  X,
} from "lucide-react";

import {
  configRemovalImpact as localConfigRemovalImpact,
  DUPLICATE_RESOURCE_IDENTITY_ISSUE,
  type ConfigRemovalImpactEntry,
  type EditDiagnostic,
  type EditNode,
  type EditOperation,
} from "@opensearch-migrations/config-edit-core";
import {
  getConfigurationDocument,
  getConfigurationSchema,
  saveConfigurationDocument,
  type ManageSnapshot,
} from "../../api/client";
import { ModalDialog } from "../../components/ModalDialog";
import { useEscapeCancel } from "../../hooks/useEscapeCancel";
import { SubmitConfigDialog } from "../submission/SubmitConfigDialog";
import {
  BROWSER_CONFIG_DRAFT_QUERY_KEY,
  acknowledgeSavedBrowserConfigDraft,
  applyBrowserEditOperation,
  createBrowserConfigDraft,
  replaceBrowserConfigYaml,
  revertedBrowserConfigDraft,
  type BrowserConfigDraft,
} from "./browserDraft";
import {
  readEditorDisplayPreferences,
  writeEditorDisplayPreferences,
} from "./editorPreferences";
import {
  ConnectivityDialog,
  navigationConnectivityTargets,
  useConnectivityChecks,
  type ConnectivityNavigationStates,
} from "./connectivityChecks";
import {
  environmentReferenceGroups,
  useEnvironmentDiagnostics,
} from "./environmentDiagnostics";
import { fieldValidationProblem } from "./fieldValidation";
import {
  pendingResourceAddition,
  pendingResourceRename,
  resourceAddPlacement,
  resourceRenameCollisionProblem,
  type PendingResourceAddition,
  type PendingResourceRename,
  type ResourceAddController,
} from "./resourceAdds";
import {
  buildValidityItems,
  ValidityDashboard,
} from "./ValidityDashboard";


import {
  addCommands,
  allNodeIds,
  contentScope,
  descendantNodeIds,
  editPathsOverlap,
  editScope,
  fieldName,
  findNode,
  findParent,
  hintRecord,
  initialExpanded,
  nextCollectionIndex,
  nodeChildren,
  nodeTreeHasAuthoredValue,
  nodeTreeHasValidationError,
  propertyChildren,
  referenceAddContexts,
  resourceRenameOptions,
  runAddCommand,
  scopeActionMessage,
  shouldAutoExpand,
  topLevelAddContexts,
  treeRows,
  validationErrorEmphasis,
  visibleExpandableIds,
  yamlRangeForPath,
  type AddContext,
  type EditRow,
} from "./editNodeTree";
import {
  ConfigPropertyRow,
  type ApplyExternalOperations,
  type CreatedReferenceFocus,
} from "./editors/ConfigPropertyRow";

interface ConfigEditorProps {
  globalActionsTarget?: HTMLElement | null;
  initialRemovalTargetId?: string | null;
  initialTargetId?: string | null;
  navigationBackLabel?: string | null;
  onClose: () => void;
  onExitReady: (handler: (() => void) | null) => void;
  onSubmitReady: (handler: (() => void) | null) => void;
  onNavigateBack?: () => void;
  onDraftReverted: () => void;
  onResourceAddStarted: (addition: PendingResourceAddition) => void;
  onResourceAddSettled: (
    addition: PendingResourceAddition,
    applied: boolean,
  ) => void;
  onResourceRenameStarted: (rename: PendingResourceRename) => void;
  onResourceRenameSettled: (
    rename: PendingResourceRename,
    applied: boolean,
  ) => void;
  onResourceAddsReady: (controller: ResourceAddController | null) => void;
  onNavigateEditTarget: (targetId: string) => void;
  onNavigateCreatedEditTarget: (
    targetId: string,
    returnTargetId: string,
    returnLabel: string,
  ) => boolean;
  onInitialRemovalHandled?: () => void;
  onConnectivityStatesChange?: (
    states: ConnectivityNavigationStates,
  ) => void;
  onSubmitted: () => void;
  removalState?: string | null;
  resourceId: string;
  resourceLabel: string;
  resourceType: string;
  resourceSyncing?: boolean;
  stateSummary?: string | null;
  navigationSnapshot?: ManageSnapshot | null;
}


interface CanonicalReference {
  label: string;
  targetId: string;
}


interface ConfigRemovalImpact {
  targetPath: string[];
  targetLabel: string;
  affected: ConfigRemovalImpactEntry[];
}


interface PinnedContext {
  id: string;
  progress: number;
}


interface PendingRemoval {
  node: EditNode;
  impact: ConfigRemovalImpact | null;
  loading: boolean;
  error: string;
  reviewingTargetId?: string;
}


const PINNED_CONTEXT_HEIGHT = 32;
const PINNED_CONTEXT_TRANSITION = 28;
const ROW_TRANSITION_MS = 220;
export function ConfigEditor({
  globalActionsTarget,
  initialRemovalTargetId,
  initialTargetId,
  navigationBackLabel,
  onClose,
  onExitReady,
  onSubmitReady,
  onNavigateBack,
  onDraftReverted,
  onResourceAddStarted,
  onResourceAddSettled,
  onResourceRenameStarted,
  onResourceRenameSettled,
  onResourceAddsReady,
  onNavigateEditTarget,
  onNavigateCreatedEditTarget,
  onInitialRemovalHandled,
  onConnectivityStatesChange,
  onSubmitted,
  removalState,
  resourceId,
  resourceLabel,
  resourceType,
  resourceSyncing = false,
  stateSummary = null,
  navigationSnapshot = null,
}: Readonly<ConfigEditorProps>) {
  const queryClient = useQueryClient();
  const draftQuery = useQuery({
    queryKey: BROWSER_CONFIG_DRAFT_QUERY_KEY,
    queryFn: async () => {
      const [document, schema] = await Promise.all([
        getConfigurationDocument(),
        getConfigurationSchema(),
      ]);
      return createBrowserConfigDraft(
        document,
        undefined,
        schema.unifiedSchema,
      );
    },
    staleTime: Infinity,
  });
  const [selectedId, setSelectedId] = useState<string | null>(
    initialTargetId ?? null,
  );
  const [connectivityDialogOpen, setConnectivityDialogOpen] = useState(false);
  const [activeTargetId, setActiveTargetId] = useState<string | null>(
    initialTargetId ?? null,
  );
  const initialDisplayPreferences = readEditorDisplayPreferences(resourceType);
  const [showOptional, setShowOptional] = useState(
    initialDisplayPreferences.showOptional,
  );
  const [showExpert, setShowExpert] = useState(
    initialDisplayPreferences.showExpert,
  );
  const [showDocumentation, setShowDocumentation] = useState(
    initialDisplayPreferences.showDocumentation,
  );
  const [renderOptional, setRenderOptional] = useState(
    initialDisplayPreferences.showOptional,
  );
  const [renderExpert, setRenderExpert] = useState(
    initialDisplayPreferences.showExpert,
  );
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [expandedValidityIds, setExpandedValidityIds] =
    useState<Set<string>>(() => new Set());
  const retainedOptionalIds = useRef(new Set<string>());
  const [insertedIds, setInsertedIds] = useState<Set<string>>(() => new Set());
  const [removingIds, setRemovingIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [collapsingIds, setCollapsingIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [locallyEditedIds, setLocallyEditedIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [rawYamlText, setRawYamlText] = useState("");
  const [rawYamlDirty, setRawYamlDirty] = useState(false);
  const busy = false;
  const [actionPending, setActionPending] = useState(false);
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const [titleRenaming, setTitleRenaming] = useState(false);
  const [titleRenameName, setTitleRenameName] = useState("");
  const [pendingCreatedTarget, setPendingCreatedTarget] = useState<{
    targetId: string;
    focus: CreatedReferenceFocus;
    returnTargetId: string;
    returnLabel: string;
  } | null>(null);
  const [pendingRemoval, setPendingRemoval] =
    useState<PendingRemoval | null>(null);
  const [confirmSubmit, setConfirmSubmit] = useState(false);
  const [submitPersistedRevision, setSubmitPersistedRevision] =
    useState<string | null>(null);
  const [exitPromptOpen, setExitPromptOpen] = useState(false);
  const [pinnedContext, setPinnedContext] = useState<PinnedContext[]>([]);
  const configTablePanelRef = useRef<HTMLElement>(null);
  const pinUpdateFrame = useRef<number | null>(null);
  const rowElements = useRef(new Map<string, HTMLTableRowElement>());
  const flipTops = useRef(new Map<string, number>());
  const flipScope = useRef<string | null>(null);
  const activeFlipCount = useRef(0);
  const knownRowIds = useRef<Set<string> | null>(null);
  const knownExpansionIds = useRef<Set<string> | null>(null);
  const expansionScope = useRef<string | null>(null);
  const manuallyCollapsedIds = useRef(new Set<string>());
  const skipNextRowTracking = useRef(false);
  const insertedTimer = useRef<number | null>(null);
  const transitionTimers = useRef(new Set<number>());
  const removingClaims = useRef(new Map<string, number>());
  const collapseTransitions = useRef(new Map<
    string,
    { timer: number; rowIds: Set<string> }
  >());
  const optionalTransition = useRef<{
    timer: number;
    rowIds: Set<string>;
  } | null>(null);
  const expertTransition = useRef<{
    timer: number;
    rowIds: Set<string>;
  } | null>(null);
  const pendingScrollTop = useRef<number | null>(null);
  const pendingCommit = useRef<Promise<boolean> | null>(null);
  const rawYamlTextarea = useRef<HTMLTextAreaElement>(null);
  const pendingRowAnchor = useRef<{
    nodeId: string;
    top: number;
    draftRevision: string;
  } | null>(null);
  const resourceAddRequest = useRef<ResourceAddController["add"]>(
    () => Promise.resolve(false),
  );
  const resourceRenameRequest = useRef<ResourceAddController["rename"]>(
    () => Promise.resolve(false),
  );
  const autoRenameTarget = useRef<string | null>(null);
  const autoFocusFieldTarget = useRef<string | null>(null);
  const handledInitialRemovalTarget = useRef<string | null>(null);

  const draft = draftQuery.data;
  const editorBusy = busy || resourceSyncing;
  const draftBaseStale = Boolean(draft?.baseStale);
  const environmentDiagnostics = useEnvironmentDiagnostics(
    draft,
  );

  useEffect(() => {
    const preferences = readEditorDisplayPreferences(resourceType);
    setShowOptional(preferences.showOptional);
    setRenderOptional(preferences.showOptional);
    setShowExpert(preferences.showExpert);
    setRenderExpert(preferences.showExpert);
    setShowDocumentation(preferences.showDocumentation);
  }, [resourceType]);

  const storeDisplayPreferences = (
    next: Partial<ReturnType<typeof readEditorDisplayPreferences>>,
  ) => {
    writeEditorDisplayPreferences(resourceType, {
      showDocumentation,
      showExpert,
      showOptional,
      ...next,
    });
  };
  const nodes = useMemo(
    () => draft?.editState.nodes ?? [],
    [draft?.editState.nodes],
  );
  useEffect(() => {
    const visit = (node: EditNode) => {
      if (node.presence === "optional" && node.valueAuthored) {
        retainedOptionalIds.current.add(node.id);
      }
      nodeChildren(node).forEach(visit);
    };
    nodes.forEach(visit);
  }, [nodes]);
  const globalTarget = activeTargetId === "edit:workflowConfiguration";
  const target = useMemo(
    () => globalTarget ? null : findNode(nodes, activeTargetId),
    [activeTargetId, globalTarget, nodes],
  );
  const scope = useMemo(
    () => target ? editScope(nodes, target.id) : null,
    [nodes, target],
  );
  const provisionalConnectivityTargets = useMemo(
    () => navigationConnectivityTargets(Object.values(
      navigationSnapshot?.nodes ?? draft?.navigation?.nodes ?? {},
    )),
    [draft?.navigation?.nodes, navigationSnapshot?.nodes],
  );
  const connectivity = useConnectivityChecks(
    draft,
    scope?.path ?? null,
    350,
    true,
    provisionalConnectivityTargets,
  );
  useEffect(() => {
    onConnectivityStatesChange?.(connectivity.navigationStates);
  }, [connectivity.navigationStates, onConnectivityStatesChange]);
  const environmentGroups = useMemo(
    () => environmentReferenceGroups(
      nodes,
      scope?.path ?? null,
      environmentDiagnostics.diagnostics,
      environmentDiagnostics.lifecycle,
    ),
    [
      environmentDiagnostics.diagnostics,
      environmentDiagnostics.lifecycle,
      nodes,
      scope?.path,
    ],
  );
  const scopedConnectivityStates = useMemo(
    () => {
      if (!scope?.path) return connectivity.states;
      return connectivity.states.filter(({ target: connectivityTarget }) => (
        editPathsOverlap(scope.path, connectivityTarget.editPath)
      ));
    },
    [connectivity.states, scope?.path],
  );
  const validityItems = useMemo(
    () => buildValidityItems(environmentGroups, scopedConnectivityStates),
    [environmentGroups, scopedConnectivityStates],
  );
  const renderedScope = useMemo(
    () => contentScope(scope),
    [scope],
  );
  const expansionScopeId = scope?.id
    ?? (globalTarget ? "edit:workflowConfiguration" : "edit:root");
  const scopedNodes = useMemo(
    () => {
      if (activeTargetId && !target && !globalTarget) return [];
      if (!scope) return nodes;
      const children = propertyChildren(renderedScope ?? scope);
      if (renderedScope !== scope) return children;
      // Keep an empty selected collection visible so its add command remains
      // available instead of rendering an unexplained blank editor.
      return children.length > 0 ? children : [scope];
    },
    [activeTargetId, globalTarget, nodes, renderedScope, scope, target],
  );
  const scopeCommands = useMemo(
    () => (
      renderedScope && !scopedNodes.includes(renderedScope)
        ? addCommands(renderedScope)
        : []
    ),
    [renderedScope, scopedNodes],
  );
  const scopeActionMessages = useMemo(
    () => [...new Set([
      ...scopeCommands.flatMap((command) => (
        command.command?.blockedMessage
          ? [scopeActionMessage(command.command.blockedMessage)]
          : []
      )),
      ...(scope?.diagnostics ?? []).flatMap((diagnostic) => (
        ["required", "error", "gated", "blocked"].includes(
          diagnostic.severity,
        )
          ? [scopeActionMessage(diagnostic.message)]
          : []
      )),
      ...(
        renderedScope && renderedScope !== scope
          ? renderedScope.diagnostics
          : []
      ).flatMap((diagnostic) => (
        ["required", "error", "gated", "blocked"].includes(
          diagnostic.severity,
        )
          ? [scopeActionMessage(diagnostic.message)]
          : []
      )),
    ])],
    [renderedScope, scope, scopeCommands],
  );
  const scopeHasValidationError = Boolean(
    scope && nodeTreeHasValidationError(scope),
  );
  const editSurfaces = useMemo(() => {
    const surfaces: { kind: string; label: string; targetId: string }[] = [];
    Object.values(
      navigationSnapshot?.nodes ?? draft?.navigation?.nodes ?? {},
    ).forEach((navNode) => {
      if (!["resource", "config-definition"].includes(navNode.kind)) return;
      navNode.capabilities.forEach((capability) => {
        if (capability.kind !== "edit") return;
        surfaces.push({
          kind: navNode.kind,
          label: navNode.label,
          targetId: capability.editTargetId,
        });
      });
    });
    return surfaces;
  }, [draft?.navigation, navigationSnapshot]);
  const scopeTargetId = scope?.id ?? null;
  const usedIn = useMemo(() => {
    if (!scopeTargetId) return [];
    const users = new Map<string, CanonicalReference>();
    const resourceSurfaces = editSurfaces.filter(
      (surface) => surface.kind === "resource",
    );
    const visit = (node: EditNode) => {
      const referenceTarget = node.referenceTargetId;
      if (
        referenceTarget
        && (
          scopeTargetId === referenceTarget
          || scopeTargetId.startsWith(`${referenceTarget}.`)
        )
        // References from inside the definition's own subtree are
        // structure, not usage.
        && !node.id.startsWith(`${referenceTarget}.`)
      ) {
        const owner = resourceSurfaces
          .filter((surface) => (
            node.id === surface.targetId
            || node.id.startsWith(`${surface.targetId}.`)
          ))
          .sort((a, b) => b.targetId.length - a.targetId.length)[0];
        if (owner && owner.targetId !== scopeTargetId) {
          users.set(owner.targetId, {
            label: owner.label,
            targetId: owner.targetId,
          });
        }
      }
      nodeChildren(node).forEach(visit);
    };
    nodes.forEach(visit);
    return [...users.values()];
  }, [editSurfaces, nodes, scopeTargetId]);
  const topLevelAdds = useMemo(
    () => topLevelAddContexts(nodes),
    [nodes],
  );
  const resourceAddOptions = useMemo(
    () => topLevelAdds.flatMap((context) => {
      const placement = resourceAddPlacement(context.parent);
      const validation = hintRecord(context.command.validation);
      const inputHint = hintRecord(context.command.inputHint);
      return placement ? [{
        id: context.command.id,
        label: fieldName(context.command),
        disabled: Boolean(context.command.command?.blockedMessage),
        disabledReason: context.command.command?.blockedMessage,
        placement,
        requiresName: context.command.command?.requiresName !== false,
        pattern: typeof validation.pattern === "string"
          ? validation.pattern
          : typeof inputHint.pattern === "string"
            ? inputHint.pattern
            : undefined,
        validationMessage: typeof validation.message === "string"
          ? validation.message
          : typeof inputHint.message === "string"
            ? inputHint.message
            : undefined,
      }] : [];
    }),
    [topLevelAdds],
  );
  const resourceRenames = useMemo(
    () => resourceRenameOptions(nodes),
    [nodes],
  );
  const titleRenameOption = useMemo(
    () => resourceRenames.find(
      (option) => option.editTargetId === initialTargetId,
    ) ?? resourceRenames.find((option) => (
      option.label === resourceLabel
      || `${option.resourceNamePrefix ?? ""}${option.currentName}`
        === resourceLabel
    )) ?? null,
    [initialTargetId, resourceLabel, resourceRenames],
  );
  const titleRenameValidationProblem = fieldValidationProblem(
    titleRenameName,
    titleRenameOption?.pattern,
    titleRenameOption?.validationMessage,
  );
  const titleRenameCollisionProblem = resourceRenameCollisionProblem(
    titleRenameOption ?? undefined,
    titleRenameName,
  );
  const titleRenameProblem = titleRenameValidationProblem
    || titleRenameCollisionProblem;
  const titleIdentityProblem = useMemo(() => (
    (scope?.diagnostics ?? []).find((diagnostic) => (
      diagnostic.severity === "error"
      && diagnostic.code === DUPLICATE_RESOURCE_IDENTITY_ISSUE
    ))?.message ?? ""
  ), [scope]);
  const titleRenameFormRef = useEscapeCancel<HTMLFormElement>(
    () => setTitleRenaming(false),
    !titleRenaming,
  );

  useEffect(() => {
    const focusCreatedName = autoRenameTarget.current === initialTargetId;
    setActiveTargetId(initialTargetId ?? null);
    setTitleRenaming(focusCreatedName);
    setTitleRenameName("");
    if (focusCreatedName) autoRenameTarget.current = null;
  }, [initialTargetId]);

  useEffect(() => {
    if (
      !pendingCreatedTarget
      || !findNode(nodes, pendingCreatedTarget.targetId)
    ) {
      return;
    }
    if (pendingCreatedTarget.focus === "name") {
      autoRenameTarget.current = pendingCreatedTarget.targetId;
    } else {
      autoFocusFieldTarget.current = pendingCreatedTarget.targetId;
    }
    const navigated = onNavigateCreatedEditTarget(
      pendingCreatedTarget.targetId,
      pendingCreatedTarget.returnTargetId,
      pendingCreatedTarget.returnLabel,
    );
    if (navigated) setPendingCreatedTarget(null);
  }, [nodes, onNavigateCreatedEditTarget, pendingCreatedTarget]);

  useEffect(() => {
    setPendingRemoval((current) => (
      current?.reviewingTargetId
      && initialTargetId === current.node.id
        ? { ...current, reviewingTargetId: undefined }
        : current
    ));
  }, [initialTargetId]);

  useEffect(() => {
    if (!titleRenaming) {
      setTitleRenameName(titleRenameOption?.currentName ?? "");
    }
  }, [titleRenameOption, titleRenaming]);

  useEffect(() => {
    if (!draft) return;
    const currentIds = allNodeIds(scopedNodes);
    const scopeChanged = expansionScope.current !== expansionScopeId;
    const previousIds = knownExpansionIds.current;
    expansionScope.current = expansionScopeId;
    knownExpansionIds.current = currentIds;
    setExpanded((current) => {
      if (scopeChanged || previousIds === null) {
        manuallyCollapsedIds.current.clear();
        const initiallyExpanded = initialExpanded(
          scopedNodes,
          renderOptional,
          renderExpert,
        );
        knownRowIds.current = new Set(
          treeRows(
            scopedNodes,
            initiallyExpanded,
            renderOptional,
            renderExpert,
          ).map(({ node }) => node.id),
        );
        skipNextRowTracking.current = true;
        return initiallyExpanded;
      }
      const retained = new Set(
        [...current].filter((id) => findNode(scopedNodes, id)),
      );
      const visit = (node: EditNode) => {
        const children = propertyChildren(node);
        const newlyAdded = !previousIds.has(node.id);
        const receivedNewChildren = children.some(
          (child) => !previousIds.has(child.id),
        );
        const authoredPath = nodeTreeHasAuthoredValue(node);
        if (
          children.length > 0
          && !manuallyCollapsedIds.current.has(node.id)
          && shouldAutoExpand(node, renderOptional, renderExpert)
          && (
            (
              (newlyAdded || receivedNewChildren)
              && (!node.expert || authoredPath)
            )
            || (node.expert && authoredPath)
          )
        ) {
          retained.add(node.id);
        }
        if (retained.has(node.id)) children.forEach(visit);
      };
      scopedNodes.forEach(visit);
      return retained;
    });
    setSelectedId((current) => (
      findNode(scopedNodes, current)
        ? current
        : target?.id ?? scopedNodes[0]?.id ?? null
    ));
  }, [
    draft,
    expansionScopeId,
    renderExpert,
    renderOptional,
    scopedNodes,
    target,
  ]);

  useEffect(() => {
    pendingScrollTop.current = null;
    pendingRowAnchor.current = null;
  }, [expansionScopeId]);

  const hasLocalEdits = locallyEditedIds.size > 0 || rawYamlDirty;
  useEffect(() => {
    if (draft?.rawYaml === undefined) return;
    setRawYamlText(draft.rawYaml);
    setRawYamlDirty(false);
  }, [draft?.draftRevision, draft?.rawYaml]);

  useEffect(() => {
    if (!draft?.dirty && !hasLocalEdits) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    globalThis.addEventListener("beforeunload", warn);
    return () => globalThis.removeEventListener("beforeunload", warn);
  }, [draft?.dirty, hasLocalEdits]);

  const rows = useMemo(
    () => treeRows(
      scopedNodes,
      expanded,
      renderOptional,
      renderExpert,
      retainedOptionalIds.current,
    ),
    [expanded, renderExpert, renderOptional, scopedNodes],
  );
  useLayoutEffect(() => {
    if (
      autoFocusFieldTarget.current !== initialTargetId
      || activeTargetId !== initialTargetId
      || rows.length === 0
    ) {
      return;
    }
    const editableRows = rows.filter(({ node }) => (
      ["boolean", "scalar", "union"].includes(node.valueKind)
      && hintRecord(node.inputHint).readOnly !== true
    ));
    const candidate = editableRows.find(({ node }) => (
      node.required === true
      || node.presence === "required"
      || node.status === "required"
    )) ?? editableRows[0];
    if (!candidate) return;
    const row = rowElements.current.get(candidate.node.id);
    const control = row?.querySelector<HTMLElement>(
      ".property-value input:not(:disabled), "
      + ".property-value select:not(:disabled), "
      + ".property-value textarea:not(:disabled), "
      + ".property-value button:not(:disabled)",
    );
    if (!control) return;
    autoFocusFieldTarget.current = null;
    setSelectedId(candidate.node.id);
    control.focus();
  }, [activeTargetId, initialTargetId, rows]);
  const measureRowTops = useCallback(() => {
    const tops = new Map<string, number>();
    // offsetTop is layout truth: unaffected by panel scroll AND by any
    // in-flight transform animations, so a re-run during a transition
    // (e.g. the inserted-row tracking commit) measures identical values
    // and stacks no second animation on the moving rows.
    rowElements.current.forEach((element, nodeId) => {
      tops.set(nodeId, element.offsetTop);
    });
    return tops;
  }, []);
  useLayoutEffect(() => {
    const previousTops = flipTops.current;
    const scopeChanged = flipScope.current !== expansionScopeId;
    flipScope.current = expansionScopeId;
    const nextTops = measureRowTops();
    flipTops.current = nextTops;
    // Trigger-only dependencies: these change row geometry without
    // being read here, and each needs a measurement pass.
    void renderOptional;
    void renderExpert;
    void showDocumentation;
    void removingIds;
    void collapsingIds;
    void insertedIds;
    if (scopeChanged) return;
    if (globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      return;
    }
    nextTops.forEach((top, nodeId) => {
      const previous = previousTops.get(nodeId);
      const element = rowElements.current.get(nodeId);
      if (
        previous === undefined
        || !element
        || typeof element.animate !== "function"
      ) {
        return;
      }
      const delta = previous - top;
      if (Math.abs(delta) < 0.5) return;
      activeFlipCount.current += 1;
      const animation = element.animate([
        { transform: `translateY(${delta}px)` },
        { transform: "translateY(0)" },
      ], {
        duration: 420,
        easing: "cubic-bezier(0.2, 0.75, 0.25, 1)",
      });
      const release = () => {
        activeFlipCount.current = Math.max(0, activeFlipCount.current - 1);
      };
      animation.onfinish = release;
      animation.oncancel = release;
    });
  }, [
    collapsingIds,
    expansionScopeId,
    insertedIds,
    measureRowTops,
    removingIds,
    renderExpert,
    renderOptional,
    rows,
    showDocumentation,
  ]);
  useEffect(() => {
    const panel = configTablePanelRef.current;
    if (!panel || typeof ResizeObserver === "undefined") return;
    // Row detail panes open and close from row-local state; refresh the
    // move baselines whenever content resizes so the next animated
    // change starts from what is actually on screen.
    const observer = new ResizeObserver(() => {
      if (activeFlipCount.current > 0) return;
      flipTops.current = measureRowTops();
    });
    observer.observe(panel);
    const body = panel.querySelector("tbody");
    if (body) observer.observe(body);
    return () => observer.disconnect();
  }, [measureRowTops]);
  const retainScrollPosition = useCallback(() => {
    const panel = configTablePanelRef.current;
    if (!panel) return;
    pendingScrollTop.current = panel.scrollTop;
  }, []);
  const clearRemovingRows = useCallback((rowIds: ReadonlySet<string>) => {
    const released = new Set<string>();
    rowIds.forEach((id) => {
      const remaining = (removingClaims.current.get(id) ?? 1) - 1;
      if (remaining > 0) {
        removingClaims.current.set(id, remaining);
      } else {
        removingClaims.current.delete(id);
        released.add(id);
      }
    });
    setRemovingIds((current) => {
      const next = new Set(current);
      released.forEach((id) => next.delete(id));
      return next;
    });
  }, []);
  const beginRowExit = useCallback((
    rowIds: Set<string>,
    complete: () => void,
  ) => {
    if (rowIds.size === 0) {
      complete();
      return null;
    }
    retainScrollPosition();
    rowIds.forEach((id) => {
      removingClaims.current.set(
        id,
        (removingClaims.current.get(id) ?? 0) + 1,
      );
    });
    setRemovingIds((current) => new Set([...current, ...rowIds]));
    const timer = globalThis.setTimeout(() => {
      transitionTimers.current.delete(timer);
      complete();
      clearRemovingRows(rowIds);
    }, ROW_TRANSITION_MS);
    transitionTimers.current.add(timer);
    return { timer, rowIds };
  }, [clearRemovingRows, retainScrollPosition]);
  const cancelRowExit = useCallback((
    transition: { timer: number; rowIds: Set<string> } | null,
  ) => {
    if (!transition) return;
    globalThis.clearTimeout(transition.timer);
    transitionTimers.current.delete(transition.timer);
    clearRemovingRows(transition.rowIds);
  }, [clearRemovingRows]);
  const changeOptionalVisibility = (next: boolean) => {
    const hideExpert = !next && showExpert;
    storeDisplayPreferences({
      showOptional: next,
      ...(hideExpert ? { showExpert: false } : {}),
    });
    setShowOptional(next);
    if (hideExpert) {
      setShowExpert(false);
      cancelRowExit(expertTransition.current);
      expertTransition.current = null;
    }
    cancelRowExit(optionalTransition.current);
    optionalTransition.current = null;
    if (next) {
      setRenderOptional(true);
      const newlyVisible = visibleExpandableIds(
        scopedNodes,
        true,
        renderExpert,
      );
      setExpanded((current) => {
        const nextExpanded = new Set(current);
        newlyVisible.forEach((id) => {
          const node = findNode(scopedNodes, id);
          if (
            node
            && (!node.expert || nodeTreeHasAuthoredValue(node))
            && !manuallyCollapsedIds.current.has(id)
            && shouldAutoExpand(node, true, renderExpert)
          ) {
            nextExpanded.add(id);
          }
        });
        return nextExpanded;
      });
      return;
    }
    const nextIds = new Set(
      treeRows(
        scopedNodes,
        expanded,
        false,
        hideExpert ? false : renderExpert,
        retainedOptionalIds.current,
      )
        .map(({ node }) => node.id),
    );
    const exiting = new Set(
      rows
        .map(({ node }) => node.id)
        .filter((id) => !nextIds.has(id)),
    );
    optionalTransition.current = beginRowExit(exiting, () => {
      optionalTransition.current = null;
      setRenderOptional(false);
      if (hideExpert) setRenderExpert(false);
    });
  };
  const changeExpertVisibility = (next: boolean) => {
    if (next && !showOptional) {
      changeOptionalVisibility(true);
    }
    storeDisplayPreferences({
      showExpert: next,
      ...(next ? { showOptional: true } : {}),
    });
    setShowExpert(next);
    cancelRowExit(expertTransition.current);
    expertTransition.current = null;
    if (next) {
      setRenderExpert(true);
      return;
    }
    const nextIds = new Set(
      treeRows(
        scopedNodes,
        expanded,
        renderOptional,
        false,
        retainedOptionalIds.current,
      )
        .map(({ node }) => node.id),
    );
    const exiting = new Set(
      rows
        .map(({ node }) => node.id)
        .filter((id) => !nextIds.has(id)),
    );
    expertTransition.current = beginRowExit(exiting, () => {
      expertTransition.current = null;
      setRenderExpert(false);
    });
  };
  const toggleExpanded = (node: EditNode) => {
    const pendingCollapse = collapseTransitions.current.get(node.id);
    if (pendingCollapse) {
      cancelRowExit(pendingCollapse);
      collapseTransitions.current.delete(node.id);
      setCollapsingIds((current) => {
        const next = new Set(current);
        next.delete(node.id);
        return next;
      });
      manuallyCollapsedIds.current.delete(node.id);
      return;
    }
    if (!expanded.has(node.id)) {
      manuallyCollapsedIds.current.delete(node.id);
      setExpanded((current) => new Set(current).add(node.id));
      return;
    }
    const parentIndex = rows.findIndex(({ node: rowNode }) =>
      rowNode.id === node.id);
    const parentDepth = rows[parentIndex]?.depth;
    const exiting = new Set<string>();
    if (parentIndex >= 0 && parentDepth !== undefined) {
      for (let index = parentIndex + 1; index < rows.length; index += 1) {
        if (rows[index].depth <= parentDepth) break;
        exiting.add(rows[index].node.id);
      }
    }
    manuallyCollapsedIds.current.add(node.id);
    const descendants = descendantNodeIds(node);
    setCollapsingIds((current) => new Set(current).add(node.id));
    const transition = beginRowExit(exiting, () => {
      collapseTransitions.current.delete(node.id);
      setExpanded((current) => {
        const next = new Set(current);
        next.delete(node.id);
        descendants.forEach((id) => next.delete(id));
        return next;
      });
      setCollapsingIds((current) => {
        const next = new Set(current);
        next.delete(node.id);
        return next;
      });
    });
    if (transition) {
      collapseTransitions.current.set(node.id, transition);
    } else {
      setCollapsingIds((current) => {
        const next = new Set(current);
        next.delete(node.id);
        return next;
      });
    }
  };
  const expandAll = () => {
    collapseTransitions.current.forEach((transition) => {
      cancelRowExit(transition);
    });
    collapseTransitions.current.clear();
    setCollapsingIds(new Set());
    const expandable = visibleExpandableIds(
      scopedNodes,
      renderOptional,
      renderExpert,
    );
    expandable.forEach((id) => manuallyCollapsedIds.current.delete(id));
    setExpanded((current) => new Set([...current, ...expandable]));
  };
  useLayoutEffect(() => {
    if (removingIds.size > 0 || pendingScrollTop.current === null) return;
    const panel = configTablePanelRef.current;
    if (panel) panel.scrollTop = pendingScrollTop.current;
    pendingScrollTop.current = null;
  }, [removingIds, rows]);
  useEffect(() => () => {
    if (insertedTimer.current !== null) {
      globalThis.clearTimeout(insertedTimer.current);
    }
    transitionTimers.current.forEach((timer) => globalThis.clearTimeout(timer));
    transitionTimers.current.clear();
    removingClaims.current.clear();
  }, []);
  const rowAncestors = useMemo(() => {
    const stack: EditRow[] = [];
    return rows.map((row) => {
      while (stack.at(-1)?.depth >= row.depth) stack.pop();
      const ancestors = [...stack];
      stack.push(row);
      return ancestors;
    });
  }, [rows]);
  const updatePinnedContext = useCallback(() => {
    const panel = configTablePanelRef.current;
    if (!panel || panel.scrollTop <= 1) {
      setPinnedContext((current) => current.length === 0 ? current : []);
      return;
    }
    const headerBottom = panel.querySelector("thead")
      ?.getBoundingClientRect().bottom ?? panel.getBoundingClientRect().top;
    let activeIndex = -1;
    rows.forEach(({ node }, index) => {
      const element = rowElements.current.get(node.id);
      if (!element) return;
      const ancestors = (rowAncestors[index] ?? []).filter(
        ({ node: ancestor }) => ancestor.id !== scope?.id,
      );
      const activationTop = (
        headerBottom
        + ancestors.length * PINNED_CONTEXT_HEIGHT
        + PINNED_CONTEXT_TRANSITION
      );
      if (element.getBoundingClientRect().top <= activationTop) {
        activeIndex = index;
      }
    });
    if (activeIndex < 0) return;

    const activeHasVisibleChildren = (
      rows[activeIndex + 1]?.depth > rows[activeIndex].depth
    );
    const nextPinned = [
      ...(rowAncestors[activeIndex] ?? []),
      ...(activeHasVisibleChildren ? [rows[activeIndex]] : []),
    ]
      .filter(({ node }) => node.id !== scope?.id)
      .map(({ node }, index) => {
        const element = rowElements.current.get(node.id);
        const rowTop = element?.getBoundingClientRect().top ?? headerBottom;
        const slotTop = headerBottom + index * PINNED_CONTEXT_HEIGHT;
        return {
          id: node.id,
          progress: Math.max(0, Math.min(
            1,
            (slotTop + PINNED_CONTEXT_TRANSITION - rowTop)
              / PINNED_CONTEXT_TRANSITION,
          )),
        };
      })
      .filter(({ progress }) => progress > 0);
    setPinnedContext((current) => (
      current.length === nextPinned.length
      && current.every((item, index) => (
        item.id === nextPinned[index].id
        && Math.abs(item.progress - nextPinned[index].progress) < 0.01
      ))
        ? current
        : nextPinned
    ));
  }, [rowAncestors, rows, scope?.id]);
  const pinnedRows = useMemo(
    () => pinnedContext.flatMap((context) => {
      const row = rows.find(({ node }) => node.id === context.id);
      return row ? [{ ...row, progress: context.progress }] : [];
    }),
    [pinnedContext, rows],
  );
  const schedulePinnedContextUpdate = useCallback(() => {
    if (pinUpdateFrame.current !== null) return;
    pinUpdateFrame.current = globalThis.requestAnimationFrame(() => {
      pinUpdateFrame.current = null;
      updatePinnedContext();
    });
  }, [updatePinnedContext]);
  const scrollToRow = useCallback((nodeId: string) => {
    const panel = configTablePanelRef.current;
    const element = rowElements.current.get(nodeId);
    if (!panel || !element) return;
    const headerBottom = panel.querySelector("thead")
      ?.getBoundingClientRect().bottom ?? panel.getBoundingClientRect().top;
    const rowIndex = rows.findIndex(({ node }) => node.id === nodeId);
    const pinnedAncestors = (rowAncestors[rowIndex] ?? []).filter(
      ({ node }) => node.id !== scope?.id,
    ).length;
    const targetTop = headerBottom
      + pinnedAncestors * PINNED_CONTEXT_HEIGHT;
    const top = Math.max(
      0,
      panel.scrollTop + element.getBoundingClientRect().top - targetTop,
    );
    if (typeof panel.scrollTo === "function") {
      panel.scrollTo({ behavior: "smooth", top });
    } else {
      panel.scrollTop = top;
    }
  }, [rowAncestors, rows, scope?.id]);
  const focusRawDiagnostic = (diagnostic: EditDiagnostic) => {
    const textarea = rawYamlTextarea.current;
    if (!textarea) return;
    const range = yamlRangeForPath(rawYamlText, diagnostic.path);
    textarea.focus();
    if (range) {
      textarea.setSelectionRange(range.start, range.end);
    }
  };
  useEffect(() => {
    updatePinnedContext();
    globalThis.addEventListener("resize", schedulePinnedContextUpdate);
    return () => {
      globalThis.removeEventListener("resize", schedulePinnedContextUpdate);
      if (pinUpdateFrame.current !== null) {
        globalThis.cancelAnimationFrame(pinUpdateFrame.current);
        pinUpdateFrame.current = null;
      }
    };
  }, [schedulePinnedContextUpdate, updatePinnedContext]);
  useEffect(() => {
    const currentIds = new Set(rows.map(({ node }) => node.id));
    if (skipNextRowTracking.current) {
      skipNextRowTracking.current = false;
      return;
    }
    if (knownRowIds.current === null) {
      knownRowIds.current = currentIds;
      return;
    }
    const inserted = new Set(
      [...currentIds].filter((id) => !knownRowIds.current?.has(id)),
    );
    knownRowIds.current = currentIds;
    if (inserted.size === 0) return;
    setInsertedIds(inserted);
    if (insertedTimer.current !== null) {
      globalThis.clearTimeout(insertedTimer.current);
    }
    insertedTimer.current = globalThis.setTimeout(() => {
      insertedTimer.current = null;
      setInsertedIds(new Set());
    }, 420);
  }, [rows]);
  useLayoutEffect(() => {
    const anchor = pendingRowAnchor.current;
    if (!draft || !anchor || draft.draftRevision === anchor.draftRevision) {
      return;
    }
    pendingRowAnchor.current = null;
    const element = rowElements.current.get(anchor.nodeId);
    const panel = configTablePanelRef.current;
    if (!element || !panel) return;
    panel.scrollTop += element.getBoundingClientRect().top - anchor.top;
  }, [draft, rows]);
  const applyExternalOperations: ApplyExternalOperations = (
    operations,
    operationNotice,
  ) => {
    setProblem("");
    try {
      const current = queryClient.getQueryData<BrowserConfigDraft>(
        BROWSER_CONFIG_DRAFT_QUERY_KEY,
      );
      if (!current) return false;
      const updated = operations.reduce(
        (working, operation) =>
          applyBrowserEditOperation(working, operation),
        current,
      );
      queryClient.setQueryData(BROWSER_CONFIG_DRAFT_QUERY_KEY, updated);
      setNotice(operationNotice ?? "");
      return Promise.resolve(true);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
      return Promise.resolve(false);
    }
  };

  const markLocalEdit = (nodeId: string, dirty: boolean) => {
    setLocallyEditedIds((current) => {
      const next = new Set(current);
      if (dirty) next.add(nodeId);
      else next.delete(nodeId);
      return next;
    });
  };

  const commit = (operation: EditOperation) => {
    const previous = pendingCommit.current;
    const operationPromise = (async () => {
      if (previous && !await previous) return false;
      const current = queryClient.getQueryData<BrowserConfigDraft>(
        BROWSER_CONFIG_DRAFT_QUERY_KEY,
      );
      if (!current) return false;
      setProblem("");
      try {
        queryClient.setQueryData(
          BROWSER_CONFIG_DRAFT_QUERY_KEY,
          applyBrowserEditOperation(current, operation),
        );
        return true;
      } catch (error) {
        setProblem(error instanceof Error ? error.message : String(error));
        return false;
      }
    })();
    pendingCommit.current = operationPromise;
    void operationPromise.finally(() => {
      if (pendingCommit.current === operationPromise) {
        pendingCommit.current = null;
      }
    });
    return operationPromise;
  };

  const waitForPendingCommit = async () => {
    const pending = pendingCommit.current;
    return pending ?? true;
  };

  const checkRawYaml = (): BrowserConfigDraft | null => {
    const current = queryClient.getQueryData<BrowserConfigDraft>(
      BROWSER_CONFIG_DRAFT_QUERY_KEY,
    );
    if (!current) return null;
    if (!rawYamlDirty) return current;
    try {
      const next = replaceBrowserConfigYaml(current, rawYamlText);
      queryClient.setQueryData(BROWSER_CONFIG_DRAFT_QUERY_KEY, next);
      setRawYamlDirty(false);
      setProblem("");
      return next;
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
      return null;
    }
  };

  const persistBrowserDraft = async (
    current: BrowserConfigDraft,
  ): Promise<BrowserConfigDraft> => {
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
    await waitForPendingCommit();
    const latest = queryClient.getQueryData<BrowserConfigDraft>(
      BROWSER_CONFIG_DRAFT_QUERY_KEY,
    ) ?? current;
    const saved = acknowledgeSavedBrowserConfigDraft(
      document,
      current,
      latest,
    );
    queryClient.setQueryData(BROWSER_CONFIG_DRAFT_QUERY_KEY, saved);
    return saved;
  };

  const save = async () => {
    if (draftBaseStale) {
      setProblem(
        "The saved configuration changed elsewhere. Revert to load the current saved configuration before saving.",
      );
      return;
    }
    setActionPending(true);
    try {
      if (!await waitForPendingCommit()) return;
      const current = rawYamlDirty
        ? checkRawYaml()
        : queryClient.getQueryData<BrowserConfigDraft>(
          BROWSER_CONFIG_DRAFT_QUERY_KEY,
        );
      if (!current?.dirty) return;
      try {
        const saved = await persistBrowserDraft(current);
        if (!saved.dirty) {
          setLocallyEditedIds(new Set());
          setNotice(
            current.editState.validation.valid === false
              ? "Configuration saved. Resolve validation errors before submitting."
              : "Configuration saved.",
          );
        }
      } catch (error) {
        setProblem(error instanceof Error ? error.message : String(error));
      }
    } finally {
      setActionPending(false);
    }
  };

  const revert = async () => {
    const current = queryClient.getQueryData<BrowserConfigDraft>(
      BROWSER_CONFIG_DRAFT_QUERY_KEY,
    );
    if (!current) return false;
    if (current.baseStale) {
      setActionPending(true);
      try {
        const [document, schema] = await Promise.all([
          getConfigurationDocument(),
          getConfigurationSchema(),
        ]);
        queryClient.setQueryData(
          BROWSER_CONFIG_DRAFT_QUERY_KEY,
          createBrowserConfigDraft(
            document,
            undefined,
            schema.unifiedSchema,
          ),
        );
        setLocallyEditedIds(new Set());
        setRawYamlText(document.rawYaml);
        setRawYamlDirty(false);
        setProblem("");
        onDraftReverted();
        return true;
      } catch (error) {
        setProblem(error instanceof Error ? error.message : String(error));
        return false;
      } finally {
        setActionPending(false);
      }
    }
    queryClient.setQueryData(
      BROWSER_CONFIG_DRAFT_QUERY_KEY,
      revertedBrowserConfigDraft(current),
    );
    setLocallyEditedIds(new Set());
    setRawYamlText(current.savedRawDocument);
    setRawYamlDirty(false);
    setProblem("");
    onDraftReverted();
    return true;
  };

  const openSubmitReview = async () => {
    if (!await waitForPendingCommit()) return;
    const current = rawYamlDirty
      ? checkRawYaml()
      : queryClient.getQueryData<BrowserConfigDraft>(
        BROWSER_CONFIG_DRAFT_QUERY_KEY,
      );
    if (!current) return;
    if (current.baseStale) {
      setProblem(
        "The saved configuration changed elsewhere. Revert to load it before submitting.",
      );
      return;
    }
    setActionPending(true);
    try {
      const saved = await persistBrowserDraft(current);
      setLocallyEditedIds(new Set());
      setRawYamlDirty(false);
      setSubmitPersistedRevision(saved.persistedRevision);
      queryClient.setQueryData(BROWSER_CONFIG_DRAFT_QUERY_KEY, saved);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
      return;
    } finally {
      setActionPending(false);
    }
    setConfirmSubmit(true);
  };

  const requestRemoval = useCallback((node: EditNode) => {
    const current = queryClient.getQueryData<BrowserConfigDraft>(
      BROWSER_CONFIG_DRAFT_QUERY_KEY,
    );
    if (!current) return;
    setPendingRemoval({
      node,
      impact: {
        targetPath: node.path,
        targetLabel: fieldName(node),
        affected: localConfigRemovalImpact(current.config, node.path),
      },
      loading: false,
      error: "",
    });
  }, [queryClient]);

  useEffect(() => {
    if (
      !initialRemovalTargetId
      || handledInitialRemovalTarget.current === initialRemovalTargetId
    ) {
      return;
    }
    const removalNode = findNode(nodes, initialRemovalTargetId);
    if (!removalNode) return;
    handledInitialRemovalTarget.current = initialRemovalTargetId;
    setActiveTargetId(initialRemovalTargetId);
    setSelectedId(initialRemovalTargetId);
    if (removalNode.removable) {
      requestRemoval(removalNode);
    } else {
      setProblem(
        `${fieldName(removalNode)} cannot be removed directly from this configuration view.`,
      );
    }
    onInitialRemovalHandled?.();
  }, [
    initialRemovalTargetId,
    nodes,
    onInitialRemovalHandled,
    requestRemoval,
  ]);

  const confirmRemoval = async (
    referencingResources: "delete" | "clear-references",
  ) => {
    if (!pendingRemoval?.impact) return;
    const operation = {
      op: "removeConfig" as const,
      path: pendingRemoval.node.path,
      referencingResources,
    };
    const applied = await commit(operation);
    if (applied) setPendingRemoval(null);
  };

  const reviewRemovalTarget = (entry: ConfigRemovalImpactEntry) => {
    const targetId = `edit:${entry.path.join(".")}`;
    setPendingRemoval((current) => (
      current ? { ...current, reviewingTargetId: targetId } : current
    ));
    onNavigateEditTarget(targetId);
  };

  const selectAdded = (nodeId: string, parentId: string | null) => {
    if (parentId) {
      setExpanded((current) => new Set(current).add(parentId));
    }
    setSelectedId(nodeId);
    queueMicrotask(() => rowElements.current.get(nodeId)?.focus());
  };

  const selectContextAdded = (
    nodeId: string,
    parentId: string | null,
  ) => {
    setActiveTargetId(nodeId);
    selectAdded(nodeId, parentId);
  };

  const runTopLevelAdd = (context: AddContext, name: string) => {
    const option = resourceAddOptions.find(
      (candidate) => candidate.id === context.command.id,
    );
    if (!option) return Promise.resolve(false);
    const nextIndex = nextCollectionIndex(context.parent);
    const addition = pendingResourceAddition(option, name, nextIndex);
    onResourceAddStarted(addition);
    return runAddCommand(
      context.command,
      context.parent,
      name,
      commit,
      selectContextAdded,
    ).then((applied) => {
      onResourceAddSettled(addition, applied);
      return applied;
    });
  };

  resourceAddRequest.current = (optionId, name) => {
    const context = topLevelAdds.find(
      ({ command }) => command.id === optionId,
    );
    return context ? runTopLevelAdd(context, name) : Promise.resolve(false);
  };

  resourceRenameRequest.current = (editTargetId, resourceId, newName) => {
    const option = resourceRenames.find(
      (candidate) => candidate.editTargetId === editTargetId,
    );
    if (
      !option
      || !newName.trim()
      || newName.trim() === option.currentName
      || resourceRenameCollisionProblem(option, newName)
    ) {
      return Promise.resolve(false);
    }
    const rename = pendingResourceRename(option, resourceId, newName.trim());
    onResourceRenameStarted(rename);
    const operation: EditOperation = option.operation === "set"
      ? {
          op: "set",
          path: option.path,
          value: newName.trim(),
        }
      : {
          op: "renameConfig",
          path: option.path,
          newName: newName.trim(),
        };
    return commit(operation).then((applied) => {
      if (applied) {
        setActiveTargetId(rename.editTargetId);
        setSelectedId(rename.editTargetId);
      }
      onResourceRenameSettled(rename, applied);
      return applied;
    });
  };

  const finishExit = async (saveChanges: boolean) => {
    setActionPending(true);
    try {
      if (!await waitForPendingCommit()) return;
      const current = rawYamlDirty
        ? checkRawYaml()
        : queryClient.getQueryData<BrowserConfigDraft>(
          BROWSER_CONFIG_DRAFT_QUERY_KEY,
        );
      if (!current) return;
      try {
        if (saveChanges) {
          if (current.baseStale) {
            throw new Error(
              "The saved configuration changed elsewhere. Revert to load it before saving.",
            );
          }
          await persistBrowserDraft(current);
        }
      } catch (error) {
        setExitPromptOpen(false);
        setProblem(error instanceof Error ? error.message : String(error));
        return;
      }
      queryClient.removeQueries({
        queryKey: BROWSER_CONFIG_DRAFT_QUERY_KEY,
      });
      setLocallyEditedIds(new Set());
      setExitPromptOpen(false);
      onClose();
    } finally {
      setActionPending(false);
    }
  };

  const close = async () => {
    if (!await waitForPendingCommit()) return;
    const current = queryClient.getQueryData<BrowserConfigDraft>(
      BROWSER_CONFIG_DRAFT_QUERY_KEY,
    );
    if (!current) {
      // The draft never loaded (pending or failed), so there is nothing to
      // save or discard; leave editing rather than stranding the user.
      onClose();
      return;
    }
    if (current.dirty || hasLocalEdits) {
      setExitPromptOpen(true);
      return;
    }
    await finishExit(false);
  };

  useEffect(() => {
    onExitReady(() => {
      void close();
    });
    return () => onExitReady(null);
  });

  useEffect(() => {
    onSubmitReady(() => {
      void openSubmitReview();
    });
    return () => onSubmitReady(null);
  });

  useEffect(() => {
    onResourceAddsReady({
      options: resourceAddOptions,
      renames: resourceRenames,
      busy,
      add: (optionId, name) => resourceAddRequest.current(optionId, name),
      rename: (editTargetId, resourceId, newName) =>
        resourceRenameRequest.current(editTargetId, resourceId, newName),
    });
    return () => onResourceAddsReady(null);
  }, [
    busy,
    onResourceAddsReady,
    resourceAddOptions,
    resourceRenames,
  ]);

  if (draftQuery.isPending) {
    return (
      <section className="workspace shell-loading">
        <LoaderCircle className="spin" />
        <strong>Opening configuration</strong>
      </section>
    );
  }
  if (draftQuery.isError || !draft) {
    const message = draftQuery.error instanceof Error
      ? draftQuery.error.message
      : "The server did not return a configuration draft.";
    return (
      <section className="workspace shell-error" role="alert">
        <AlertTriangle />
        <h2>Configuration is unavailable</h2>
        <p>{message}</p>
        <button onClick={() => void draftQuery.refetch()} type="button">
          Try again
        </button>
      </section>
    );
  }

  return (
    <>
      {globalActionsTarget ? createPortal(
        <>
          <button
            className="edit-mode-button edit-global-action"
            onClick={() => setConnectivityDialogOpen(true)}
            title="Check source, target, and repository connectivity"
            type="button"
          >
            <Network aria-hidden="true" />
            <span>Connectivity</span>
          </button>
          <button
            aria-label="Revert unsaved changes"
            className="edit-mode-button edit-global-action"
            disabled={
              actionPending
              || (
                !draftBaseStale
                && !hasLocalEdits
                && (busy || !draft.dirty)
              )
            }
            onClick={() => void revert()}
            title="Reread the saved configuration and discard unsaved changes"
            type="button"
          >
            <Undo2 aria-hidden="true" />
            <span>Revert</span>
          </button>
          <button
            aria-label="Save configuration"
            className={[
              "edit-mode-button",
              "edit-global-action",
              "edit-global-save",
            ].join(" ")}
            disabled={
              actionPending
              || draftBaseStale
              || (!hasLocalEdits && (busy || !draft.dirty))
            }
            onClick={() => void save()}
            title="Save this draft and continue editing; validation errors only block submission"
            type="button"
          >
            <Save aria-hidden="true" />
            <span>Save</span>
          </button>
        </>,
        globalActionsTarget,
      ) : null}
      <section
        aria-label={`Edit ${resourceLabel} configuration`}
        aria-busy={busy || actionPending || resourceSyncing}
        className="workspace config-editor"
      >
      <header className="config-toolbar">
        {navigationBackLabel && onNavigateBack ? (
          <button
            aria-label={`Back to ${navigationBackLabel}`}
            className="navigation-back-button"
            onClick={onNavigateBack}
            title={`Back to ${navigationBackLabel}`}
            type="button"
          >
            <ArrowLeft aria-hidden="true" />
          </button>
        ) : null}
        <div className="config-toolbar-title">
          <span>Editing configuration</span>
          {titleRenaming && titleRenameOption ? (
            <form
              className="title-rename-form"
              data-escape-cancel-layer
              onSubmit={(event: FormEvent) => {
                event.preventDefault();
                void resourceRenameRequest.current(
                  titleRenameOption.editTargetId,
                  resourceId,
                  titleRenameName,
                ).then((applied) => {
                  if (applied) setTitleRenaming(false);
                });
              }}
              ref={titleRenameFormRef}
            >
              <label>
                <span className="sr-only">
                  New name for {resourceLabel}
                </span>
                {titleRenameOption.labelPrefix ? (
                  <span
                    aria-hidden="true"
                    className="title-rename-prefix"
                  >
                    {titleRenameOption.labelPrefix}
                  </span>
                ) : null}
                <input
                  aria-label={`New name for ${resourceLabel}`}
                  autoFocus
                  onChange={(event) =>
                    setTitleRenameName(event.target.value)}
                  pattern={titleRenameOption.pattern}
                  required
                  title={titleRenameOption.validationMessage
                    ?? "Dependent workflow references will be updated."}
                  value={titleRenameName}
                />
              </label>
              <button
                aria-label="Apply rename"
                disabled={
                  editorBusy
                  || !titleRenameName.trim()
                  || titleRenameName.trim() === titleRenameOption.currentName
                  || Boolean(titleRenameProblem)
                }
                title="Apply rename"
                type="submit"
              >
                <Check aria-hidden="true" />
              </button>
              <button
                aria-label="Cancel rename"
                disabled={editorBusy}
                onClick={() => setTitleRenaming(false)}
                title="Cancel rename"
                type="button"
              >
                <X aria-hidden="true" />
              </button>
              {titleRenameProblem ? (
                <span className="field-error" role="alert">
                  {titleRenameProblem}
                </span>
              ) : null}
            </form>
          ) : (
            <div className="config-toolbar-heading">
              <h2>Edit {resourceLabel}</h2>
              {titleRenameOption && !removalState ? (
                <button
                  aria-label={`Rename ${resourceLabel}`}
                  className="icon-button title-rename-button"
                  disabled={editorBusy}
                  onClick={() => {
                    setTitleRenameName(titleRenameOption.currentName);
                    setTitleRenaming(true);
                  }}
                  title={`Rename ${resourceLabel}`}
                  type="button"
                >
                  <Pencil aria-hidden="true" />
                </button>
              ) : null}
              {titleIdentityProblem ? (
                <span className="title-identity-error" role="alert">
                  <AlertTriangle aria-hidden="true" />
                  {titleIdentityProblem}
                </span>
              ) : null}
            </div>
          )}
          <span>
            {removalState
              ?? stateSummary
              ?? (draftBaseStale
                ? "Saved configuration changed elsewhere"
                : draft.dirty || hasLocalEdits
                  ? "Unsaved changes"
                  : "Saved configuration")}
          </span>
        </div>
        {!removalState && draft.rawYaml === undefined
          ? <div className="config-toolbar-filters">
          <label>
            <input
              checked={showOptional}
              onChange={(event) =>
                changeOptionalVisibility(event.target.checked)}
              type="checkbox"
            />
            <span>Show optional fields</span>
          </label>
          <label>
            <input
              checked={showExpert}
              onChange={(event) =>
                changeExpertVisibility(event.target.checked)}
              type="checkbox"
            />
            <span>Show expert fields</span>
          </label>
          <label>
            <input
              checked={showDocumentation}
              onChange={(event) => {
                storeDisplayPreferences({
                  showDocumentation: event.target.checked,
                });
                setShowDocumentation(event.target.checked);
              }}
              type="checkbox"
            />
            <span>Show field documentation</span>
          </label>
        </div> : null}
        {draft.rawYaml !== undefined ? (
          <div className="config-toolbar-actions">
            <button
              disabled={actionPending || busy || !rawYamlDirty}
              onClick={() => void checkRawYaml()}
              type="button"
            >
              <ChevronRight />
              <span>Check YAML</span>
            </button>
          </div>
        ) : null}
      </header>
      {problem ? (
        <div className="config-problem" role="alert">
          <AlertTriangle />
          <span>{problem}</span>
          <button onClick={() => setProblem("")} type="button">Dismiss</button>
        </div>
      ) : null}
      {draftBaseStale && !problem ? (
        <div className="config-problem" role="alert">
          <AlertTriangle />
          <span>
            The saved configuration changed elsewhere. Your local changes are
            still here; revert to load the current saved version before saving
            or submitting.
          </span>
        </div>
      ) : null}
      {notice ? (
        <div className="config-notice" role="status">
          <Check aria-hidden="true" />
          <span>{notice}</span>
          <button onClick={() => setNotice("")} type="button">Dismiss</button>
        </div>
      ) : null}
      <ValidityDashboard
        connectivityLoading={connectivity.inventoryLoading}
        connectivityProblem={connectivity.inventoryProblem}
        connectivityStates={scopedConnectivityStates}
        environmentGroups={environmentGroups}
        onCheckConnectivity={(targetIds) => void connectivity.start(targetIds)}
      />
      {connectivityDialogOpen ? (
        <ConnectivityDialog
          loading={connectivity.inventoryLoading}
          onCheck={(targetIds) => void connectivity.start(targetIds)}
          onClose={() => setConnectivityDialogOpen(false)}
          problem={connectivity.inventoryProblem}
          states={connectivity.states}
        />
      ) : null}
      {draft.rawYaml !== undefined ? (
        <section className="raw-config-repair">
          <header>
            <div>
              <span>Configuration repair</span>
              <h2>Workflow YAML</h2>
            </div>
            <span className="field-status status-error">
              {draft.editState.validation.errors.length} {
                draft.editState.validation.errors.length === 1
                  ? "issue"
                  : "issues"
              }
            </span>
          </header>
          <textarea
            aria-label="Workflow YAML"
            onChange={(event) => {
              setRawYamlText(event.target.value);
              setRawYamlDirty(event.target.value !== draft.rawYaml);
            }}
            ref={rawYamlTextarea}
            spellCheck={false}
            value={rawYamlText}
          />
          <div className="raw-config-diagnostics" role="alert">
            {(draft.editState.validation.diagnostics ?? []).map(
              (diagnostic, index) => (
                <button
                  className="raw-config-diagnostic"
                  key={`${diagnostic.message}:${index}`}
                  onClick={() => focusRawDiagnostic(diagnostic)}
                  type="button"
                >
                  <AlertTriangle aria-hidden="true" />
                  <span>
                    <strong>
                      {diagnostic.path?.length
                        ? diagnostic.path.join(".")
                        : "Workflow YAML"}
                    </strong>
                    <span>{diagnostic.message}</span>
                  </span>
                </button>
              ),
            )}
          </div>
        </section>
      ) : removalState ? (
        <section className="config-removal-workspace" role="status">
          <div className="config-removal-icon" aria-hidden="true">
            <Trash2 />
          </div>
          <span className="config-removal-state">{removalState}</span>
          <h2>{resourceLabel}</h2>
          <p>
            This {resourceLabel} is marked for removal from the configuration.
          </p>
          <p>
            It can remain deployed until the saved configuration is submitted
            and the cluster finishes processing the change.
          </p>
          {draft.dirty ? (
            <button
              disabled={busy}
              onClick={() => void revert()}
              type="button"
            >
              <Undo2 aria-hidden="true" />
              Revert unsaved changes
            </button>
          ) : null}
        </section>
      ) : resourceSyncing ? (
        <section className="config-syncing-workspace" role="status">
          <LoaderCircle className="spin" aria-hidden="true" />
          <h2>Preparing {resourceLabel} configuration</h2>
          <p>
            The configuration service is applying the change and generating
            the editable fields.
          </p>
        </section>
      ) : (
        <div className="config-layout">
        <section
          className={[
            "config-table-panel",
            scopeHasValidationError ? "scope-validation-error" : "",
          ].join(" ")}
          onScroll={() => {
            if (removingIds.size > 0 && configTablePanelRef.current) {
              pendingScrollTop.current = configTablePanelRef.current.scrollTop;
            }
            schedulePinnedContextUpdate();
          }}
          ref={configTablePanelRef}
        >
          <header className="config-outline-header">
            <div>
              <strong>
                {scope
                  ? fieldName(scope, findParent(nodes, scope.id))
                  : "Workflow configuration"}
              </strong>
              <span>{rows.length} visible settings</span>
              {scopeTargetId
                && usedIn.length === 0
                && resourceType.toLowerCase().includes("snapshot")
                && !resourceType.toLowerCase().includes("migration") ? (
                <span className="config-outline-note">
                  No snapshot migrations use this snapshot yet; it is
                  still created when the configuration is submitted.
                </span>
              ) : null}
            </div>
            <div className="config-outline-actions">
              {scope?.referenceTargetId
                && scope.referenceTargetId !== scope.id ? (
                <button
                  className="inline-reference-link"
                  onClick={() =>
                    onNavigateEditTarget(scope.referenceTargetId ?? "")}
                  title={`Go to ${scope.referenceLabel ?? "referenced definition"}`}
                  type="button"
                >
                  <Link2 aria-hidden="true" />
                  Defined in {scope.referenceLabel ?? "referenced definition"}
                </button>
              ) : null}
              {usedIn.map((user) => (
                <button
                  className="inline-reference-link"
                  key={user.targetId}
                  onClick={() => onNavigateEditTarget(user.targetId)}
                  title={`Go to ${user.label}`}
                  type="button"
                >
                  <Link2 aria-hidden="true" />
                  Used in {user.label}
                </button>
              ))}
              <button
                className="secondary-button"
                onClick={expandAll}
                type="button"
              >
                <ChevronsDown aria-hidden="true" />
                Expand all
              </button>
              {scope?.removable ? (
                <button
                  aria-label={`Remove ${scope.path.at(-1)}`}
                  className="config-scope-remove danger-button"
                  disabled={busy}
                  onClick={() => void requestRemoval(scope)}
                  title={`Remove ${scope.path.at(-1)}`}
                  type="button"
                >
                  <Trash2 aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </header>
          {pinnedRows.length > 0 ? (
            <nav
              aria-label="Current configuration path"
              className="pinned-config-context"
            >
              {pinnedRows.map(({ node, depth, progress }) => {
                const errorEmphasis = validationErrorEmphasis(node);
                return (
                <button
                  className={[
                    "pinned-context-row",
                    errorEmphasis
                      ? `validation-error-${errorEmphasis}`
                      : "",
                  ].join(" ")}
                  key={node.id}
                  onClick={() => {
                    setSelectedId(node.id);
                    scrollToRow(node.id);
                  }}
                  style={{
                    opacity: progress,
                    transform: `translateY(${(1 - progress) * 6}px)`,
                  }}
                  type="button"
                >
                  <span
                    className="pinned-context-setting"
                    style={{ "--config-depth": depth } as React.CSSProperties}
                  >
                    <ChevronRight aria-hidden="true" />
                    <strong>{fieldName(node, findParent(nodes, node.id))}</strong>
                  </span>
                  <span className="pinned-context-value">
                    {propertyChildren(node).length} {
                      propertyChildren(node).length === 1
                        ? "setting"
                        : "settings"
                    }
                  </span>
            {node.status
              && !["ok", "required"].includes(node.status) ? (
              <span className={`field-status status-${node.status}`}>
                {node.status}
              </span>
                  ) : null}
                </button>
                );
              })}
            </nav>
          ) : null}
          <table aria-label="Configuration fields" className="config-table">
            <colgroup>
              <col className="config-setting-column" />
              <col className="config-value-column" />
              <col className="config-actions-column" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">Setting</th>
                <th scope="col">Value</th>
                <th className="config-actions-heading" scope="col">
                  <span className="sr-only">Row actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ node, depth }) => {
                const isExpanded = (
                  expanded.has(node.id) && !collapsingIds.has(node.id)
                );
                return (
                  <ConfigPropertyRow
                    applyExternalOperations={applyExternalOperations}
                    busy={busy}
                    commit={commit}
                    contextProgress={
                      pinnedContext.find(({ id }) => id === node.id)?.progress
                      ?? 0
                    }
                    depth={depth}
                    draft={draft}
                    expanded={isExpanded}
                    inserted={insertedIds.has(node.id)}
                    key={node.id}
                    node={node}
                    validityItems={validityItems.filter((item) => (
                      item.paths.some((path) => (
                        path.length === node.path.length
                        && path.every(
                          (part, index) => node.path[index] === part,
                        )
                      ))
                    ))}
                    expandedValidityIds={expandedValidityIds}
                    onToggleValidity={(id) => {
                      setExpandedValidityIds((current) => {
                        const next = new Set(current);
                        if (next.has(id)) next.delete(id);
                        else next.add(id);
                        return next;
                      });
                    }}
                    onCheckConnectivity={(targetIds) => {
                      void connectivity.start(targetIds);
                    }}
                    retainedOptional={retainedOptionalIds.current.has(node.id)}
                    removing={removingIds.has(node.id)}
                    showDocumentation={showDocumentation}
                    onLocalDirtyChange={markLocalEdit}
                    onNavigateEditTarget={onNavigateEditTarget}
                    onReferenceCreated={(targetId, focus) => {
                      setPendingCreatedTarget({
                        targetId,
                        focus,
                        returnTargetId: initialTargetId
                          ?? "edit:workflowConfiguration",
                        returnLabel: resourceLabel,
                      });
                    }}
                    referenceAdds={referenceAddContexts(
                      node,
                      topLevelAdds,
                      resourceAddOptions,
                    )}
                    onRequestRemoval={(removalNode) => {
                      void requestRemoval(removalNode);
                    }}
                    onRevealChildren={() => {
                      manuallyCollapsedIds.current.delete(node.id);
                      const element = rowElements.current.get(node.id);
                      if (element) {
                        pendingRowAnchor.current = {
                          nodeId: node.id,
                          top: element.getBoundingClientRect().top,
                          draftRevision: draft.draftRevision,
                        };
                      }
                      setExpanded((current) => new Set(current).add(node.id));
                    }}
                    onSelect={() => setSelectedId(node.id)}
                    onSelectAdded={selectAdded}
                    onToggle={() => toggleExpanded(node)}
                    parent={findParent(nodes, node.id)}
                    reportError={setProblem}
                    rowRef={(element) => {
                      if (element) rowElements.current.set(node.id, element);
                      else rowElements.current.delete(node.id);
                    }}
                    selected={selectedId === node.id}
                  />
                );
              })}
            </tbody>
          </table>
          {scopeCommands.length > 0 || scopeActionMessages.length > 0 ? (
            <div className="config-scope-add-actions">
              {scopeCommands.length > 0 ? (
                <div className="config-scope-command-list">
                  {scopeCommands.map((command) => {
                    const commandName = fieldName(command);
                    return (
                      <button
                        aria-label={`Add ${commandName}`}
                        className="primary-button"
                        disabled={
                          busy
                          || Boolean(command.command?.blockedMessage)
                        }
                        key={command.id}
                        onClick={() => {
                          if (!scope) return;
                          void runAddCommand(
                            command,
                            scope,
                            "",
                            commit,
                            selectAdded,
                          );
                        }}
                        title={command.command?.blockedMessage
                          ?? `Add ${commandName}`}
                        type="button"
                      >
                        <Plus aria-hidden="true" />
                        Add {commandName}
                      </button>
                    );
                  })}
                </div>
              ) : null}
              {scopeActionMessages.map((message) => (
                <span className="config-scope-blocker" key={message}>
                  <AlertTriangle aria-hidden="true" />
                  {message}
                </span>
              ))}
            </div>
          ) : null}
        </section>
      </div>)}
      {exitPromptOpen ? (
        <ModalDialog
          className="removal-dialog"
          escapeDisabled={actionPending}
          hideCloseButton
          icon={<AlertTriangle aria-hidden="true" />}
          kicker="Unsaved configuration"
          onClose={() => setExitPromptOpen(false)}
          title="Leave editing?"
          footer={(
            <>
              <button
                disabled={actionPending}
                onClick={() => setExitPromptOpen(false)}
                type="button"
              >
                <Pencil aria-hidden="true" />
                Continue editing
              </button>
              <button
                className="danger-confirm"
                disabled={actionPending}
                onClick={() => void finishExit(false)}
                type="button"
              >
                <Trash2 aria-hidden="true" />
                Discard and exit
              </button>
              <button
                className="primary-button"
                disabled={actionPending || draftBaseStale}
                onClick={() => void finishExit(true)}
                type="button"
              >
                {actionPending
                  ? <LoaderCircle className="spin" aria-hidden="true" />
                  : <Save aria-hidden="true" />}
                Save and exit
              </button>
            </>
          )}
        >
          <p>
            Save these changes before leaving, or discard them and reread
            the saved configuration next time you edit.
          </p>
        </ModalDialog>
      ) : null}
      {pendingRemoval && !pendingRemoval.reviewingTargetId ? (
        <ModalDialog
          closeLabel="Cancel configuration removal"
          escapeDisabled={busy}
          icon={<Trash2 aria-hidden="true" />}
          kicker={
            pendingRemoval.impact?.affected.length
              ? "Referenced configuration"
              : "Configuration removal"
          }
          onClose={() => setPendingRemoval(null)}
          title={(
            <>
              Remove {fieldName(pendingRemoval.node)} from configuration?
            </>
          )}
          footer={(
            <>
              {(pendingRemoval.impact?.affected.length ?? 0) > 0 ? (
                <button
                  className="primary-button"
                  disabled={
                    busy
                    || pendingRemoval.loading
                    || !pendingRemoval.impact
                  }
                  onClick={() =>
                    void confirmRemoval("clear-references")}
                  type="button"
                >
                  <Unlink aria-hidden="true" />
                  Remove and clear references
                </button>
              ) : null}
              <button
                aria-label="Confirm configuration removal"
                className="danger-confirm"
                disabled={
                  busy
                  || pendingRemoval.loading
                  || !pendingRemoval.impact
                }
                onClick={() => void confirmRemoval("delete")}
                type="button"
              >
                <Trash2 aria-hidden="true" />
                {pendingRemoval.impact?.affected.length
                  ? `Remove ${
                    pendingRemoval.impact.affected.length + 1
                  } configuration entries`
                  : "Remove from configuration"}
              </button>
              <button
                disabled={busy}
                onClick={() => setPendingRemoval(null)}
                type="button"
              >
                Cancel
              </button>
            </>
          )}
        >
            {pendingRemoval.loading ? (
              <div className="dialog-loading">
                <LoaderCircle className="spin" aria-hidden="true" />
                Checking dependent configuration
              </div>
            ) : pendingRemoval.error ? (
              <p className="dialog-error">{pendingRemoval.error}</p>
            ) : (
              <>
                {(pendingRemoval.impact?.affected.length ?? 0) > 0 ? (
                  <>
                    <p>
                      Configuration nested inside {
                        fieldName(pendingRemoval.node)
                      } is always removed. Referencing entries can be kept
                      with their affected fields cleared, or removed with
                      their downstream chain.
                    </p>
                    <ul className="removal-impact-list">
                      {pendingRemoval.impact?.affected.map((entry) => (
                        <li key={entry.path.join(".")}>
                          <span className="removal-impact-copy">
                            <strong>{entry.path.join(".")}</strong>
                            <small>
                              {entry.direct
                                ? `Can be kept; clear ${entry.fieldPath.join(".")}`
                                : "Removed only when cascading through its upstream entry"}
                            </small>
                          </span>
                          <button
                            aria-label={`View ${entry.path.join(".")}`}
                            onClick={() => reviewRemovalTarget(entry)}
                            type="button"
                          >
                            <SquareArrowOutUpRight aria-hidden="true" />
                            View
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <p>
                    This entry will be removed from the working configuration.
                  </p>
                )}
                <div
                  className="action-warning removal-reset-warning"
                  role="note"
                >
                  <AlertTriangle aria-hidden="true" />
                  <span>
                    <strong>Deployed resources are not deleted.</strong>
                    {" "}
                    Resource deletion remains a separate action because this
                    resource and its downstream dependencies may require
                    coordinated cleanup or recovery outside Kubernetes, such
                    as deleting migrated indexes or restoring snapshots.
                  </span>
                </div>
              </>
            )}
        </ModalDialog>
      ) : null}
      {confirmSubmit && draft ? (
        <SubmitConfigDialog
          persistedRevision={submitPersistedRevision ?? undefined}
          onClose={() => {
            setSubmitPersistedRevision(null);
            setConfirmSubmit(false);
          }}
          onSubmitted={() => {
            setLocallyEditedIds(new Set());
            setSubmitPersistedRevision(null);
            setConfirmSubmit(false);
            onSubmitted();
          }}
        />
      ) : null}
      </section>
    </>
  );
}

