"use client";

/**
 * 通用设置的 owner：外观（主题）与界面语言两项偏好。
 *
 * 数据通道：`useTheme`（`lib/theme/provider`，写 `localStorage` 的 `mal_theme` 与
 * `documentElement` 的 data 属性）与 `useI18n`（`lib/i18n/provider`，写 `mal_locale` 与
 * `documentElement.lang`）——本组件只调用它们的 setter，不自己读写存储。
 * 边界：入口有两处——Settings → General（本组件）与账号下拉各一处（用户 2026-10-06 裁决）；
 *   两处都只调用同一对 setter，状态源头仍只有 `useTheme` / `useI18n`。
 * 渲染状态：无加载/错误态，两个偏好都是本地同步值；主题与语言各自只有一个当前值，用选中样式与
 *   `aria-pressed` 表达，不用禁用态。
 * 响应式：单列两行，标签固定 `w-28`；<768 不折叠也不溢出。无动画，无触控专有分支。
 */

import { LOCALES } from "@/lib/i18n/dictionaries";
import type { Locale } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { useTheme } from "@/lib/theme/provider";
import type { ThemeMode } from "@/lib/theme/themes";
import { Monitor, Moon, Sun } from "lucide-react";

const THEME_MODE_OPTIONS: {
  mode: ThemeMode;
  icon: typeof Sun;
  labelKey: "themeSystem" | "themeDark" | "themeLight";
}[] = [
  { mode: "system", icon: Monitor, labelKey: "themeSystem" },
  { mode: "dark", icon: Moon, labelKey: "themeDark" },
  { mode: "light", icon: Sun, labelKey: "themeLight" },
];

/**
 * 所有登录用户都能改的通用偏好：外观与界面语言。这里就是这两项的唯一定位，别处（例如账号菜单）
 * 故意不再提供入口——菜单保持简短，偏好统一放设置里。
 */
export function GeneralSection() {
  const { t, locale, setLocale } = useI18n();
  const { mode, setMode } = useTheme();

  return (
    <div className="space-y-4">
      <h2 className="text-18 font-medium text-fg-heading">{t.generalSection}</h2>
      <div className="space-y-3">
        <div className="flex items-center gap-3">
          <span className="w-28 shrink-0 text-12 text-fg-muted">{t.theme}</span>
          <div
            role="radiogroup"
            aria-label={t.theme}
            className="flex items-center gap-0.5 rounded-full bg-chip p-0.5"
          >
            {THEME_MODE_OPTIONS.map(({ mode: optionMode, icon: Icon, labelKey }) => (
              <button
                key={optionMode}
                type="button"
                // biome-ignore lint/a11y/useSemanticElements: icon pills in an ARIA radiogroup; native radio inputs cannot render this way.
                role="radio"
                aria-checked={mode === optionMode}
                aria-label={t[labelKey]}
                title={t[labelKey]}
                className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-12 ${
                  mode === optionMode ? "bg-raised text-fg-heading" : "text-fg-muted hover:text-fg"
                }`}
                onClick={() => setMode(optionMode)}
              >
                <Icon size={14} aria-hidden="true" />
                {t[labelKey]}
              </button>
            ))}
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className="w-28 shrink-0 text-12 text-fg-muted">{t.language}</span>
          <select
            className="input w-40 py-1 text-12"
            value={locale}
            onChange={(e) => setLocale(e.target.value as Locale)}
            aria-label={t.language}
          >
            {LOCALES.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}
