/**
 * 按创意计划生成分组图像计划（F-03）：为每个生成分组定风格、画幅、分辨率与提示词，
 * 供编译阶段（B）决定每组该用什么风格上下文、什么画幅、需不需要素材引用。
 *
 * 数据通道：`CreativePlan`（分组、锚点、交付物）+ 风格线索 → 本模块 → `ImagePlan` → 编译。
 * 边界：只做投影，不排队、不生成图片、不调模型；纯函数，无 IO。
 * 不变量：写实风格不得从非写实的分组/全局风格继承；2D/卡通风格即使组内有写实线索也不得带上
 * `photorealistic` 提示词。
 * 未核实：入参里的 `profile`（能力画像）目前没有被读取，它是否本应参与风格或画幅决策，从代码
 * 与测试都看不出来。
 */

import {
  type AnchorRef,
  type CapabilityProfile,
  type CreativePlan,
  type ProductionResult,
  productionError,
  productionOk,
} from "@markartland/shared";

// ── 类型 ─────────────────────────────────────────────────────────────────────

/** 一个生成分组的图像计划。 */
export interface GroupImagePlan {
  groupId: string;
  /** 该组最终采用的画风。 */
  artStyle: ArtStyle;
  /** 画幅比例，形如 `"16:9"`；由主交付物尺寸约分得到。 */
  aspectRatio: string;
  /** 目标分辨率，形如 `"1920x1080"`，单位 px；同样取自主交付物。 */
  resolution: string;
  /** 基于风格锚点拼出的风格提示词；没有风格锚点时是空串，调用方回落到全局提示词。 */
  stylePrompt: string;
  /** 是否按写实渲染；取全局与分组两者的与，全局非写实则一定为 false。 */
  photorealistic: boolean;
  /** 该组是否需要角色身份锚点；文本模式的分组恒为 false。 */
  requiresIdentity: boolean;
  /** 该组自己的备注；当前恒为空数组，风格覆盖提示统一记在 {@link ImagePlan.notes}。 */
  notes: string[];
}

/** 整份创意计划的图像计划。 */
export interface ImagePlan {
  /** 每个生成分组一条。 */
  groups: GroupImagePlan[];
  /** 全局备注（去重后），目前用于记录被拦下的写实风格继承。 */
  notes: string[];
}

/** 系统支持的三类画风：二维、三维、写实。 */
export type ArtStyle = "2d" | "3d" | "realistic";

/** 生成图像计划的入参。 */
export interface GenerateImagePlanInput {
  plan: CreativePlan;
  /** 能力画像；当前实现未读取该字段，见文件头「未核实」。 */
  profile: CapabilityProfile;
  /** 来自 skill 或上下文的风格线索，如 `"cartoon"`、`"anime"`；不传按空数组处理。 */
  styleHints?: string[];
}

// ── 内部函数 ─────────────────────────────────────────────────────────────────

/**
 * 判定画风：先看风格线索的关键词，再看 `kind === "style"` 锚点的不可变与可变部件，
 * 都判不出来时按 `"realistic"` 处理。关键词按 2d → 3d → realistic 的固定顺序取第一个命中，
 * 所以同时提到多类风格时以 2d 优先；匹配是子串正则，`model` 这类词会命中 3d。
 */
function detectArtStyle(anchors: AnchorRef[], hints: string[]): ArtStyle {
  const hintLower = hints.map((h) => h.toLowerCase());

  // 风格线索里的显式风格族优先。
  if (hintLower.some((h) => /2d|anime|cartoon|cel|flat|manga/i.test(h))) {
    return "2d";
  }
  if (hintLower.some((h) => /3d|cgi|render|model/i.test(h))) {
    return "3d";
  }
  if (hintLower.some((h) => /realistic|photorealistic|photo|live.?action/i.test(h))) {
    return "realistic";
  }

  // 线索没说时从风格锚点的部件文本里找，判定顺序同上。
  const styleAnchors = anchors.filter((a) => a.kind === "style");
  for (const anchor of styleAnchors) {
    const parts = [...anchor.immutableParts, ...anchor.mutableParts].map((p) => p.toLowerCase());
    if (parts.some((p) => /2d|anime|cartoon|cel|flat|manga/i.test(p))) return "2d";
    if (parts.some((p) => /3d|cgi|render|model/i.test(p))) return "3d";
    if (parts.some((p) => /realistic|photorealistic|photo/i.test(p))) return "realistic";
  }

  return "realistic";
}

/**
 * 判断该风格是否按写实渲染：`realistic` 恒为真；`3d` 只有线索里明确提到写实才算；
 * `2d` 恒为假。用于阻止卡通风格继承写实素材提示词。
 */
function isPhotorealistic(style: ArtStyle, hints: string[]): boolean {
  if (style === "realistic") return true;
  if (style === "3d") {
    // 3D 既可能是写实渲染也可能是风格化，只有线索明说才算写实。
    const hintLower = hints.map((h) => h.toLowerCase());
    return hintLower.some((h) => /photorealistic|photo.?real/i.test(h));
  }
  return false;
}

/**
 * 取主交付物（第一条 `kind === "main"`）的宽高：宽高按最大公约数约分得出画幅，
 * 分辨率原样写成「宽x高」形式（单位 px）。没有主交付物时兜底 16:9、1920x1080。
 */
function getDeliverableSpec(plan: CreativePlan): { aspectRatio: string; resolution: string } {
  const main = plan.deliverables.find((d) => d.kind === "main");
  if (main) {
    const { widthPx, heightPx } = main.spec;
    const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
    const g = gcd(widthPx, heightPx);
    return {
      aspectRatio: `${widthPx / g}:${heightPx / g}`,
      resolution: `${widthPx}x${heightPx}`,
    };
  }
  return { aspectRatio: "16:9", resolution: "1920x1080" };
}

/**
 * 用风格锚点拼风格提示词：`style: <画风>`，写实时追加 `photorealistic`，
 * 再逐个锚点把不可变部件写成 `preserve: …`（可变部件不写，留给分组自行发挥）。
 * 没有风格锚点时返回空串，由调用方回落到全局提示词。
 */
function buildStylePrompt(
  anchors: AnchorRef[],
  artStyle: ArtStyle,
  photorealistic: boolean,
): string {
  const styleAnchors = anchors.filter((a) => a.kind === "style");
  if (styleAnchors.length === 0) {
    return "";
  }
  const parts: string[] = [`style: ${artStyle}`];
  if (photorealistic) {
    parts.push("photorealistic");
  }
  for (const anchor of styleAnchors) {
    if (anchor.immutableParts.length > 0) {
      parts.push(`preserve: ${anchor.immutableParts.join(", ")}`);
    }
  }
  return parts.join("; ");
}

// ── 对外接口 ─────────────────────────────────────────────────────────────────

/**
 * 生成整份图像计划：全局风格与画幅只算一次，再逐分组用组内锚点重判风格。
 *
 * 2D/卡通防线：全局非写实而某组算出写实诉求时，只在全局 `notes` 里记一条覆盖提示，
 * 不改组内的 `artStyle`，但该组的 `photorealistic` 会被全局值压成 false，写实提示词因此
 * 不会写进 `stylePrompt`（实际风格以 `stylePrompt` 为准，不是默认写实兜底）。
 * 计划没有任何生成分组时返回 `invalid_input`，不产出空计划。
 */
export function generateImagePlan(input: GenerateImagePlanInput): ProductionResult<ImagePlan> {
  const { plan, profile, styleHints = [] } = input;

  if (plan.groups.length === 0) {
    return productionError(
      "invalid_input",
      "plan has no generation groups; cannot generate image plan",
      { recoverable: false, details: { planId: plan.planId } },
    );
  }

  const globalArtStyle = detectArtStyle(plan.anchors, styleHints);
  const globalPhotorealistic = isPhotorealistic(globalArtStyle, styleHints);

  const { aspectRatio, resolution } = getDeliverableSpec(plan);

  const globalStylePrompt = buildStylePrompt(plan.anchors, globalArtStyle, globalPhotorealistic);

  const notes: string[] = [];
  const groupPlans: GroupImagePlan[] = [];

  for (const group of plan.groups) {
    const groupAnchors = plan.anchors.filter((a) => group.anchorIds.includes(a.id));
    const groupStyleHints = [...styleHints];

    // 组内风格只看该组引用的锚点，避免别的分组的风格串味。
    const groupArtStyle = detectArtStyle(groupAnchors, groupStyleHints);
    const groupPhotorealistic = isPhotorealistic(groupArtStyle, groupStyleHints);

    // 卡通/2D 防线：全局不是写实、组内却算出写实诉求时，记一条提示；
    // 该组不应继承写实渲染。
    if (!globalPhotorealistic && groupPhotorealistic) {
      notes.push(
        `group ${group.id}: cartoon/2D style prevents photorealistic material inheritance`,
      );
    }

    const groupStylePrompt = buildStylePrompt(
      groupAnchors,
      groupArtStyle,
      globalPhotorealistic && groupPhotorealistic,
    );

    const hasIdentityAnchor = groupAnchors.some((a) => a.kind === "identity");
    // 文本模式的分组不认身份锚点：没有参考图可挂。
    const requiresIdentity = hasIdentityAnchor && group.mode !== "text";

    groupPlans.push({
      groupId: group.id,
      artStyle: groupArtStyle,
      aspectRatio,
      resolution,
      // 组内拼不出风格提示词时用全局的（如该组没有风格锚点）。
      stylePrompt: groupStylePrompt || globalStylePrompt,
      photorealistic: globalPhotorealistic && groupPhotorealistic,
      requiresIdentity,
      notes: [],
    });
  }

  if (notes.length > 0) {
    // 同一覆盖提示可能来自多个分组，按文本去重，免得提示列表里重复刷屏。
    const uniqueNotes = [...new Set(notes)];
    notes.length = 0;
    notes.push(...uniqueNotes);
  }

  return productionOk({
    groups: groupPlans,
    notes,
  });
}
