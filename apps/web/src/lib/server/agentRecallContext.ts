import { type AgentMessage, estimateTokens } from "@markartland/agent";
import type { MarkArtLandDb } from "@markartland/db";
import type { AgentArchiveReadResult, AgentArchiveSearchMatch } from "./agentArchive";
import { type ContextPinView, listContextPins } from "./dataObjects/contextPinCommands";
import {
  type DomainFailure,
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { type ConfirmedDecision, listConfirmedDecisions } from "./dataObjects/decisionCommands";

export const DEFAULT_AGENT_RECALL_TOKEN_BUDGET = 2_048;

export type AgentRecallSource = "confirmed_decision" | "context_pin" | "archive";

export interface AgentRecallScope {
  projectId: string;
  sessionId: string;
  /** Omit for project/session scope. When present, matching episode pins are added as well. */
  episodeId?: string;
}

export type AgentRecallArchiveItem = AgentArchiveReadResult | AgentArchiveSearchMatch;

export interface AgentRecallArchiveInput {
  /** Makes the authorization scope of pre-fetched archive results explicit. */
  projectId: string;
  items: readonly AgentRecallArchiveItem[];
}

export interface BuildAgentRecallContextInput extends AgentRecallScope {
  tokenBudget?: number;
  /** Archive search/read stays optional and is performed by the archive owner, never here. */
  archive?: AgentRecallArchiveInput;
}

export interface AgentRecallEntry {
  source: AgentRecallSource;
  sourceId: string;
  sourceLabel: string;
  scope: {
    projectId: string;
    sessionId: string | null;
    episodeId: string | null;
  };
  content: string;
  estimatedTokens: number;
  provenance?: {
    turnId?: string;
    confirmedAt?: number;
    archiveChunkIndex?: number;
  };
}

export interface AgentRecallSourceCounts {
  eligible: number;
  included: number;
  unavailable: number;
  truncated: number;
}

export interface AgentRecallContext {
  scope: AgentRecallScope;
  text: string;
  entries: AgentRecallEntry[];
  tokenBudget: number;
  estimatedTokens: number;
  truncatedCount: number;
  unavailableCount: number;
  counts: Record<AgentRecallSource, AgentRecallSourceCounts>;
  archiveState: "not_requested" | "provided";
}

type RecallCandidate = Omit<AgentRecallEntry, "estimatedTokens">;

function failure(value: unknown): value is DomainFailure {
  return Boolean(value && typeof value === "object" && (value as DomainFailure).ok === false);
}

function requiredScopeId(value: string | undefined, label: string): string | DomainFailure {
  const normalized = value?.trim();
  return normalized || domainFailure("invalid_input", `${label} is required`);
}

function validTokenBudget(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

function compareOptionalNumberDescending(left?: number | null, right?: number | null): number {
  return (right ?? 0) - (left ?? 0);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function confirmedDecisionCandidates(
  projectId: string,
  decisions: readonly ConfirmedDecision[],
): { candidates: RecallCandidate[]; unavailable: number } {
  const candidates = decisions
    .filter(
      (decision) =>
        decision.confirmedAt !== null &&
        Boolean(decision.confirmedBy?.trim()) &&
        Boolean(decision.sourceSessionId?.trim()) &&
        Boolean(decision.sourceTurnId?.trim()) &&
        Boolean(decision.candidateFingerprint?.trim()),
    )
    .sort(
      (left, right) =>
        compareOptionalNumberDescending(left.confirmedAt, right.confirmedAt) ||
        right.createdAt - left.createdAt ||
        compareText(left.id, right.id),
    )
    .map(
      (decision): RecallCandidate => ({
        source: "confirmed_decision",
        sourceId: decision.id,
        sourceLabel: `confirmed decision:${decision.decisionKey ?? decision.id}`,
        scope: { projectId, sessionId: null, episodeId: null },
        content: [decision.title.trim(), decision.content.trim()].filter(Boolean).join("\n"),
        provenance: {
          turnId: decision.sourceTurnId ?? undefined,
          confirmedAt: decision.confirmedAt ?? undefined,
        },
      }),
    )
    .filter((candidate) => candidate.content.length > 0);
  return { candidates, unavailable: decisions.length - candidates.length };
}

function pinCandidates(pins: readonly ContextPinView[]): {
  candidates: RecallCandidate[];
  unavailable: number;
} {
  const enabled = pins.filter((pin) => pin.enabled);
  const candidates = enabled
    .filter(
      (pin): pin is ContextPinView & { message: { state: "available"; content: string } } =>
        pin.message.state === "available" && pin.message.content.trim().length > 0,
    )
    .sort(
      (left, right) =>
        left.order - right.order ||
        Number(Boolean(right.episodeId)) - Number(Boolean(left.episodeId)) ||
        left.createdAt - right.createdAt ||
        compareText(left.id, right.id),
    )
    .map(
      (pin): RecallCandidate => ({
        source: "context_pin",
        sourceId: pin.id,
        sourceLabel: `context pin:${pin.messageId}`,
        scope: {
          projectId: pin.projectId,
          sessionId: pin.sessionId,
          episodeId: pin.episodeId || null,
        },
        content: pin.message.content.trim(),
      }),
    );
  return { candidates, unavailable: enabled.length - candidates.length };
}

function archiveContent(item: AgentRecallArchiveItem): string | null {
  if (item.availability !== "available") return null;
  if ("content" in item) return item.content.trim() || null;
  return item.snippet.trim() || null;
}

function archiveCandidates(
  projectId: string,
  items: readonly AgentRecallArchiveItem[],
): { candidates: RecallCandidate[]; unavailable: number } {
  const candidates = items
    .map((item) => ({ item, content: archiveContent(item) }))
    .filter(
      (entry): entry is { item: AgentRecallArchiveItem; content: string } => entry.content !== null,
    )
    .sort(
      (left, right) =>
        compareOptionalNumberDescending(
          "createdAt" in left.item ? left.item.createdAt : null,
          "createdAt" in right.item ? right.item.createdAt : null,
        ) ||
        compareText(left.item.sessionId, right.item.sessionId) ||
        left.item.chunkIndex - right.item.chunkIndex ||
        compareText(left.content, right.content),
    )
    .map(
      ({ item, content }): RecallCandidate => ({
        source: "archive",
        sourceId: `${item.sessionId}:${item.chunkIndex}`,
        sourceLabel: `archive:${item.sessionId}:${item.chunkIndex}`,
        scope: { projectId, sessionId: item.sessionId, episodeId: null },
        content,
        provenance: { archiveChunkIndex: item.chunkIndex },
      }),
    );
  return { candidates, unavailable: items.length - candidates.length };
}

function renderEntry(entry: RecallCandidate): string {
  const scope = [
    `project=${JSON.stringify(entry.scope.projectId)}`,
    entry.scope.sessionId ? `session=${JSON.stringify(entry.scope.sessionId)}` : null,
    entry.scope.episodeId ? `episode=${JSON.stringify(entry.scope.episodeId)}` : null,
  ]
    .filter((value): value is string => value !== null)
    .join(" ");
  return `[RECALL source=${entry.source} label=${JSON.stringify(entry.sourceLabel)} ${scope}]\n${entry.content}`;
}

function estimateTextTokens(text: string): number {
  if (!text) return 0;
  const message: AgentMessage = { role: "system", content: text };
  return estimateTokens([message]);
}

function emptyCounts(): Record<AgentRecallSource, AgentRecallSourceCounts> {
  return {
    confirmed_decision: { eligible: 0, included: 0, unavailable: 0, truncated: 0 },
    context_pin: { eligible: 0, included: 0, unavailable: 0, truncated: 0 },
    archive: { eligible: 0, included: 0, unavailable: 0, truncated: 0 },
  };
}

/**
 * Builds read-only, deterministic per-turn recall context. It never mutates prompt/history state,
 * performs provider work, or substitutes snapshots/metadata for unavailable source content.
 */
export function buildAgentRecallContext(
  db: MarkArtLandDb,
  operation: OperationContext,
  input: BuildAgentRecallContextInput,
): DomainResult<AgentRecallContext> {
  const projectId = requiredScopeId(input.projectId, "projectId");
  if (typeof projectId !== "string") return projectId;
  if (operation.projectId?.trim() !== projectId) {
    return domainFailure("invalid_relation", "Recall project does not match operation project");
  }
  const sessionId = requiredScopeId(input.sessionId, "sessionId");
  if (typeof sessionId !== "string") return sessionId;
  const episodeId = input.episodeId?.trim();
  if (input.episodeId !== undefined && !episodeId) {
    return domainFailure("invalid_input", "episodeId must not be blank when provided");
  }
  const tokenBudget = input.tokenBudget ?? DEFAULT_AGENT_RECALL_TOKEN_BUDGET;
  if (!validTokenBudget(tokenBudget)) {
    return domainFailure("invalid_input", "tokenBudget must be a non-negative integer");
  }
  if (input.archive && input.archive.projectId.trim() !== projectId) {
    return domainFailure("invalid_relation", "Archive results do not belong to the recall project");
  }

  const decisions = listConfirmedDecisions(db, operation);
  if (failure(decisions)) return decisions;
  const projectPins = listContextPins(db, operation, { sessionId });
  if (failure(projectPins)) return projectPins;
  const episodePins = episodeId
    ? listContextPins(db, operation, { sessionId, episodeId })
    : domainSuccess<ContextPinView[]>([]);
  if (failure(episodePins)) return episodePins;

  const decisionGroup = confirmedDecisionCandidates(projectId, decisions.value);
  const pinGroup = pinCandidates([...projectPins.value, ...episodePins.value]);
  const archiveGroup = archiveCandidates(projectId, input.archive?.items ?? []);
  const groups: Array<[AgentRecallSource, typeof decisionGroup]> = [
    ["confirmed_decision", decisionGroup],
    ["context_pin", pinGroup],
    ["archive", archiveGroup],
  ];

  const counts = emptyCounts();
  const included: AgentRecallEntry[] = [];
  let text = "";
  for (const [source, group] of groups) {
    counts[source].eligible = group.candidates.length;
    counts[source].unavailable = group.unavailable;
    for (const candidate of group.candidates) {
      const block = renderEntry(candidate);
      const nextText = text ? `${text}\n\n${block}` : block;
      const nextTokens = estimateTextTokens(nextText);
      if (nextTokens > tokenBudget) {
        counts[source].truncated += 1;
        continue;
      }
      text = nextText;
      included.push({ ...candidate, estimatedTokens: estimateTextTokens(block) });
      counts[source].included += 1;
    }
  }

  return domainSuccess({
    scope: { projectId, sessionId, ...(episodeId ? { episodeId } : {}) },
    text,
    entries: included,
    tokenBudget,
    estimatedTokens: estimateTextTokens(text),
    truncatedCount: Object.values(counts).reduce((total, count) => total + count.truncated, 0),
    unavailableCount: Object.values(counts).reduce((total, count) => total + count.unavailable, 0),
    counts,
    archiveState: input.archive ? "provided" : "not_requested",
  });
}
