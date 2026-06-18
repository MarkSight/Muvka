# System-Generated Result Visual System Implementation Plan

> **For agentic workers:** Execute this plan task by task with test-driven development. Every
> production change follows a failing contract test, the smallest passing implementation, and a
> focused regression run. Checkbox steps are the source of progress truth.

**Goal:** Apply one theme-aware, lightly accent-tinted visual system to every system-generated
result without changing application logic, loading behavior, markup structure, or layout density.

**Architecture:** Extend the existing theme with result-role variables, expose three paint-only
semantic classes, and migrate explicit generated-output consumers by domain. Shared mixed-role
components remain neutral; included call sites opt in so navigation, settings, forms, tasks, and
loading surfaces are unaffected.

**Tech Stack:** TypeScript components, global utility CSS, local font assets, source-contract unit
tests, repository validation scripts.

---

## File Responsibility Map

- `apps/web/src/app/globals.css`: result theme variables and paint-only semantic primitives.
- `apps/web/src/app/resultVisualSystem.test.ts`: cross-cutting visual, density, scope, and loading
  contracts.
- `apps/web/src/components/MarkdownView.tsx`: canonical generated prose and structured markdown
  font roles.
- `apps/web/src/components/MarkdownEditor.tsx`: read-mode result surface; edit mode stays neutral.
- `apps/web/src/components/agent/AgentConversation.tsx`: final assistant-answer result surface;
  user messages and execution disclosures stay unchanged.
- `apps/web/src/app/p/[projectId]/novel/page.tsx`: bible, expanded chapter, memory, and event result
  consumers.
- `apps/web/src/app/p/[projectId]/production/page.tsx`: generated asset, storyboard, track, and
  preview result consumers.
- `apps/web/src/app/p/[projectId]/assets/page.tsx`: asset cards and generated-result preview.
- `apps/web/src/components/canvas/InfiniteCanvas.tsx`: generated node and inline final-answer result
  consumers; inspector and command bar stay unchanged.
- `docs/ARCHITECTURE.md`: enduring result-surface architecture and performance invariants.
- `CHANGELOG.md`: reason, scope, and compatibility summary.

No new runtime module, component wrapper, provider, hook, request, asset, or loading boundary is
created.

### Task 1: Establish theme tokens and paint-only result primitives

**Files:**
- Create: `apps/web/src/app/resultVisualSystem.test.ts`
- Modify: `apps/web/src/app/globals.css`

- [ ] **Step 1: Write the failing theme and density contract**

Create `apps/web/src/app/resultVisualSystem.test.ts` with:

```ts
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (relative: string) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
const css = read("./globals.css");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{[^}]*\\}`, "m"));
  expect(match, `missing CSS rule: ${selector}`).not.toBeNull();
  return match?.[0] ?? "";
}

describe("system-generated result visual system", () => {
  it("defines result roles for both themes from the existing palette", () => {
    expect(css).toContain("--result-accent-opacity: 0.09");
    expect(css).toContain("--result-panel-opacity: 0.98");
    expect(css).toContain("--result-text: var(--color-zinc-200)");
    expect(css).toContain("--result-heading: var(--color-white)");
    expect(css).toContain("--result-muted: var(--color-zinc-400)");
    expect(css).toContain("--result-edge: var(--color-edge)");
    expect(css).toMatch(/\.light\s*\{[\s\S]*--result-accent-opacity: 0\.055/);
    expect(css).toMatch(/\.light\s*\{[\s\S]*--result-panel-opacity: 1/);
  });

  it("keeps result primitives paint-only and preserves compact density", () => {
    const primitives = [rule(".result-surface"), rule(".result-content"), rule(".result-structured")];
    const forbidden =
      /\b(padding|margin|gap|width|height|line-height|display|position|overflow|border-radius)\s*:/;
    for (const primitive of primitives) expect(primitive).not.toMatch(forbidden);
    expect(primitives[0]).toContain("linear-gradient");
    expect(primitives[1]).toContain("font-family: var(--font-content)");
    expect(primitives[2]).toContain("font-family: var(--font-ui)");
  });

  it("does not add font files or asynchronous runtime styling", () => {
    const fontFaces = css.match(/@font-face/g) ?? [];
    expect(fontFaces).toHaveLength(5);
    expect(css).not.toContain("@import");
  });
});
```

- [ ] **Step 2: Run the focused test and verify the expected failure**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- src/app/resultVisualSystem.test.ts
```

Expected: FAIL because `--result-accent-opacity` and `.result-surface` do not exist.

- [ ] **Step 3: Add result variables to the existing dark and light theme blocks**

In the `:root, .dark` block of `apps/web/src/app/globals.css`, immediately after the existing font
tokens, add:

```css
  --result-accent-opacity: 0.09;
  --result-panel-opacity: 0.98;
  --result-text: var(--color-zinc-200);
  --result-heading: var(--color-white);
  --result-muted: var(--color-zinc-400);
  --result-edge: var(--color-edge);
```

In the `.light` block, add only the theme-specific opacity overrides:

```css
  --result-accent-opacity: 0.055;
  --result-panel-opacity: 1;
```

- [ ] **Step 4: Add the three paint-only primitives after the existing global component classes**

Append to `apps/web/src/app/globals.css`:

```css
.result-surface {
  border-color: rgb(var(--result-edge));
  background: linear-gradient(
    180deg,
    rgb(var(--color-accent) / var(--result-accent-opacity)),
    rgb(var(--color-panel) / var(--result-panel-opacity)) 34%
  );
}

.result-content {
  color: rgb(var(--result-text));
  font-family: var(--font-content);
}

.result-content :is(h1, h2, h3, h4, strong) {
  color: rgb(var(--result-heading));
}

.result-content :is(blockquote, figcaption) {
  color: rgb(var(--result-muted));
}

.result-structured {
  color: rgb(var(--result-text));
  font-family: var(--font-ui);
}
```

Do not add any spacing, sizing, layout, overflow, radius, or line-height declaration.

- [ ] **Step 5: Run the focused test and existing typography contract**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- src/app/resultVisualSystem.test.ts src/app/typographyStyle.test.ts
```

Expected: both test files PASS, five existing local font faces remain unchanged.

- [ ] **Step 6: Inspect the task diff for prohibited runtime and density changes**

Run:

```powershell
git diff -- apps/web/src/app/globals.css apps/web/src/app/resultVisualSystem.test.ts
```

Expected: only theme aliases, paint-only CSS rules, and their source-contract test appear.

### Task 2: Migrate the canonical renderer and final Agent answer

**Files:**
- Modify: `apps/web/src/app/resultVisualSystem.test.ts`
- Modify: `apps/web/src/components/MarkdownView.tsx`
- Modify: `apps/web/src/components/MarkdownEditor.tsx`
- Modify: `apps/web/src/components/agent/AgentConversation.tsx`

- [ ] **Step 1: Add failing contracts for canonical prose, read mode, and final answers**

Add the following constants after `css` in `resultVisualSystem.test.ts`:

```ts
const markdownView = read("../components/MarkdownView.tsx");
const markdownEditor = read("../components/MarkdownEditor.tsx");
const agentConversation = read("../components/agent/AgentConversation.tsx");
```

Add this test block:

```ts
describe("canonical generated prose consumers", () => {
  it("uses semantic roles for markdown, read mode, and final Agent answers", () => {
    expect(markdownView).toContain('className="markdown-view result-content');
    expect(markdownView).toContain('className="compact-table result-structured');
    expect(markdownEditor).toContain('className={`panel result-surface p-4');
    expect(agentConversation).toContain(
      'className="result-surface rounded-lg px-3 py-2 text-sm"',
    );
    expect(agentConversation).toContain(
      'className="result-content whitespace-pre-wrap leading-relaxed"',
    );
  });

  it("leaves user messages and transient execution disclosures neutral", () => {
    expect(agentConversation).toContain("bg-accent/30 px-3 py-2 text-sm text-white");
    expect(agentConversation).toContain("rounded-md border border-edge bg-surface/40");
    const chatInput = agentConversation.slice(agentConversation.indexOf("function ChatInput"));
    expect(chatInput).not.toContain("result-surface");
    expect(chatInput).not.toContain("result-content");
  });
});
```

- [ ] **Step 2: Run the focused test and verify failure**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- src/app/resultVisualSystem.test.ts
```

Expected: FAIL because the canonical consumers do not yet contain result semantic classes.

- [ ] **Step 3: Apply prose and structured roles in `MarkdownView.tsx`**

Change only these class strings:

```tsx
<div className="markdown-view result-content space-y-3 text-sm leading-relaxed">
```

```tsx
<table className="compact-table result-structured w-full border-collapse text-xs">
```

Remove `font-content` and the root `text-zinc-200`; the semantic role replaces them without
changing markdown element structure or spacing.

- [ ] **Step 4: Apply the result surface only to `MarkdownEditor` read mode**

Change the read-mode root to:

```tsx
<div className={`panel result-surface p-4 ${heightClass}`}>
```

Do not change the edit-mode branch, textarea classes, save behavior, focus effect, or component
properties.

- [ ] **Step 5: Apply result roles only to final assistant text groups**

In `AgentConversation.tsx`, change the assistant text-group container from its gray background to:

```tsx
<div
  key={`text-${message.id}-${i}`}
  className="result-surface rounded-lg px-3 py-2 text-sm"
>
```

Change the live plain-text fallback to:

```tsx
<pre className="result-content whitespace-pre-wrap leading-relaxed">
  {group.part.text}
</pre>
```

Do not modify the user-message branch, `ReasoningBlock`, `StepsBlock`, message grouping, stream
conditions, or chat input.

- [ ] **Step 6: Run focused visual and Agent layout tests**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- src/app/resultVisualSystem.test.ts src/components/agent/AgentConversationLayout.test.tsx src/components/agent/streamRendering.test.ts
```

Expected: all selected tests PASS; no message or stream behavior changes.

### Task 3: Migrate Novel result surfaces without changing query or edit behavior

**Files:**
- Modify: `apps/web/src/app/resultVisualSystem.test.ts`
- Modify: `apps/web/src/app/p/[projectId]/novel/page.tsx`

- [ ] **Step 1: Add failing Novel inclusion and loading-protection contracts**

Add this source constant:

```ts
const novelPage = read("./p/[projectId]/novel/page.tsx");
```

Add:

```ts
describe("Novel generated results", () => {
  it("marks bible, chapter, memory, and event results by semantic role", () => {
    expect(novelPage).toContain("panel result-surface grid grid-cols-1");
    expect(novelPage).toContain("result-surface mt-2 space-y-2 rounded p-3");
    expect(novelPage).toContain("result-content text-xs");
    expect(novelPage).toContain("result-content whitespace-pre-wrap text-sm");
    expect(novelPage).toContain("panel result-surface result-content space-y-3");
    expect(novelPage).toContain("panel result-surface result-structured overflow-x-auto");
  });

  it("preserves lazy chapter loading and neutral empty states", () => {
    expect(novelPage).toContain('queryKey: ["chapter", projectId, chapterId]');
    expect(novelPage).toContain("staleTime: 5 * 60_000");
    expect(novelPage).toContain("<LoadingPanel label={t.loading}");
    expect(novelPage).toContain('className="panel p-6 text-center');
  });
});
```

- [ ] **Step 2: Run the focused test and verify failure**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- src/app/resultVisualSystem.test.ts
```

Expected: FAIL on missing Novel result semantic classes.

- [ ] **Step 3: Mark the existing bible result panel without touching inputs**

Change only the populated bible panel root:

```tsx
<div className="panel result-surface grid grid-cols-1 gap-x-4 gap-y-3 p-4 sm:grid-cols-2">
```

Leave empty states, textareas, mutations, draft synchronization, and button rows unchanged.

- [ ] **Step 4: Replace the expanded chapter gray inset with result semantics**

Change the expanded chapter wrapper and its content nodes to:

```tsx
<div className="result-surface mt-2 space-y-2 rounded p-3">
  {c.outline && (
    <p className="result-content text-xs">
      <span className="text-zinc-500">{t.chapterOutline}: </span>
      {c.outline}
    </p>
  )}
  <ChapterContent projectId={projectId} chapterId={c.id} fallback={c.content} />
</div>
```

Change the successful chapter text node to:

```tsx
<p className="result-content whitespace-pre-wrap text-sm">
  {content || <span className="text-zinc-600">-</span>}
</p>
```

Do not change the open state, chapter query, stale time, loading fallback, selection, or rework
controls.

- [ ] **Step 5: Mark story memory and event table as result consumers**

Change the populated memory root to:

```tsx
<div className="panel result-surface result-content space-y-3 p-3 text-xs">
```

Change the event table panel to:

```tsx
<div className="panel result-surface result-structured overflow-x-auto">
```

Keep existing table cell spacing, compact table class, link action, and empty row unchanged.

- [ ] **Step 6: Run Novel, ordering, and progressive-loading tests**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- src/app/resultVisualSystem.test.ts src/app/p/[projectId]/progressiveLoading.test.ts src/lib/server/novelOrdering.test.ts
```

Expected: all selected tests PASS; lazy chapter loading and event ordering remain covered.

### Task 4: Migrate Script and Production generated outputs

**Files:**
- Modify: `apps/web/src/app/resultVisualSystem.test.ts`
- Modify: `apps/web/src/app/p/[projectId]/production/page.tsx`

`WorkspaceTabs`, `EpisodeWorkspaceEditor`, and `EpisodeScriptsPanel` already delegate their
read-mode content to `MarkdownEditor`; Task 2 therefore covers Script without duplicating styles.

- [ ] **Step 1: Add failing Script delegation and Production coverage contracts**

Add constants:

```ts
const workspaceTabs = read("../components/WorkspaceTabs.tsx");
const episodeWorkspaceEditor = read("../components/EpisodeWorkspaceEditor.tsx");
const episodeScriptsPanel = read("../components/EpisodeScriptsPanel.tsx");
const productionPage = read("./p/[projectId]/production/page.tsx");
```

Add:

```ts
describe("Script and Production generated results", () => {
  it("routes all script documents through the canonical read-mode renderer", () => {
    expect(workspaceTabs).toContain("<MarkdownEditor");
    expect(episodeWorkspaceEditor).toContain("<MarkdownEditor");
    expect(episodeScriptsPanel).toContain("<MarkdownEditor");
  });

  it("marks generated assets, storyboards, tracks, and previews", () => {
    expect(productionPage).toContain('className="panel result-surface flex gap-3 p-3"');
    expect(productionPage).toContain('className="result-content text-xs"');
    expect(productionPage).toContain("panel result-surface result-structured divide-y divide-edge");
    expect(productionPage).toContain("panel result-surface result-structured flex gap-3 p-3");
    expect(productionPage).toContain("panel result-surface result-structured relative z-10");
  });

  it("keeps progressive Production panels and controls neutral", () => {
    expect(productionPage).toContain("data.isLoading");
    expect(productionPage).toContain("<LoadingPanel label={t.loading}");
    expect(productionPage).toContain('className="btn-ghost bg-surface');
  });
});
```

- [ ] **Step 2: Run the focused test and verify failure**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- src/app/resultVisualSystem.test.ts
```

Expected: Script delegation assertions pass and Production semantic-role assertions fail.

- [ ] **Step 3: Mark generated episode asset cards and descriptions**

In `EpisodeAssetsPanel`, change the card and description to:

```tsx
<div key={asset.id} className="panel result-surface flex gap-3 p-3">
```

```tsx
{asset.description && <p className="result-content text-xs">{asset.description}</p>}
```

Keep media resolution, candidates, derived assets, and selection behavior unchanged.

- [ ] **Step 4: Mark storyboard and track containers as structured results**

Change the populated storyboard-list panel to:

```tsx
<div className="panel result-surface result-structured divide-y divide-edge">
```

Change each populated video-track card to:

```tsx
<div key={track.id} className="panel result-surface result-structured flex gap-3 p-3">
```

The existing prompt `<p className="line-clamp-2 font-mono ...">` remains monospaced through its
own class. Do not change task-button state, selection, media candidates, or generation handlers.

- [ ] **Step 5: Mark the generated preview panel without changing the overlay**

Change the `MediaLightbox` content panel to:

```tsx
<div className="panel result-surface result-structured relative z-10 flex max-h-[90vh] w-auto max-w-3xl flex-col gap-3 p-4">
```

Keep the fixed overlay, close button, preview properties, and prompt spacing unchanged.

- [ ] **Step 6: Run Production, layout, and progressive-loading tests**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- src/app/resultVisualSystem.test.ts src/app/p/[projectId]/production/progressivePanels.test.ts src/app/p/[projectId]/productionStoryboardPanelLayout.test.ts src/app/p/[projectId]/productionVideoTracksPanel.test.ts
```

Expected: all selected tests PASS; existing button placement and progressive panels remain intact.

### Task 5: Migrate Assets and Canvas generated outputs

**Files:**
- Modify: `apps/web/src/app/resultVisualSystem.test.ts`
- Modify: `apps/web/src/app/p/[projectId]/assets/page.tsx`
- Modify: `apps/web/src/components/canvas/InfiniteCanvas.tsx`

- [ ] **Step 1: Add failing Assets, Canvas, and exclusion contracts**

Add constants:

```ts
const assetsPage = read("./p/[projectId]/assets/page.tsx");
const canvas = read("../components/canvas/InfiniteCanvas.tsx");
const settings = read("../components/settings/SettingsModal.tsx");
const tasksPage = read("./p/[projectId]/tasks/page.tsx");
const projectLayout = read("./p/[projectId]/layout.tsx");
```

Add:

```ts
describe("Assets and Canvas generated results", () => {
  it("marks asset cards, generated previews, canvas nodes, and inline final answers", () => {
    expect(assetsPage).toContain("panel result-surface result-structured flex items-start");
    expect(assetsPage).toContain('className="result-content text-xs"');
    expect(assetsPage).toContain("panel result-surface result-structured relative z-10");
    expect(canvas).toContain("result-surface result-structured shadow-sm");
    expect(canvas).toContain("result-surface result-content mb-1 max-h-48");
  });

  it("does not leak result roles into excluded interface surfaces", () => {
    expect(settings).not.toContain("result-surface");
    expect(settings).not.toContain("result-content");
    expect(tasksPage).not.toContain("result-surface");
    expect(projectLayout).not.toContain("result-surface");
    const inspector = canvas.slice(canvas.indexOf("function Inspector"));
    expect(inspector).not.toContain("result-surface");
  });
});
```

- [ ] **Step 2: Run the focused test and verify failure**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- src/app/resultVisualSystem.test.ts
```

Expected: FAIL because Assets and Canvas result consumers are still neutral.

- [ ] **Step 3: Mark asset cards, descriptions, and generated preview content**

Change the `AssetCard` root and description to:

```tsx
<div className="panel result-surface result-structured flex items-start gap-3 p-3">
```

```tsx
{asset.description && <p className="result-content text-xs">{asset.description}</p>}
```

Change the `AssetLightbox` content panel to:

```tsx
<div className="panel result-surface result-structured relative z-10 flex max-h-[90vh] w-auto max-w-3xl flex-col gap-3 p-4">
```

Do not change the asset prompt editor, import dialog, hover reference preview, filters, generation
mutations, media loading, or candidate selection.

- [ ] **Step 4: Mark generated canvas nodes without changing their positioning classes**

In the canvas node template, replace only `bg-panel` in the existing class expression:

```tsx
className={`absolute select-none rounded-md border result-surface result-structured shadow-sm ${
  selected.has(node.id) ? "border-accent" : "border-edge"
} ${node.kind === "derived" ? "border-dashed" : ""}`}
```

Keep absolute positioning, inline coordinates, dimensions, selection, dragging, memoization, media
preview, and connection handles unchanged.

- [ ] **Step 5: Mark only the inline final Agent answer on Canvas**

Change its result panel to:

```tsx
<div className="result-surface result-content mb-1 max-h-48 overflow-y-auto rounded-md border border-edge p-2 text-[11px] shadow-lg">
```

Do not modify the adjacent command bar, inspector, agent request flow, cancellation, or automatic
refresh behavior.

- [ ] **Step 6: Run Assets, Canvas, media, and progressive-loading tests**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- src/app/resultVisualSystem.test.ts src/app/p/[projectId]/assets/assetPreviewConsistency.test.ts src/components/canvas/InfiniteCanvasPreviewNesting.test.ts src/components/MediaPreviewVideoControls.test.ts src/app/p/[projectId]/progressiveLoading.test.ts
```

Expected: all selected tests PASS; media loading, node nesting, and route loading contracts remain
unchanged.

### Task 6: Document the architecture and complete the cross-cutting audit

**Files:**
- Modify: `docs/ARCHITECTURE.md`
- Modify: `CHANGELOG.md`
- Modify: `apps/web/src/app/resultVisualSystem.test.ts`

- [ ] **Step 1: Add a failing documentation contract**

Add constants:

```ts
const architecture = read("../../../../docs/ARCHITECTURE.md");
const changelog = read("../../../../CHANGELOG.md");
```

Add:

```ts
describe("result visual system documentation", () => {
  it("records the semantic boundary, zero-load invariant, and change rationale", () => {
    expect(architecture).toContain("### System-generated result visual system");
    expect(architecture).toContain("result-surface");
    expect(architecture).toContain("paint-only");
    expect(architecture).toContain("no additional request");
    expect(changelog).toContain("system-generated result surfaces");
    expect(changelog).toContain("light and dark themes");
  });
});
```

- [ ] **Step 2: Run the focused test and verify failure**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- src/app/resultVisualSystem.test.ts
```

Expected: FAIL because architecture and change documentation do not yet describe the visual
system.

- [ ] **Step 3: Add the enduring architecture rule**

Under `## UI (apps/web + apps/desktop)` in `docs/ARCHITECTURE.md`, add:

```markdown
### System-generated result visual system

Generated outputs use explicit semantic roles rather than inheriting the generic interface panel
style. `result-surface` provides the theme-aware accent wash, `result-content` assigns the content
font to prose, and `result-structured` keeps tables, metadata, status, identifiers, and prompts in
interface or monospaced typography. Navigation, settings, forms, task controls, loading shells,
and transient execution disclosures remain neutral interface surfaces.

The result roles are paint-only: they contain no spacing, sizing, layout, overflow, radius, or
line-height rules. Their colors derive from the existing light and dark theme palette at first
paint, with no additional request, runtime calculation, provider, hook, wrapper, or loading state.
Shared mixed-role components remain neutral and generated-output call sites opt in explicitly.
```

- [ ] **Step 4: Add the change rationale to the current changelog section**

Add this bullet at the top of `## 2026-06-18` in `CHANGELOG.md`:

```markdown
- Unified system-generated result surfaces through shared semantic background and typography
  roles: prose now uses the existing content font, structured output retains interface or
  monospaced typography, and a restrained accent-tinted surface adapts to light and dark themes.
  The change is paint-only and preserves existing spacing, feature logic, loading boundaries,
  requests, caching, streaming, and media behavior.
```

- [ ] **Step 5: Run the complete web test suite and type check**

Run:

```powershell
corepack pnpm --filter @markartland/web test
corepack pnpm --filter @markartland/web typecheck
```

Expected: both commands exit 0 with no failed tests or type errors.

- [ ] **Step 6: Audit the implementation diff for prohibited changes**

Run:

```powershell
git diff --check
git diff --stat
git diff -U0 -- apps/web/src | Select-String -Pattern '^\+.*(padding|margin|gap-|space-|px-|py-|p-|m-|h-|w-|leading-|useEffect|useState|useQuery|fetch|api\()'
```

Expected:

- `git diff --check` exits 0.
- The stat lists only the files in this plan plus the approved design document.
- Added component lines contain existing layout utilities copied from the replaced class strings;
  no spacing, sizing, loading, request, state, or effect behavior is introduced.

- [ ] **Step 7: Run source-scope checks for complete coverage and exclusions**

Run:

```powershell
rg -n "result-(surface|content|structured)" apps/web/src
rg -n "bg-zinc-800.*px-3 py-2 text-sm|font-sans leading-relaxed|bg-black/20 p-3" apps/web/src/components/agent apps/web/src/app/p apps/web/src/components/canvas
```

Expected:

- Semantic roles appear only in the global theme and approved generated-output consumers.
- The legacy assistant gray result background, live-result interface font, and expanded-chapter
  black inset no longer appear.
- Any remaining gray or surface background belongs to an explicitly excluded interface surface.

- [ ] **Step 8: Run the full repository validation gate**

Run:

```powershell
corepack pnpm validate
```

Expected: type checks, tests, and builds all exit 0.

- [ ] **Step 9: Verify representative light and dark result surfaces**

Run the existing application using its normal local startup path. In both theme modes inspect:

1. Agent final answer.
2. Story bible, expanded chapter, story memory, and event table.
3. Script document read mode.
4. Production asset, storyboard, video track, and preview.
5. Asset card and generated preview.
6. Canvas node and inline final Agent answer.

For each surface confirm:

- The accent tint is restrained and derived from the active theme.
- Prose uses the content font; tables, metadata, prompts, and code retain their confirmed role.
- Navigation, settings, task controls, inputs, loading shells, and inspectors remain neutral.
- Padding, gaps, dimensions, wrapping, scrolling, controls, editing, generation, and media preview
  behavior are unchanged.

- [ ] **Step 10: Remove temporary verification artifacts and report evidence**

Delete only screenshots, local comparison pages, or one-off files created during visual checking.
Keep reusable automated tests. Report modified files, focused test results, full validation output,
and the light/dark visual audit; do not perform branch, push, merge, or pull-request actions.
