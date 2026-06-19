# MarkArtLand Architecture

MarkArtLand is a local, cache-first AI comic-drama creation agent workspace. It covers the full
production pipeline: novel import → chapter event extraction → script planning → comic-drama
adaptation → asset generation → storyboarding → video generation → export.

## Top-level design

**One main agent + many creative Skills + workflow state machine.**

- The **main agent** understands goals, holds long sessions, dispatches tools, and preserves
  context. Its system prompt is frozen when a project session starts and never mutates.
- **Creative capabilities** (scriptwriting, adaptation, director style, storyboarding, character
  consistency, video prompt generation, voice binding, style control) live in file-based Skills,
  invoked through a single `invoke_skill` meta-tool — never baked into the core tool schema.
- **Workflows** (chapter → events → skeleton → strategy → script → plan → assets → storyboard →
  video) are modeled as an XState state machine over structured project state in SQLite.

## Monorepo layout

```
apps/
  desktop/        Electron shell (main process, IPC, packaging)
  web/            Next.js renderer (workspaces UI, i18n en/zh/ja)
packages/
  shared/         Zod domain schemas + types shared everywhere
  db/             Drizzle ORM + better-sqlite3 schema, project isolation
  agent/          Cache-first agent runtime (the core)
  skills/         File-based creative skills + director style / genre strategy libraries
  providers/      Provider & model adaptation center (text/image/video/TTS)
  tasks/          Unified async task center (queue, polling, retry)
```

## Deterministic document integration

The submit workflow owns automatic conflict handling for `CHANGELOG.md` and `docs/**/*.md`.
`.gitattributes` routes content conflicts through `scripts/document-merge-driver.mjs`, which reads
the merge base, current `main`, and the submitted commit and delegates to the structural merger in
`scripts/document-merge.mjs`. The merger recognizes headings, paragraphs, lists, tables, fenced
blocks, and opaque fallback blocks. It retains every unique change, removes normalized duplicates,
and orders concurrent additions as `main` first and submitted content second.

Some file-level conflicts do not invoke a content driver. The rebase wrapper in
`scripts/markartland.mjs` therefore reads the three index stages for unresolved managed documents,
applies the same delete/modify preservation rules, updates the document, and resumes rebase without
user interaction. Source-code and configuration conflicts remain outside this boundary: managed
documents are resolved first, then the command reports only the unresolved source paths. This keeps
document integration deterministic without asking a language model to infer repository intent.

## Local main synchronization

`origin/main` is the repository source of truth, but local `main` can diverge after remote squash
integration or cross-machine work. The launcher fetches remote state before synchronizing. A local
`main` with no unique commits advances by fast-forward; a local `main` with unique commits is first
preserved on a timestamped `work/...-recovered-main-...` branch, then reset to the fetched
`origin/main`. Branch creation, post-submit cleanup, pull, and release reuse this policy so none of
them silently merge duplicate history, discard recoverable commits, or depend on `git pull` choosing
a reconciliation strategy. If submission starts with uncommitted changes on a divergent local
`main`, the launcher creates and commits on a work branch, then rebases only the commit range after
the former local-main tip onto `origin/main`. Historical local-main commits remain reachable from
`main` but are not replayed as duplicate submission work.

Post-submit cleanup keeps remote merge and local Git state transitions separate. The repository
hosting command performs only the squash merge. The launcher checks whether the remote work branch
remains and deletes it silently when necessary, then fetches, switches to local `main`, applies the
same safe alignment policy, and finally deletes the local work branch. This idempotent cleanup
supports repositories that automatically delete merged PR branches and prevents an external CLI
from attempting its own fast-forward pull before the recovery policy can inspect a divergent local
`main`.

Local isolated checkouts under `.worktrees/` are outside the repository validation boundary. They
are ignored by both version control and formatter/linter discovery so one checkout cannot make
another checkout's validation fail.

## Agent runtime (packages/agent)

Cache strategy, in order of importance:

1. **Frozen system prompt.** Built once per project session from layered parts (role, base rules,
   skills index). It never changes with work title, character settings, style parameters, or model
   switching. Dynamic information is injected as session context messages, not prompt edits.
2. **Double cache markers.** Marker A on the tool definitions / system block (stable prefix);
   marker B on the second-to-last conversation position. Normal turns therefore re-read the whole
   historical prefix from cache and only pay for the newest turn.
3. **Insert-then-Compress.** Compression is not a separate API call. A compression instruction is
   *inserted* into the live conversation, so the compression call itself hits the existing cache.
   The result (`<topics>` + `<summary>`) replaces the old history: `system + summary + recent`.
   Old chunks are archived to files and indexed in the summary so the agent can recall them.
4. **Idle compression + pre-warm.** During idle time the runtime compresses creative history in
   the background and fires a cheap pre-warm request so the user's next message hits a warm cache.
5. **State out of conversation.** Scripts, storyboards, character libraries, worldbuilding, novel
   events, asset libraries, and video tracks are structured project state in SQLite, read through
   tools on demand — never repeatedly pasted into the conversation.
6. **Retrievable memory.** Project-level creative memory (preferences, consistency rules, style
   locks, model habits, revision feedback) is injected as retrievable project state via a tool,
   never written into the system prompt.

Minimal core toolset (~12 tools): project-state read/write, workspace update, event/asset/
storyboard/track queries, task creation, memory search, todo, user feedback, and `invoke_skill`.

`invoke_skill` has two execution modes, mirroring the skill's frontmatter:
- **inject** (default): skill instructions are enqueued and flushed *after* the tool result, so
  message ordering stays valid and the prefix cache is preserved.
- **subagent**: the skill runs in an isolated sub-session with its own context; only the result
  returns to the main conversation.

### Skill and tool contracts

`ToolRegistry` is the single runtime source of truth for model-visible tool names, descriptions,
JSON schemas, and executable handlers. The production registry is built once from the core tools
and the skill gateway tools; the same catalog validates file-based skills and is serialized for
LLM requests.

Every built-in `SKILL.md` declares its capabilities through `allowed-tools`. When a skill is
activated, the runtime filters the registry by that policy and prepends an `Available Tools`
section generated from the live catalog, including the exact schema for each callable tool.
Repository validation rejects unknown names, conflicting policies, undeclared canonical calls,
obsolete calls, non-object call examples, unreadable resource contracts, empty schemas, and tools
without handlers.

Invalid user or project skills remain visible in the management UI with diagnostics, but are
disabled for model discovery and invocation until their contract is valid. Built-in contract
errors fail tests.

The main conversation resets skill-specific tool policy after every user turn, so later turns and
restored sessions receive the normal registry instead of stale restrictions. Isolated skills use
the same bounded multi-round tool loop as the main agent while keeping their working protocol out
of parent history. Nested isolated invocation carries a skill stack and rejects cycles or depth
beyond four skills.

## Data model (packages/db)

Project-scoped tables (all rows carry `projectId`; users own projects → project isolation):

- `users`, `projects`, `settings`
- `novels`, `chapters`, `chapterEvents` (characters, core event, main-plot relevance,
  information density, estimated duration, emotional intensity, adaptation value). Chapter
  positions are unique within a novel; event positions are unique and dense within a chapter.
  Event chapter number/title are derived through the `chapterId` relation, never accepted as
  independent ordering truth.
- `scriptWorkspaces` — exactly three fixed kinds: `skeleton`, `strategy`, `script`
- `productionWorkspaces` — five fixed kinds: `shootingPlan`, `assetList`, `storyboardTable`,
  `storyboardPanel`, `videoTracks`
- `assets` (character/scene/prop/clip/audio) + `derivedAssets` (outfit, expression, injured,
  age, day/night, damaged …) each with own prompt, reference image, result, usage scenario
- `storyboards` with structured `videoDesc` (visual, scene, assets, shot size, camera movement,
  action, emotion, lighting, dialogue, sfx). Canonical `@[asset:<id>]` tokens remain durable prompt
  data, while production views resolve them through the shared asset catalog and the ordered
  storyboard-asset join for human-readable labels.
- `videoTracks` with candidate videos + selected video
- `imageFlows`, `audioBindings`, `tasks`, `providerConfigs`, `modelBindings`
- `directorStyles`, `genreStrategies`, `creativeMemory`, `versions` (rollback)

Chapter-event mutations share one transactional ordering boundary. Inserting at an explicit
position shifts later events, appending omits the position, moving an event compacts both chapters,
and deletion closes gaps. Reads for the Novel page, Agent script stages, and production fallbacks
all use the same `(chapter.index, chapterEvent.order, chapterEvent.id)` order so later-generated
events cannot leak into an earlier chapter merely because they were created later.

## Settings model: global vs project

The comic-drama structure is project-based: everything from novel to video (chapters, events,
script/production workspaces, assets, storyboards, tracks, per-project default models, art style,
episode plan) is **bound to the project** (`projects` table + project-scoped rows). Only three
areas are **global and independent**: the Agent (orchestration settings in the `settings` table:
default/subagent text model, compression threshold, keep-recent, idle delay, tool rounds), Skills
(system-level SKILL.md files; user dir `<dataDir>/skills` shadows the builtin library, enablement
persists in `skill_registry`), and the model layer (provider connections, global model-service
bindings in `model_bindings`, ComfyUI workflow API files in `comfy_api_files`).

The UI exposes one unified Settings popup with internal left-side section navigation: Project ·
Model Connections · Model Services · Agent. Model connections render as compact rows (name +
description on one line, expandable for inputs/test/models). Model selection is two-level:
provider first, then that provider's models — for local workflow providers the second level lists the registered
workflow API files (multiple supported; values `comfyui-image:<fileId>` / `comfyui-video:<fileId>`).
The sidebar shows small connection indicators (text/image/video/tts) under the language switcher;
each indicator resolves the same project default or global model binding that a task of that kind
would use, then reports that provider's cached health. Local compatible text endpoints are
normalized to their versioned API root before `/models` checks, local workflow servers use their
stats endpoint, and remote API providers show amber "configured" without burning quota.

## Providers (packages/providers)

Declarative, Zod-validated provider configs — **no arbitrary provider code execution**. Each
provider declares inputs (apiKey, baseUrl …), models with capability tags, and request mappings
chosen from a closed set of built-in transport strategies. Text models bridge through the shared
chat SDK adapters using compatible and native transports. Image/video/TTS adapters implement
submit/poll/fetch with unified task states.

Video prompt builders translate the structured `videoDesc` into model-specific formats:
multi-reference-image, first-frame, first+last-frame, Seedance 2.0, Wan 2.6 single-image
first-frame. Builders never invent assets, dialogue, shots, or plot — they only reformat.

## Task center (packages/tasks)

Every async job — event extraction, asset extraction, asset/derived/storyboard image generation,
image flow, video prompt generation, video generation, voice binding, export — becomes a row in
`tasks` (type, related object, model, description, state, startTime, failure reason, retries) and
is executed by a polling worker pool with retry and cancellation.
Task history is durable, but task execution is bound to the current app session: when the server
starts, persisted `pending` or `running` rows from an earlier process are marked `cancelled`
instead of being resumed silently in the background. Cancellation is also projected back onto the
related owner row, so queued/generating buttons and temporary generation candidates are cleared
with the task state. Storyboard change events prefer episode-scoped invalidation, but fall back to
project-scoped storyboard-table and storyboard-panel cache invalidation when the episode scope is
not available.

Task submission is globally idempotent while work is active. All UI/API/agent entry points call
`TaskCenter.createOrReuseActive`, which compares project, task type, related object, model, and
payload against pending/running rows. Equivalent active work returns the existing task id with
`reusedTaskIds`/`deduped` response metadata instead of inserting another row; finished, failed, or
cancelled work can be submitted again.

Media work adds a second, target-level concurrency boundary. Image, video, and audio tasks use a
shared serial key derived from project, media kind, and related object, so different operations
that can write the same target do not race even when their task types or payloads differ. Deleting
a media owner cancels its active tasks before the database mutation; cooperative worker
cancellation restores the owner to an idle state and does not append a failed candidate.
Provider concurrency governs the submission phase, not the full lifetime of a queue-backed remote
job. After ComfyUI accepts `/prompt` and returns a prompt id, the worker keeps polling and retains
its task/target serial key, but releases provider and global submission capacity so the next batch
item can upload and enter the remote queue immediately. Creating, retrying, cancelling, releasing,
or completing work actively wakes the scheduler instead of waiting for the periodic polling tick.
Cancelling a running task also releases its submission slot immediately; this prevents a runtime
that cannot interrupt an in-progress multipart upload from blocking unrelated queued work while
the cancelled worker finishes unwinding.
Pure local preparation tasks that only reshape stored project data stay in the local scheduler
pool even when they prepare image or video work. They may share the same target-level serial key
as the downstream generation task, but they must not consume provider health, rate-limit, or
concurrency capacity before a real provider request is ready to send.

All asset, derived-asset, storyboard, and video-track deletion entry points delegate to
`apps/web/src/lib/server/mediaMutations.ts`. The boundary scopes every mutation to the project and
removes candidates, joins, references, bindings, and legacy mirror fields in one transaction.
Repeated deletes return a zero count without changing state. Candidate selection treats selecting
the already-selected candidate as a no-op, and media PATCH routes do not advance timestamps when
the requested values are already stored.

Workers live in the web host (`apps/web/src/lib/server/workers.ts`) and are registered into the
center at server boot, before the polling loop starts. Each worker owns the related object's
state machine (queued → generating → succeeded/failed + error reason). Text workers (event/asset
extraction) call the configured text model through the same usage-recording LLM client the agent
uses; image/video workers run on generic async-job providers (submit + poll); unsupported
capabilities fail fast with an actionable reason rather than leaving tasks pending.
Workers that require strict structured output and already perform their own repair pass, such as
chapter-outline generation, opt out of scheduler-level retries so one malformed result does not
fan out into repeated long model calls.

Task state changes publish project-change events from the server process. The web host maps the
finished task type and related object back to shared `ProjectChange` domains, then broadcasts the
changes over `/api/projects/:id/changes/stream`. The project shell keeps one event-stream
subscription open and routes every event through the same query invalidation table used by agent
`sync` data items, so LLM-generated text, extracted assets, rendered images, video prompts, videos,
and audio become visible as soon as the worker persists them instead of waiting for page-specific
poll intervals.

## Usage & billing

Every billable call — agent chat turns, task workers, image/video/TTS jobs — is recorded into
`usage_records` (tokens, cache read/write, units, estimated USD cost, project scope). Pricing
lives in `packages/providers/src/pricing.ts` (cache-aware semantics: prompt tokens include cache
reads; unknown models report null cost, never guesses). `/api/usage` aggregates totals, daily
buckets, per-service and per-model breakdowns for both project-level and global scope; the
Settings → Usage page renders the dashboards and the chat panel shows a live cache/token/cost
strip above the input.

## Agent chat panel (apps/web)

`/api/projects/:id/agent/stream` runs one `AgentSession` turn and emits the data-stream protocol:
reasoning deltas (`g:`), text deltas (`0:`), tool call/result parts, a usage annotation, and
`sync` data items whenever a state-writing tool finishes so the host page re-pulls structured
content mid-stream. If a client or provider falls back to a final assistant-text event, the route
must still serialize it as a text stream part so the UI does not silently drop the answer. The
server session is the durable source of truth: as soon as a turn starts,
the submitted user message is saved, the conversation title is derived, and the session becomes
the project's active conversation so window or route switches return to the in-progress turn.
Failed, timed-out, aborted, or partially streamed turns keep the submitted user message and any
assistant text already received, while incomplete internal tool-call protocol is discarded before
persistence. The panel (`components/agent/AgentChatPanel.tsx`) is a collapsible right-side column
on Novel / Script / Production with attachments (persisted under the project's `uploads/` dir) and
`@[kind:name]` mentions resolved server-side into referenced context blocks.

Conversation execution is owned by a shared runtime contract in
`apps/web/src/lib/server/agentConversationRuntime.ts`. Active turns are keyed by project and
conversation session, so one conversation can wait or stream without cancelling another
conversation in the same project. The stream route subscribes to session events instead of
replacing a single event handler; each event is either serialized to the client, buffered for
resume, persisted through the server session, or explicitly ignored in the route decision table.
Every submit, stop, resume, and delete operation carries the exact conversation ID. Missing IDs
cannot expand cancellation to every project conversation, and cached sessions verify project
ownership before reuse so foreign, deleted, or unknown IDs cannot cross state or tool boundaries.
Conversation deletion first cancels and awaits the active turn; the turn's settlement promise is
released only after transcript, subscription, registry, and idle cleanup completes.
When a user switches away and returns before a turn finishes, history supplies the durable baseline
and the resume stream replays buffered reasoning/tool/text events, then tails new events until the
final persisted snapshot replaces the active view.

Provider-facing session messages and the user-visible conversation transcript are separate durable
data domains. `AgentSession.messages` remains the only model-context source and continues to remove
incomplete tool protocol on rollback. The presentation transcript stores the ordered user message,
reasoning, tool steps, partial text, attachments, usage, pending question, and turn outcome without
feeding those display records back to the provider. Visible events are projected to this transcript
before they are written to the live data stream; text and reasoning deltas are coalesced into bounded
database writes while structural events and terminal states flush immediately.
When a thinking-mode model emits reasoning before tool calls, every provider-facing tool loop
stores the reasoning parts with the assistant tool-call record and maps them back into the next
request payload. This includes isolated skill execution, and preserves signed or redacted reasoning
parts without making the UI transcript the source of model history. OpenAI-compatible transports
receive the same text reasoning through provider message metadata as `reasoning_content`, because
their adapter serializes that metadata into the wire payload while ignoring generic reasoning parts.

The active-turn registry remains the real-time replay source for `experimental_resume()` and is not
the persistence boundary. While a turn is active, history returns its durable user message but
leaves the current assistant parts to the resume stream, preventing duplicate replay. After normal
completion, failure, timeout, cancellation, supersession, or process restart, history renders the
durable transcript. A transcript revision gate prevents a pre-submit history response from
overwriting newer locally streamed content. Usage accumulated before any terminal outcome is
persisted with that turn. Reaching the configured main-agent tool-round limit is a failed outcome,
never an empty successful response.

## UI (apps/web + apps/desktop)

Next.js app rendered inside Electron. Fixed workspace layout:

- **Script area (3):** story skeleton · adaptation strategy · script content
- **Production area (5):** shooting plan · asset list · storyboard table · storyboard panel ·
  video tracks

Plus: novel/chapter/event manager, asset center, image-flow editor, task center, provider center,
director style & genre strategy libraries, settings, local multi-user login. i18n: en / zh / ja
(extensible). State: Zustand + TanStack Query; forms: React Hook Form + Zod; tables: TanStack
Table; canvas: tldraw; code/prompt editing: Monaco; compositing: FFmpeg + Remotion.

Generation buttons read the shared task query in addition to local mutation state. A button that
submits async work must show an inline spinner and running label while its equivalent task is
pending/running, and it must be disabled when prerequisites are missing or equivalent work is
already active. This applies across pages: asset, storyboard, audio, prompt, video, novel bible,
chapter outline, chapter writing, event extraction, and canvas node generation/editing surfaces all
reflect the same task-center state instead of relying only on the current page.

Media preview open/close state is local UI state and never writes project data. Lightboxes keep the
backdrop close control separate from the interactive preview layer, so image, video, and audio
controls cannot accidentally trigger close through event bubbling. Media reads remain read-only;
selection and deletion go through their explicit project-scoped mutation boundaries.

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
