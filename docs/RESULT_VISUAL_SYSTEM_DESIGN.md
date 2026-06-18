# System-Generated Result Visual System Design

## Purpose

Unify the visual treatment of system-generated results across the application without changing
feature behavior, loading behavior, layout density, or interaction structure. The selected visual
direction is a lightly accent-tinted result surface that works in both light and dark themes.

This design turns the existing optimized typography and theme palette into an application-wide
semantic contract. It replaces scattered component-level color and font choices with shared result
roles while preserving the current compact interface.

## Requirements

- Apply one coherent visual system to every system-generated result surface.
- Support light and dark themes through existing theme state and semantic color variables.
- Use the content font for generated prose, summaries, and descriptive text.
- Keep interface and monospaced fonts for tables, status values, identifiers, prompts, and code.
- Exclude navigation, menus, settings, inputs, buttons, loading shells, and purely operational
  status interfaces.
- Do not change padding, margin, gap, dimensions, line height, wrapping behavior, or scroll
  behavior.
- Do not change data flow, requests, caching, polling, streaming, state transitions, event
  handlers, task behavior, media loading, or conditional rendering.
- Add no request, asynchronous initialization, provider, context, hook, dynamic import, runtime
  scan, or additional loading state.

## Rejected Approaches

### Change the global panel style

Changing the global panel class would be short, but it would also restyle navigation, settings,
forms, and operational controls. That conflicts with the required scope and makes the result role
indistinguishable from the interface role.

### Restyle each component independently

Independent component edits would reproduce the existing drift. They would lack a shared contract,
make theme behavior inconsistent, and leave future result surfaces without an obvious standard.

## Architecture

The visual system has three layers:

1. **Theme semantics.** Existing light and dark theme variables remain the source of color truth.
   New result variables define only role and opacity; they derive their actual color from the
   existing accent, panel, edge, and text variables.
2. **Result primitives.** Shared static classes describe a result surface, prose content, and
   structured content. These classes contain no layout rules.
3. **Explicit consumers.** Result-producing views opt into the appropriate primitive. Generic
   interface panels do not inherit result styling implicitly.

This boundary prevents menu and interface surfaces from changing while giving every generated
result the same theme-aware treatment.

## Theme Tokens

The dark theme uses a subtle accent wash over the existing panel color. The light theme uses the
same composition with a lower accent opacity so the surface remains restrained and readable.

The token contract is:

- `--result-accent-opacity`: theme-specific strength of the accent wash.
- `--result-panel-opacity`: theme-specific panel contribution.
- `--result-text`: alias of the existing primary readable text channel.
- `--result-heading`: alias of the existing strongest text channel.
- `--result-muted`: alias of the existing secondary text channel.
- `--result-edge`: alias of the existing edge channel.

The implementation must not introduce a second independent palette. Theme changes continue to be
resolved by the root theme class before the application renders.

## Result Primitives

### `result-surface`

Owns only the generated-result background and compatible border color. Its background is a subtle
vertical blend of the current accent and panel tokens. It must not set padding, margin, gap,
radius, dimensions, display, overflow, or positioning.

### `result-content`

Owns the content font and generated prose colors. It is used for narrative text, long-form model
answers, story bibles, chapter prose, outlines, summaries, and descriptive generated copy. Existing
heading and muted-text hierarchy remains, but colors resolve through result semantic variables.

### `result-structured`

Owns the interface font and structured result colors. It is used for generated tables, event rows,
status values, identifiers, labels, and compact metadata. Prompt and code regions keep the existing
monospaced font inside the structured result surface.

The primitives may be combined. For example, a generated chapter card uses `result-surface` on the
existing card and `result-content` on its prose region, while its metadata row uses
`result-structured`.

## Consumer Inventory

### Included

- Agent final responses and other durable generated answer content.
- Story bible content, chapter outlines, chapter prose, chapter summaries, and event results.
- Script workspaces and episode scripts.
- Generated production plans, asset lists, storyboard tables, storyboard panels, and video-track
  content.
- Generated asset descriptions, prompts, derived-asset result descriptions, and generated media
  result frames where the caller identifies the media as output.
- Generated canvas node content, storyboard descriptions, and prompt previews.

### Excluded

- Main navigation, project navigation, tabs, menus, and page framing.
- Settings, model selection, usage reporting, and connection indicators.
- Inputs, editors while in edit mode, buttons, chips used only as controls, and popovers.
- Task management tables and operational task-state controls.
- Loading shells, skeletons, empty states, errors, and transient execution/reasoning disclosures.
- Reference media and user-provided source content that are not generated outputs.

Shared components must not be restyled globally when they serve both included and excluded roles.
The result role is applied by the call site or through an optional styling-only role that does not
change data or behavior.

## Migration Strategy

1. Add theme token and primitive contract tests before changing styles.
2. Add the semantic variables and static result primitives to the existing global theme sheet.
3. Migrate the central long-form renderer so all durable generated documents receive consistent
   typography without duplicating element rules.
4. Migrate explicit result consumers by domain: Agent, Novel, Script, Production, Assets, and
   Canvas.
5. Keep shared mixed-role components neutral; opt in only at generated-output call sites.
6. Run a source audit for legacy gray backgrounds and interface-font overrides inside the included
   result consumers.
7. Verify both themes and compare layout class contracts to prove density did not change.

No migration step may alter component state, request code, query configuration, event handlers,
mutation behavior, loading boundaries, or markup nesting solely to obtain the visual effect.

## Loading and Performance Invariants

- Reuse the existing local font files and existing font-display behavior.
- Add no font file and do not change font loading order.
- Resolve result colors entirely through static CSS variables.
- Add no client-side theme calculation or post-render class assignment.
- Preserve all current loading files, progressive panels, streaming behavior, polling intervals,
  cache policy, pre-warming, and media loading paths.
- Add no wrapper element, provider, context, hook, or conditional branch.
- Preserve the current rendered dimensions and scroll containers.

These invariants make the visual system a paint-only change. It has no new application-level work
before or after first render.

## Conflict Prevention

- Semantic result classes are the only supported entry point for generated-result backgrounds and
  fonts.
- Result primitives contain no spacing or structural declarations.
- Mixed-role shared components stay neutral by default.
- Theme aliases derive from the existing palette, so light and dark mode cannot diverge into
  unrelated colors.
- Tests identify core result consumers that lose their semantic role or reintroduce old gray
  background classes.
- Architecture documentation records the distinction between interface surfaces and result
  surfaces for future development.

## Verification

### Automated

- Theme contract test: light and dark token definitions exist and result primitives consume them.
- Typography contract test: prose uses the content font; structured content keeps the interface
  font; prompt and code regions keep the monospaced font.
- Density contract test: result primitives contain no spacing, sizing, layout, or line-height
  declarations.
- Coverage contract test: core Agent, Novel, Script, Production, Assets, and Canvas consumers opt
  into result semantics.
- Exclusion contract test: navigation, settings, forms, tasks, and loading shells do not receive
  result semantics.
- Existing unit tests, type checks, and production build remain green.
- Full repository validation is the final automated gate.

### Visual

Inspect representative generated results in both light and dark themes:

- Agent final answer.
- Story bible and chapter prose.
- Chapter event table.
- Script workspace.
- Production plan and storyboard output.
- Asset prompt and generated media result.
- Canvas generated node.

For each surface, verify font role, text hierarchy, accent-tinted background, border compatibility,
unchanged density, unchanged scroll behavior, and unchanged interactions.

## Acceptance Criteria

The work is complete only when:

1. Every included generated-result category uses the shared semantic system.
2. Light and dark themes both present a coherent accent-tinted result surface.
3. Prose and structured content follow the confirmed font-role split.
4. No excluded interface category is unintentionally restyled.
5. No spacing, dimensions, loading behavior, or feature logic changes appear in the implementation
   diff.
6. Contract tests, existing tests, type checks, build, and full repository validation pass.
7. Architecture and change documentation explain the reason, scope, and future design rule.
