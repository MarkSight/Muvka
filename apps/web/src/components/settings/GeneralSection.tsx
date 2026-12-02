"use client";

/**
 * 通用设置的 owner：所有用户的外观（主题）、界面语言与通知偏好，加上有权限者的服务端网络代理。
 *
 * 数据通道：`useTheme`（`lib/theme/provider`，写 `localStorage` 的 `mal_theme` 与
 * `documentElement` 的 data 属性）与 `useI18n`（`lib/i18n/provider`，写 `mal_locale` 与
 * `documentElement.lang`）——本组件只调用它们的 setter，不自己读写存储。
 * 通知开关是同类的本地偏好（localStorage，缺省开），读写与权限请求归 `systemNotifications`，本组件只
 * 渲染分段单选与权限状态说明；权限请求只在用户手势（点按钮、开关切到开）里发起。
 * 边界：外观、语言与通知的调整入口统一在 Settings → General；状态源头仍只有 `useTheme` / `useI18n`
 * / `systemNotifications`。
 * 网络代理块只在 `serverNetwork` 为真时渲染（`SettingsModal` 按「本地 / 试用发行的已登录用户，或服务器部署
 * 的系统管理员，且非预览」计算）；缺省为 false，所以没有 QueryClient 的既有渲染不受影响。
 * 渲染状态：无加载/错误态，偏好都是本地同步值；各自只有一个当前值，用选中样式与 `aria-checked`
 *   表达；通知接口不可用（非安全上下文或无 Notification）时分段控件置 `aria-disabled`，保持可聚焦。
 * 响应式：单列三行，标签固定 `w-28`；<768 不折叠也不溢出。无动画，无触控专有分支。
 */

import { useStudioMotion } from "@/components/shell/StudioMotion";
import {
  useNotificationPermission,
  useNotificationPreference,
} from "@/lib/client/systemNotifications";
import { LOCALES } from "@/lib/i18n/dictionaries";
import type { Locale } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { useTheme } from "@/lib/theme/provider";
import type { ThemeMode } from "@/lib/theme/themes";
import { Monitor, Moon, Sun } from "lucide-react";
import { OutboundNetworkSettings } from "./OutboundNetworkSettings";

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
export function GeneralSection({ serverNetwork = false }: { serverNetwork?: boolean }) {
  const { t, locale, setLocale } = useI18n();
  const { mode, setMode } = useTheme();
  const motion = useStudioMotion();
  const [notificationsEnabled, setNotificationsEnabled] = useNotificationPreference();
  const { state: permission, request: requestPermission } = useNotificationPermission();
  const notificationsUnavailable = permission === "unavailable";

  const chooseNotifications = (enabled: boolean) => {
    if (notificationsUnavailable) return;
    setNotificationsEnabled(enabled);
    if (enabled) void requestPermission();
  };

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
          <label className="studio-motion-setting">
            <input
              type="checkbox"
              checked={motion.enabled}
              disabled={!motion.available}
              onChange={(event) => motion.setPaused(!event.target.checked)}
            />
            {t.studioMotionLabel}
          </label>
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
        <div className="space-y-1.5">
          <div className="flex items-center gap-3">
            <span className="w-28 shrink-0 text-12 text-fg-muted">{t.notificationsLabel}</span>
            <div
              role="radiogroup"
              aria-label={t.notificationsLabel}
              aria-disabled={notificationsUnavailable}
              className={`flex items-center gap-0.5 rounded-full bg-chip p-0.5 ${
                notificationsUnavailable ? "opacity-60" : ""
              }`}
            >
              {([true, false] as const).map((optionEnabled) => {
                const label = optionEnabled ? t.notificationsOn : t.notificationsOff;
                const selected = notificationsEnabled === optionEnabled;
                return (
                  <button
                    key={String(optionEnabled)}
                    type="button"
                    // biome-ignore lint/a11y/useSemanticElements: pill buttons in an ARIA radiogroup; native radio inputs cannot render this way.
                    role="radio"
                    aria-checked={selected}
                    aria-label={label}
                    className={`rounded-full px-3 py-1.5 text-12 ${
                      selected ? "bg-raised text-fg-heading" : "text-fg-muted hover:text-fg"
                    }`}
                    onClick={() => chooseNotifications(optionEnabled)}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="flex items-center gap-3 pl-[7.75rem] text-12 text-fg-muted">
            <p>{notificationsUnavailable ? t.notificationsUnavailable : t.notificationsHint}</p>
          </div>
          <div className="pl-[7.75rem] text-12 text-fg-muted">
            {permission === "granted" && <p>{t.notificationsAllowed}</p>}
            {permission === "denied" && <p>{t.notificationsBlocked}</p>}
            {permission === "default" && (
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() => requestPermission()}
              >
                {t.notificationsAllow}
              </button>
            )}
          </div>
        </div>
      </div>
      {serverNetwork && <OutboundNetworkSettings />}
    </div>
  );
}
