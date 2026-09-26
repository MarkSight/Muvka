/**
 * 空状态卡片的展示契约：调用方只描述语义（哪种空、显示什么 key、按什么动作），不碰样式。
 *
 * 消费方是 `./EmptyState` 与各列表页；本模块不取数据、不渲染。
 * 不变量：`EMPTY_STATE_VARIANTS` 的元素与顺序被 `EmptyState.test.tsx` 的 `toEqual` 固定，
 * 增删变体要同时改那里的断言。
 */
import { z } from "zod";

/** 五种空状态语义：可操作、引导学习、模板库、导入、已完成庆祝。 */
export const EMPTY_STATE_VARIANTS = [
  "action",
  "education",
  "template_gallery",
  "import",
  "celebratory",
] as const;
/** 经 `EMPTY_STATE_VARIANTS` 校验的变体，给需要按变体分支的调用方用。 */
export const EmptyStateVariantSchema = z.enum(EMPTY_STATE_VARIANTS);
/** 空状态的语义变体。 */
export type EmptyStateVariant = z.infer<typeof EmptyStateVariantSchema>;

/** 卡片上的一个按钮位；`href` 与 `onClick` 只用一个，同时给时按链接渲染。 */
export interface EmptyStateCta {
  /** 按钮文案的 i18n key；字典缺 key 时界面直接显示 key。 */
  labelKey: string;
  /** 内部路由；有值时渲染 `Link`，`onClick` 不再生效。 */
  href?: string;
  /** 无 `href` 时的点击动作。 */
  onClick?: () => void;
}

/** 模板库变体里的一块快捷入口。 */
export interface EmptyStateTemplate {
  /** React 列表 key，同一张卡内唯一。 */
  id: string;
  /** 模板名的 i18n key。 */
  titleKey: string;
  /** 一句话说明的 i18n key；缺省只显示名字。 */
  bodyKey?: string;
  /** 选用模板的动作；缺省时整块只是静态展示。 */
  onClick?: () => void;
}

/** 一张空状态卡片的全部内容；样式的分支只看 `variant`。 */
export interface EmptyStateSpec {
  variant: EmptyStateVariant;
  /** 图标名，取值见 `EmptyState.tsx` 的 `ICONS` 白名单；越界值退回 `action` 的灯泡。 */
  iconKey: string;
  titleKey: string;
  bodyKey: string;
  /** 主按钮；缺省不渲染。 */
  primaryCta?: EmptyStateCta;
  /** 次要按钮（幽灵样式）；缺省不渲染。 */
  secondaryCta?: EmptyStateCta;
  /** 仅 `template_gallery` 变体渲染，最多显示前 3 个。 */
  templates?: EmptyStateTemplate[];
}
