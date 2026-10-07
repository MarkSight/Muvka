/**
 * 发给生成模型的提示词卫生：把「写给人和流程看的剧本文字」与「模型该读到的画面描述」分开。
 *
 * 为什么存在：MiniMax H3 是原生音视频模型，提示词里的中文会被当成台词念出来、画成乱码字幕；
 * 分镜里的 `(承接上镜:…)` 标记、`→` 动作链、`名字: 台词`、`Reference bindings: mat_…` 都是给人和流程用的，
 * 一旦原样进入模型文本就会被朗读或渲染（2026-10-07 实验，设计见 `docs/designs/2026-10-07-成片台词字幕与首帧坏图修复.md`）。
 *
 * 边界：全部是纯函数，不读库、不调模型；只负责「剥掉不该进模型的文字」，不做翻译与创作。
 * 调用方：`packages/providers/src/videoPrompt.ts`（H3 基础档）、`apps/web/src/lib/server/promptInjectionPolicy.ts`
 * （分镜图提示词）、`apps/web/src/lib/server/videoShotEnglish.ts`（英文可见动作改写的输入清洗与输出校验）。
 */

/** CJK 统一表意文字、假名、CJK 标点与全角形式：H3 会把这类文本当作要念的文字。 */
const CJK_RE = /[　-〿぀-ヿ㐀-䶿一-鿿豈-﫿＀-￯]/;

/** 内部对象 id：前缀 + 至少 6 位字母数字。 */
const OPAQUE_ID_RE =
  /\b(?:mat|ast|cnd|mcd|dgc|dgr|usr|sb|trk|sep|prj|tsk|obj|cwf|evt|bible|manifest)_[0-9a-z]{6,}\b/i;

/** 载体规划器追加在提示词末尾的素材绑定清单标题。 */
const REFERENCE_BINDINGS_RE = /Reference bindings:/i;

/** 文本里是否含 CJK 字符（含全角标点）。 */
export function containsCjk(text: string): boolean {
  return CJK_RE.test(text);
}

/** 文本里是否含内部对象 id 或素材绑定清单；这类内容对模型毫无意义，只会被念出来或画出来。 */
export function containsOpaqueId(text: string): boolean {
  return OPAQUE_ID_RE.test(text) || REFERENCE_BINDINGS_RE.test(text);
}

/** 去掉末尾的 `Reference bindings:` 块（含其后的全部内容），保留前面的正文。 */
export function stripReferenceBindings(text: string): string {
  const index = text.search(/\n*[ \t]*Reference bindings:/i);
  return (index < 0 ? text : text.slice(0, index)).trim();
}

/** 会让视频模型真的开口、出字幕或旁白的英文词；出现在可见描述里就整体作废。 */
const SPEECH_WORD_RE =
  /\b(?:says?|said|speaks?|spoke|talks?|talking|whispers?|shouts?|yells?|asks?|asked|replies|replied|dialogue|subtitles?|captions?|narrat\w*|voice-?over|sings?|reads? aloud)\b/i;

/**
 * 校验一段「只含英文可见内容」的文本：折叠空白后，含 CJK、内部 id、引号、括号或对白动词就返回 `undefined`，
 * 否则返回折叠后的文本。MiniMax H3 会把中文朗读并画成乱码字幕，引号 / 括号 / id 同理（2026-10-07 实验），
 * 所以不满足就整体作废，由调用方退回通用句，绝不把原文硬塞给模型。
 */
export function safeEnglishVisible(value: string | null | undefined): string | undefined {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  if (containsCjk(text) || containsOpaqueId(text)) return undefined;
  if (/["“”「」『』()[\]{}<>]/.test(text)) return undefined;
  if (SPEECH_WORD_RE.test(text)) return undefined;
  return text;
}

/** 分镜动作列开头的衔接标记：`(开篇)`、`(承接上镜:…)`，半角 / 全角 / 方括号都算。 */
const SCREENPLAY_MARKER_RE = /[(（【[]\s*(?:开篇|承接上镜|承接|衔接|接上镜)[^)）】\]]*[)）】\]]/g;

/** 与 {@link SCREENPLAY_MARKER_RE} 同一模式但不带 g 标志，供 `.test()` 使用（g 标志的 `.test()` 有 lastIndex 状态）。 */
const SCREENPLAY_MARKER_PROBE_RE = new RegExp(SCREENPLAY_MARKER_RE.source);

/** 去掉 `(开篇)` 与 `(承接上镜:…)` 这类写给人看的衔接标记；与标记无关的括号原样保留。 */
export function stripScreenplayMarkers(text: string): string {
  return text.replace(SCREENPLAY_MARKER_RE, "").trim();
}

/** 会让视频模型真的开口说话的拍点：写出「开口 / 说话 / 追问」的动作。 */
const SPEAKING_BEAT_RE =
  /(?:开口|说话|说道|回答|答道|追问|喊道|低语|喃喃|自言自语|台词|旁白|念白|对白)/;
/** 说话人加冒号的台词形态：`苏澄: 继续补充…`。 */
const SPEAKER_LINE_RE = /^[^\s:：,，。;；]{1,12}\s*[:：]\s*\S/;
/** 成对引号里的话。 */
const QUOTED_SPEECH_RE = /[“"「『].*?[”"」』]/;

/**
 * 把分镜 `characterAction` 拆成「可见动作拍点」：去衔接标记，按 `→ ; ；` 与换行拆开，
 * 丢弃说话人台词、引号里的话与「开口 / 追问」类拍点，最多保留 `maxBeats` 条（默认不截断）。
 * 返回的拍点仍是原语言，是否翻译由调用方决定。
 */
export function visibleActionBeats(
  characterAction: string,
  options: { maxBeats?: number } = {},
): string[] {
  const beats = stripScreenplayMarkers(characterAction)
    .split(/\s*(?:→|->|=>|[;；\n])\s*/)
    .map((beat) => beat.trim())
    .filter(Boolean)
    .filter(
      (beat) =>
        !SPEAKER_LINE_RE.test(beat) && !QUOTED_SPEECH_RE.test(beat) && !SPEAKING_BEAT_RE.test(beat),
    );
  return options.maxBeats === undefined ? beats : beats.slice(0, options.maxBeats);
}

/** 英文否定项：以 no / without / avoid / never 开头，到下一个逗号、句点、分号或换行为止。 */
const ENGLISH_NEGATION_ITEM_RE = /(?:^|,[ \t]*)(?:no|without|avoid|never)\b[^,.;\n]*/gi;
/** 中文子句：以「无 / 没有 / 不要 / 禁止」开头，且否定的对象是字幕、水印、标题叠字、界面、文字之类。 */
const CHINESE_TEXT_NEGATION_CLAUSE_RE =
  /^\s*(?:画面中?|画面内)?\s*(?:无|没有|不得有|不要|不含|禁止|避免)\s*(?:字幕|水印|标题|叠字|文字|UI|界面|logo|对白|台词)/i;

/**
 * 剥掉提示词里对「字幕 / 水印 / 标题 / 界面 / 文字」的否定句。
 *
 * 为什么：图片与视频模型对正向文本里的否定词并不稳——提到「字幕」反而激活字幕概念；
 * 服务器的 ref / compose 工作流 cfg=1.0，负向条件根本不起作用。英文按逗号项剔除所有 `no …` 项；
 * 中文只剔除否定对象是文字类产物的子句，「无强硬直射阳光」这类普通描述不动。
 */
export function stripNegationClauses(text: string): string {
  const english = text
    .replace(ENGLISH_NEGATION_ITEM_RE, "")
    .replace(/^[\s,]+|[\s,]+$/g, "")
    .replace(/,\s*,/g, ",");
  const pieces = english.split(/([，,。；;\n])/);
  let out = "";
  for (let i = 0; i < pieces.length; i += 2) {
    const clause = pieces[i] ?? "";
    const separator = pieces[i + 1] ?? "";
    if (CHINESE_TEXT_NEGATION_CLAUSE_RE.test(clause)) continue;
    out += clause + separator;
  }
  return out.replace(/[\s，,；;]+$/g, "").trim();
}

/** 存库的分镜图提示词拆成三段：`参考图：…` 行、`画面事实：…` 行与其余正文。 */
export interface StoryboardPromptSections {
  references: string;
  facts: string;
  prose: string;
}

/**
 * 拆开 `compileStoryboardPromptOutput` 存库的格式：头部 `参考图：@[asset:…]` 与 `画面事实：…`（一行倾倒），
 * 其余是 LLM 写的【画面】【光影】【风格】正文。没有头部时整串就是正文。
 */
export function splitStoryboardPromptSections(text: string): StoryboardPromptSections {
  let references = "";
  let facts = "";
  const rest: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const ref = /^\s*参考图[：:]\s*(.*)$/.exec(line);
    const fact = /^\s*画面事实[：:]\s*(.*)$/.exec(line);
    if (ref && !references) references = (ref[1] ?? "").trim();
    else if (fact && !facts) facts = (fact[1] ?? "").trim();
    else rest.push(line);
  }
  return { references, facts, prose: rest.join("\n").trim() };
}

/**
 * 「画面事实」一行倾倒里能给模型看的子句：丢弃原始枚举（`close_up`）、带 `→` 或衔接标记的动作链、
 * 与 `关联对象：…`；只在 LLM 正文缺失时作为兜底使用。
 */
export function visibleFactClauses(facts: string): string[] {
  return facts
    .split(/[；;]/)
    .map((clause) => clause.trim())
    .filter(Boolean)
    .filter((clause) => !/^[a-z][a-z_]*$/i.test(clause))
    .filter((clause) => !/→/.test(clause) && !/^关联对象[：:]/.test(clause))
    .filter((clause) => !SCREENPLAY_MARKER_PROBE_RE.test(clause));
}
