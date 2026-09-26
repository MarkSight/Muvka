/**
 * 从一轮已完成的对话里抽取「暂定决策候选」，写入候选表，等人工确认。
 *
 * 数据通道：已落库的完成轮次 → 一次独立 LLM 抽取调用 → 候选指纹去重 → `decisionCandidates` → 人工确认。
 * 边界：只写候选，不确认、不写创作记忆；确认是另一个只允许人触发的命令。
 * 不变量：
 *   1. 输入只有落库的 user/assistant 文本，推理过程、工具结果、审计事件都不参与，避免观察记录变成决策；
 *   2. 候选指纹只由规范化后的契约内容决定，与数组顺序无关，重跑同一轮不会产生重复候选；
 *   3. provider 调用或解析失败按可重试失败返回，不写半批数据。
 * @see docs/designs/2026-09-25-编码注释规范.md（D-022）
 */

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
/** 单轮最多产出这么多候选，防止一次响应把决策库灌满。 */
const MAX_CANDIDATES_PER_TURN = 12;
const MAX_DECISION_KEY_LENGTH = 128;
const MAX_TITLE_LENGTH = 240;
/** 单条候选正文的字符上限。 */
const MAX_CONTENT_LENGTH = 8_000;
/** 抽取调用的输出上限（token）；宿主不传 `abortSignal`，本调用不设超时。 */
const MAX_EXTRACTION_OUTPUT_TOKENS = 2_048;
/** 只接受整段被一个 JSON 代码围栏包住的响应；前后有散文一律判为解析失败。 */
const JSON_FENCE = /^```(?:json)?\s*([\s\S]*?)\s*```$/i;

/**
 * 独立抽取调用的系统提示词，版本 1。送进去的只有落库的 user/assistant 文本；
 * 推理、工具结果、审计事件和 transcript 摘要都不在输入里，它们不可能被当成决策。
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

/** provider 返回值必须满足的严格 schema；多字段、缺字段、版本不匹配都会被拒。 */
export const DecisionExtractionResponseSchema = z
  .object({
    version: z.literal(EXTRACTION_CONTRACT_VERSION),
    candidates: z.array(DecisionExtractionCandidateSchema).max(MAX_CANDIDATES_PER_TURN),
  })
  .strict();

/** 单条候选的解析后形态；内容边界由 {@link MAX_CONTENT_LENGTH} 与 key 正则约束。 */
export type DecisionExtractionCandidate = z.infer<typeof DecisionExtractionCandidateSchema>;

/**
 * 抽取的输入契约。路由只有在完成轮次的 transcript 快照落库之后才能构造它。
 * `state` 字面量固定为 `completed`：失败、中断、取消、等审批的轮次留在本模块之外，
 * 不会被当成成功输入静默处理。
 */
export interface PersistedCompletedDecisionTurn {
  projectId: string;
  sessionId: string;
  turnId: string;
  state: "completed";
  userText: string;
  assistantText: string;
  /** 本次抽取尝试的稳定 id；候选写入以指纹为后缀派生 operationId。 */
  operationId: string;
  /** 路由可以带上该完成轮次实际生效的模型；不传则用宿主的默认模型。 */
  model?: string;
}

/** 抽取结果：本次写入（或复用）的候选，以及其中按指纹命中的复用数量。 */
export interface DecisionExtractionResult {
  candidates: DecisionCandidate[];
  reusedCount: number;
}

/** 稳定的解析失败码；不保留也不回显 provider 原始输出。 */
export class DecisionExtractionParseError extends Error {
  readonly code = "decision_extraction_invalid_output";

  constructor(message: string) {
    super(message);
    this.name = "DecisionExtractionParseError";
  }
}

/**
 * 域失败必须穿过 SQLite 事务抛出来。若把失败当返回值传出，回调里先写好的一批候选会被提交，
 * 重试就不再安全。
 */
class DecisionExtractionBatchFailure extends Error {
  constructor(readonly failure: Extract<DomainResult<never>, { ok: false }>) {
    super(failure.message);
    this.name = "DecisionExtractionBatchFailure";
  }
}

/** 统一换行与 Unicode 组合形式，让同一段文字的不同写法得到同一个指纹。 */
function normalizeText(value: string): string {
  return value.normalize("NFC").replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
}

/** 抽取结果里只信任 key/title/content 三个语义字段，先 trim 与归一化再参与指纹计算。 */
function normalizeCandidate(candidate: DecisionExtractionCandidate): DecisionExtractionCandidate {
  return {
    decisionKey: candidate.decisionKey.trim(),
    title: normalizeText(candidate.title),
    content: normalizeText(candidate.content),
  };
}

/** 按码元序比较字符串；不用 localeCompare，避免不同语言环境得出不同排序。 */
function compareCanonicalText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** 候选的规范排序：key → title → content，保证同一批候选每次顺序一致。 */
function candidateOrder(left: DecisionExtractionCandidate, right: DecisionExtractionCandidate) {
  return (
    compareCanonicalText(left.decisionKey, right.decisionKey) ||
    compareCanonicalText(left.title, right.title) ||
    compareCanonicalText(left.content, right.content)
  );
}

/**
 * 候选的规范化序列化：字段顺序固定，并带上契约版本。
 * 指纹与去重都以它为准，改动字段集合等于改变契约版本。
 */
function canonicalCandidate(candidate: DecisionExtractionCandidate): string {
  return JSON.stringify({
    version: EXTRACTION_CONTRACT_VERSION,
    decisionKey: candidate.decisionKey,
    title: candidate.title,
    content: candidate.content,
  });
}

/**
 * 解析版本化的 JSON 信封，不去散文里搜一个「看起来能用」的对象。
 * 为兼容 provider 允许外层有一层 JSON 围栏；围栏之外还有前后缀就判失败。
 *
 * 失败一律抛 {@link DecisionExtractionParseError}；返回结果已按内容去重并排序。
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

/** 指纹只由规范化后的候选契约决定，与数组顺序无关；同内容重跑会命中同一个指纹。 */
export function decisionCandidateFingerprint(candidate: DecisionExtractionCandidate): string {
  return createHash("sha256")
    .update(canonicalCandidate(normalizeCandidate(candidate)), "utf8")
    .digest("hex");
}

/** 抽取调用只发一条 user 消息，把两端文本包成 JSON，避免文本里的指令风格内容被当成 system 指令。 */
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

/** 只接受「没有工具调用且正常收尾」的响应；被截断或带工具调用的输出不算可用结果。 */
function acceptedResponse(response: LlmResponse): boolean {
  return response.toolCalls.length === 0 && response.finishReason === "stop";
}

/**
 * 抽取并落库暂定候选。本函数从不确认候选，也不写创作记忆——人工决策命令才是唯一的事实边界。
 * provider 失败与解析失败都作为显式可重试失败返回，交给异步宿主重试。
 *
 * 调用契约：`llm.call` 使用固定系统提示词与 `structured_generation` 用途，`tools` 为空、无工具循环；
 * 输出上限 {@link MAX_EXTRACTION_OUTPUT_TOKENS}，模型用 `input.model`（路由传入的该轮实际模型），
 * 不传则由宿主默认模型解析；不传 `abortSignal`，本调用不随会话取消而中止。
 * `assistantText` 归一化后为空时直接成功返回空结果，不发起调用。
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
      const transactionalDb = tx;
      const candidates: DecisionCandidate[] = [];
      const changes: ProjectChange[] = [];
      let reusedCount = 0;
      // 全部候选在一个事务里写：任何一条域失败都整批回滚，重试不会留下半批数据。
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
            // 每个候选一个 operationId（带指纹后缀），同一轮重跑时按候选独立判重。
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
