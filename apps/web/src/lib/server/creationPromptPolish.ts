import type { LlmClient } from "@markartland/agent";
import type { MarkArtLandDb } from "@markartland/db";
import type { CreationGenerationMode, GenerationModality } from "@markartland/shared";
import {
  type ResolvedText,
  buildRecordingLlmClient,
  defaultTextModelNameForOwner,
  encodeModelRef,
  resolveTextLlmForOwner,
} from "./llm";
import { readSkillResource, skillSource } from "./skills";

/**
 * AI prompt polish for the creation composer (首页生成卡 · AI 润色, 2026-09-24).
 *
 * One short text-model call rewrites the creator's draft prompt for the model
 * family they picked. The model-specific knowledge is NOT hardcoded here: the
 * family's own skill (e.g. `minimax-h3` + its Base / Reference structure
 * resource) is injected into the system prompt, so improving that skill
 * improves polish without touching this module.
 *
 * Uses the caller's own configured default text model (global default binding
 * → first enabled provider, personal connection → system fallback for
 * credentials — same resolution every other text call in the app follows),
 * uncharged like thread titling ("" projectId), and follows the unified LLM
 * contract: declared purpose, per-call output cap, timeout and an AbortSignal.
 */

export const POLISH_MAX_INPUT_CHARS = 4_000;
const POLISH_MAX_OUTPUT_TOKENS = 2_048;
const POLISH_TIMEOUT_MS = 45_000;
/** Skill text budget: the core guidance + the route's structure reference. */
const SKILL_BUDGET_CHARS = 9_000;

interface PolishSkill {
  name: string;
  /** Resources (inside the skill package) to inject for this route. */
  resources: string[];
}

/** Family → the skill that carries its prompt-writing knowledge. */
export function polishSkillFor(
  familyId: string,
  modality: GenerationModality,
  mode: CreationGenerationMode,
): PolishSkill {
  if (familyId.startsWith("minimax-h3")) {
    return {
      name: "minimax-h3",
      resources: [
        mode === "reference" ? "references/reference-prompt.md" : "references/base-prompt.md",
      ],
    };
  }
  if (familyId.startsWith("seedance")) return { name: "seedance-prompting", resources: [] };
  if (modality === "image") return { name: "image-gen-usage", resources: [] };
  return { name: "video-gen-prompting", resources: [] };
}

/** Drops the skill's tool-call section — polish is a plain text call without tools. */
function stripRuntimeToolUse(instructions: string): string {
  return instructions.replace(/## Runtime Tool Use[\s\S]*?(?=\n## |\n# |$)/, "").trim();
}

export function loadPolishSkillText(skill: PolishSkill): string {
  const loaded = skillSource().find(skill.name);
  const parts: string[] = [];
  if (loaded) parts.push(stripRuntimeToolUse(loaded.instructions));
  for (const resource of skill.resources) {
    const text = readSkillResource(skill.name, resource);
    if (text) parts.push(text.trim());
  }
  return parts.join("\n\n").slice(0, SKILL_BUDGET_CHARS);
}

export interface PolishRequest {
  text: string;
  familyId: string;
  modality: GenerationModality;
  mode: CreationGenerationMode;
  /** Reference counts by kind, so the rewrite can bind "图1/图2" correctly. */
  references: { image: number; video: number; audio: number };
  durationSec?: number;
  aspect?: string;
  nativeAudio?: boolean;
}

export function buildPolishSystemPrompt(request: PolishRequest, skillText: string): string {
  const spec = [
    request.modality === "video" ? "视频" : "图片",
    request.durationSec ? `${request.durationSec} 秒` : null,
    request.aspect && request.aspect !== "adaptive" ? `画幅 ${request.aspect}` : null,
    request.nativeAudio ? "模型原生输出音画（声音与画面同步生成）" : null,
    `创作路线 ${request.mode}`,
    request.references.image + request.references.video + request.references.audio > 0
      ? `已附参考：图片 ${request.references.image} · 视频 ${request.references.video} · 音频 ${request.references.audio}`
      : "没有参考素材",
  ]
    .filter(Boolean)
    .join("；");
  return [
    "你是漫剧/短剧生成提示词润色师。把用户的草稿改写成更适合目标模型出片的提示词。",
    `目标：${spec}。`,
    "规则：",
    "- 保留用户的全部意图、角色、事件与逐字台词；不得新增剧情、角色或与草稿矛盾的设定。",
    "- 补足可观察的细节：镜头景别与运镜、主体外观与动作、场景空间、光线氛围；视频要写清时间顺序，且内容能在给定时长内演完。",
    "- 声音只在模型原生输出音画时描述（环境声、动作声、对白）；不写负向提示，不写分辨率、时长等参数字段。",
    "- 按下方模型技能给出的段落结构组织内容，但用用户草稿的语言写成可直接编辑的自然段落，每段以简短小标题开头（如“画面：”“声音：”“音乐：”）。",
    "- 有参考素材时用“图1/图2…”指代对应参考，不虚构不存在的素材。",
    "- 只输出润色后的提示词本身，不要解释、引号或 Markdown 代码块；总长度不超过 600 字。",
    "",
    "=== 模型专属技能 ===",
    skillText || "（该模型暂无专属技能，按通用视频/图片提示规范润色）",
  ].join("\n");
}

/** Strip wrappers the model may add despite instructions. */
export function sanitizePolishedText(raw: string): string {
  return raw
    .replace(/^```[a-z]*\s*/i, "")
    .replace(/```\s*$/, "")
    .replace(/^(润色后|优化后)?(的)?提示词\s*[:：]\s*/, "")
    .trim();
}

export type PolishOutcome =
  | { ok: true; text: string }
  | { ok: false; reason: "text_model_unavailable" | "empty_result" };

export async function polishCreationPrompt(
  db: MarkArtLandDb,
  userId: string,
  request: PolishRequest,
  deps: { llm?: LlmClient; signal?: AbortSignal } = {},
): Promise<PolishOutcome> {
  let llm: LlmClient;
  let model: string | undefined;
  if (deps.llm) {
    llm = deps.llm;
  } else {
    let resolved: ResolvedText;
    try {
      // Route through the same global default binding + personal→system
      // credential tiering every other text call uses (D-004). Passing no
      // ref here used to silently skip the user's configured default and
      // grab whichever enabled provider happened to sort first instead.
      resolved = resolveTextLlmForOwner(db, userId, defaultTextModelNameForOwner(db, userId));
    } catch {
      return { ok: false, reason: "text_model_unavailable" };
    }
    model = encodeModelRef(resolved.providerId, resolved.modelName);
    llm = buildRecordingLlmClient(db, "", "creation:prompt-polish", undefined, () => resolved);
  }
  const skillText = loadPolishSkillText(
    polishSkillFor(request.familyId, request.modality, request.mode),
  );
  const timeout = AbortSignal.timeout(POLISH_TIMEOUT_MS);
  const abortSignal = deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout;
  const response = await llm.call({
    system: buildPolishSystemPrompt(request, skillText),
    messages: [{ role: "user", content: request.text.slice(0, POLISH_MAX_INPUT_CHARS) }],
    tools: [],
    model,
    purpose: "worker_text",
    maxOutputTokens: POLISH_MAX_OUTPUT_TOKENS,
    abortSignal,
  });
  const text = sanitizePolishedText(response.text);
  return text ? { ok: true, text } : { ok: false, reason: "empty_result" };
}
