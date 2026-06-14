"use client";

import { api } from "@/lib/api";
import { LOCALES } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { useState } from "react";
import { completeLoginNavigation } from "./navigation";

export default function LoginPage() {
  const { t, locale, setLocale } = useI18n();
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("/api/auth/login", { method: "POST", json: { name, password } });
      completeLoginNavigation(window.location);
    } catch (err) {
      setError(err instanceof Error ? err.message : "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center">
      <form onSubmit={submit} className="panel w-80 space-y-4 p-6">
        <div className="flex items-center justify-between">
          <h1 className="text-lg font-semibold text-white">{t.appName}</h1>
          <select
            className="input w-auto py-1"
            value={locale}
            onChange={(e) => setLocale(e.target.value as never)}
          >
            {LOCALES.map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
          </select>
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
        {error && <p className="text-xs text-red-400">{error}</p>}
        <button type="submit" className="btn w-full justify-center" disabled={busy}>
          {t.login}
        </button>
      </form>
    </main>
  );
}
