# Agent Transcript Fidelity Design

## Goal

For every conversation created after this change, the transcript displayed during a live turn,
after route or window changes, after turn completion, and after a server restart must be derived
from the same durable source and must preserve the same ordered visible content character for
character.

The change must not alter the agent's reasoning loop, provider payload, tool execution order,
project-state mutations, conversation selection behavior, stream endpoint contract, or the
client's `useChat` submission contract.

## Current Failure

The application currently has three representations of one conversation:

1. Live UI parts assembled by the AI SDK from streamed reasoning, text, tool-call, and tool-result
   events.
2. An in-memory active-turn event buffer used when the browser disconnects and later polls.
3. Persisted agent messages reduced by `visibleHistory()` to user and assistant text.

These representations are not equivalent. Active-turn reconstruction accumulates assistant text
across tool boundaries, so `text A -> tool -> text B` can become
`text A -> tool -> text A+text B`. Completed history cannot reproduce reasoning or tool records
because those events are not persisted and `visibleHistory()` deliberately flattens the internal
agent protocol to text.

## Design Decision

Add a durable, normalized presentation transcript beside the existing internal agent messages.
This transcript is the sole source for rendering both live recovery and completed history.

The internal `AgentMessage[]` remains authoritative for model context and is not extended with UI
state. The presentation transcript is an independent projection intended only for deterministic
display and recovery.

### Why a Separate Projection

- Extending `AgentMessage` with reasoning deltas would leak presentation concerns into provider
  context and serialization contracts.
- Reconstructing UI parts from internal messages cannot recover reasoning and loses exact event
  boundaries.
- Keeping only an in-memory event buffer cannot survive turn completion or process restart.
- A separate projection preserves existing agent and provider contracts while making the UI
  representation durable.

## Durable Transcript Model

Each persisted conversation gains an optional `transcript` JSON column. Its value is an ordered
array of UI messages:

```ts
interface AgentTranscriptMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  parts?: AgentTranscriptPart[];
  experimental_attachments?: AgentTranscriptAttachment[];
  annotations?: AgentTranscriptAnnotation[];
}

type AgentTranscriptPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; reasoning: string }
  | {
      type: "tool-invocation";
      toolInvocation: {
        toolCallId: string;
        toolName: string;
        args: unknown;
        state: "call" | "result";
        result?: unknown;
      };
    };
```

The shape deliberately matches the subset already consumed by `AgentConversation`. Existing
history responses therefore keep the same `messages` field and message-part contract.

User attachment metadata and message annotations are retained because they affect visible
conversation output and usage totals. Binary attachment content remains in the existing upload
storage and is not duplicated in the transcript.

The new database column defaults to an empty array. Existing conversations may continue to fall
back to `visibleHistory()`; exact fidelity is guaranteed for conversations whose turns are created
after this change.

## Canonical Projection

A focused transcript projector owns all mutations of the presentation transcript.

At turn start it appends the submitted user message and creates a stable assistant-message
identity for that turn. Session events are then applied in arrival order:

- `reasoning_delta`: append to the current trailing reasoning part, or create a reasoning part.
- `assistant_delta`: append to the current trailing text part, or create a text part.
- `assistant_text`: populate text only when no assistant delta was observed for that model round.
- `tool_call`: append one tool-invocation part and close the current text/reasoning segment.
- `tool_result`: update the matching invocation in place without changing its original position.
- `usage`: append the same usage annotation written to the live stream.
- `user_question`: persist the pending question as presentation state until the next submitted
  user turn consumes it.
- non-display events: do not modify transcript parts.

Text accumulation is scoped to a single contiguous text part. It is never shared across a tool
boundary. The assistant message's `content` is the concatenation of its text parts and exists for
AI SDK compatibility; rendering order is always defined by `parts`.

Tool results use the same normalization and truncation policy for live streaming and durable
storage. This prevents a live tool card and its restored form from diverging.

## Live Data Flow

The stream route keeps its current AI SDK data-stream output. For every display event it first
applies the event to the canonical transcript projector and persists the updated transcript, then
writes the corresponding stream part to the connected browser.

This ordering establishes the durability boundary: if the browser disconnects after receiving an
event, the same event is already recoverable. If the browser disconnects before receiving it, the
next history poll obtains it from the durable transcript.

The existing in-memory active-turn registry remains responsible for cancellation, settlement, and
the `activeTurn` status. It no longer owns transcript reconstruction. Its event buffer can be
removed once no consumer depends on it.

## Route and Window Recovery

When `AgentConversation` remounts, the history endpoint returns the persisted transcript, any
pending user question, and the existing `activeTurn` marker. The client continues polling while
the turn is active and synchronizes the returned messages into `useChat` only when no local stream
is open.

Because polling and completed-history loading consume the same transcript array, changing routes,
closing and reopening the panel, selecting the conversation later, or restarting the server does
not invoke a different reconstruction algorithm.

The last active text part may still use the existing low-cost preformatted live renderer while the
turn is active. Its underlying text must be identical. Once the turn settles, the existing Markdown
renderer applies to the same unchanged part.

## Persistence and Failure Semantics

Transcript persistence follows the existing partial-turn durability policy:

- Successful turns retain all visible reasoning, tool, and text parts.
- Failed, timed-out, or explicitly cancelled turns retain every display event emitted before the
  failure.
- Internal agent history may roll back incomplete tool protocol as it does today; this does not
  delete already visible presentation records.
- Conversation deletion removes the transcript with the existing session row.

Writes update the existing conversation row and do not create a second conversation identity.
Turn-start persistence continues to activate and title the conversation through the current path.

## Compatibility Boundaries

The following contracts remain unchanged:

- `AgentSession.send()` input, return value, and provider-facing `AgentMessage[]`.
- `SessionEvent` meanings and event ordering.
- `POST /api/projects/:projectId/agent/stream` request body.
- AI SDK data-stream parts written by the stream endpoint.
- `GET /api/projects/:projectId/agent` response fields.
- `AgentConversation` submission, cancellation, polling, and conversation-selection behavior.
- Existing `agent_sessions.messages` and `chunks` data.

The history response is enhanced through optional message metadata and an optional
`pendingQuestion` field. Existing fields retain their names and meanings.

## Fidelity Definition

For a turn, the canonical comparison value is the ordered transcript message structure after
normalizing JSON object key order:

- identical user and assistant message order;
- identical part order and part types;
- identical reasoning and text strings, including whitespace and punctuation;
- identical tool-call identifiers, names, arguments, state, and displayed result;
- identical attachment metadata and usage annotations;
- identical pending user question text and choices;
- identical assistant `content`.

Transient UI state such as an open accordion, spinner animation frame, scroll position, or the
choice between live `<pre>` and settled Markdown rendering is not conversation content and is
outside the equality guarantee.

## Verification

Tests must prove the following through red-green development:

1. `text A -> tool call -> tool result -> text B` restores as two distinct text parts without
   duplication.
2. Interleaved reasoning, tools, and text preserve exact order and characters.
3. Streaming deltas plus final `assistant_text` do not duplicate text.
4. A disconnected client obtains a transcript equal to the canonical live projection.
5. A completed conversation returns the same transcript after the active registry is cleared.
6. A newly constructed server session restores the same transcript from the database.
7. Failed and cancelled turns retain the visible partial transcript.
8. Attachments, usage annotations, and pending user questions survive route changes and completed
   history loading.
9. Existing stream request and response contract tests continue to pass.
10. Existing agent session, tool-loop, persistence, and web tests continue to pass.

Verification includes the focused transcript tests, web test suite, agent package test suite,
type checking, linting, and the repository validation command.

## Documentation

Implementation updates `docs/ARCHITECTURE.md` to describe the separation between model context and
the durable presentation projection. `CHANGELOG.md` records the reason, scope, contract-preserving
design, and future invariant that all conversation surfaces consume the same transcript source.
