/**
 * 首页生成卡的「AI 润色」：把创作者写的草稿改写成更适合目标模型出片的提示词。
 *
 * 数据通道：`POST /api/creation/prompt-polish` → 本模块 → 一次文本模型调用 → 结果只回给输入框，
 * 不写库；是否采纳由创作者决定（界面提供一键还原）。
 * 边界：模型专属的写法知识不在这里硬编码，而是把对应技能（如 `minimax-h3` 及其 Base/Reference
 *   结构资源）注入 system prompt，改技能即可改善润色，不用动本文件。对象提示词的模板与写库归口
 *   `prompt_generation` 任务（`promptGeneration.ts`）；本处不得持有那份模板，也不改任何业务字段。
 * 不变量：
 *   1. 模型与凭证用调用方自己的默认文本模型（全局默认绑定 → 首个启用 provider；个人连接 → 系统连接），
 *      与其它文本调用同一条解析链；
 *   2. 不带项目（`projectId` 为 `""`），因此不计费，与线程命名一致；
 *   3. 遵循统一 LLM 契约：声明 purpose、单次输出上限、超时与 AbortSignal；空结果不覆盖草稿。
 */
import type { LlmClient } from "@muvka/agent";
import type { MuvkaDb } from "@muvka/db";
import type { CreationGenerationMode, GenerationModality } from "@muvka/shared";
import {
  type ResolvedText,
  buildRecordingLlmClient,
  defaultTextModelNameForOwner,
  encodeModelRef,
  resolveTextLlmForOwner,
} from "./llm";
import { readSkillResource, skillSource } from "./skills";

/** 草稿文本的输入上限（字符数）；请求 schema 也用这个值卡 body，调用处再切一次兜底。 */
export const POLISH_MAX_INPUT_CHARS = 4_000;
const POLISH_MAX_OUTPUT_TOKENS = 2_048;
const POLISH_TIMEOUT_MS = 45_000;
/** 注入的技能文本预算（字符数）：核心指导 + 该路线的结构参考，超出按此截断。 */
const SKILL_BUDGET_CHARS = 9_000;

/** 一条润色路线要注入的技能及其包内资源。 */
interface PolishSkill {
  name: string;
  /** 要注入的技能包内资源路径。 */
  resources: string[];
}

/** 按模型族与生成路线挑技能：族有自己的写法技能时优先，否则按模态退回通用技能。 */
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
  if (familyId.startsWith("kling")) return { name: "kling-prompting", resources: [] };
  if (familyId.startsWith("vidu")) return { name: "vidu-q3-prompting", resources: [] };
  if (familyId.startsWith("wan")) return { name: "wan-video-prompting", resources: [] };
  if (modality === "image") {
    if (familyId.startsWith("doubao-seedream") || familyId.startsWith("seedream")) {
      return { name: "seedream-image-prompting", resources: [] };
    }
    if (familyId.startsWith("qwen-image")) {
      return { name: "qwen-image-prompting", resources: [] };
    }
    return { name: "image-gen-usage", resources: [] };
  }
  return { name: "video-gen-prompting", resources: [] };
}

/** 去掉技能里的工具调用章节——润色是一次不带工具的纯文本调用，留着会诱导模型去调工具。 */
function stripRuntimeToolUse(instructions: string): string {
  return instructions.replace(/## Runtime Tool Use[\s\S]*?(?=\n## |\n# |$)/, "").trim();
}

/**
 * 取该路线的技能文本：技能本体（已剥工具章节）在前，资源依次追加，用空行分隔，最后按
 * `SKILL_BUDGET_CHARS` 字符截断。技能不存在或资源读不到时返回空串，由调用方用兜底文案顶上。
 */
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

/** 一次润色请求；字段来自首页生成卡当前的选择。 */
export interface PolishRequest {
  /** 创作者草稿原文。 */
  text: string;
  /** 目标模型族 id，用于挑专属技能。 */
  familyId: string;
  modality: GenerationModality;
  mode: CreationGenerationMode;
  /** 参考素材按类型的数量，让改写能用「图1/图2」正确指代。 */
  references: { image: number; video: number; audio: number };
  /** 目标时长，单位秒；缺省表示本次生成不限时长。 */
  durationSec?: number;
  /** 目标画幅；`adaptive` 视为未指定，不写进约束。 */
  aspect?: string;
  nativeAudio?: boolean;
}

/**
 * 组装润色的 system prompt：目标规格 + 规则 + 模型专属技能。规格段只列已知项（时长/画幅/原生音画/
 * 参考数量），所以字段缺省不会留下空占位。技能文本为空时给一句通用兜底，避免模型失去段落结构指导。
 */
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

/** 剥掉模型可能无视指令加上的包装：Markdown 围栏与「润色后的提示词：」这类前缀。 */
export function sanitizePolishedText(raw: string): string {
  return raw
    .replace(/^```[a-z]*\s*/i, "")
    .replace(/```\s*$/, "")
    .replace(/^(润色后|优化后)?(的)?提示词\s*[:：]\s*/, "")
    .trim();
}

/** 润色结果：成功给改写后的文本；失败区分「没有可用文本模型」与「模型返回空」。 */
export type PolishOutcome =
  | { ok: true; text: string }
  | { ok: false; reason: "text_model_unavailable" | "empty_result" };

/**
 * 执行一次润色。默认走调用方自己的默认文本模型与凭证层级；`deps.llm` 供测试注入替身。
 *
 * LLM 契约：purpose `worker_text`（策略上限见 `DEFAULT_LLM_POLICIES`），单次输出上限
 * `POLISH_MAX_OUTPUT_TOKENS`，超时 `POLISH_TIMEOUT_MS` 与调用方 `deps.signal` 取任意先到者，
 * 空工具列表。只调一次，没有修复轮。
 * 失败语义：模型不可用或调用抛错前的解析失败返回 `text_model_unavailable`；返回清洗后为空串时
 * 返回 `empty_result`，两种情况都不动草稿。调用超时/网络错误由调用方（route）按 502 处理。
 */
export async function polishCreationPrompt(
  db: MuvkaDb,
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
      // 走与其它文本调用相同的解析链：全局默认绑定 + 个人连接→系统连接（D-004）。
      // 以前这里不传 ref，会静默跳过用户配的默认模型，抓到排序最靠前的启用 provider。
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
