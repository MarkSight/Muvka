# Agent Transcript Fidelity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make future agent conversations render from one durable presentation transcript so live streaming, route recovery, completed history, and process-restored history preserve identical ordered content.

**Architecture:** Keep `AgentSession` and its provider-facing message history unchanged. Add a JSON presentation transcript to each conversation row, mutate it through one pure projector for every visible session event, persist before writing live stream parts, and make the history endpoint return that transcript rather than reconstructing UI state from internal messages or an in-memory event buffer.

**Tech Stack:** TypeScript, Next.js route handlers, Vercel AI SDK data-stream protocol, Drizzle ORM, SQLite, Vitest, React Query.

---

## File Structure

- Create `packages/db/drizzle/0011_agent_transcript.sql`: additive transcript column migration.
- Modify `packages/db/src/schema.ts`: typed transcript JSON column.
- Create `apps/web/src/lib/server/agentTranscript.ts`: pure transcript types, validation, turn start, event projection, usage annotation, and pending-question state.
- Create `apps/web/src/lib/server/agentTranscript.test.ts`: projector character/order regression tests.
- Modify `apps/web/src/lib/server/agent.ts`: load/save presentation state without changing `AgentSession` serialization.
- Modify `apps/web/src/lib/server/agentConversationRuntime.ts`: retain active-turn lifecycle only; remove UI reconstruction ownership.
- Modify `apps/web/src/lib/server/agentConversationRuntime.test.ts`: preserve session isolation tests and remove reconstruction expectations.
- Modify `apps/web/src/app/api/projects/[projectId]/agent/stream/route.ts`: persist canonical projection before stream writes.
- Modify `apps/web/src/app/api/projects/[projectId]/agent/route.ts`: return durable transcript and pending question.
- Modify `apps/web/src/components/agent/AgentConversation.tsx`: restore optional attachments, annotations, and pending question without changing submission behavior.
- Modify focused contract tests under `apps/web/src/components/agent` and `apps/web/src/lib/server`.
- Modify `docs/ARCHITECTURE.md` and `CHANGELOG.md`: record the two-history separation and invariant.

### Task 1: Add Durable Presentation Storage

**Files:**
- Create: `packages/db/drizzle/0011_agent_transcript.sql`
- Modify: `packages/db/src/schema.ts`
- Create: `packages/db/src/__tests__/agentTranscriptMigration.test.ts`

- [ ] **Step 1: Write the failing migration test**

Create a temporary database, run bundled migrations, and assert the new column exists and defaults
to an empty JSON array:

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { createDb } from "../client";
import { runMigrations } from "../migrate";

describe("agent transcript migration", () => {
  it("adds a durable empty transcript to agent sessions", () => {
    const path = join(mkdtempSync(join(tmpdir(), "agent-transcript-")), "test.db");
    const db = createDb(path);
    runMigrations(db, join(__dirname, "..", "..", "drizzle"));
    const sqlite = new Database(path);
    const columns = sqlite.prepare("PRAGMA table_info(agent_sessions)").all() as {
      name: string;
      dflt_value: string | null;
    }[];

    expect(columns.find((column) => column.name === "transcript")).toMatchObject({
      dflt_value: "'[]'",
    });
  });
});
```

- [ ] **Step 2: Run the migration test and verify RED**

Run:

```powershell
corepack pnpm --filter @markartland/db test -- agentTranscriptMigration.test.ts
```

Expected: FAIL because `agent_sessions.transcript` does not exist.

- [ ] **Step 3: Add the migration and typed schema field**

Migration:

```sql
ALTER TABLE `agent_sessions` ADD `transcript` text DEFAULT '[]' NOT NULL;
```

Schema field:

```ts
transcript: text("transcript", { mode: "json" })
  .notNull()
  .$type<unknown[]>()
  .default([]),
```

- [ ] **Step 4: Run the migration test and database typecheck**

Run:

```powershell
corepack pnpm --filter @markartland/db test -- agentTranscriptMigration.test.ts
corepack pnpm --filter @markartland/db typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add packages/db/drizzle/0011_agent_transcript.sql packages/db/src/schema.ts packages/db/src/__tests__/agentTranscriptMigration.test.ts
git commit -m "feat: add durable agent transcript storage"
```

### Task 2: Build the Canonical Transcript Projector

**Files:**
- Create: `apps/web/src/lib/server/agentTranscript.ts`
- Create: `apps/web/src/lib/server/agentTranscript.test.ts`

- [ ] **Step 1: Write failing projector tests**

Tests must exercise real projector functions and compare complete structures:

```ts
it("keeps text on opposite sides of a tool boundary distinct", () => {
  let state = beginTranscriptTurn([], {
    turnId: "turn-1",
    user: { content: "continue" },
  });
  state = applyTranscriptEvent(state, { type: "assistant_delta", text: "A" });
  state = applyTranscriptEvent(state, {
    type: "tool_call",
    call: { id: "call-1", name: "read_project_state", arguments: { kind: "chapters" } },
  });
  state = applyTranscriptEvent(state, {
    type: "tool_result",
    callId: "call-1",
    result: { count: 2 },
  });
  state = applyTranscriptEvent(state, { type: "assistant_delta", text: "B" });

  expect(state.messages[1]).toEqual({
    id: "assistant-turn-1",
    role: "assistant",
    content: "AB",
    parts: [
      { type: "text", text: "A" },
      {
        type: "tool-invocation",
        toolInvocation: {
          toolCallId: "call-1",
          toolName: "read_project_state",
          args: { kind: "chapters" },
          state: "result",
          result: { count: 2 },
        },
      },
      { type: "text", text: "B" },
    ],
  });
});
```

Add separate tests for:

```ts
reasoning A -> tool -> reasoning B -> text
assistant deltas -> final assistant_text without duplication
attachments retained on the user message
usage annotation retained on the assistant message
pending question retained and cleared by the next turn
malformed stored JSON sanitized without throwing
```

- [ ] **Step 2: Run projector tests and verify RED**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- agentTranscript.test.ts
```

Expected: FAIL because the projector module does not exist.

- [ ] **Step 3: Implement minimal pure types and projector**

Expose:

```ts
export interface AgentTranscriptState {
  messages: AgentTranscriptMessage[];
  pendingQuestion: UserQuestion | null;
  activeAssistantId: string | null;
  sawAssistantDelta: boolean;
}

export function restoreTranscriptState(value: unknown): AgentTranscriptState;
export function beginTranscriptTurn(
  messages: AgentTranscriptMessage[],
  input: {
    turnId: string;
    user: {
      content: string;
      experimental_attachments?: AgentTranscriptAttachment[];
    };
  },
): AgentTranscriptState;
export function applyTranscriptEvent(
  state: AgentTranscriptState,
  event: SessionEvent,
): AgentTranscriptState;
export function applyUsageAnnotation(
  state: AgentTranscriptState,
  annotation: UsageAnnotation,
): AgentTranscriptState;
export function persistedTranscript(state: AgentTranscriptState): AgentTranscriptSnapshot;
```

Implementation rules:

```ts
function appendDeltaPart(parts: AgentTranscriptPart[], type: "text" | "reasoning", delta: string) {
  const tail = parts.at(-1);
  if (type === "text" && tail?.type === "text") tail.text += delta;
  else if (type === "reasoning" && tail?.type === "reasoning") tail.reasoning += delta;
  else if (type === "text") parts.push({ type: "text", text: delta });
  else parts.push({ type: "reasoning", reasoning: delta });
}
```

Never use one turn-global accumulated text string to update a later part. Recompute assistant
`content` as `parts.filter(type === "text").map(text).join("")`.

- [ ] **Step 4: Run projector tests and verify GREEN**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- agentTranscript.test.ts
```

Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add apps/web/src/lib/server/agentTranscript.ts apps/web/src/lib/server/agentTranscript.test.ts
git commit -m "feat: project canonical agent transcripts"
```

### Task 3: Add Transcript Persistence APIs Without Changing AgentSession

**Files:**
- Modify: `apps/web/src/lib/server/agent.ts`
- Modify: `apps/web/src/lib/server/agentHistoryPersistence.test.ts`

- [ ] **Step 1: Add failing source-contract and database behavior tests**

Require explicit helpers:

```ts
export function loadAgentTranscript(projectId: string, sessionId: string): AgentTranscriptSnapshot;
export function saveAgentTranscript(
  projectId: string,
  sessionId: string,
  snapshot: AgentTranscriptSnapshot,
): void;
```

Tests must verify:

- saving transcript updates only `agent_sessions.transcript` and `updatedAt`;
- `messages`, `chunks`, and `systemPrompt` remain unchanged;
- creating a conversation initializes `transcript: []`;
- loading an empty or legacy transcript returns a safe empty snapshot;
- `saveAgentSession()` retains the existing transcript column.

- [ ] **Step 2: Run focused persistence tests and verify RED**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- agentHistoryPersistence.test.ts
```

Expected: FAIL because transcript persistence helpers are absent.

- [ ] **Step 3: Implement focused persistence helpers**

Use `serverContext().db`, `agentSessions`, and the pure restore/snapshot functions. Do not add
transcript fields to `AgentSession.serialize()`:

```ts
export function saveAgentTranscript(
  projectId: string,
  sessionId: string,
  snapshot: AgentTranscriptSnapshot,
): void {
  serverContext()
    .db.update(agentSessions)
    .set({ transcript: snapshot, updatedAt: now() })
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.id, sessionId)))
    .run();
}
```

Ensure every insert into `agentSessions` includes `transcript: []`.

- [ ] **Step 4: Run persistence tests and web typecheck**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- agentHistoryPersistence.test.ts
corepack pnpm --filter @markartland/web typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add apps/web/src/lib/server/agent.ts apps/web/src/lib/server/agentHistoryPersistence.test.ts
git commit -m "feat: persist agent presentation transcripts"
```

### Task 4: Make Streaming and Recovery Use the Same Durable Projection

**Files:**
- Modify: `apps/web/src/app/api/projects/[projectId]/agent/stream/route.ts`
- Modify: `apps/web/src/app/api/projects/[projectId]/agent/route.ts`
- Modify: `apps/web/src/lib/server/agentConversationRuntime.ts`
- Modify: `apps/web/src/lib/server/agentConversationRuntime.test.ts`
- Modify: `apps/web/src/components/agent/agentStreamLifecycle.test.ts`

- [ ] **Step 1: Write failing lifecycle tests**

Add tests proving:

- the stream route loads and begins the transcript before `session.send`;
- every display event calls the projector and persists before `writer.write`;
- usage annotation is applied to the transcript before `writeMessageAnnotation`;
- the history route returns persisted `messages` and `pendingQuestion`;
- the history route no longer calls `transcriptFromActiveEvents`;
- clearing/finishing the active-turn registry does not change returned transcript data;
- active turns remain isolated and cancellable by session.

The pure integration assertion should compare the same projector snapshot before and after a
simulated disconnect rather than checking only source strings.

- [ ] **Step 2: Run lifecycle tests and verify RED**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- agentConversationRuntime.test.ts agentStreamLifecycle.test.ts
```

Expected: FAIL because the routes still reconstruct from the registry.

- [ ] **Step 3: Integrate the projector into the stream route**

At execute start:

```ts
let transcript = beginTranscriptTurn(loadAgentTranscript(projectId, session.sessionId).messages, {
  turnId: `${session.sessionId}-${activeTurn.startedAt}`,
  user: {
    content: last.content,
    experimental_attachments: last.experimental_attachments,
  },
});
saveAgentTranscript(projectId, session.sessionId, persistedTranscript(transcript));
```

For every `SessionEvent`:

```ts
transcript = applyTranscriptEvent(transcript, normalizeDisplayEvent(event));
saveAgentTranscript(projectId, session.sessionId, persistedTranscript(transcript));
```

Only then write the existing AI SDK data-stream part. Keep `STREAM_EVENT_ROUTE_DECISIONS`, event
serialization, cancellation, `session.send`, `persistTurn`, sync events, and error handling
semantically unchanged.

Before writing usage annotation:

```ts
transcript = applyUsageAnnotation(transcript, annotation);
saveAgentTranscript(projectId, session.sessionId, persistedTranscript(transcript));
writer.writeMessageAnnotation(annotation);
```

- [ ] **Step 4: Simplify the active-turn registry and history route**

Registry keeps:

```ts
projectId
sessionId
controller
startedAt
settled
```

Remove `events`, `record()`, and `transcriptFromActiveEvents()`.

History route:

```ts
const transcript = loadAgentTranscript(projectId, session.sessionId);
return NextResponse.json({
  sessionId: session.sessionId,
  activeTurn: activeTurn ? { sessionId: session.sessionId, startedAt: activeTurn.startedAt } : null,
  messages:
    transcript.messages.length > 0 ? transcript.messages : session.visibleHistory(),
  pendingQuestion: transcript.pendingQuestion,
});
```

- [ ] **Step 5: Run lifecycle tests and verify GREEN**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- agentConversationRuntime.test.ts agentStreamLifecycle.test.ts agentHistoryPersistence.test.ts
```

Expected: PASS.

- [ ] **Step 6: Commit**

```powershell
git add apps/web/src/app/api/projects/[projectId]/agent/stream/route.ts apps/web/src/app/api/projects/[projectId]/agent/route.ts apps/web/src/lib/server/agentConversationRuntime.ts apps/web/src/lib/server/agentConversationRuntime.test.ts apps/web/src/components/agent/agentStreamLifecycle.test.ts
git commit -m "fix: restore agent streams from durable transcripts"
```

### Task 5: Restore All Visible Client Conversation State

**Files:**
- Modify: `apps/web/src/components/agent/AgentConversation.tsx`
- Create: `apps/web/src/components/agent/agentHistoryRestoration.test.ts`

- [ ] **Step 1: Write failing client contract tests**

Require the history response type to include:

```ts
pendingQuestion: UserQuestionData["question"] | null;
```

Require `HistoryMessage` to preserve:

```ts
experimental_attachments?: Message["experimental_attachments"];
annotations?: Message["annotations"];
```

Test that:

- restored messages are passed to `setMessages` unchanged;
- restored pending question is set when there is no locally newer question;
- beginning a new local submission clears the restored pending question;
- existing local stream messages are never overwritten by polling;
- active-history rendering keeps the same text/parts while only renderer mode changes.

- [ ] **Step 2: Run client tests and verify RED**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- agentHistoryRestoration.test.ts streamRendering.test.ts
```

Expected: FAIL because history pending state is not consumed.

- [ ] **Step 3: Implement additive restoration**

Pass `history.data?.pendingQuestion ?? null` into `ChatSession`.

Synchronize only outside a local stream:

```ts
useEffect(() => {
  if (status !== "submitted" && status !== "streaming") {
    setMessages(initialMessages as Message[]);
    setPendingQuestion(initialPendingQuestion);
  }
}, [initialMessages, initialPendingQuestion, status, setMessages]);
```

Keep `ask`, `submit`, stop behavior, query keys, polling interval, and stream endpoint unchanged.

- [ ] **Step 4: Run client tests and typecheck**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- agentHistoryRestoration.test.ts streamRendering.test.ts AgentConversationLayout.test.tsx
corepack pnpm --filter @markartland/web typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add apps/web/src/components/agent/AgentConversation.tsx apps/web/src/components/agent/agentHistoryRestoration.test.ts
git commit -m "fix: restore complete agent conversation state"
```

### Task 6: Prove Restart, Failure, and Exact Fidelity

**Files:**
- Modify: `apps/web/src/lib/server/agentTranscript.test.ts`
- Modify: `apps/web/src/lib/server/agentHistoryPersistence.test.ts`
- Modify: `apps/web/src/lib/server/agentConversationRuntime.test.ts`

- [ ] **Step 1: Add failing end-to-end state tests**

Create test fixtures that:

1. build a transcript through the same projector events used by the stream route;
2. serialize the snapshot through the database JSON column;
3. create a fresh database/session access context;
4. load the snapshot;
5. compare `JSON.stringify(restored)` with `JSON.stringify(liveSnapshot)`.

Include:

```text
user attachment
reasoning whitespace and punctuation
text A
tool call arguments
tool result
reasoning B
text B
usage annotation
pending user question
```

Add partial-turn cases where no finish event occurs and verify emitted characters remain.

- [ ] **Step 2: Run exact-fidelity tests and verify RED if any path is incomplete**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- agentTranscript.test.ts agentHistoryPersistence.test.ts agentConversationRuntime.test.ts
```

Expected before final integration corrections: at least one new assertion fails for any omitted
metadata or ordering boundary.

- [ ] **Step 3: Apply only the minimal corrections required by failing cases**

Do not modify `AgentSession`, provider payload construction, tool loop, request body schema, or
stream part names. Corrections stay in transcript projection, persistence, and restoration.

- [ ] **Step 4: Re-run exact-fidelity tests**

Run:

```powershell
corepack pnpm --filter @markartland/web test -- agentTranscript.test.ts agentHistoryPersistence.test.ts agentConversationRuntime.test.ts agentStreamLifecycle.test.ts agentHistoryRestoration.test.ts
```

Expected: PASS with exact structural and character equality.

- [ ] **Step 5: Commit**

```powershell
git add apps/web/src/lib/server/agentTranscript.test.ts apps/web/src/lib/server/agentHistoryPersistence.test.ts apps/web/src/lib/server/agentConversationRuntime.test.ts
git commit -m "test: prove durable agent transcript fidelity"
```

### Task 7: Update Architecture and Changelog

**Files:**
- Modify: `docs/ARCHITECTURE.md`
- Modify: `CHANGELOG.md`

- [ ] **Step 1: Update architecture documentation**

Replace the active-turn reconstruction description with:

```markdown
Agent model context and presentation history are separate durable projections. `AgentSession`
messages remain provider-facing context; `agent_sessions.transcript` stores the ordered UI message
parts. The stream route applies each visible event to the transcript before writing it to a client,
and live recovery plus completed history read that same transcript. The active-turn registry owns
only cancellation and settlement, never conversation reconstruction.
```

- [ ] **Step 2: Add changelog entry**

Record:

```markdown
- Unified live, route-restored, completed, and process-restored agent conversations around one
  durable presentation transcript, preserving reasoning, text boundaries, tool calls/results,
  attachments, usage annotations, and pending questions without changing the agent loop,
  provider context, stream request body, or tool contracts.
```

- [ ] **Step 3: Verify documentation policy**

Run:

```powershell
corepack pnpm normalize-line-endings
corepack pnpm exec biome check docs/ARCHITECTURE.md CHANGELOG.md docs/superpowers/specs/2026-06-19-agent-transcript-fidelity-design.md docs/superpowers/plans/2026-06-19-agent-transcript-fidelity.md
```

Expected: PASS.

- [ ] **Step 4: Commit**

```powershell
git add docs/ARCHITECTURE.md CHANGELOG.md docs/superpowers/specs/2026-06-19-agent-transcript-fidelity-design.md docs/superpowers/plans/2026-06-19-agent-transcript-fidelity.md
git commit -m "docs: define durable agent transcript invariant"
```

### Task 8: Full Verification

**Files:**
- Verify all modified files.

- [ ] **Step 1: Run focused tests**

```powershell
corepack pnpm --filter @markartland/db test -- agentTranscriptMigration.test.ts
corepack pnpm --filter @markartland/web test -- agentTranscript.test.ts agentHistoryPersistence.test.ts agentConversationRuntime.test.ts agentStreamLifecycle.test.ts agentHistoryRestoration.test.ts streamRendering.test.ts
```

Expected: all focused tests PASS.

- [ ] **Step 2: Run package tests**

```powershell
corepack pnpm --filter @markartland/agent test
corepack pnpm --filter @markartland/db test
corepack pnpm --filter @markartland/web test
```

Expected: all package tests PASS.

- [ ] **Step 3: Run static checks**

```powershell
corepack pnpm lint
corepack pnpm typecheck
```

Expected: PASS with no errors.

- [ ] **Step 4: Run build**

```powershell
corepack pnpm build
```

Expected: exit code 0.

- [ ] **Step 5: Run repository validation**

```powershell
corepack pnpm validate
```

Expected: normalization, lint, typecheck, tests, and build all PASS.

- [ ] **Step 6: Inspect final diff and residue**

```powershell
git diff --check
git status --short
rg -n "transcriptFromActiveEvents|agentTurnRegistry\\.record" apps/web/src
```

Expected:

- no whitespace errors;
- only intended source, test, migration, and documentation changes;
- no obsolete active-event transcript reconstruction references;
- no temporary scripts or generated test residue.
