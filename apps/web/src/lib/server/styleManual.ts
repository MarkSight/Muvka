/**
 * 风格手册的解析 owner：把项目的 artStyle 映射到内置 `style-*` 技能包，并从包里抽出各层提示词素材
 * ——对象小节（角色/场景/道具及其衍生）、视频视觉风格标签、模式B 质量锁锚点、导演风格片段。
 *
 * 数据通道：`projects.artStyle` 与技能库里的 `style-*` SKILL.md → 本模块 → 生成派发
 * （`promptInjectionPolicy`）、视频与提示词 worker。
 * 边界：只读、不写库、不改技能包；包内容归技能库 owner（`packages/skills/library/**`）。
 * 包的结构契约：一个 `style-*` 包由若干子技能拼成，子技能用独立 frontmatter 块分隔，块里的
 * `name: art_character` 这类 id 是机器稳定的分节依据；标题文字会漂移，只作为兜底。
 * 契约测试：`apps/web/src/lib/server/styleManualContract.test.ts` 对每个内置包断言对象小节抽得出来
 * 且不等于整包、两行视频标签齐全、正负锚点成对——改解析器或改包之前先跑它。
 * 历史：2026-09-05 某风格包的 prelude 混入受众说明、场景/道具目录与排期章节，与角色小节互相稀释，
 * 出图背景不干净、视图数量漂移 → 已删除那五个章节；
 * 见 docs/fixlog/20260905-角色三视图与风格锚定丢失.md。
 */
import { type DbTransaction, type MarkArtLandDb, directorStyles, projects } from "@markartland/db";
import { DEFAULT_VIDEO_RATIO } from "@markartland/shared/projectOptions";
import { eq } from "drizzle-orm";
import { skillSource } from "./skills";

/** 风格手册里可抽取的资产类型；衍生小节按同类型的 `_derivative` 变体处理。 */
export type ArtManualAssetType = "character" | "scene" | "prop";

/** 宽松比较标识符与技能名 slug（例如 `2d_flat_design` 对 `style-2-d-flat-design`）：
 * 只留小写字母与数字，分隔符与连字符差异因此消失。 */
const normalize = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** 每种资产类型的基准小节与衍生小节标题正则：中英文两种标题都认，英文侧用否定前瞻排除衍生标题。 */
const MANUAL_HEADINGS: Record<ArtManualAssetType, { base: RegExp; derivative: RegExp }> = {
  character: {
    base: /人物基础形象生成|人物(?:基础)?形象生成|角色(?:基础)?形象生成|art[_ -]?character(?![_ -]?derivative)/i,
    derivative: /人物衍生资产生成|角色衍生资产生成|art[_ -]?character[_ -]?derivative/i,
  },
  prop: {
    base: /道具图像生成|道具(?:设定)?图|art[_ -]?prop(?![_ -]?derivative)/i,
    derivative: /道具衍生(?:状态|资产)?生成|art[_ -]?prop[_ -]?derivative/i,
  },
  scene: {
    base: /场景图(?:像)?生成|场景主视图|art[_ -]?scene(?![_ -]?derivative)/i,
    derivative: /场景衍生资产生成|art[_ -]?scene[_ -]?derivative/i,
  },
};

/** 任一对象手册标题（含衍生）；用来切出 prelude 与目标小节的边界，缺一类就会切错到别的小节。 */
const ANY_MANUAL_HEADING =
  /人物基础形象生成|人物(?:基础)?形象生成|角色(?:基础)?形象生成|人物衍生资产生成|角色衍生资产生成|道具图像生成|道具(?:设定)?图|道具衍生(?:状态|资产)?生成|场景图(?:像)?生成|场景主视图|场景衍生资产生成|art[_ -]?(?:character|prop|scene)/i;

/** 子技能 frontmatter 里的 `name: art_character` 标记。合并后的 `style-*` 包把多份子技能 SKILL.md
 * 拼在一起，加载时只剥掉包自己开头那一段 frontmatter，子技能的 frontmatter 会原样留在正文里。
 * 这些 `name:` id 是机器稳定的，按它们分节不怕中文标题漂移（标题漂移会静默毁掉正则兜底，
 * 见 {@link extractArtManualSection}）。 */
const FRONTMATTER_NAME_RE = /^name:\s*([A-Za-z0-9_]+)\s*$/;

/** 一处子技能 frontmatter 块：名字、包围 fence 的行号与正文起始行号。 */
type FrontmatterBlock = { name: string; fmOpen: number; contentStart: number };

/** 按文档顺序找出正文里所有子技能 frontmatter 块：`name:` 行被 `---` fence 包住，其余行都是 `key:` 字段。 */
function frontmatterBlocks(lines: string[]): FrontmatterBlock[] {
  const blocks: FrontmatterBlock[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = (lines[i] ?? "").match(FRONTMATTER_NAME_RE);
    if (!match) continue;

    // 起始 fence：往上找最近的独立 `---`，中间只允许空行和其他 `key:` frontmatter 字段。
    let open = -1;
    for (let j = i - 1; j >= 0; j -= 1) {
      const text = (lines[j] ?? "").trim();
      if (text === "---") {
        open = j;
        break;
      }
      if (text !== "" && !/^[A-Za-z0-9_-]+:/.test(text)) break;
    }
    if (open < 0) continue;

    // 结束 fence：`name:` 行之后的第一个独立 `---`。
    let close = -1;
    for (let j = i + 1; j < lines.length; j += 1) {
      const text = (lines[j] ?? "").trim();
      if (text === "---") {
        close = j;
        break;
      }
      if (text !== "" && !/^[A-Za-z0-9_-]+:/.test(text)) break;
    }
    if (close < 0) continue;

    blocks.push({ name: match[1] ?? "", fmOpen: open, contentStart: close + 1 });
  }
  return blocks;
}

/** 按 frontmatter 标记给包分节（包带 `name: art_*` 标记时）。包不用这套约定、或没有请求类型的块时
 * 返回 `null`，让调用方退回按标题抽取。返回 prelude 加目标小节正文，用 `---` 分隔。 */
export function extractFrontmatterManual(
  lines: string[],
  type: ArtManualAssetType,
  derivative: boolean,
): string | null {
  const blocks = frontmatterBlocks(lines);
  const firstArt = blocks.find((b) => b.name.startsWith("art_"));
  if (!firstArt) return null;

  const targetName = derivative ? `art_${type}_derivative` : `art_${type}`;
  const targetIdx = blocks.findIndex((b) => b.name === targetName);
  if (targetIdx < 0) return null;

  const target = blocks[targetIdx];
  if (!target) return null;
  const next = blocks[targetIdx + 1];
  const end = next ? next.fmOpen : lines.length;

  const prelude = lines.slice(0, firstArt.fmOpen).join("\n").trim();
  const section = lines.slice(target.contentStart, end).join("\n").trim();
  if (!section) return null;
  return [prelude, section].filter(Boolean).join("\n\n---\n\n");
}

/** 取 markdown 一到三级标题的文本；不是标题行返回 `null`。 */
function headingLine(line: string): string | null {
  const match = line.match(/^#{1,3}\s+(.+?)\s*$/);
  return match?.[1] ?? null;
}

/** markdown 代码围栏（```）分隔行；有些包把锚点值包在围栏里，围栏行本身不是提示词值。 */
function isFence(trimmed: string): boolean {
  return /^`{3,}/.test(trimmed);
}

/**
 * 去掉包里面向编排 agent 的脚手架：`## Tool Mapping` 表（旧工具名 → 核心工具名）及其后的
 * workspace 状态说明。图像提示词模型只需要视觉规范，所以这段在手册变成 system prompt 之前删除。
 * 幂等：没有该段的包原样返回。
 */
export function stripAgentScaffolding(pack: string): string {
  const lines = pack.split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+Tool Mapping\b/i.test(l));
  if (start < 0) return pack;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^#{1,6}\s/.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n").trim();
}

/**
 * 从内置风格包里抽出单个对象的视觉手册，返回「全局 prelude + 命中对象小节」两段。
 *
 * 包里拼着全局风格规则、各对象手册与导演/分镜手册，而一次生成只该拿目标类型的那一段；
 * 保留 prelude 是为了带全局身份与约束，只保留一个小节是避免角色表、道具表、场景图与分镜规则
 * 互相污染。找不到目标小节返回空串——调用方据此阻断执行，不回退整包（2026-06-22 的修复：整包
 * 回退会让模型在「不报错」的情况下按错误规则生成）。
 */
export function extractArtManualSection(
  pack: string,
  type: ArtManualAssetType,
  derivative: boolean,
): string {
  const cleaned = stripAgentScaffolding(pack);
  const lines = cleaned.split(/\r?\n/);

  // 优先用机器稳定的 `name: art_*` 子技能标记：标题会漂（例如「通用角色四视图标准手册」匹配不上
  // 角色正则），frontmatter id 不会。
  const byMarker = extractFrontmatterManual(lines, type, derivative);
  if (byMarker) return byMarker;

  const target = derivative ? MANUAL_HEADINGS[type].derivative : MANUAL_HEADINGS[type].base;
  let start = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const heading = headingLine(lines[i] ?? "");
    if (heading && target.test(heading)) {
      start = i;
      break;
    }
  }

  if (start < 0) return "";

  // prelude 从第一个对象手册标题起算：只保留全局身份与约束，后面的对象小节不互相污染。
  let firstManual = start;
  for (let i = 0; i < start; i += 1) {
    const heading = headingLine(lines[i] ?? "");
    if (heading && ANY_MANUAL_HEADING.test(heading)) {
      firstManual = i;
      break;
    }
  }

  let end = lines.length;
  // 下一个对象手册标题即目标小节结束，之后的规则属于别的对象类型。
  for (let i = start + 1; i < lines.length; i += 1) {
    const heading = headingLine(lines[i] ?? "");
    if (heading && ANY_MANUAL_HEADING.test(heading)) {
      end = i;
      break;
    }
  }

  const prelude = lines.slice(0, firstManual).join("\n").trim();
  const section = lines.slice(start, end).join("\n").trim();
  return [prelude, section].filter(Boolean).join("\n\n---\n\n");
}

/**
 * 按机器名从内置风格包里抽一个小节：按 `names` 顺序取第一个存在的 frontmatter 块正文。
 *
 * 与旧的标题兜底不同，失败是显式的：返回 `null`，绝不返回整包，避免无关对象规则进入提示词。
 */
export function extractNamedStyleSection(pack: string, names: string[]): string | null {
  const cleaned = stripAgentScaffolding(pack);
  const lines = cleaned.split(/\r?\n/);
  const blocks = frontmatterBlocks(lines);
  for (const name of names) {
    const index = blocks.findIndex((block) => block.name === name);
    if (index < 0) continue;
    const block = blocks[index];
    if (!block) continue;
    const next = blocks[index + 1];
    const section = lines
      .slice(block.contentStart, next ? next.fmOpen : lines.length)
      .join("\n")
      .trim();
    if (section) return section;
  }
  return null;
}

/**
 * 项目 artStyle 对应的整份风格手册，即匹配上的 `style-*` 技能包的 instructions，
 * 打磨资产提示词时作为 system prompt 的主体。
 *
 * 匹配靠 `normalize` 忽略分隔符差异（`artStyle` 与技能名去掉 `style-` 前缀后比较）；
 * 项目没有 artStyle 或没有包匹配时返回 `null`，调用方退回未经打磨的提示词。
 */
export function styleManualForProject(
  db: MarkArtLandDb | DbTransaction,
  projectId: string,
): string | null {
  const project = db
    .select({ artStyle: projects.artStyle })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  const artStyle = project?.artStyle;
  if (!artStyle) return null;

  const target = normalize(artStyle);
  for (const skill of skillSource().all()) {
    if (!skill.name.startsWith("style-")) continue;
    if (normalize(skill.name.slice("style-".length)) === target) {
      return skill.instructions.trim() || null;
    }
  }
  return null;
}

/**
 * 项目 + 资产类型的对象手册；同 {@link styleManualForProject} 一样，`null` 表示没有可用手册
 * （没有 artStyle、没有匹配的包，或包里抽不出该小节）。
 */
export function artManualForProject(
  db: MarkArtLandDb,
  projectId: string,
  type: ArtManualAssetType,
  derivative = false,
): string | null {
  const pack = styleManualForProject(db, projectId);
  return pack ? extractArtManualSection(pack, type, derivative) : null;
}

/**
 * 项目成片与视频的画幅，来源是项目创建时存的 `videoRatio`（界面也会展示）。
 *
 * 空白值回退到产品默认 `DEFAULT_VIDEO_RATIO`，不让空串悄悄变成 provider 的 16:9 默认。
 */
export function projectVideoRatio(db: MarkArtLandDb | DbTransaction, projectId: string): string {
  const project = db
    .select({ videoRatio: projects.videoRatio })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  return project?.videoRatio?.trim() || DEFAULT_VIDEO_RATIO;
}

/**
 * 项目画风强制带上的视频视觉风格标签——视觉规范里注入每一条分镜帧与视频提示词的那一层
 * （写实项目是「真人实拍、非 CGI 渲染」，90 年代动画项目是手绘赛璐璐等）。没有它，
 * 图片/视频模型会漂到自己的默认风格（卡通），即使项目是写实向。
 *
 * 从项目风格包的 `# 视频提示词 · 视觉风格约束` 小节解析：通用英文行（`通用多参模式（英文）`）
 * 与 Seedance 中文行（`Seedance 2.0（中文）`）里的反引号包裹标签串。
 * 包或小节缺失时返回 `null`；artStyle 为空时 `styleManualForProject` 已经回退到默认包。
 */
export function artStyleVideoTags(
  db: MarkArtLandDb | DbTransaction,
  projectId: string,
): { english: string | null; seedanceCn: string | null } {
  const pack = styleManualForProject(db, projectId);
  return parseArtStyleVideoTags(pack);
}

/** {@link artStyleVideoTags} 的纯解析器：从原始 `style-*` 包文本里取两行标签，包或行缺失返回 `null`。
 * 独立导出是为了让包契约测试能对每个发行包断言两行标签都存在。 */
export function parseArtStyleVideoTags(pack: string | null): {
  english: string | null;
  seedanceCn: string | null;
} {
  const empty = { english: null, seedanceCn: null };
  if (!pack) return empty;

  const lines = pack.split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const heading = headingLine(lines[i] ?? "");
    if (heading && /视频提示词.*视觉风格约束/.test(heading)) {
      start = i;
      break;
    }
  }
  if (start < 0) return empty;

  // 到下一个标题为止，只读本小节的表格。
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (headingLine(lines[i] ?? "")) {
      end = i;
      break;
    }
  }

  /** 在 `[start, end)` 内找第一行匹配 `label` 的行，取它反引号里的内容。 */
  const tagFromRow = (label: RegExp): string | null => {
    for (let i = start + 1; i < end; i += 1) {
      const line = lines[i] ?? "";
      if (!label.test(line)) continue;
      const tag = line.match(/`([^`]+)`/)?.[1]?.trim();
      if (tag) return tag;
    }
    return null;
  };

  return {
    english: tagFromRow(/通用多参模式（英文）/),
    seedanceCn: tagFromRow(/Seedance\s*2\.0（中文）/),
  };
}

/**
 * 项目画风的分镜帧锚点——比那行 `art_storyboard_video` 标签更厚的视觉规范层，
 * 由 `director_storyboard` 技能注入每张最终帧。
 *
 * - `positive`：英文模式B 质量锁锚点（写实类是 `live-action cinematic photography` 加真人皮肤
 *   质感等；90 年代动画类是 `high-quality 90s anime style` 加清晰线稿等），拼到帧提示词里
 *   钉住介质与品质。
 * - `negative`：英文模式B 负向模板（`no 3D render, no CGI` 等）。对风格漂移最有效的杠杆；
 *   只有接受 negative prompt 的 provider（ComfyUI 与部分视频 API）用得上。
 *
 * 从包里的 `固定风格锚定词`（质量锁 `模式B（英文）——默认：` 行）与 `负向词模板`（`模式B（英文）：` 行）
 * 解析；包或对应小节缺失时返回 `null`。
 */
export function artStyleAnchors(
  db: MarkArtLandDb | DbTransaction,
  projectId: string,
): { positive: string | null; negative: string | null } {
  const pack = styleManualForProject(db, projectId);
  return parseArtStyleAnchors(pack);
}

/** {@link artStyleAnchors} 的纯解析器：从原始 `style-*` 包文本取模式B 正向锚点与负向模板。
 * 独立导出是为了让包契约测试能对每个发行包断言两者都存在。 */
export function parseArtStyleAnchors(pack: string | null): {
  positive: string | null;
  negative: string | null;
} {
  const empty = { positive: null, negative: null };
  if (!pack) return empty;
  const lines = pack.split(/\r?\n/);

  // 取匹配 `marker` 的行之后第一个非空行；给了 `after` 时只从匹配 `after` 的那行开始找。
  const lineAfter = (marker: RegExp, after?: RegExp): string | null => {
    let from = 0;
    if (after) {
      const idx = lines.findIndex((l) => after.test(l));
      if (idx < 0) return null;
      from = idx;
    }
    for (let i = from; i < lines.length; i += 1) {
      if (!marker.test(lines[i] ?? "")) continue;
      for (let j = i + 1; j < lines.length; j += 1) {
        const text = (lines[j] ?? "").trim();
        if (!text || isFence(text)) continue; // 有些包把值包在 ``` 里
        return text;
      }
    }
    return null;
  };

  // 英文模式B 默认质量锁锚点；发行包里有两种排版：
  //   A) 一行「模式B（英文）——默认：」后面跟值（多数包）
  //   B) 「模式B（英文）」标题 + 一行「默认…：」标签 + 值（如 mature-urban-romance 包）
  const positive = lineAfter(/模式B（英文）\s*[—-]+\s*默认\s*[:：]/) ?? modeBDefaultPositive(lines);

  return {
    positive,
    negative: lineAfter(/模式B（英文）：/, /负向词模板/),
  };
}

/** 模式B 默认正向锚点的排版 B：独立的 `模式B（英文）` 标记（常是 `### ` 标题）+ 一行 `默认…：`
 * 标签 + 英文锚点值。要跳过负向标记 `模式B（英文）：`，那不是排版标题。 */
function modeBDefaultPositive(lines: string[]): string | null {
  for (let i = 0; i < lines.length; i += 1) {
    const head = (lines[i] ?? "").trim();
    if (!/模式B（英文）/.test(head)) continue;
    if (/模式B（英文）\s*[:：]/.test(head)) continue; // 这是负向标记，不是排版标题
    for (let j = i + 1; j < lines.length; j += 1) {
      const label = (lines[j] ?? "").trim();
      if (/^(模式|负向词模板|#{1,6}\s)/.test(label)) break; // 到了下一块，这里没有默认值
      if (/^默认.*[:：]\s*$/.test(label)) {
        for (let k = j + 1; k < lines.length; k += 1) {
          const value = (lines[k] ?? "").trim();
          if (!value || isFence(value)) continue;
          return value;
        }
      }
    }
  }
  return null;
}

/**
 * 项目绑定的导演风格的简短视觉片段，拼在视频提示词前面（`buildVideoPrompt` 的 `styleFragment` 槽），
 * 在不动各模型提示词格式的前提下把风格接回视频生成；没有绑定导演风格时返回 `null`。
 */
export function directorStyleFragment(
  db: MarkArtLandDb | DbTransaction,
  projectId: string,
): string | null {
  const project = db
    .select({ directorStyleId: projects.directorStyleId })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  const styleId = project?.directorStyleId;
  if (!styleId) return null;
  const style = db
    .select({ promptFragment: directorStyles.promptFragment })
    .from(directorStyles)
    .where(eq(directorStyles.id, styleId))
    .get();
  return style?.promptFragment?.trim() || null;
}
