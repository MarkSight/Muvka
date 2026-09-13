"use client";

import { useState, useRef, useEffect } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useCurrentUser, clearCurrentUserCache } from "@/lib/client/currentUser";
import { ConnectionStatusLight } from "@/components/ConnectionStatusLight";
import { AdminPreview } from "@/components/AdminPreview";
import { SettingsModal } from "@/components/settings/SettingsModal";
import { useTheme } from "@/lib/theme/provider";
import { useI18n } from "@/lib/i18n/provider";
import { LOCALES } from "@/lib/i18n/dictionaries";
import { LogOut, Moon, Sun, Settings, User } from "lucide-react";
import type { Locale } from "@/lib/i18n/dictionaries";

export function AccountDock() {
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
    } catch { /* server unreachable — clear local state anyway */ }
    clearCurrentUserCache(queryClient);
    router.replace("/login");
  };

  // Loading state
  if (isLoading) {
    return (
      <div className="space-y-2">
        <ConnectionStatusLight />
        <div className="flex items-center gap-2 px-2 py-1.5">
          <div className="h-6 w-6 animate-pulse rounded-full bg-zinc-700" />
          <div className="h-3 w-20 animate-pulse rounded bg-zinc-700" />
        </div>
      </div>
    );
  }

  // Error state
  if (isError || !user) {
    return (
      <div className="space-y-2">
        <ConnectionStatusLight />
        <div className="px-2 text-xs text-zinc-500">
          {"Not signed in"}
        </div>
      </div>
    );
  }

  const initials = user.name?.slice(0, 2) ?? "??";
  const previewLabel = user.preview ? "preview" : null;

  return (
    <div className="space-y-2">
      <ConnectionStatusLight />

      {/* Account trigger */}
      <div className="relative">
        <button
          ref={triggerRef}
          type="button"
          className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800/60 hover:text-white"
          onClick={() => setMenuOpen(!menuOpen)}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label="Account"
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-zinc-700 text-xs font-medium text-zinc-300">
            {initials}
          </span>
          <span className="flex-1 truncate text-left">{user.name}</span>
          {user.role && user.role !== "user" && (
            <span className="text-[10px] uppercase text-zinc-500">{user.role}</span>
          )}
          {user.preview && (
            <span className="text-[10px] uppercase text-amber-400">preview</span>
          )}
        </button>

        {/* Dropdown menu */}
        {menuOpen && (
          <div
            ref={menuRef}
            className="popover absolute bottom-full left-0 mb-1 w-56"
            role="menu"
            aria-label="Account menu"
          >
            {/* User info header */}
            <div className="border-b border-edge px-3 py-2">
              <p className="text-sm font-medium text-white">{user.name}</p>
              <p className="text-xs text-zinc-500">
                {user.role === "admin" ? "Admin" : "Member"}
                {user.preview ? " (preview)" : ""}
              </p>
            </div>

            <AdminPreview />

            <button
              type="button"
              className="flex w-full items-center gap-2 rounded-md px-3 py-1.5 text-sm text-zinc-400 hover:bg-zinc-800/60 hover:text-white"
              role="menuitem"
              onClick={() => { setSettingsOpen(true); setMenuOpen(false); }}
            >
              <Settings size={15} aria-hidden="true" />
              {t.settings}
            </button>

            <button
              type="button"
              className="flex w-full items-center gap-2 rounded-md px-3 py-1.5 text-sm text-zinc-400 hover:bg-zinc-800/60 hover:text-white"
              role="menuitem"
              onClick={() => { toggleTheme(); setMenuOpen(false); }}
            >
              {theme === "dark" ? <Moon size={15} aria-hidden="true" /> : <Sun size={15} aria-hidden="true" />}
              {t.theme}
              <span className="ml-auto text-[10px] text-zinc-500">
                {theme === "dark" ? t.themeDark : t.themeLight}
              </span>
            </button>

            <div className="border-t border-edge px-2 py-1.5">
              <label className="flex items-center gap-2 px-1 text-sm text-zinc-400">
                <span>{t.language}</span>
                <select
                  className="input ml-auto py-0.5 text-xs"
                  value={locale}
                  onChange={(e) => setLocale(e.target.value as Locale)}
                  aria-label={t.language}
                >
                  {LOCALES.map((l) => (
                    <option key={l.value} value={l.value}>{l.label}</option>
                  ))}
                </select>
              </label>
            </div>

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
        )}
      </div>

      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}