"use client";

import { LOCALES } from "@/lib/i18n/dictionaries";
import type { Locale } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { useTheme } from "@/lib/theme/provider";
import { Moon, Sun } from "lucide-react";

/**
 * General preferences for every signed-in user: appearance (theme) and
 * interface language. This is the single home for these settings — they are
 * intentionally not offered anywhere else (e.g. the account dock menu) so the
 * menu stays short and preferences live under Settings.
 */
export function GeneralSection() {
  const { t, locale, setLocale } = useI18n();
  const { theme, setTheme } = useTheme();

  return (
    <div className="space-y-4">
      <h2 className="text-base font-semibold text-white">{t.generalSection}</h2>
      <div className="space-y-3">
        <div className="flex items-center gap-3">
          <span className="w-28 shrink-0 text-xs text-zinc-400">{t.theme}</span>
          <div className="flex gap-2">
            <button
              type="button"
              aria-pressed={theme === "light"}
              className={`flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs ${
                theme === "light"
                  ? "border-accent bg-accent/20 text-white"
                  : "border-edge text-zinc-400 hover:text-zinc-200"
              }`}
              onClick={() => setTheme("light")}
            >
              <Sun size={14} aria-hidden="true" />
              {t.themeLight}
            </button>
            <button
              type="button"
              aria-pressed={theme === "dark"}
              className={`flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs ${
                theme === "dark"
                  ? "border-accent bg-accent/20 text-white"
                  : "border-edge text-zinc-400 hover:text-zinc-200"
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
