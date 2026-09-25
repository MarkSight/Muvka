"use client";

import { AdminPreview } from "@/components/AdminPreview";
import { SettingsModal } from "@/components/settings/SettingsModal";
import { clearCurrentUserCache, useCurrentUser } from "@/lib/client/currentUser";
import { LOCALES, type Locale } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { useTheme } from "@/lib/theme/provider";
import { useQueryClient } from "@tanstack/react-query";
import { LogOut, Moon, Settings, Sun } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

export function AccountDock({ projectId }: { projectId?: string }) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { t, locale, setLocale } = useI18n();
  const { theme, toggleTheme } = useTheme();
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
        <div className="h-6 w-6 animate-pulse rounded-full bg-zinc-700" />
        <div className="h-3 w-20 animate-pulse rounded bg-zinc-700" />
      </output>
    );
  }

  // Error state
  if (isError || !user) {
    // D-006 / D-014: same contrast class as the menu role line — zinc-500 is
    // 3.0:1 in the light theme and 3.65:1 in the dark one; zinc-400 clears AA.
    return <div className="px-2 text-xs text-zinc-400">{t.notSignedIn}</div>;
  }

  const initials = user.name?.slice(0, 2) ?? "??";
  return (
    <div>
      {/* Account trigger */}
      <div className="relative">
        <button
          ref={triggerRef}
          type="button"
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800/60 hover:text-white"
          onClick={() => setMenuOpen(!menuOpen)}
          aria-expanded={menuOpen}
          // D-013: the trigger opens the account menu popover — advertise it so
          // assistive tech (and the home e2e's trigger locator) sees a menu.
          aria-haspopup="menu"
          aria-label={t.account}
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-zinc-700 text-xs font-medium text-zinc-300">
            {initials}
          </span>
          <span className="flex-1 truncate text-left" data-rail-collapsible>
            {user.name}
          </span>
          {user.role && user.role !== "user" && (
            <span className="text-[10px] uppercase text-zinc-400" data-rail-collapsible>
              {user.role}
            </span>
          )}
          {user.preview && (
            <span className="text-[10px] uppercase text-amber-400" data-rail-collapsible>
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
            <div className="border-b border-edge px-3 py-2">
              <p className="text-sm font-medium text-white">{user.name}</p>
              {/* D-014 / axe: 3.65:1 with zinc-500; zinc-400 clears 4.5:1 in both themes. */}
              <p className="text-xs text-zinc-400">
                {user.role === "admin" ? t.admin : t.member}
                {user.preview ? ` (${t.previewMode})` : ""}
              </p>
            </div>

            <AdminPreview />

            {/* 2026-09-25: restored — language switch + light/dark theme,
                the same standalone row this dock always had, at the same
                level as Settings/Logout. A native <select> isn't valid
                `menuitem` content, so it stays outside the `role="menu"`
                block below (D-014/axe), same treatment as AdminPreview. */}
            <div className="border-b border-edge px-2 py-1.5">
              <label className="flex items-center gap-2 px-1 text-sm text-zinc-400">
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

            <div role="menu" aria-label={t.accountMenu}>
              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-md px-3 py-1.5 text-sm text-zinc-400 hover:bg-zinc-800/60 hover:text-white"
                role="menuitem"
                onClick={() => {
                  toggleTheme();
                }}
              >
                {theme === "dark" ? (
                  <Moon size={15} aria-hidden="true" />
                ) : (
                  <Sun size={15} aria-hidden="true" />
                )}
                {t.theme}
                <span className="ml-auto text-[10px] text-zinc-500">
                  {theme === "dark" ? t.themeDark : t.themeLight}
                </span>
              </button>

              <button
                type="button"
                className="flex w-full items-center gap-2 rounded-md px-3 py-1.5 text-sm text-zinc-400 hover:bg-zinc-800/60 hover:text-white"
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
                className="flex w-full items-center gap-2 rounded-md px-3 py-1.5 text-sm text-red-400 hover:bg-red-950/40 hover:text-red-300"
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
