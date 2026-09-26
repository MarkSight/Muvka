"use client";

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
 * General preferences for every signed-in user: appearance (theme) and
 * interface language. This is the single home for these settings — they are
 * intentionally not offered anywhere else (e.g. the account dock menu) so the
 * menu stays short and preferences live under Settings.
 */
export function GeneralSection() {
  const { t, locale, setLocale } = useI18n();
  const { mode, setMode } = useTheme();

  return (
    <div className="space-y-4">
      <h2 className="text-base font-medium text-white">{t.generalSection}</h2>
      <div className="space-y-3">
        <div className="flex items-center gap-3">
          <span className="w-28 shrink-0 text-xs text-zinc-400">{t.theme}</span>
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
                className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs ${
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
