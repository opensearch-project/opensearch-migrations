# ConfigEditor Anatomy

The configuration editor lets users edit the workflow configuration in the browser. It
lives in `migrationConsole/web/src/features/configuration/`, with
`ConfigEditor.tsx` (roughly 2,400 lines) as the component that ties the feature
together. This document is a guided tour for someone opening the feature with little
prior context. It explains what each module does, which behaviors the code is careful to
protect, and where the remaining large component could be divided further. It describes
the code as it exists today.

## Background

The editor is built around a model in which the user's unsaved changes live only in the
browser. That model is described in
[Workflow Manage Web Application](manageWebApplicationDesign.md), and the following
sections of that document are the most useful background for this one:

- [Why editing is browser-local](manageWebApplicationDesign.md#why-editing-is-browser-local)
  explains why edits are applied in the browser's memory instead of being sent to the
  server one at a time. It also explains why the server still checks everything again
  before saving or submitting: code running in a browser can be stale or out of sync, so
  the browser is never trusted as the final authority.
- [Configuration document](manageWebApplicationDesign.md#configuration-document)
  describes how the configuration is loaded and saved, how the server prevents one save
  from accidentally overwriting another, and what should happen when someone else saves
  the configuration while this editor is open. This component is the code that carries
  out those rules.
- [Revisions and concurrency](manageWebApplicationDesign.md#revisions-and-concurrency)
  defines the different version numbers ("revisions") that the system uses to detect
  stale data. This document refers to two of them in particular: the revision of the
  configuration saved on the server, and a counter the browser keeps for its own unsaved
  changes.
- [Details and configuration](manageWebApplicationDesign.md#details-and-configuration)
  describes how editing should feel to the user. In particular, making an edit never
  freezes the rest of the application, and the user can keep editing while a save is
  still in progress.

### Terms used in this document

A few terms come up repeatedly.

- **Edit model and `EditNode`.** The shared `config-edit-core` package reads the YAML
  configuration and turns it into a tree of `EditNode` objects. Each node represents one
  configuration field, or a group of fields, together with everything the editor needs to
  display it: its path in the configuration, its current value, its schema metadata (such
  as its label, description, allowed choices, and whether it is optional or an "expert"
  setting), and any validation problems. Turning YAML into this tree is called
  *projection*.
- **The draft.** The draft is the user's working copy of the configuration, including any
  changes that have not been saved yet.
- **The query cache.** The application uses TanStack Query (also known as react-query) to
  manage data. Its cache is an in-memory store, keyed by name, that any component can
  read from or write to. The draft is stored in this cache.
- **Committing an edit.** Committing means applying a single change, such as setting a
  field's value or removing a resource, to the draft.
- **Refs and memos.** These are two standard React tools that appear throughout the file.
  A *ref* (created with `useRef`) holds a value that persists across renders but does not
  cause the screen to update when it changes; the editor uses refs for bookkeeping. A
  *memo* (created with `useMemo`) is a value that React recalculates only when its inputs
  change; the editor uses memos to derive what to display from the draft.
- **Remounting.** When React *remounts* a component, it throws away the component and any
  state the component was holding, and creates a fresh copy. React does this whenever the
  component's `key` changes.

Code is referred to by function and variable name throughout, because names are stable
and easy to search for. Where line numbers appear, they are approximate and will drift as
the file changes.

## How the feature is organized

The feature is split across a few modules, each with one kind of code.

### 1. Helper functions for the edit tree (`editNodeTree.ts`)

This module holds about 40 ordinary functions. Each one takes nodes from the edit
model and computes something from them. They fall into a few groups:

- **Navigating the tree**, for example finding a node by its ID (`findNode`), finding a
  node's parent (`findParent`), listing a node's children (`nodeChildren`), and finding
  the section of the configuration that contains a node (`editScope`).
- **Deciding which nodes appear as table rows.** The editor shows the configuration as an
  expandable table. Functions such as `treeRows`, `visibleNode`, `initialExpanded`, and
  `shouldAutoExpand` decide which nodes are visible as rows, given what is expanded and
  whether optional and expert fields are currently shown.
- **Producing names and labels**, for example the display name of a field (`fieldName`),
  the tooltip describing how a field has changed (`draftChangeTitle`), and the list of
  resources that can be renamed (`resourceRenameOptions`).
- **Checking for validation problems**, for example whether a node or any of its
  descendants has an error (`nodeHasValidationError`), or whether the user has entered a
  value anywhere beneath a node (`nodeTreeHasAuthoredValue`).
- **Reading schema hints**, such as the allowed choices for a field (`hintOptions`) or its
  example values (`hintExamples`).

None of these functions use React, store any state, or have side effects. They simply
take inputs and return results. The module also holds the helpers that apply add and
rename commands (`runAddCommand`, `nextCollectionIndex`).

### 2. Editor components for individual fields (`editors/`)

The `editors/` directory holds six React components. `editors/valueEditors.tsx` has the
five that each edit one kind of value:

- `ScalarEditor` edits text and numbers;
- `BooleanEditor` edits true/false settings;
- `UnionEditor` lets the user pick among alternative shapes for a field, for example
  between different authentication methods;
- `CommandEditor` is the small form for adding a new entry, such as a new cluster or a
  new item in a list, and asks the user for the entry's name when the schema requires
  one;
- `StructuredEditor` edits an object or list field as JSON text, for fields whose
  contents the table does not break down into individual rows.

The sixth, `editors/ConfigPropertyRow.tsx`, is the largest at about 780 lines. It renders
one complete row of the configuration table. It chooses the right editor for the row's field and
surrounds it with the field's documentation, its badges (such as "optional" or
"changed"), information about where its value came from, and any validation messages.

All six components receive everything they need from their parent through props,
including a `commit` function to call when the user makes a change. None of them read or
store the draft themselves. This keeps them independent of the rest of the feature.

### 3. The draft session (`draftSession.ts`)

Every read and write of the draft in the query cache goes through this module: the
shared `useBrowserDraft` query, the ordered commit queue, raw-YAML replacement, saving
with the raced-edit replay, revert, discard, and the policy for configuration saved
elsewhere. Because it is the only writer, the rules that protect unsaved edits are
enforced in one place. The pure draft transitions it applies live in `browserDraft.ts`.

### 4. The `ConfigEditor` component (`ConfigEditor.tsx`, about 2,400 lines)

The `ConfigEditor` component ties everything together. It drives the editing session
through `draftSession.ts` and keeps the presentation state around it: problem banners,
the raw-YAML text field, dialogs, and which fields have uncommitted text. It works out
which part of the configuration is being edited and which rows to show. It runs the
animations that make rows slide, appear, and disappear smoothly. Most of the rest of
this document describes this component and the session it drives.

## The editing session

The code that manages the editing session is the most important part of the editor to
understand, because a mistake here can make a user's work disappear without warning.

### Where the draft lives

The draft is a single `BrowserConfigDraft` object stored in the query cache under the key
`BROWSER_CONFIG_DRAFT_QUERY_KEY`. There is only ever one editing session in a page, so
there is only one key.

The draft is never modified in place. Each kind of change, such as applying an edit,
recording a successful save, reverting, or marking the draft as out of date, is a
function in `browserDraft.ts` that takes the current draft and returns a new one. These
functions do not use React or make network calls, so they can be tested on their own in
`browserDraft.test.ts`. `draftSession.ts` decides when each function runs and is the
only module that stores results back in the cache; `ConfigEditor` calls it and keeps
only presentation state.

### What the draft contains

The draft holds several related pieces of information:

- `config` is the configuration as a JavaScript object, and `rawDocument` is the same
  configuration as YAML text.
- `savedRawDocument` is the YAML as it was when it was last saved. The draft's `dirty`
  flag is true whenever `rawDocument` differs from `savedRawDocument`, which means the
  draft contains unsaved changes.
- `persistedRevision` is the server's version number for the saved configuration that
  this draft started from. It is sent along with every save, so that the server can tell
  whether anyone else has saved in the meantime.
- `draftRevision` is a version number that the browser increases every time the draft
  changes. It looks like `browser:<persistedRevision>:<n>`. Code that starts an
  asynchronous task, such as a save, can compare `draftRevision` before and after the
  task to find out whether the user changed anything while it was running.
- `baseStale` and `remotePersistedRevision` record that someone else saved the
  configuration after this draft was loaded, so the draft is now based on an out-of-date
  version.
- `baseEditState` is the edit model for the last-saved configuration. The editor compares
  each field against it to decide which fields to mark as changed.
- `unifiedSchema` is the JSON schema that the browser uses to validate the configuration
  locally as the user types.

The `dirty` flag only covers changes that have already been committed to the draft. A
user can also have typed into a text field without committing yet, because text fields
commit only when they lose focus. The editor tracks those fields separately in
`locallyEditedIds`, which the text editors update through their `onLocalDirtyChange`
callback. The combined value `hasLocalEdits` is true when any field has uncommitted text
or when the raw YAML editor (described below) has uncommitted changes. Code that asks
"does the user have unsaved work?" therefore checks both `dirty` and `hasLocalEdits`. For
example, while either is true, the editor registers a `beforeunload` handler so that the
browser warns the user before they close or reload the page.

### Applying edits in order

Every edit to the structured configuration goes through a single function,
`commitDraftOperation` in `draftSession.ts` (the editor wraps it as `commit`). Instead
of writing to the cache right away, it places each edit in a queue: module state holding
the promise for the edit currently being applied. Each new edit waits for the previous one to finish
before it starts, and it is skipped if the previous edit failed. This guarantees that
edits are applied one at a time, in the order the user made them.

The ordering matters because edits often arrive almost simultaneously. Suppose a user
types a value into a text field and then immediately clicks Save. Clicking the button
takes focus away from the text field, which commits the typed value, and at nearly the
same moment the button's click handler starts the save. The queue makes sure the typed
value reaches the draft before the save reads it.

That guarantee only works if code that reads the draft waits its turn. **Any code that
needs the final state of the draft must call `waitForPendingCommit()` before reading the
cache.** The `save`, `openSubmitReview`, `finishExit`, and `close` functions all do this.
A new feature that reads the cache without waiting could save or validate a version of
the draft that is missing the user's most recent keystroke.

### When an edit is rejected

An edit can be rejected, for example when the requested change is not valid for the
configuration. When that happens, the field has to reset itself to its previous value.

Normally a field shows the new value because a successful edit increases the draft's
`draftRevision`. `ConfigPropertyRow` wraps each field's editor in an element whose key
includes that number, so React remounts the editor and it starts fresh with the new
value. A rejected edit does not change the revision, so nothing remounts the field.
Unless the field resets itself, it keeps showing the value the user entered, even though
that value was never applied. `BooleanEditor` and `UnionEditor` contain explicit code to
reset themselves for this reason.

### Saving, including edits made during a save

The `persistBrowserDraft` function saves the draft. It sends the draft's YAML
(`rawDocument`) to the server through `saveConfigurationDocument`, along with the
`persistedRevision` the draft started from.

The server uses that revision to protect against overwriting someone else's work. The
saved configuration is stored in a Kubernetes ConfigMap, and Kubernetes gives every
object a `resourceVersion` that changes whenever the object is updated. The server tells
Kubernetes to apply the save only if the ConfigMap's version still matches the one the
draft started from. If someone else saved in the meantime, the versions no longer match,
and the save fails with HTTP status 409 (Conflict) instead of replacing their changes.
This technique is called an *optimistic lock*: rather than locking the configuration
while someone edits it, the system checks for conflicts at the moment of saving.

Because the editor never blocks editing during a save, the user may keep typing while the
save request is still on its way to the server. The editor has to make sure those newer
edits are not lost when the save completes. To do that, `persistBrowserDraft` reads the
draft again after the server responds and passes three things to
`acknowledgeSavedBrowserConfigDraft`: the document the server saved, the draft as it was
when the save started, and the draft as it is now. That function then handles one of two
cases:

- If the user made no changes during the save, which it detects by comparing the
  `draftRevision` values, it creates a fresh, clean draft from the saved document.
- If the user did make changes, it treats the saved document as the new starting point
  and then reapplies the current YAML on top of it. The user's newer edits are preserved
  as unsaved changes, based on the version that was just saved.

This is the most subtle logic in the editing session. The rule it protects is that **edits
made while a save is in progress must survive the save.** The tests in
`browserDraft.test.ts` cover this behavior.

### Repairing YAML that the editor cannot display

Occasionally the saved YAML cannot be turned into the structured edit model at all, for
example if it was edited by hand into a shape the schema does not recognize. In that
case the edit model is marked as being in raw mode (its `provenance.mode` is `"raw"`), and
instead of the configuration table, the editor shows a plain text area where the user can
fix the YAML directly.

The text area keeps its own record of whether it has unsaved changes, in `rawYamlDirty`.
That record is separate from the draft until the editor folds the text into it. Before
saving, submitting, or saving on exit, the editor calls `checkRawYaml`, which runs the
text through `replaceBrowserConfigYaml` to produce an updated draft. That is why `save`,
`openSubmitReview`, and `finishExit` all check `rawYamlDirty` first. If they skipped this
step, they would save the draft without the user's latest text changes.

### When someone else saves, and reverting

Another browser tab, or someone using the command-line tools, can save the configuration
while this editor is open. The server announces every save by sending the browser a
"configuration-saved" event over its server-sent event stream, which is a connection the
server uses to push updates to the browser as they happen. The handler for that event in
`App.tsx` delegates to `acknowledgeExternalConfigurationSave` in `draftSession.ts`, which
never replaces a loaded draft while the user is editing. Even a draft with no committed
changes may sit behind a focused field holding text the user has not committed yet, so
replacing it could still lose work. Instead, the draft is only marked as out of date,
using `markBrowserConfigDraftStale`.

While the draft is out of date, the editor will not save or submit it, but the user can
keep editing. The editor fetches the newly saved document for comparison (the
`comparisonDocumentKey` query) and shows a field-level summary of what changed remotely,
computed by `savedFieldChanges` in `browserDraft.ts` from the two saved YAML documents.
The banner offers a "Reload saved version" button; reloading is guarded by a
confirmation when there is unsaved work, and it loads exactly the document that was
compared. If an even newer save arrives after the comparison was shown, `revert()`
detects the changed remote revision and declines, and the banner updates to the newer
comparison.

The Refresh button in the application header follows the same principle. It refreshes
the runtime state, and in edit mode it additionally fetches the saved document to run
the same comparison a save notification would — it never rebuilds the draft over the
user's edits.

The `revert()` function discards the user's local changes in one of two ways, after a
confirmation whenever there is unsaved work. If the draft is still based on the current
saved version, it rebuilds the draft from `savedRawDocument` without contacting the
server. If the draft is out of date, it rebuilds the draft from the fetched comparison
document.

The rule behind all of this is that **any code that writes to the draft must either keep
the user's unsaved changes or be a discard that the user explicitly asked for.** The
editor has no undo, so changes that are silently overwritten cannot be recovered.

### Submitting exactly what was reviewed

A draft is never submitted directly. When the user asks to submit, `openSubmitReview`
first saves the draft. It then records the revision the server assigned to that save in
`submitPersistedRevision` and opens `SubmitConfigDialog` with that revision. The dialog
shows the user a review of the changes, and both the review and the final submission
include the revision. If the saved configuration changes between the review and the
submission, for example because someone else saved, the server rejects the submission.
This guarantees that what gets deployed is exactly what the user reviewed.

## How the editor connects to the rest of the application

`ConfigEditor` is displayed by the application shell, `App.tsx`, and only while the user
is editing. The two components cooperate in a few ways, and these connections are where
the code is most tightly coupled.

### The header buttons

While the user is editing, the application header shows Connectivity, Revert, Save,
Save and submit, and Exit editing buttons. All five are rendered by `ConfigEditor`.
Because the header belongs to `App`, the editor uses a React *portal*, which lets a
component render elements into a different part of the page than where the component
itself sits. The editor renders the buttons into the header element that `App` passes to
it as `globalActionsTarget`; that element is styled with `display: contents`, so the
buttons lay out as if they were the header's own children.

Exit has to work no matter what state the editor is in, so the editor renders the
Save and submit and Exit buttons in all of its states, including while the draft is
still loading and after loading has failed. Inside the editor, `close()` leaves edit
mode immediately if the draft never finished loading, because in that case there is
nothing to save or discard. One state remains where the editor cannot render anything:
`ConfigEditor` is loaded lazily, so while its code is still downloading, `App`'s
Suspense fallback portals a plain Exit button into the same header slot that leaves
edit mode directly.

### Adding and renaming resources

Adding and renaming resources work in the opposite direction. These actions start in the
resource tree, which `App` owns, but they have to change the draft, which the editor owns.
So the editor gives `App` an object with `add` and `rename` methods through the
`onResourceAddsReady` prop. Those methods call into the editor through the
`resourceAddRequest` and `resourceRenameRequest` refs. The editor reassigns these refs every
time it renders, so the methods always work with the editor's current state.

### One module writes to the draft

`draftSession.ts` is the only module that writes the draft into the query cache. The
code paths that need to change the draft all call it:

- `ConfigEditor`, when the user commits edits, saves, reverts, or exits;
- the "configuration-saved" event handler in `App`, which delegates to
  `acknowledgeExternalConfigurationSave`; and
- the shared `useBrowserDraft` query, when the draft is first loaded and when it is
  deliberately reloaded.

Because every write goes through one module, the rules in the previous section are
enforced in one place, and a new feature cannot bypass them without being visible in
`draftSession.ts`.

### Showing draft changes in the resource tree

While the user is editing, the resource tree on the left side of the application reflects
the draft, not just the configuration saved on the server. The `editProjection.ts` and
`resourceAdds.ts` modules combine the resources described by the draft with the resources
observed in the cluster. As a result, a resource the user has just added, renamed, or
removed appears that way in the tree immediately, before anything has been saved.

When the user creates a new resource, the editor also tries to take them straight to it
and place the cursor in its name field or its first editable field. Navigation is handled
by `App`, so the editor cannot do this immediately. Instead, it records what it intends to
do in `pendingCreatedTarget`, `autoRenameTarget`, and `autoFocusFieldTarget`, and finishes
the job once `App` has navigated to the new resource.

## What the editor shows: scope and derived values

The editor always shows one part of the configuration at a time, called the *scope*. The
scope can be a single resource, a nested definition within a resource, or the entire
workflow configuration (the target named `edit:workflowConfiguration`). The
`activeTargetId` state records which scope is selected.

Almost everything the editor displays is calculated from two inputs, the draft and the
selected scope, through a series of memos that build on one another:

1. `target` is the node the user selected.
2. `scope` is the section of the configuration that contains that node.
3. `renderedScope` and `scopedNodes` are the part of the scope that is actually displayed.
4. `rows` is the final, flattened list of table rows to show, taking expansion into
   account.

Several other memos calculate additional information from the same inputs: the "add"
actions available in the current scope (`scopeCommands`), the other resources that refer
to the current one (`usedIn`), the choices offered when adding or renaming resources
(`resourceAddOptions` and `resourceRenames`), and the information shown in the validity
dashboard, which comes from `connectivityChecks.tsx` and `environmentDiagnostics.ts`.

These calculations have no side effects, so they could be moved out of the component and
tested on their own. However, because each step uses the results of earlier steps, they
would need to be moved together.

### Expanded and collapsed rows

The editor stores which rows are expanded in a set held in component state. Several refs
help it remember context between updates:

- `manuallyCollapsedIds` remembers the rows the user collapsed, so that later updates do
  not expand them again against the user's wishes.
- `knownExpansionIds` and `expansionScope` let the editor tell when the user has moved to
  a different scope, and when a node has gained new children since the last update.

An effect, which is React code that runs after rendering, applies a consistent policy
using that information. When the user moves to a different scope, it resets expansion to
the default for that scope. Otherwise, it keeps the rows the user has expanded, and it
automatically expands any node that has gained new children so the user can see what was
added, unless the user deliberately collapsed that node. Optional and expert fields follow
some additional rules, so that sections of rarely used settings do not open unexpectedly.

## Animations and visual continuity

About 30 refs in the component exist only to make the table move smoothly and keep the
user's place on screen. None of them affect the configuration itself. If someone wanted to
separate one self-contained piece out of the component first, this group would be a good
candidate. The table below groups these refs by what they do.

| Refs and helpers | What they do |
| --- | --- |
| `rowElements`, `flipTops`, `flipScope`, `activeFlipCount`, `measureRowTops` | These make rows slide to their new positions when the layout changes, instead of jumping. The technique is known as FLIP (First, Last, Invert, Play): the editor records where each row was before the change, measures where it ended up afterward, and animates each row across the difference. The animation is skipped when the user changes scope or has asked their system to reduce motion. A ResizeObserver, which reports when an element changes size, keeps the recorded positions current between animations. |
| `removingIds` and `removingClaims`, `collapsingIds` and `collapseTransitions`, `optionalTransition`, `expertTransition`, `insertedIds` and `insertedTimer`, `transitionTimers`, `beginRowExit` and `cancelRowExit` | These animate rows appearing and disappearing. When a row is about to disappear, the editor keeps it on screen for `ROW_TRANSITION_MS` (220 milliseconds) while it fades out, and only then makes the change that actually removes it. A row can be disappearing for two reasons at the same time, for example because its parent is collapsing and optional fields are being hidden, so the editor counts how many reasons each row has in `removingClaims` and only removes the row when the count reaches zero. For the same reason, the `renderOptional` and `renderExpert` settings deliberately change a moment after the visible checkboxes (`showOptional` and `showExpert`), which gives hidden rows time to animate away. |
| `pendingScrollTop`, `pendingRowAnchor` | These keep the user's scroll position steady when rows are removed or the draft changes, so the content the user was looking at does not jump. |
| `knownRowIds`, `skipNextRowTracking` | These detect rows that have just appeared, so the editor can highlight them briefly and draw the user's attention to them. |
| `pinnedContext`, `pinUpdateFrame`, `configTablePanelRef` | As the user scrolls down a long table, these keep the parent rows of the visible content pinned at the top of the table, similar to the sticky headers in many code editors. The pinned rows are recalculated once per animation frame while scrolling. |

The editing session never reads any of this state. The only rule that runs in the other
direction is about timing. Because a disappearing row is only actually removed after its
animation finishes (in the `complete()` callback passed to `beginRowExit`), **other code
must never assume that a row disappears the instant it is removed.**

## Dialogs owned by the editor

The editor displays several dialogs and forms, which are rendered at the end of the
component:

- **The exit prompt** appears when the user tries to leave edit mode with unsaved changes.
  It offers three choices: save and exit, discard the changes and exit, or continue
  editing. The `exitPromptOpen` state controls whether it is shown, and `finishExit`
  carries out the user's choice.
- **The removal confirmation** appears when the user removes a resource. It lists the
  other resources that depend on the one being removed, which it calculates with the
  `configRemovalImpact` function from `config-edit-core` (imported into this file as
  `localConfigRemovalImpact`). The user can either delete those dependent resources as
  well, or keep them and clear their references to the removed resource. The
  `pendingRemoval` state controls this dialog.
- **The submit dialog**, `SubmitConfigDialog`, shows the review of changes and submits the
  configuration. It opens when `confirmSubmit` is set and is tied to the saved revision in
  `submitPersistedRevision`, as described in
  [Submitting exactly what was reviewed](#submitting-exactly-what-was-reviewed).
- **The connectivity dialog**, `ConnectivityDialog`, shows the results of checking whether
  the configured source cluster, target cluster, and snapshot repository can be reached.
- **The rename form** lets the user rename the resource being edited directly from the
  editor's title.

These dialogs and forms use the `useEscapeCancel` hook to handle the Escape key. When
several of them are open at once, pressing Escape closes only the one that appears last
on the page, rather than all of them.

## Rules any restructuring must preserve

Anyone changing or reorganizing this component needs to keep the following behaviors
intact. Each rule is explained in more detail in the section linked after it.

1. **Wait for pending edits before reading the draft.** Saving, submitting, and leaving
   edit mode must call `waitForPendingCommit()` before reading the draft. Otherwise they
   could act on a draft that is missing the user's most recent edit. See
   [Applying edits in order](#applying-edits-in-order).
2. **Include raw YAML changes before saving.** When the user is repairing YAML in the
   text area, saving, submitting, and saving on exit must first fold the text into the
   draft by calling `checkRawYaml`. Otherwise the user's text changes would be left out.
   See [Repairing YAML that the editor cannot display](#repairing-yaml-that-the-editor-cannot-display).
3. **Keep edits made during a save.** If the user edits while a save is in progress, those
   edits must be reapplied on top of the newly saved version by
   `acknowledgeSavedBrowserConfigDraft`, not lost. See
   [Saving, including edits made during a save](#saving-including-edits-made-during-a-save).
4. **Never silently discard unsaved changes.** No code may overwrite a loaded draft
   while the user is editing unless the user asked to discard it. When someone else
   saves, the draft is marked as out of date rather than replaced — even a draft with no
   committed changes, since a focused field can hold uncommitted text — and it cannot be
   saved or submitted until the user reloads the compared version. See
   [When someone else saves, and reverting](#when-someone-else-saves-and-reverting).
5. **Submit only what was just saved and reviewed.** A draft with unsaved changes is
   always saved before the review opens, and the submission is tied to the revision from
   that save. See [Submitting exactly what was reviewed](#submitting-exactly-what-was-reviewed).
6. **Reset a field when its edit is rejected.** A field whose edit was rejected must reset
   its own displayed value, because React only rebuilds the field after a successful
   edit. See [When an edit is rejected](#when-an-edit-is-rejected).
7. **Exit must always work.** The user must be able to leave edit mode from any state,
   including while the draft is still loading and after loading has failed. See
   [The header buttons](#the-header-buttons).
8. **Respect the user's collapsed rows.** Rows the user collapsed must stay collapsed when
   the data updates, while newly added content must still be expanded so the user can see
   it. See [Expanded and collapsed rows](#expanded-and-collapsed-rows).
9. **Clean up cancelled animations.** A disappearing row is removed only after its
   animation finishes. Any code that cancels one of these animations must also cancel its
   timer and release its claim on the row, or the row can be left in a half-removed
   state. See [Animations and visual continuity](#animations-and-visual-continuity).

## Where `ConfigEditor.tsx` could be divided further

The following observations describe natural boundaries in the remaining component for
anyone who wants to continue splitting it. They are observations, not a plan.

- **The animation code could become its own hook.** The animation refs only interact with
  the rest of the component through the list of rows and the row elements on the page.
  They could be moved into a hook such as `useRowAnimation`, which would expose a small set
  of functions: starting a row's exit animation (`beginRowExit`), cancelling it
  (`cancelRowExit`), preserving the scroll position (`retainScrollPosition`), and
  registering each row's element. Note that the test environment cannot measure layout,
  so this area has the least test coverage and changes to it need to be checked by hand
  in a real browser.
- **The scope and row calculations should move together.** These calculations have no
  side effects and could be tested on their own, but each step depends on the ones before
  it, so they would need to be moved as a single unit.
- **The add and rename controller still passes through refs.** Resource add and rename
  requests reach the editor through an object registered via `onResourceAddsReady`,
  backed by refs the editor reassigns on every render. The same approach that moved the
  header buttons into the editor, or a session-level store, could retire this last
  registration seam.

## Tests that protect this behavior

The integration tests in `migrationConsole/web/src/app/App.test.tsx` exercise the behavior
described in this document from start to finish. They use msw (Mock Service Worker) to
stand in for the server, so the full flows of editing, saving, submitting, and handling
someone else's changes can run without a live cluster. These tests are the main safety
net for any change to this component.
