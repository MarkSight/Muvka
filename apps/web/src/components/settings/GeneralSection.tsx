"use client";

/**
 * 通用设置的 owner：外观（主题）与界面语言两项偏好。
 *
 * 数据通道：`useTheme`（`lib/theme/provider`，写 `localStorage` 的 `mal_theme` 与
 * `documentElement` 的 data 属性）与 `useI18n`（`lib/i18n/provider`，写 `mal_locale` 与
 * `documentElement.lang`）——本组件只调用它们的 setter，不自己读写存储。
 * 边界：这两个偏好只此一处入口，刻意的，不在账号菜单等处再放一份，以免同一状态出现多个源头。
 * 渲染状态：无加载/错误态，两个偏好都是本地同步值；主题与语言各自只有一个当前值，用选中样式与
 *   `aria-pressed` 表达，不用禁用态。
 * 响应式：单列两行，标签固定 `w-28`；<768 不折叠也不溢出。无动画，无触控专有分支。
 */

import { LOCALES } from "@/lib/i18n/dictionaries";
import type { Locale } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { useTheme } from "@/lib/theme/provider";
import { Moon, Sun } from "lucide-react";

/**
 * 所有登录用户都能改的通用偏好：外观与界面语言。这里就是这两项的唯一定位，别处（例如账号菜单）
 * 故意不再提供入口——菜单保持简短，偏好统一放设置里。
 */
export function GeneralSection() {
  const { t, locale, setLocale } = useI18n();
  const { theme, setTheme } = useTheme();

  return (
    <div className="space-y-4">
      <h2 className="text-base font-medium text-white">{t.generalSection}</h2>
      <div className="space-y-3">
        <div className="flex items-center gap-3">
          <span className="w-28 shrink-0 text-xs text-zinc-400">{t.theme}</span>
          <div className="flex gap-2">
            <button
              type="button"
              aria-pressed={theme === "light"}
              className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs ${
                theme === "light"
                  ? "border-accent bg-accent-soft text-white"
                  : "border-line text-fg-muted hover:text-fg"
              }`}
              onClick={() => setTheme("light")}
            >
              <Sun size={14} aria-hidden="true" />
              {t.themeLight}
            </button>
            <button
              type="button"
              aria-pressed={theme === "dark"}
              className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs ${
                theme === "dark"
                  ? "border-accent bg-accent-soft text-white"
                  : "border-line text-fg-muted hover:text-fg"
              }`}
              onClick={() => setTheme("dark")}
            >
              <Moon size={14} aria-hidden="true" />
              {t.themeDark}
            </button>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className="w-28 shrink-0 text-xs text-zinc-400">{t.language}</span>
          <select
            className="input w-40 py-1 text-xs"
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
