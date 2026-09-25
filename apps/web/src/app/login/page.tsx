"use client";

import { api } from "@/lib/api";
import { LOCALES, type Locale } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { useState } from "react";
import { completeLoginNavigation } from "./navigation";

type Tab = "login" | "register";

export default function LoginPage() {
  const { t, locale, setLocale } = useI18n();
  const [tab, setTab] = useState<Tab>("login");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    if (tab === "register" && password !== confirmPassword) {
      setError(t.passwordMismatch);
      return;
    }

    setBusy(true);
    try {
      await api(`/api/auth/${tab}`, { method: "POST", json: { name, password } });
      completeLoginNavigation(window.location);
    } catch (err) {
      setError(err instanceof Error ? err.message : "error");
    } finally {
      setBusy(false);
    }
  }

  function switchTab(next: Tab) {
    setTab(next);
    setError(null);
  }

  return (
    <main className="flex min-h-screen items-center justify-center">
      <form onSubmit={submit} className="panel w-80 space-y-4 p-6">
        <div className="flex items-center justify-between">
          <h1 className="text-lg font-semibold text-white">{t.appName}</h1>
          <select
            className="input w-auto py-1"
            value={locale}
            onChange={(e) => setLocale(e.target.value as Locale)}
          >
            {LOCALES.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
          </select>
        </div>

        {/* Tab bar */}
        <div className="flex border-b border-edge">
          <button
            type="button"
            className={`flex-1 pb-2 text-sm font-medium transition-colors ${
              tab === "login"
                ? "border-b-2 border-accent text-white"
                : "text-zinc-500 hover:text-zinc-300"
            }`}
            onClick={() => switchTab("login")}
          >
            {t.login}
          </button>
          <button
            type="button"
            className={`flex-1 pb-2 text-sm font-medium transition-colors ${
              tab === "register"
                ? "border-b-2 border-accent text-white"
                : "text-zinc-500 hover:text-zinc-300"
            }`}
            onClick={() => switchTab("register")}
          >
            {t.register}
          </button>
        </div>

        <p className="text-xs text-zinc-500">{t.loginHint}</p>

        <input
          className="input"
          placeholder={t.username}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <input
          className="input"
          type="password"
          placeholder={t.password}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />

        {tab === "register" && (
          <input
            className="input"
            type="password"
            placeholder={t.confirmPassword}
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
          />
        )}

        {error && <p className="text-xs text-status-danger-fg">{error}</p>}

        <button type="submit" className="btn w-full justify-center" disabled={busy}>
          {tab === "login" ? t.login : t.register}
        </button>
      </form>
    </main>
  );
}
