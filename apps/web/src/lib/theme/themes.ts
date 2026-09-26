/**
 * 主题注册表与纯解析逻辑：用户选的模式（`system`/`dark`/`light`）→ 真正生效的配色 → 注册主题 id。
 *
 * `ThemeMode` 是用户的选择，持久化在 `localStorage` 的 `mal_theme`；`ResolvedTheme` 是最终套到
 * `<html>` 上的配色。`system` 按操作系统的 `prefers-color-scheme` 解析，媒体查询一变就要重新解析
 * （`provider.tsx` 负责监听）；`dark`/`light` 是固定值。
 *
 * 边界：本模块不碰 DOM、不读 `localStorage`、不持 React 状态——写 `<html>` 与读写存储都在
 * `provider.tsx`；这里只出纯函数，单测能直接覆盖规则。`app/layout.tsx` 的首帧内联脚本不能
 * import 本模块，它按同一套规则另写了一份，改解析规则时两处必须同步。
 *
 * @see docs/designs/2026-09-25-视觉规范.md（§11.2–§11.4、逻辑分支 B1）
 */

/** 用户可选的主题模式；`system` 表示跟随操作系统偏好。 */
export type ThemeMode = "system" | "dark" | "light";
/** 实际生效的配色，只有暗与亮两种。 */
export type ResolvedTheme = "dark" | "light";

/** 注册表条目：一个内置主题的 id、所属配色族与显示名来源。 */
export interface ThemeDefinition {
  /** 写进 `<html data-theme>` 的稳定 id，与 `tokens.css` 里 `[data-theme="<id>"]` 主题块一一对应。 */
  id: string;
  /** 该主题属于哪一族配色；`themeIdFor` 按它反查 id。 */
  type: ResolvedTheme;
  /** 主题显示名的 i18n 字典键，三语言字典都要有这一条。 */
  labelKey: string;
}

/**
 * 内置主题注册表（§11.2、§11.4）。新增主题：在这里登记唯一 `id`，在 `tokens.css` 加同名的
 * `[data-theme="<id>"]` 块，再补三语言字典的 `labelKey`；只覆盖 Tier-1 槽位等规则由
 * `themeTokens.test.ts` 与 `designSystemDiscipline.test.ts` 校验。
 */
export const BUILTIN_THEMES: readonly ThemeDefinition[] = [
  { id: "mal-dark", type: "dark", labelKey: "themeDark" },
  { id: "mal-light", type: "light", labelKey: "themeLight" },
];

/**
 * 解析持久化的主题模式。
 *
 * 缺失或非法值的回退（`docs/designs/2026-09-25-视觉规范.md` 逻辑分支 B1）：只认三个已知字符串，
 * 其余（`null`、`undefined`、旧值残留、非字符串）一律回退 `dark`；`provider.tsx` 的默认值与
 * `app/layout.tsx` 的首帧脚本按同一口径处理。
 */
export function parseThemeMode(raw: unknown): ThemeMode {
  if (raw === "system" || raw === "dark" || raw === "light") return raw;
  return "dark";
}

/**
 * 把模式解析成具体配色。
 *
 * `dark`/`light` 原样返回；`system` 看 `prefersDark`（当前 `prefers-color-scheme: dark` 是否
 * 匹配），所以系统偏好一变，调用方要重新调用本函数。
 */
export function resolveThemeMode(mode: ThemeMode, prefersDark: boolean): ResolvedTheme {
  if (mode === "system") return prefersDark ? "dark" : "light";
  return mode;
}

/** 反查某个配色对应的注册主题 id；注册表缺项时退回 `mal-dark`，保证 `data-theme` 始终有值。 */
export function themeIdFor(resolved: ResolvedTheme): string {
  const found = BUILTIN_THEMES.find((theme) => theme.type === resolved);
  return found ? found.id : "mal-dark";
}
