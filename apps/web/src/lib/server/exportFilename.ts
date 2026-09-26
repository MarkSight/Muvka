/**
 * 导出文件名的构造与清洗：宣传片导出模板渲染，以及剪辑工程文件名。
 *
 * 数据流：项目设置的模板（浏览器本地存储）→ 本模块 → 下载响应头与归档条目名。
 * 不变量：`buildPromoExportFileName` 的输出一定能当文件名用——控制字符、路径分隔符、
 * `<>:"/\|?*` 与结尾的点/空格都被替换或去掉，且永远以 `.mp4` 结尾。
 * 失败语义：模板占位符不在字段表内时抛 `promo_export_filename_template_invalid`，
 * 不用默认模板兜底。
 * 被 `apps/web/src/lib/server/promoLiteralBoundaries.test.ts` 按源码文本扫描：
 * 注释里不得出现 ASCII 引号包住的中文，也不得出现中文与比较运算符相邻的写法。
 */

/** 宣传片导出的默认文件名模板；设置页存用户改过的模板，这里只是初始值。 */
export const DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE =
  "{gameName}_{sequence}_{narrativeStyle}_{durationSec}s_{aspect}.mp4";

/** 项目设置页存放导出模板的浏览器本地存储键。 */
export const PROMO_EXPORT_FILENAME_TEMPLATE_STORAGE_KEY =
  "markartland.promo.exportFilenameTemplate";

/** 导出画幅，取值域与交付档位一致；渲染进文件名时写成 `16x9`/`9x16`。 */
export type PromoExportAspect = "16:9" | "9:16";
/** 导出语言，参与模板 `locale` 占位符，不影响文件扩展名。 */
export type PromoExportLocale = "zh" | "en";

type PromoExportFilenameInput = {
  gameName: string;
  /** 序号，渲染时补零到 3 位。 */
  sequence: number;
  narrativeStyle: string;
  /** 时长，单位秒，只取整数部分。 */
  durationSec: number;
  aspect: PromoExportAspect;
  locale: PromoExportLocale;
  template?: string;
};

/** 模板允许出现的占位符；其余一律视为模板非法。 */
const TEMPLATE_FIELDS = new Set([
  "gameName",
  "sequence",
  "narrativeStyle",
  "durationSec",
  "aspect",
  "locale",
]);

/** 把任意文本压成文件名安全的一段：字母与数字之外的连续字符压成一个下划线（汉字算字母，保留），首尾下划线去掉。 */
function safeExportSegment(value: string): string {
  return (
    value
      .trim()
      .replace(/[^\p{L}\p{N}]+/gu, "_")
      .replace(/^_+|_+$/g, "") || "promo"
  );
}

/**
 * 清理整串文件名：控制字符（含 DEL）换成下划线，再替换 Windows 与 URL 都不接受的字符，
 * 并去掉结尾的点与空格（Windows 会静默截断）。清完为空则退回 `promo.mp4`。
 */
function safeFilename(value: string): string {
  const withoutControlCharacters = [...value]
    .map((character) => {
      const code = character.charCodeAt(0);
      return code <= 0x1f || code === 0x7f ? "_" : character;
    })
    .join("");
  return (
    withoutControlCharacters.replace(/[<>:"/\\|?*]/g, "_").replace(/[ .]+$/g, "") || "promo.mp4"
  );
}

/**
 * 取模板并校验：空白视为没设置，退回默认模板；任何形如 `{字段}` 的占位符都必须
 * 在字段表内，否则抛错。结尾不是 `.mp4`（忽略大小写）就补上。
 */
function normalizeTemplate(template: string | undefined): string {
  const value = template?.trim() || DEFAULT_PROMO_EXPORT_FILENAME_TEMPLATE;
  for (const match of value.matchAll(/\{([^{}]+)\}/g)) {
    const field = match[1];
    if (!field || !TEMPLATE_FIELDS.has(field)) {
      throw new Error("promo_export_filename_template_invalid");
    }
  }
  return /\.mp4$/i.test(value) ? value : `${value}.mp4`;
}

/** 剪辑工程导出用的输入；`timelineKey` 是时间线的稳定业务键。 */
export interface EditingProjectFilenameInput {
  timelineKey: string;
}

/**
 * 剪辑工程文件名：`<清洗后的 timelineKey>.fcpxml`。与宣传片导出共用同一套段清洗，
 * 不额外做扩展名判断——格式固定 FCPXML 1.9。
 */
export function buildEditingProjectFileName(input: EditingProjectFilenameInput): string {
  return `${safeExportSegment(input.timelineKey)}.fcpxml`;
}

/**
 * 按模板渲染宣传片导出文件名。
 *
 * 数值字段先归一到非负整数：序号补零到 3 位，时长只保留整数秒；画幅渲染成 `16x9`/`9x16`
 * （文件名里不用冒号）。`normalizeTemplate` 已保证每个占位符都合法，因此取值不会是 undefined。
 */
export function buildPromoExportFileName(input: PromoExportFilenameInput): string {
  const sequence = Math.max(0, Math.trunc(input.sequence)).toString().padStart(3, "0");
  const duration = Math.max(0, Math.trunc(input.durationSec));
  const values: Record<string, string> = {
    gameName: safeExportSegment(input.gameName),
    sequence,
    narrativeStyle: safeExportSegment(input.narrativeStyle),
    durationSec: String(duration),
    aspect: input.aspect === "16:9" ? "16x9" : "9x16",
    locale: input.locale,
  };
  const rendered = normalizeTemplate(input.template).replace(/\{([^{}]+)\}/g, (_, field) => {
    const value = values[field];
    if (value === undefined) throw new Error("promo_export_filename_template_invalid");
    return value;
  });
  return safeFilename(rendered);
}
