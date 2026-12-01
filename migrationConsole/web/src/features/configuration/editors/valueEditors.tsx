import {
  useEffect,
  useRef,
  useState,
} from "react";
import {
  Check,
  LoaderCircle,
  X,
} from "lucide-react";

import {
  type EditNode,
  type EditOperation,
} from "@opensearch-migrations/config-edit-core";
import { useEscapeCancel } from "../../../hooks/useEscapeCancel";
import { fieldValidationProblem } from "../fieldValidation";
import { useParkedState } from "../parkedDraft";
import {
  resourceAddPlacement,
} from "../resourceAdds";


import {
  fieldName,
  hintExamples,
  hintOptions,
  hintRecord,
  regex101Url,
  runAddCommand,
  scalarString,
} from "../editNodeTree";

export function ScalarEditor({
  node,
  commit,
  busy,
  hasReferenceCreationAction,
  onLocalDirtyChange,
  showDocumentation,
}: Readonly<{
  node: EditNode;
  commit: (operation: EditOperation) => Promise<boolean>;
  busy: boolean;
  hasReferenceCreationAction: boolean;
  onLocalDirtyChange: (dirty: boolean) => void;
  showDocumentation: boolean;
}>) {
  const name = fieldName(node);
  const authoredValue = scalarString(node.value);
  const options = hintOptions(node);
  const examples = hintExamples(node);
  const hint = hintRecord(node.inputHint);
  const isReference = hint.kind === "reference";
  const allowCustom = hint.allowCustom === true;
  const referenceUnavailable = (
    isReference && !allowCustom && options.length === 0
  );
  const usesImplicitReferenceDefault = (
    referenceUnavailable
    && !hasReferenceCreationAction
    && typeof hint.emptyMeansDefault === "string"
  );
  const noReferenceChoices = (
    referenceUnavailable
    && !usesImplicitReferenceDefault
    && !hasReferenceCreationAction
  );
  const readOnly = hint.readOnly === true;
  const generatedDefault = (
    node.valueDefaulted && !node.valueAuthored ? authoredValue : ""
  );
  const [value, setValue] = useParkedState(node.id, generatedDefault ? "" : authoredValue);
  const [applying, setApplying] = useState(false);
  const [focused, setFocused] = useState(false);
  const [validationProblem, setValidationProblem] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const autoSelectedReference = useRef("");
  const pattern = hintRecord(node.validation).pattern;
  const patternMessage = hintRecord(node.validation).message;
  const selectedOption = options.find(
    (option) => String(option.value) === (value || generatedDefault),
  );
  useEffect(() => {
    if (
      !isReference
      || allowCustom
      || options.length !== 1
      || value
      || generatedDefault
      || busy
      || applying
    ) {
      return;
    }
    const onlyOption = options[0];
    const selectionKey = `${node.id}:${String(onlyOption.value)}`;
    if (autoSelectedReference.current === selectionKey) return;
    autoSelectedReference.current = selectionKey;
    setValue(String(onlyOption.value));
    setApplying(true);
    void commit({
      op: "set",
      path: node.path,
      value: onlyOption.value,
    }).then((applied) => {
      if (!applied) {
        autoSelectedReference.current = "";
        setValue("");
      }
    }).finally(() => setApplying(false));
  }, [
    allowCustom,
    applying,
    busy,
    commit,
    generatedDefault,
    isReference,
    node.id,
    node.path,
    options,
    setValue,
    value,
  ]);

  if (referenceUnavailable && !value && hasReferenceCreationAction) {
    return null;
  }

  if (options.length > 0 && !allowCustom) {
    return (
      <div className="inline-choice-editor">
        <label>
          <span className="sr-only">{name}</span>
          <select
            aria-label={name}
            className={generatedDefault && !value ? "default-hint-input" : ""}
            disabled={busy || applying}
            onBlur={() => setFocused(false)}
            onChange={(event) => {
              const nextValue = event.target.value;
              const selected = options.find(
                (option) => String(option.value) === nextValue,
              );
              setValue(nextValue);
              if (!selected) return;
              setApplying(true);
              void commit({
                op: "set",
                path: node.path,
                value: selected.value,
              }).finally(() => setApplying(false));
            }}
            onFocus={() => setFocused(true)}
            value={value}
          >
            {value ? null : (
              <option disabled value="">
                {generatedDefault && !focused
                  ? `Default: ${authoredValue}`
                  : "<Select existing...>"}
              </option>
            )}
            {options.map((option) => (
              <option key={String(option.value)} value={String(option.value)}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        {applying ? <LoaderCircle className="spin inline-spinner" /> : null}
        {showDocumentation && selectedOption?.description
          ? <span className="inline-field-help">{selectedOption.description}</span>
          : null}
      </div>
    );
  }

  const syncValue = async () => {
    if (applying || referenceUnavailable || readOnly) return false;
    if (value === authoredValue || (generatedDefault && value === "")) {
      onLocalDirtyChange(false);
      return true;
    }
    if (inputRef.current && !inputRef.current.checkValidity()) {
      inputRef.current.reportValidity();
      return false;
    }
    if (node.valueType === "number" && value === "") return false;
    const operationValue = node.valueType === "number"
      ? Number(value)
      : value;
    setApplying(true);
    const applied = await commit({
      op: "set",
      path: node.path,
      value: operationValue,
    });
    setApplying(false);
    if (applied) onLocalDirtyChange(false);
    return applied;
  };

  return (
    <div className="inline-text-editor">
      <label>
        <span className="sr-only">{name}</span>
        <input
          aria-label={name}
          aria-busy={applying}
          className={generatedDefault && !value ? "default-hint-input" : ""}
          disabled={referenceUnavailable || readOnly || applying}
          list={options.length > 0 || examples.length > 0
            ? `${node.id}-choices`
            : undefined}
          onBlur={() => {
            setFocused(false);
            void syncValue();
          }}
          onChange={(event) => {
            const nextValue = event.target.value;
            setValue(nextValue);
            setValidationProblem(fieldValidationProblem(
              nextValue,
              typeof pattern === "string" ? pattern : undefined,
              typeof patternMessage === "string"
                ? patternMessage
                : undefined,
            ));
            onLocalDirtyChange(
              generatedDefault ? nextValue !== "" : nextValue !== authoredValue,
            );
          }}
          onFocus={() => setFocused(true)}
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            void syncValue();
          }}
          pattern={typeof pattern === "string" ? pattern : undefined}
          min={node.validation?.minimum}
          max={node.validation?.maximum}
          step={node.validation?.integer ? 1 : undefined}
          placeholder={!focused && generatedDefault
            ? generatedDefault
            : undefined}
          ref={inputRef}
          required={node.required === true && !generatedDefault}
          type={node.valueType === "number" ? "number" : "text"}
          value={value}
        />
        {options.length > 0 || examples.length > 0 ? (
          <datalist id={`${node.id}-choices`}>
            {options.map((option) => (
              <option key={String(option.value)} value={String(option.value)}>
                {option.label}
              </option>
            ))}
            {examples.map((example) => (
              <option key={example} value={example} />
            ))}
          </datalist>
        ) : null}
      </label>
      {applying ? <LoaderCircle className="spin inline-spinner" /> : null}
      {validationProblem ? (
        <p className="field-error inline-validation-help" role="alert">
          {validationProblem}
        </p>
      ) : null}
      {showDocumentation && selectedOption?.description
        ? <p className="field-help">{selectedOption.description}</p>
        : null}
      {usesImplicitReferenceDefault ? (
        <p className="field-help">
          {typeof hint.message === "string"
            ? hint.message
            : `A ${String(hint.emptyMeansDefault)} configuration will be provided.`}
        </p>
      ) : noReferenceChoices ? (
        <p className="field-error">
          {typeof hint.message === "string"
            ? hint.message
            : "No configured values are available for this reference."}
        </p>
      ) : typeof hint.emptyMeansDefault === "string" ? (
        <p className="field-help">
          Leaving this empty uses {hint.emptyMeansDefault}.
        </p>
      ) : null}
      {hint.kind === "javaRegex" ? (
        <div className="regex-help">
          {typeof hint.message === "string" ? <p>{hint.message}</p> : null}
          <a
            href={regex101Url(value, Array.isArray(hint.testStrings)
              ? hint.testStrings.map(String)
              : [])}
            rel="noreferrer"
            target="_blank"
          >
            Test this Java regular expression
          </a>
        </div>
      ) : null}
      {busy && !applying
        ? <span className="sr-only">Another draft update is processing</span>
        : null}
    </div>
  );
}


export function UnionEditor({
  node,
  commit,
  busy,
  onRevealChildren,
  showDocumentation,
}: Readonly<{
  node: EditNode;
  commit: (operation: EditOperation) => Promise<boolean>;
  busy: boolean;
  onRevealChildren: () => void;
  showDocumentation: boolean;
}>) {
  const name = fieldName(node);
  const variants = node.variants ?? [];
  const [value, setValue] = useState(scalarString(node.value));
  const [applying, setApplying] = useState(false);
  const selected = variants.find(
    (variant) => String(variant.value) === value,
  );
  return (
    <div className="inline-choice-editor">
      <label>
        <span className="sr-only">{name}</span>
        <select
          aria-label={name}
          disabled={busy || applying}
          onChange={(event) => {
            const nextValue = event.target.value;
            const previousValue = value;
            const next = variants.find(
              (variant) => String(variant.value) === nextValue,
            );
            setValue(nextValue);
            if (!next) return;
            onRevealChildren();
            setApplying(true);
            void commit({
              op: "set",
              path: node.path,
              value: next.value,
            }).then((applied) => {
              if (!applied) setValue(previousValue);
            }).finally(() => setApplying(false));
          }}
          value={value}
        >
          {variants.map((variant) => (
            <option key={String(variant.value)} value={String(variant.value)}>
              {variant.label}
            </option>
          ))}
        </select>
      </label>
      {applying ? <LoaderCircle className="spin inline-spinner" /> : null}
      {showDocumentation && selected?.description
        ? <span className="inline-field-help">{selected.description}</span>
        : null}
    </div>
  );
}


export function BooleanEditor({
  node,
  commit,
  busy,
}: Readonly<{
  node: EditNode;
  commit: (operation: EditOperation) => Promise<boolean>;
  busy: boolean;
}>) {
  const [checked, setChecked] = useState(node.value === true);
  const [applying, setApplying] = useState(false);
  return (
    <div className="inline-boolean-editor">
      <label>
        <input
          aria-label={fieldName(node)}
          checked={checked}
          disabled={busy || applying}
          onChange={(event) => {
            const next = event.target.checked;
            setChecked(next);
            setApplying(true);
            void commit({
              op: "set",
              path: node.path,
              value: next,
            }).then((applied) => {
              if (!applied) setChecked(!next);
            }).finally(() => setApplying(false));
          }}
          type="checkbox"
        />
        <span>{checked ? "Enabled" : "Disabled"}</span>
      </label>
      {applying ? <LoaderCircle className="spin inline-spinner" /> : null}
    </div>
  );
}


export function CommandEditor({
  node,
  parent,
  commit,
  busy,
  execute,
  onAdded,
  onCancel,
  onComplete,
}: Readonly<{
  node: EditNode;
  parent: EditNode | null;
  commit: (operation: EditOperation) => Promise<boolean>;
  busy: boolean;
  execute?: (name: string) => Promise<boolean>;
  onAdded: (nodeId: string, parentId: string | null) => void;
  onCancel: () => void;
  onComplete: () => void;
}>) {
  const requiresName = node.command?.requiresName !== false;
  const label = fieldName(node);
  const [name, setName] = useParkedState(node.id, "");
  const [validationProblem, setValidationProblem] = useState("");
  const pattern = hintRecord(node.validation).pattern
    ?? hintRecord(node.inputHint).pattern;
  const patternMessage = hintRecord(node.validation).message
    ?? hintRecord(node.inputHint).message;
  const resourceType = resourceAddPlacement(parent ?? node)
    ?.resourceType.toLocaleLowerCase() ?? "";
  const clusterObjectHelp = resourceType.includes("repository")
    ? (
        "Submitting this configuration can create this repository on the "
        + "source Elasticsearch/OpenSearch cluster."
      )
    : resourceType.includes("snapshot")
      ? (
          "Submitting this configuration can create this snapshot on the "
          + "source Elasticsearch/OpenSearch cluster."
        )
      : "";
  const formRef = useEscapeCancel<HTMLFormElement>(onCancel, busy);
  return (
    <form
      className="field-form inline-command-form"
      data-escape-cancel-layer
      onSubmit={(event) => {
        event.preventDefault();
        const trimmedName = name.trim();
        const currentProblem = fieldValidationProblem(
          trimmedName,
          typeof pattern === "string" ? pattern : undefined,
          typeof patternMessage === "string" ? patternMessage : undefined,
        );
        if (currentProblem) {
          setValidationProblem(currentProblem);
          return;
        }
        const operation = execute
          ? execute(trimmedName)
          : runAddCommand(
            node,
            parent,
            trimmedName,
            commit,
            onAdded,
          );
        void operation.then((applied) => {
          if (applied) onComplete();
        });
      }}
      ref={formRef}
    >
      {requiresName ? (
        <label>
          <span className="sr-only">{label} name</span>
          <input
            aria-label={`${label} name`}
            autoFocus
            onChange={(event) => {
              const nextName = event.target.value;
              setName(nextName);
              setValidationProblem(fieldValidationProblem(
                nextName,
                typeof pattern === "string" ? pattern : undefined,
                typeof patternMessage === "string"
                  ? patternMessage
                  : undefined,
              ));
            }}
            pattern={typeof pattern === "string" ? pattern : undefined}
            required
            type="text"
            value={name}
          />
        </label>
      ) : null}
      <button
        aria-label={`Create ${label}`}
        disabled={
          busy
          || Boolean(node.command?.blockedMessage)
          || (requiresName && !name.trim())
          || Boolean(validationProblem)
        }
        title={`Create ${label}`}
        type="submit"
      >
        <Check aria-hidden="true" />
      </button>
      <button
        aria-label={`Cancel creating ${label}`}
        disabled={busy}
        onClick={onCancel}
        title="Cancel"
        type="button"
      >
        <X aria-hidden="true" />
      </button>
      {requiresName ? (
        <p className="field-help naming-help">
          This name is an alias used by references and status views.
        </p>
      ) : null}
      {requiresName && clusterObjectHelp ? (
        <p className="field-help cluster-object-name-help">
          {clusterObjectHelp}
        </p>
      ) : null}
      {validationProblem ? (
        <p className="field-error inline-validation-help" role="alert">
          {validationProblem}
        </p>
      ) : null}
      {node.command?.blockedMessage
        ? <p className="field-help">{node.command.blockedMessage}</p>
        : null}
    </form>
  );
}


export function StructuredEditor({
  node,
  commit,
  busy,
}: Readonly<{
  node: EditNode;
  commit: (operation: EditOperation) => Promise<boolean>;
  busy: boolean;
}>) {
  const [value, setValue] = useParkedState(node.id,
    JSON.stringify(node.value ?? (node.valueKind === "array" ? [] : {}), null, 2),
  );
  const [parseError, setParseError] = useState("");
  return (
    <form
      className="field-form"
      onSubmit={(event) => {
        event.preventDefault();
        try {
          const parsed = JSON.parse(value) as unknown;
          setParseError("");
          void commit({ op: "set", path: node.path, value: parsed });
        } catch (error) {
          setParseError(error instanceof Error ? error.message : String(error));
        }
      }}
    >
      <label>
        <span>{fieldName(node)} JSON</span>
        <textarea
          aria-label={`${fieldName(node)} JSON`}
          onChange={(event) => setValue(event.target.value)}
          rows={9}
          value={value}
        />
      </label>
      {parseError ? <p className="field-error">{parseError}</p> : null}
      <button disabled={busy} type="submit">Apply structure</button>
    </form>
  );
}


