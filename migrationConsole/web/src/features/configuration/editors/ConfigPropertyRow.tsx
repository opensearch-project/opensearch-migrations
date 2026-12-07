import {
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  LoaderCircle,
  Link2,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";

import {
  type EditNode,
  type EditOperation,
} from "@opensearch-migrations/config-edit-core";
import { useEscapeCancel } from "../../../hooks/useEscapeCancel";
import { ExternalResourceEditor } from "../ExternalResourceEditor";
import {
  type BrowserConfigDraft,
} from "../browserDraft";
import { fieldValidationProblem } from "../fieldValidation";
import { useParkedState } from "../parkedDraft";
import {
  resourceAddPlacement,
} from "../resourceAdds";
import {
  ValidityDetails,
  ValidityIndicator,
  type ValidityItem,
} from "../ValidityDashboard";


import {
  addCommands,
  draftChangeTitle,
  fieldName,
  hintOptions,
  propertyChildren,
  provisionalReferenceName,
  runAddCommand,
  scalarString,
  validationErrorEmphasis,
  type ReferenceAddContext,
} from "../editNodeTree";
import {
  BooleanEditor,
  CommandEditor,
  ScalarEditor,
  StructuredEditor,
  UnionEditor,
} from "./valueEditors";

export type ApplyExternalOperations = (
  operations: EditOperation[],
  notice?: string,
) => Promise<boolean>;


export type CreatedReferenceFocus = "name" | "first-required";


export function ConfigPropertyRow({
  draft,
  node,
  parent,
  depth,
  expanded,
  selected,
  inserted,
  removing,
  showDocumentation,
  busy,
  commit,
  applyExternalOperations,
  reportError,
  onLocalDirtyChange,
  onRequestRemoval,
  onSelectAdded,
  onSelect,
  onNavigateEditTarget,
  onReferenceCreated,
  referenceAdds,
  onRevealChildren,
  onToggle,
  rowRef,
  contextProgress,
  validityItems,
  expandedValidityIds,
  onToggleValidity,
  onCheckConnectivity,
  retainedOptional,
}: Readonly<{
  draft: BrowserConfigDraft;
  node: EditNode;
  parent: EditNode | null;
  depth: number;
  expanded: boolean;
  selected: boolean;
  inserted: boolean;
  removing: boolean;
  showDocumentation: boolean;
  busy: boolean;
  commit: (operation: EditOperation) => Promise<boolean>;
  applyExternalOperations: ApplyExternalOperations;
  reportError: (message: string) => void;
  onLocalDirtyChange: (nodeId: string, dirty: boolean) => void;
  onRequestRemoval: (node: EditNode) => void;
  onSelectAdded: (nodeId: string, parentId: string | null) => void;
  onSelect: () => void;
  onNavigateEditTarget: (targetId: string) => void;
  onReferenceCreated: (
    targetId: string,
    focus: CreatedReferenceFocus,
  ) => void;
  referenceAdds: ReferenceAddContext[];
  onRevealChildren: () => void;
  onToggle: () => void;
  rowRef: (element: HTMLTableRowElement | null) => void;
  contextProgress: number;
  validityItems: ValidityItem[];
  expandedValidityIds: ReadonlySet<string>;
  onToggleValidity: (id: string) => void;
  onCheckConnectivity: (targetIds: string[]) => void;
  retainedOptional: boolean;
}>) {
  const [renaming, setRenaming] = useParkedState(`${node.id}:renaming`, false);
  const [addingCommandId, setAddingCommandId] = useParkedState<string | null>(`${node.id}:adding`, null);
  const [referenceApplying, setReferenceApplying] = useState(false);
  const [externalEditorOpen, setExternalEditorOpen] = useState(false);
  const externalEditorTriggerRef = useRef<HTMLButtonElement>(null);
  const [newName, setNewName] = useParkedState(`${node.id}:newName`, node.path.at(-1) ?? "");
  const renameFormRef = useEscapeCancel<HTMLFormElement>(
    () => setRenaming(false),
    !renaming,
  );
  const children = propertyChildren(node);
  const commands = addCommands(node);
  const topLevelResourceCommand = resourceAddPlacement(node)
    ? commands[0] ?? null
    : null;
  const inlineCommands = topLevelResourceCommand ? [] : commands;
  const addingCommand = commands.find(
    (candidate) => candidate.id === addingCommandId,
  ) ?? null;
  const canRename = node.rename?.operation === "renameConfig";
  const renamePattern = node.rename?.pattern;
  const renameMessage = node.rename?.message;
  const renameValidationProblem = fieldValidationProblem(
    newName,
    renamePattern,
    renameMessage,
  );
  // Only authored values offer the clear action; its presence documents
  // that the field is holding an explicit value over a default.
  const canClear = (
    node.valueAuthored === true
    && node.presence === "optional"
    && node.required !== true
    && !node.removable
    && node.valueKind !== "command"
  );
  const structured = (
    !node.externalRef
    && commands.length === 0
    && children.length === 0
    && !["scalar", "boolean", "union", "command"].includes(node.valueKind)
  );
  // The dashboard immediately above the table already covers root resources.
  const rowValidityItems = depth <= 1 ? [] : validityItems;
  const hasRowActions = Boolean(
    topLevelResourceCommand || canRename || canClear || node.removable,
  );
  const inlineValidityItems = hasRowActions ? [] : rowValidityItems;
  const actionValidityItems = hasRowActions ? rowValidityItems : [];
  const showDetails = Boolean(addingCommand) || (selected && structured);
  const name = fieldName(node, parent);
  const errorEmphasis = validationErrorEmphasis(node);
  const changeTitle = draftChangeTitle(node);
  const effectiveDefaultLabel = typeof node.effectiveDefault?.label === "string"
    ? node.effectiveDefault.label
    : "";
  const effectiveDefaultDescription = (
    typeof node.effectiveDefault?.description === "string"
      ? node.effectiveDefault.description
      : ""
  );
  const selectedDescription = (
    node.valueKind === "union"
      ? node.variants?.find(
        (variant) => String(variant.value) === scalarString(node.value),
      )?.description
      : hintOptions(node).find(
        (option) => String(option.value) === scalarString(node.value),
      )?.description
  );
  const selectedReference = hintOptions(node).find(
    (option) => String(option.value) === scalarString(node.value),
  );
  const referenceOptions = hintOptions(node);
  const createReference = node.inputHint?.kind === "reference"
    ? node.inputHint.createReference
    : undefined;
  const createReferenceSourcePath = (
    node.inputHint?.kind === "reference"
    && Array.isArray(node.inputHint.sourcePath)
  )
    ? node.inputHint.sourcePath
    : null;
  const createReferenceValue = createReference?.value
    ?? (
      typeof createReference?.valueFromPathSegmentFromEnd === "number"
        ? node.path.at(-createReference.valueFromPathSegmentFromEnd)
        : undefined
    );
  const canCreateExplicitReference = Boolean(
    createReference
    && createReferenceSourcePath
    && createReferenceValue
    && !referenceOptions.some(
      (option) => String(option.value) === String(createReferenceValue),
    ),
  );
  const hasReferenceCreationAction = (
    canCreateExplicitReference || referenceAdds.length > 0
  );
  const visibleReferenceAdds = canCreateExplicitReference
    ? []
    : referenceAdds;
  const referenceTargetId = node.referenceTargetId
    ?? selectedReference?.editTargetId;
  const referenceLabel = node.referenceLabel
    ?? selectedReference?.label
    ?? node.path.at(-1)
    ?? "definition";
  const fieldDescription = node.description ?? selectedDescription;
  const closeExternalEditor = () => {
    setExternalEditorOpen(false);
    globalThis.setTimeout(() => externalEditorTriggerRef.current?.focus(), 0);
  };
  const createAndSelectExplicitReference = async () => {
    if (
      !createReference
      || !createReferenceSourcePath
      || !createReferenceValue
      || referenceApplying
      || busy
    ) {
      return false;
    }
    setReferenceApplying(true);
    try {
      const applied = await applyExternalOperations([
        {
          op: "add",
          path: createReferenceSourcePath,
          value: { name: createReferenceValue },
        },
        {
          op: "set",
          path: node.path,
          value: createReferenceValue,
        },
      ], `${createReference.label}.`);
      if (applied && createReference.navigateToCreated !== false) {
        const focus = createReference.focusName
          ?? createReference.value === undefined;
        onReferenceCreated(
          `edit:${[
            ...createReferenceSourcePath,
            String(createReferenceValue),
          ].join(".")}`,
          focus ? "name" : "first-required",
        );
      }
      return applied;
    } finally {
      setReferenceApplying(false);
    }
  };
  const createAndSelectReference = async (
    context: ReferenceAddContext,
  ) => {
    if (referenceApplying || busy) return false;
    const name = provisionalReferenceName(node, context);
    setReferenceApplying(true);
    try {
      const applied = await applyExternalOperations([
        {
          op: "add",
          path: context.sourcePath,
          value: { name },
        },
        {
          op: "set",
          path: node.path,
          value: name,
        },
      ], `Created and selected ${name}.`);
      if (applied) {
        onReferenceCreated(
          `edit:${[...context.sourcePath, name].join(".")}`,
          "name",
        );
      }
      return applied;
    } finally {
      setReferenceApplying(false);
    }
  };

  const valueEditor = node.externalRef ? (
    <button
      className="inline-resource-button"
      disabled={busy}
      onClick={() => {
        onSelect();
        setExternalEditorOpen(true);
      }}
      ref={externalEditorTriggerRef}
      type="button"
    >
      <span>{scalarString(node.value) || "Not selected"}</span>
      <Pencil aria-hidden="true" />
      Configure
    </button>
  ) : node.valueKind === "scalar" ? (
    <ScalarEditor
      busy={busy}
      commit={commit}
      hasReferenceCreationAction={hasReferenceCreationAction}
      node={node}
      onLocalDirtyChange={(dirty) => onLocalDirtyChange(node.id, dirty)}
      showDocumentation={showDocumentation}
    />
  ) : node.valueKind === "boolean" ? (
    <BooleanEditor busy={busy} commit={commit} node={node} />
  ) : node.valueKind === "union" ? (
    <UnionEditor
      busy={busy}
      commit={commit}
      node={node}
      onRevealChildren={onRevealChildren}
      showDocumentation={showDocumentation}
    />
  ) : structured ? (
    <button
      className="secondary-button"
      onClick={onSelect}
      type="button"
    >
      <Pencil aria-hidden="true" />
      Edit structure
    </button>
  ) : (
    <span className="property-summary">
      {children.length} {children.length === 1 ? "setting" : "settings"}
    </span>
  );

  return (
    <>
      <tr
        aria-selected={selected}
        className={[
          "config-property-row",
          `status-${node.status ?? "ok"}`,
          errorEmphasis ? "validation-error-" + errorEmphasis : "",
          node.draftChange ? "draft-change-item" : "",
          !node.draftChange && node.draftChangeCount
            ? "draft-change-ancestor"
            : "",
          selected ? "selected" : "",
          inserted ? "inserted" : "",
          removing ? "removing" : "",
          contextProgress > 0 ? "context-transition" : "",
        ].join(" ")}
        onClick={(event) => {
          const targetElement = event.target as HTMLElement;
          if (!targetElement.closest("button, input, select, textarea, a")) {
            onSelect();
          }
        }}
        ref={rowRef}
        style={{
          "--context-pin-progress": contextProgress,
          "--context-content-opacity": 1 - contextProgress,
          "--context-detail-opacity": 1 - contextProgress * 0.65,
        } as React.CSSProperties}
        tabIndex={selected ? 0 : -1}
      >
        <th scope="row">
          <div
            className="property-heading"
            style={{ "--config-depth": depth } as React.CSSProperties}
          >
            {children.length > 0 ? (
              <button
                aria-expanded={expanded}
                aria-label={`${expanded ? "Collapse" : "Expand"} ${name}`}
                onClick={onToggle}
                type="button"
              >
                {expanded ? <ChevronDown /> : <ChevronRight />}
              </button>
            ) : <span className="config-tree-spacer" />}
            <div className="property-heading-content">
              <span
                className="property-label"
                title={[
                  changeTitle,
                  !showDocumentation ? fieldDescription : "",
                ].filter(Boolean).join(" ") || undefined}
              >
                <strong>{name}</strong>
                <span className="property-flags">
                  {node.draftChange ? (
                    <span
                      title={[
                        "Cyan highlighting marks an unsaved browser draft change.",
                        changeTitle,
                      ].filter(Boolean).join(" ")}
                    >
                      {node.draftChange.kind === "added"
                        ? "Unsaved addition"
                        : "Unsaved change"}
                    </span>
                  ) : null}
                  {node.presence === "required"
                    ? <span>{node.presence}</span>
                    : null}
                  {node.expert ? <span>Expert</span> : null}
                  {retainedOptional && !node.valueAuthored ? (
                    <span title="This explicit value was removed and the default will be used.">
                      Uses default
                    </span>
                  ) : null}
                </span>
              </span>
              {showDocumentation && node.description
                ? <small>{node.description}</small>
                : null}
            </div>
          </div>
          {(node.diagnostics ?? []).map((diagnostic, index) => (
            <div
              className={`property-diagnostic diagnostic-${diagnostic.severity}`}
              key={`${diagnostic.message}-${index}`}
              style={{ "--config-depth": depth } as React.CSSProperties}
            >
              <AlertTriangle aria-hidden="true" />
              <span>{diagnostic.message}</span>
            </div>
          ))}
        </th>
        <td>
          <div
            className="property-value"
            key={`${node.id}-${draft.draftRevision}`}
          >
            <div className="property-value-line">
              {valueEditor}
              {inlineValidityItems.length > 0 ? (
                <div className="property-value-validity">
                  {inlineValidityItems.map((item) => (
                    <ValidityIndicator
                      expanded={expandedValidityIds.has(item.id)}
                      item={item}
                      key={item.id}
                      onToggle={() => onToggleValidity(item.id)}
                    />
                  ))}
                </div>
              ) : null}
            </div>
            {referenceTargetId
              || canCreateExplicitReference
              || visibleReferenceAdds.length > 0 ? (
              <div className="inline-reference-actions">
                {referenceTargetId
                  && node.id !== referenceTargetId
                  && !node.id.startsWith(`${referenceTargetId}.`) ? (
                  <button
                    className="inline-reference-link"
                    onClick={() => onNavigateEditTarget(referenceTargetId)}
                    title={`Open the definition referenced by ${name}`}
                    type="button"
                  >
                    <Link2 aria-hidden="true" />
                    Defined in {referenceLabel}
                  </button>
                ) : null}
                {canCreateExplicitReference && createReference ? (
                  <button
                    className="inline-reference-create"
                    disabled={busy || referenceApplying}
                    onClick={() => void createAndSelectExplicitReference()}
                    title={createReference.description}
                    type="button"
                  >
                    {referenceApplying
                      ? <LoaderCircle className="spin inline-spinner" />
                      : <Plus aria-hidden="true" />}
                    {createReference.label}
                  </button>
                ) : null}
                {visibleReferenceAdds.map((context) => (
                  <button
                    className="inline-reference-create"
                    disabled={
                      busy
                      || referenceApplying
                      || context.option.disabled
                    }
                    key={context.option.id}
                    onClick={() => void createAndSelectReference(context)}
                    title={
                      context.option.disabledReason
                      ?? `Create new ${context.option.placement.resourceType}`
                    }
                    type="button"
                  >
                    <Plus aria-hidden="true" />
                    Create new {context.option.placement.resourceType}
                  </button>
                ))}
              </div>
            ) : null}
            {inlineCommands.length > 0 ? (
              <div className="inline-add-actions">
                {inlineCommands.map((command) => {
                  const commandName = fieldName(command);
                  return (
                    <button
                      aria-label={`Add ${commandName}`}
                      disabled={
                        busy || Boolean(command.command?.blockedMessage)
                      }
                      key={command.id}
                      onClick={() => {
                        onSelect();
                        if (command.command?.requiresName !== false) {
                          setAddingCommandId(command.id);
                        } else {
                          void runAddCommand(
                            command,
                            node,
                            "",
                            commit,
                            onSelectAdded,
                          );
                        }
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
            {showDocumentation && node.effectiveDefault ? (
              <div className="inline-effective-default">
                <strong>
                  {effectiveDefaultLabel || "Effective default"}
                </strong>
                {effectiveDefaultDescription
                  ? <span>{effectiveDefaultDescription}</span>
                  : null}
              </div>
            ) : null}
          </div>
        </td>
        <td className="property-action-cell">
          <div className="property-action-content">
            {node.status
              && !["ok", "required"].includes(node.status) ? (
              <span className={`field-status status-${node.status}`}>
                {node.status}
              </span>
            ) : null}
            {actionValidityItems.length > 0 ? (
              <div className="property-action-validity">
                {actionValidityItems.map((item) => (
                  <ValidityIndicator
                    expanded={expandedValidityIds.has(item.id)}
                    item={item}
                    key={item.id}
                    onToggle={() => onToggleValidity(item.id)}
                  />
                ))}
              </div>
            ) : null}
            <div className="property-actions">
            {topLevelResourceCommand ? (
              <button
                aria-label={`Add ${fieldName(topLevelResourceCommand)}`}
                disabled={
                  busy
                  || Boolean(topLevelResourceCommand.command?.blockedMessage)
                }
                onClick={() => {
                  onSelect();
                  if (
                    topLevelResourceCommand.command?.requiresName !== false
                  ) {
                    setAddingCommandId(topLevelResourceCommand.id);
                  } else {
                    void runAddCommand(
                      topLevelResourceCommand,
                      node,
                      "",
                      commit,
                      onSelectAdded,
                    );
                  }
                }}
                title={topLevelResourceCommand.command?.blockedMessage
                  ?? `Add ${fieldName(topLevelResourceCommand)}`}
                type="button"
              >
                <Plus aria-hidden="true" />
              </button>
            ) : null}
            {canRename ? (
              <button
                aria-label={`Rename ${node.path.at(-1)}`}
                disabled={busy}
                onClick={() => {
                  onSelect();
                  setRenaming(true);
                }}
                title={`Rename ${node.path.at(-1)}`}
                type="button"
              >
                <Pencil aria-hidden="true" />
              </button>
            ) : null}
            {canClear ? (
              <button
                aria-label={`Clear ${name} and use the default`}
                disabled={busy}
                onClick={() => void commit({ op: "unset", path: node.path })}
                title="Clear this value and use the default"
                type="button"
              >
                <X aria-hidden="true" />
              </button>
            ) : null}
            {node.removable ? (
              <button
                aria-label={`Remove ${name}`}
                className="danger-button"
                disabled={busy}
                onClick={() => onRequestRemoval(node)}
                title={`Remove ${name}`}
                type="button"
              >
                <Trash2 aria-hidden="true" />
              </button>
            ) : null}
            </div>
          </div>
        </td>
      </tr>
      {rowValidityItems
        .filter(({ id }) => expandedValidityIds.has(id))
        .map((item) => (
          <tr className="config-property-validity-detail" key={`${item.id}:detail`}>
            <td colSpan={3}>
              <div
                className="property-validity-content"
                style={{ "--config-depth": depth } as React.CSSProperties}
              >
                <ValidityDetails
                  item={item}
                  onCheckConnectivity={onCheckConnectivity}
                />
              </div>
            </td>
          </tr>
        ))}
      {renaming || showDetails ? (
        <tr className={[
          "config-property-detail",
          removing ? "removing" : "",
        ].join(" ")}>
          <td colSpan={3}>
            <div
              className="property-detail-content"
              style={{ "--config-depth": depth } as React.CSSProperties}
            >
              <span className="property-path">
                {node.path.join(".") || "configuration"}
              </span>
              {renaming ? (
                <form
                  className="rename-form"
                  data-escape-cancel-layer
                  onSubmit={(event: FormEvent) => {
                    event.preventDefault();
                    void commit({
                      op: "renameConfig",
                      path: node.path,
                      newName: newName.trim(),
                    }).then((applied) => {
                      if (applied) setRenaming(false);
                    });
                  }}
                  ref={renameFormRef}
                >
                  <label>
                    <span>Configuration name</span>
                    <input
                      aria-label="Configuration name"
                      autoFocus
                      onChange={(event) => setNewName(event.target.value)}
                      pattern={renamePattern}
                      required
                      title={
                        renameMessage
                          ? `${renameMessage} Dependent workflow references will be updated.`
                          : "Dependent workflow references will be updated."
                      }
                      value={newName}
                    />
                  </label>
                  <button
                    disabled={
                      busy || !newName.trim() || Boolean(renameValidationProblem)
                    }
                    type="submit"
                  >
                    Apply rename
                  </button>
                  <button onClick={() => setRenaming(false)} type="button">
                    Cancel
                  </button>
                  {renameValidationProblem ? (
                    <p className="field-error" role="alert">
                      {renameValidationProblem}
                    </p>
                  ) : null}
                </form>
              ) : addingCommand ? (
                <CommandEditor
                  busy={busy}
                  commit={commit}
                  node={addingCommand}
                  onAdded={onSelectAdded}
                  onCancel={() => setAddingCommandId(null)}
                  onComplete={() => setAddingCommandId(null)}
                  parent={node}
                />
              ) : structured ? (
                <StructuredEditor busy={busy} commit={commit} node={node} />
              ) : null}
            </div>
          </td>
        </tr>
      ) : null}
      {node.externalRef && externalEditorOpen ? (
        <ExternalResourceEditor
          applyOperations={applyExternalOperations}
          busy={busy}
          draft={draft}
          node={node}
          onClose={closeExternalEditor}
          reportError={reportError}
        />
      ) : null}
    </>
  );
}


