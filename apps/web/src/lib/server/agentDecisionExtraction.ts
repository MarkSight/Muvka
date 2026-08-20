import { createHash } from "node:crypto";
import type { LlmClient, LlmResponse } from "@markartland/agent";
import type { MarkArtLandDb } from "@markartland/db";
import type { ProjectChange } from "@markartland/shared";
import { z } from "zod";
import {
  type DomainResult,
  createOperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import {
  type CreateDecisionCandidateInput,
  type DecisionCandidate,
  createDecisionCandidate,
} from "./dataObjects/decisionCommands";

const EXTRACTION_CONTRACT_VERSION = 1 as const;
const MAX_CANDIDATES_PER_TURN = 12;
const MAX_DECISION_KEY_LENGTH = 128;
const MAX_TITLE_LENGTH = 240;
const MAX_CONTENT_LENGTH = 8_000;
const MAX_EXTRACTION_OUTPUT_TOKENS = 2_048;
const JSON_FENCE = /^```(?:json)?\s*([\s\S]*?)\s*```$/i;

/**
 * Stable, versioned contract for the isolated extraction call. The extractor receives only the
 * persisted user/assistant text. Reasoning, tool results, audit events and transcript summaries
 * are intentionally absent, so none of those observer records can become a decision candidate.
 */
export const DECISION_EXTRACTION_SYSTEM_PROMPT = `You extract provisional project decision candidates from one completed conversation turn.
Return exactly one JSON object and no prose or Markdown:
{"version":1,"candidates":[{"decisionKey":"stable.language_independent.key","title":"short label","content":"the explicit durable decision"}]}

Rules:
- Include only explicit, durable project decisions stated or accepted in the assistant response.
- Do not treat proposals, questions, guesses, examples, summaries, tool output or audit evidence as decisions.
- Do not invent a decision from the user's request when the assistant did not decide it.
- decisionKey must match ^[a-z0-9][a-z0-9._:-]*$ and remain stable across languages.
- Return {"version":1,"candidates":[]} when there is no decision.`;

const DecisionExtractionCandidateSchema = z
  .object({
    decisionKey: z
      .string()
      .min(1)
      .max(MAX_DECISION_KEY_LENGTH)
      .regex(/^[a-z0-9][a-z0-9._:-]*$/),
    title: z.string().max(MAX_TITLE_LENGTH),
    content: z.string().min(1).max(MAX_CONTENT_LENGTH),
  })
  .strict();

export const DecisionExtractionResponseSchema = z
  .object({
    version: z.literal(EXTRACTION_CONTRACT_VERSION),
    candidates: z.array(DecisionExtractionCandidateSchema).max(MAX_CANDIDATES_PER_TURN),
  })
  .strict();

export type DecisionExtractionCandidate = z.infer<typeof DecisionExtractionCandidateSchema>;

/**
 * The route owner may construct this value only after the completed transcript snapshot has been
 * persisted. The literal state keeps failed, interrupted, cancelled and approval-waiting turns
 * outside this owner instead of silently treating them as successful input.
 */
export interface PersistedCompletedDecisionTurn {
  projectId: string;
  sessionId: string;
  turnId: string;
  state: "completed";
  userText: string;
  assistantText: string;
  /** Stable id for this extraction attempt. Candidate writes derive child ids from fingerprints. */
  operationId: string;
  /** The route may preserve the completed turn's effective model selection. */
  model?: string;
}

export interface DecisionExtractionResult {
  candidates: DecisionCandidate[];
  reusedCount: number;
}

/** Stable parse error code without retaining or echoing provider output. */
export class DecisionExtractionParseError extends Error {
  readonly code = "decision_extraction_invalid_output";

  constructor(message: string) {
    super(message);
    this.name = "DecisionExtractionParseError";
  }
}

/**
 * Domain failures must escape the SQLite transaction as an exception. Returning one from the
 * callback would commit candidate rows written earlier in the batch, which makes retry unsafe.
 */
class DecisionExtractionBatchFailure extends Error {
  constructor(readonly failure: Extract<DomainResult<never>, { ok: false }>) {
    super(failure.message);
    this.name = "DecisionExtractionBatchFailure";
  }
}

function normalizeText(value: string): string {
  return value.normalize("NFC").replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
}

function normalizeCandidate(candidate: DecisionExtractionCandidate): DecisionExtractionCandidate {
  return {
    decisionKey: candidate.decisionKey.trim(),
    title: normalizeText(candidate.title),
    content: normalizeText(candidate.content),
  };
}

function compareCanonicalText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function candidateOrder(left: DecisionExtractionCandidate, right: DecisionExtractionCandidate) {
  return (
    compareCanonicalText(left.decisionKey, right.decisionKey) ||
    compareCanonicalText(left.title, right.title) ||
    compareCanonicalText(left.content, right.content)
  );
}

function canonicalCandidate(candidate: DecisionExtractionCandidate): string {
  return JSON.stringify({
    version: EXTRACTION_CONTRACT_VERSION,
    decisionKey: candidate.decisionKey,
    title: candidate.title,
    content: candidate.content,
  });
}

/**
 * Parse the versioned JSON envelope without searching arbitrary prose for a convenient object.
 * One optional JSON fence is accepted for provider compatibility; any prefix/suffix is rejected.
 */
export function parseDecisionExtractionResponse(text: string): DecisionExtractionCandidate[] {
  const trimmed = text.trim();
  const fenced = JSON_FENCE.exec(trimmed);
  const json = fenced?.[1]?.trim() ?? trimmed;
  let decoded: unknown;
  try {
    decoded = JSON.parse(json);
  } catch {
    throw new DecisionExtractionParseError("Extraction response is not valid JSON");
  }
  const parsed = DecisionExtractionResponseSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new DecisionExtractionParseError("Extraction response does not match contract version 1");
  }

  const unique = new Map<string, DecisionExtractionCandidate>();
  for (const raw of parsed.data.candidates) {
    const candidate = normalizeCandidate(raw);
    if (!candidate.content) {
      throw new DecisionExtractionParseError(
        "Extraction candidate content is blank after normalization",
      );
    }
    unique.set(canonicalCandidate(candidate), candidate);
  }
  return [...unique.values()].sort(candidateOrder);
}

/** The fingerprint depends only on the normalized candidate contract, never array order. */
export function decisionCandidateFingerprint(candidate: DecisionExtractionCandidate): string {
  return createHash("sha256")
    .update(canonicalCandidate(normalizeCandidate(candidate)), "utf8")
    .digest("hex");
}

function extractionMessages(input: PersistedCompletedDecisionTurn) {
  return [
    {
      role: "user" as const,
      content: JSON.stringify({
        userText: normalizeText(input.userText),
        assistantText: normalizeText(input.assistantText),
      }),
    },
  ];
}

function acceptedResponse(response: LlmResponse): boolean {
  return response.toolCalls.length === 0 && response.finishReason === "stop";
}

/**
 * Extract and persist provisional candidates. This function never confirms a candidate and never
 * writes creative memory; the separate human-only decision command remains the sole durable-fact
 * boundary. Provider and parse failures are explicit retryable failures for the asynchronous host.
 */
export async function extractDecisionCandidatesFromPersistedTurn(
  db: MarkArtLandDb,
  llm: Pick<LlmClient, "call">,
  input: PersistedCompletedDecisionTurn,
): Promise<DomainResult<DecisionExtractionResult>> {
  if (input.state !== "completed") {
    return domainFailure(
      "invalid_transition",
      "Decision extraction requires a persisted completed turn",
    );
  }
  if (
    typeof input.projectId !== "string" ||
    typeof input.sessionId !== "string" ||
    typeof input.turnId !== "string" ||
    typeof input.operationId !== "string" ||
    typeof input.userText !== "string" ||
    typeof input.assistantText !== "string" ||
    (input.model !== undefined && typeof input.model !== "string")
  ) {
    return domainFailure("invalid_input", "Decision extraction input has invalid field types");
  }
  const projectId = input.projectId.trim();
  const sessionId = input.sessionId.trim();
  const turnId = input.turnId.trim();
  const operationId = input.operationId.trim();
  if (!projectId || !sessionId || !turnId || !operationId) {
    return domainFailure(
      "invalid_input",
      "projectId, sessionId, turnId and operationId are required for decision extraction",
    );
  }

  const assistantText = normalizeText(input.assistantText);
  if (!assistantText) return domainSuccess({ candidates: [], reusedCount: 0 });

  let response: LlmResponse;
  try {
    response = await llm.call({
      system: DECISION_EXTRACTION_SYSTEM_PROMPT,
      messages: extractionMessages({ ...input, projectId, sessionId, turnId, operationId }),
      tools: [],
      ...(input.model ? { model: input.model } : {}),
      maxOutputTokens: MAX_EXTRACTION_OUTPUT_TOKENS,
      purpose: "structured_generation",
    });
  } catch {
    return domainFailure("operation_failed", "Decision extraction provider call failed", {
      retryable: true,
    });
  }
  if (!acceptedResponse(response)) {
    return domainFailure("operation_failed", "Decision extraction provider output was incomplete", {
      retryable: true,
    });
  }

  let extracted: DecisionExtractionCandidate[];
  try {
    extracted = parseDecisionExtractionResponse(response.text);
  } catch (error) {
    return domainFailure(
      "operation_failed",
      error instanceof DecisionExtractionParseError
        ? error.message
        : "Decision extraction output could not be parsed",
      {
        retryable: true,
        details: {
          code:
            error instanceof DecisionExtractionParseError
              ? error.code
              : "decision_extraction_parse_failed",
        },
      },
    );
  }

  let batch: DecisionExtractionResult & { changes: ProjectChange[] };
  try {
    batch = db.transaction((tx) => {
      const transactionalDb = tx as unknown as MarkArtLandDb;
      const candidates: DecisionCandidate[] = [];
      const changes: ProjectChange[] = [];
      let reusedCount = 0;
      for (const candidate of extracted) {
        const fingerprint = decisionCandidateFingerprint(candidate);
        const candidateInput: CreateDecisionCandidateInput = {
          sessionId,
          turnId,
          fingerprint,
          decisionKey: candidate.decisionKey,
          title: candidate.title,
          content: candidate.content,
        };
        const stored = createDecisionCandidate(
          transactionalDb,
          createOperationContext({
            projectId,
            actor: "system",
            source: "task",
            operationId: `${operationId}:${fingerprint}`,
          }),
          candidateInput,
        );
        if (!stored.ok) throw new DecisionExtractionBatchFailure(stored);
        if (stored.reused) reusedCount++;
        candidates.push(stored.value);
        changes.push(...stored.changes);
      }
      return { candidates, reusedCount, changes };
    });
  } catch (error) {
    if (error instanceof DecisionExtractionBatchFailure) return error.failure;
    return domainFailure("operation_failed", "Decision candidate batch could not be committed", {
      retryable: true,
    });
  }
  return domainSuccess(
    { candidates: batch.candidates, reusedCount: batch.reusedCount },
    batch.changes,
    extracted.length > 0 ? { reused: batch.reusedCount === extracted.length } : {},
  );
}
