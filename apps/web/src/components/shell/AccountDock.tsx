"use client";

import { AdminPreview } from "@/components/AdminPreview";
import { SettingsModal } from "@/components/settings/SettingsModal";
import { clearCurrentUserCache, useCurrentUser } from "@/lib/client/currentUser";
import { LOCALES, type Locale } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { useTheme } from "@/lib/theme/provider";
import type { ThemeMode } from "@/lib/theme/themes";
import { useQueryClient } from "@tanstack/react-query";
import { LogOut, Monitor, Moon, Settings, Sun } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

type ThemeModeLabelKey = "themeSystem" | "themeDark" | "themeLight";

const THEME_MODE_OPTIONS: { mode: ThemeMode; icon: typeof Sun; labelKey: ThemeModeLabelKey }[] = [
  { mode: "system", icon: Monitor, labelKey: "themeSystem" },
  { mode: "dark", icon: Moon, labelKey: "themeDark" },
  { mode: "light", icon: Sun, labelKey: "themeLight" },
];

export function AccountDock({ projectId }: { projectId?: string }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { t, locale, setLocale } = useI18n();
  const { mode, setMode } = useTheme();
  const { data: userData, isLoading, isError } = useCurrentUser();
  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const user = userData?.user ?? null;

  // Close menu on Escape, click outside
  useEffect(() => {
    if (!menuOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
        triggerRef.current?.focus();
      }
    };
    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [menuOpen]);

  const handleLogout = async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch {
      /* server unreachable — clear local state anyway */
    }
    clearCurrentUserCache(queryClient);
    // Project, thread and asset keys are intentionally shared between pages;
    // clearing the whole client prevents one account flashing another user's
    // cached data after logout/login in the same renderer process.
    queryClient.clear();
    router.replace("/login");
  };

  // Loading state
  if (isLoading) {
    return (
      // D-014 / axe: `<output>` carries the implicit `status` role, so the
      // loading label is announced instead of tripping `aria-prohibited-attr`
      // (serious) the way a role-less `<div aria-label>` did.
      <output
        className="flex items-center gap-2 px-2 py-1.5"
        aria-busy="true"
        aria-label={t.accountLoading}
      >
        <div className="h-6 w-6 animate-pulse rounded-full bg-chip" />
        <div className="h-3 w-20 animate-pulse rounded-full bg-chip" />
      </output>
    );
  }

  // Error state
  if (isError || !user) {
    // D-006 / D-014: same contrast class as the menu role line — zinc-500 is
    // 3.0:1 in the light theme and 3.65:1 in the dark one; zinc-400 clears AA.
    return <div className="px-2 text-xs text-fg-muted">{t.notSignedIn}</div>;
  }

  const initials = user.name?.slice(0, 2) ?? "??";
  return (
    <div>
      {/* Account trigger */}
      <div className="relative">
        <button
          ref={triggerRef}
          type="button"
          className="flex w-full items-center gap-2 rounded-full px-2 py-1.5 text-sm text-fg-muted hover:bg-hover-on-panel hover:text-fg-heading"
          onClick={() => setMenuOpen(!menuOpen)}
          aria-expanded={menuOpen}
          // D-013: the trigger opens the account menu popover — advertise it so
          // assistive tech (and the home e2e's trigger locator) sees a menu.
          aria-haspopup="menu"
          aria-label={t.account}
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-chip text-xs font-medium text-fg-muted">
            {initials}
          </span>
          <span className="flex-1 truncate text-left" data-rail-collapsible>
            {user.name}
          </span>
          {user.role && user.role !== "user" && (
            <span className="text-10 uppercase text-fg-muted" data-rail-collapsible>
              {user.role}
            </span>
          )}
          {user.preview && (
            <span className="text-10 uppercase text-status-warning-fg" data-rail-collapsible>
              {t.previewMode}
            </span>
          )}
        </button>

        {/* Dropdown panel (D-013) */}
        {menuOpen && (
          // The panel is the positioned popover; only the *actions* below are a
          // real `role="menu"`. D-014/axe: `menu` may only own menuitem*/group
          // children, so the user header and the preview toggle must not be
          // direct menu content — a plain wrapper keeps them panel content.
          <div
            ref={menuRef}
            data-testid="account-popover"
            className="popover absolute bottom-full left-0 mb-1 w-56"
          >
            {/* User info header */}
            <div className="border-b border-line px-3 py-2">
              <p className="text-sm font-medium text-fg-heading">{user.name}</p>
              {/* D-014 / axe: 3.65:1 with zinc-500; zinc-400 clears 4.5:1 in both themes. */}
              <p className="text-xs text-fg-muted">
                {user.role === "admin" ? t.admin : t.member}
                {user.preview ? ` (${t.previewMode})` : ""}
              </p>
            </div>

            <AdminPreview />

            {/* 2026-09-25: restored — language switch + theme mode,
                the same standalone row this dock always had, at the same
                level as Settings/Logout. A native <select> and the theme
                radiogroup aren't valid `menuitem` content, so they stay
                outside the `role="menu"` block below (D-014/axe), same
                treatment as AdminPreview. */}
            <div className="border-b border-line px-2 py-1.5">
              <label className="flex items-center gap-2 px-1 text-sm text-fg-muted">
                <span>{t.language}</span>
                <select
                  className="input ml-auto py-0.5 text-xs"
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
              </label>
            </div>

            {/* Theme mode: 系统/深色/浅色 three-way segmented control (T-E01-F03-003). */}
            <div className="border-b border-line px-2 py-1.5">
              <div className="flex items-center gap-2 px-1 text-sm text-fg-muted">
                <span>{t.theme}</span>
                <div
                  role="radiogroup"
                  aria-label={t.theme}
                  className="ml-auto flex items-center gap-0.5 rounded-full bg-chip p-0.5"
                >
                  {THEME_MODE_OPTIONS.map(({ mode: optionMode, icon: Icon, labelKey }) => (
                    <button
                      key={optionMode}
                      type="button"
                      // biome-ignore lint/a11y/useSemanticElements: icon-only pills in an ARIA radiogroup inside the account menu; native radio inputs cannot render this way.
                      role="radio"
                      aria-checked={mode === optionMode}
                      aria-label={t[labelKey]}
                      title={t[labelKey]}
                      className={`flex h-6 w-6 items-center justify-center rounded-full ${
                        mode === optionMode
                          ? "bg-raised text-fg-heading"
                          : "text-fg-muted hover:text-fg"
                      }`}
                      onClick={() => setMode(optionMode)}
                    >
                      <Icon size={13} aria-hidden="true" />
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div role="menu" aria-label={t.accountMenu}>
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-sm text-fg-muted hover:bg-hover-on-panel hover:text-fg-heading"
                role="menuitem"
                onClick={() => {
                  setSettingsOpen(true);
                  setMenuOpen(false);
                }}
              >
                <Settings size={15} aria-hidden="true" />
                {t.settings}
              </button>

              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-sm text-status-danger-fg hover:bg-status-danger-soft"
                role="menuitem"
                onClick={handleLogout}
              >
                <LogOut size={15} aria-hidden="true" />
                {t.logout ?? "Log out"}
              </button>
            </div>
          </div>
        )}
      </div>

      <SettingsModal
        projectId={projectId}
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}
