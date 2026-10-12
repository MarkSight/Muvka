/**
 * 把一个分镜行改写成 H3 基础档（`minimax_h3_basic`）能安全消费的「英文可见内容」。
 *
 * 为什么存在：MiniMax H3 是原生音视频模型，提示词里的中文、衔接标记、台词与 `Reference bindings`
 * 会被朗读并画成乱码字幕（2026-10-07 实验：原样中文提示词的 ASR 逐字等于提示词；干净英文版无人声、无字幕）。
 * 分镜行的 `characterAction` 又恰好是写给人看的剧本文字（`(承接上镜:…)`、`→` 动作链、`名字: 台词`），
 * 所以渲染器不能原样拼接，必须先清洗再改写成「主体 + 一个可见动作 + 场景」的英文。
 *
 * 数据通道：`workers.ts:buildTrackVideoPrompt`（逐镜头）→ 本模块 → `VideoPromptInput.visibleDescription`
 * → `packages/providers/src/videoPrompt.ts:renderMinimaxH3Basic`。
 * 边界：只负责「清洗输入 + 校验输出」，LLM 调用由调用方注入；校验失败返回 `undefined`，渲染器退回
 * 只含景别与自然动作的通用英文句——绝不把中文原文发给模型。设计见
 * `docs/designs/2026-10-07-成片台词字幕与首帧坏图修复.md` D-205。
 */
import {
  type VideoDesc,
  containsCjk,
  containsOpaqueId,
  safeEnglishVisible,
  visibleActionBeats,
} from "@markartland/shared";
import {
  type RosterMember,
  groundedRosterSentence,
  rosterConstraintLine,
  rosterViolation,
} from "./shotRoster";

/** 改写时需要的事实：分镜 `videoDesc` + 本镜出现的资产（名字用于让模型认出谁是谁，但输出里不许出现名字）。 */
export interface ShotEnglishFact {
  desc: VideoDesc;
  subjects: { name: string; type: string; description?: string }[];
  /**
   * 本镜角色名册（人数与性别，D-216）。给出时输出按人物名词计数校验、不合格退回接地句子；
   * 省略表示调用方不做接地（旧行为）。
   */
  cast?: RosterMember[];
}

/** 注入的 LLM 调用：只收 system 与 user 两段文本，返回模型原文。 */
export type ShotEnglishLlm = (input: { system: string; user: string }) => Promise<string>;

/** 改写任务的系统指令：只写镜头能看见的内容，禁止名字、台词、引号、声音词、屏幕文字与运镜。 */
export const SHOT_ENGLISH_SYSTEM = [
  "You write one short English prompt for an image-to-video model.",
  "Describe only what a camera can see in this shot: who is in frame, the single main visible action (at most two beats, in order), and the setting.",
  "Rules:",
  "- Refer to people with generic nouns plus visible traits (the woman, the young man, the older man). Never write character names or place names; turn place names into plain descriptions.",
  "- No dialogue, no quotation marks, no speaking or sound words, no on-screen text, no subtitles, no music.",
  "- No camera movement or shot size words; the camera is added separately.",
  "- Never invent or change clothing or hair: use only the outfit and hair anchors given in the 'People in frame' line; with no anchor, do not mention clothing at all.",
  "- When the line says 'No people in frame', describe only the empty environment: no person, hand, face, silhouette or person-shaped dark shape.",
  "- When a 'People in frame' line is given, mention only those people, using exactly those phrases; never add anyone else.",
  "- No parentheses, no lists, no metadata. Present tense. One or two sentences, at most 45 words. English only.",
  "Output only the sentence or sentences, nothing else.",
].join("\n");

/** 回答长度上限（字符）；H3 基础档提示词越短越稳。 */
const MAX_ANSWER_CHARS = 400;
/** 少于这个词数的回答没有信息量，视为不合格。 */
const MIN_ANSWER_WORDS = 3;

/** 一镜一动作（D-316）：改写最多带的可见动作拍点数。 */
const MAX_ACTION_BEATS = 2;

/** 动作链检查结果：`truncated` 供 QA 报告标「动作被截断」。 */
export interface ShotActionChain {
  beats: string[];
  truncated: boolean;
  /** 被丢掉的拍点数。 */
  dropped: number;
}

/** 清洗后的可见动作链超过 2 段时只取前 2 段（D-316）；根治靠分镜校验拆镜。 */
export function inspectShotActionChain(desc: VideoDesc): ShotActionChain {
  const all = visibleActionBeats(desc.characterAction);
  return {
    beats: all.slice(0, MAX_ACTION_BEATS),
    truncated: all.length > MAX_ACTION_BEATS,
    dropped: Math.max(0, all.length - MAX_ACTION_BEATS),
  };
}

/**
 * 组装给 LLM 的用户消息：只带可见事实。动作先经 {@link visibleActionBeats} 去衔接标记、去 `→`、
 * 丢掉台词与「开口 / 追问」类拍点；台词、音效、灯光、运镜一律不带。
 */
export function buildShotEnglishUserMessage(fact: ShotEnglishFact): string {
  const { desc } = fact;
  // 无人镜头（名册 0 人）不带人物动作与表情：它们只会把模型引向补出人物（D-312）。
  const empty = fact.cast?.length === 0;
  const beats = empty ? [] : inspectShotActionChain(desc).beats;
  const subjects = fact.subjects.map((subject) => {
    const detail = subject.description?.trim().slice(0, 120);
    return `- ${subject.type}: ${subject.name}${detail ? ` (${detail})` : ""}`;
  });
  return [
    fact.cast ? rosterConstraintLine(fact.cast) : "",
    subjects.length ? `Subjects:\n${subjects.join("\n")}` : "",
    desc.scene ? `Setting: ${desc.scene}` : "",
    desc.visual ? `Visible description: ${desc.visual}` : "",
    beats.length ? `Visible actions in order: ${beats.join("; ")}` : "",
    desc.emotion && !empty
      ? `Emotion (show it through facial expression only): ${desc.emotion}`
      : "",
    desc.shotSize ? `Shot size: ${desc.shotSize}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** 去掉代码围栏与首尾空白，只取第一段。 */
function firstParagraph(text: string): string {
  const unfenced = text
    .trim()
    .replace(/^```[^\n]*\n?|\n?```$/g, "")
    .trim();
  return (unfenced.split(/\n\s*\n/)[0] ?? "").trim();
}

/** 回答不合格的原因，用于重试时告诉模型。 */
function rejectionReason(answer: string, rosterReason?: string): string {
  if (!answer) return "the answer was empty";
  if (rosterReason) return rosterReason;
  return "it contained non-English characters, quotation marks, brackets, names, speaking verbs or was too long";
}

/**
 * 让模型把一个分镜行改写成英文可见描述，并校验：英文、无引号 / 括号 / id / 对白动词、不超过 400 字符、
 * 至少 3 个词；带名册时还要人物名词计数不超出名册（D-217）。第一次不合格带着原因重试一次。
 * 无名册：仍不合格、模型返回空或调用抛错都返回 `undefined`，由调用方（渲染器）退回通用英文句。
 * 有名册：改走按名册拼的固定句子（不含中文、不多出人物），不再回到不知人数的通用句。
 */
export async function composeShotEnglishDescription(
  fact: ShotEnglishFact,
  llm: ShotEnglishLlm,
): Promise<string | undefined> {
  const user = buildShotEnglishUserMessage(fact);
  let rejection = "";
  const fallback = fact.cast ? groundedRosterSentence(fact.cast) : undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let raw: string;
    try {
      raw = await llm({
        system: SHOT_ENGLISH_SYSTEM,
        user:
          attempt === 0
            ? user
            : `${user}\n\nYour previous answer was rejected: ${rejection}. Answer again in plain English only: no names, no quotation marks, no brackets, no speaking verbs.`,
      });
    } catch {
      return fallback;
    }
    const answer = firstParagraph(raw);
    const safe = safeEnglishVisible(answer);
    const shapeOk =
      safe !== undefined &&
      safe.length <= MAX_ANSWER_CHARS &&
      safe.split(" ").length >= MIN_ANSWER_WORDS;
    const rosterReason = shapeOk && fact.cast ? rosterViolation(safe, fact.cast) : undefined;
    if (shapeOk && !rosterReason) return safe;
    rejection = rejectionReason(answer, rosterReason);
  }
  return fallback;
}

/**
 * 已存的 H3 基础档轨提示词是否还带着不该发给模型的内容（中文、内部 id、`Reference bindings`、引号）。
 * 旧版本生成的轨提示词就是这个形态；派发前命中就让用户先重新生成提示词，别烧 GPU 出一条念台词的成片。
 */
export function h3PromptNeedsRegeneration(prompt: string): boolean {
  return containsCjk(prompt) || containsOpaqueId(prompt) || /["“”「」]/.test(prompt);
}
