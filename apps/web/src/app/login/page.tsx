"use client";

/**
 * 登录页的 owner：一张表单同时承担登录与注册，用 `tab` 切换。
 *
 * 数据通道：提交直接调 `api("/api/auth/login" | "/api/auth/register")`，不走 React Query，也不读
 * 任何 query key；成功后由 `completeLoginNavigation` 整页跳到首页。语言切换写 `useI18n().setLocale`。
 * 状态集合：`busy`（提交中禁用按钮）与 `error`（表单内红字，含本地校验的两次密码不一致）；
 * 没有加载骨架、空态与权限态——页面本身不需要数据。
 * 响应式：单列居中卡片（`min-h-screen` + `max-w-[420px]`，§4.5 居中卡），没有断点分支，也没有触控专有分支。
 * 动画：只有标签按钮的 `transition-colors`，无常驻动画。
 */

import { api } from "@/lib/api";
import { LOCALES, type Locale } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { useState } from "react";
import { completeLoginNavigation } from "./navigation";

type Tab = "login" | "register";

/**
 * 登录与注册共用一个表单组件，`tab` 决定提交到哪个接口。
 *
 * 唯一的本地校验是注册时两次密码一致；账号冲突、密码错误等服务端消息原样显示在表单里。
 * 提交期间 `busy` 禁用按钮，重复点击不会再发请求。
 */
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

    // 注册分支先做本地校验，避免为一次明显的输入错误建账号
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
    // 切标签时清掉上一条错误，否则登录失败的红字会留在注册表单上
    setError(null);
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-surface p-4">
      <form onSubmit={submit} className="panel w-full max-w-[420px] space-y-4 p-6">
        <div className="flex items-center justify-between gap-3">
          <h1 className="font-display text-20 font-medium text-fg-heading">{t.appName}</h1>
          {/* 语言切换：分段控件，选项即 `LOCALES`，选中态由 aria-selected 驱动。 */}
          <div className="segmented" role="tablist" aria-label={t.language}>
            {LOCALES.map((l) => (
              <button
                key={l.value}
                type="button"
                role="tab"
                aria-selected={locale === l.value}
                className="segmented-option"
                onClick={() => setLocale(l.value)}
              >
                {l.label}
              </button>
            ))}
          </div>
        </div>

        {/* 登录 / 注册标签条 */}
        <div className="flex gap-1 border-b border-line pb-2">
          <button
            type="button"
            className={`tab flex-1 ${tab === "login" ? "tab-active" : ""}`}
            onClick={() => switchTab("login")}
          >
            {t.login}
          </button>
          <button
            type="button"
            className={`tab flex-1 ${tab === "register" ? "tab-active" : ""}`}
            onClick={() => switchTab("register")}
          >
            {t.register}
          </button>
        </div>

        <p className="text-12 text-fg-subtle">{t.loginHint}</p>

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

        {error && <p className="text-13 text-status-danger-fg">{error}</p>}

        <button type="submit" className="btn w-full justify-center" disabled={busy}>
          {tab === "login" ? t.login : t.register}
        </button>
      </form>
    </main>
  );
}
