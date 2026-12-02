"use client";

/**
 * 登录页的 owner：一张表单同时承担登录与注册，用 `tab` 切换。
 *
 * 数据通道：提交直接调 `api("/api/auth/login" | "/api/auth/register")`，不走 React Query，也不读
 * 任何 query key；成功后由 `completeLoginNavigation` 整页跳到首页。语言切换写 `useI18n().setLocale`。
 * 状态集合：`busy` 锁住本次表单及重复提交，成功后保持到整页跳转；失败可修改后重试。
 * 本地错误按当前字典渲染，服务端消息原样保留；错误出现时聚焦确认密码或错误说明。
 * 响应式：透明页面底承接共享背景，单列半透明卡片在短屏自然向下滚动。
 * 动画：控件颜色过渡与提交中的图标旋转，均尊重减少动态效果设置。
 */

import { api } from "@/lib/api";
import { LOCALES, type Locale } from "@/lib/i18n/dictionaries";
import { HTML_LANG_BY_LOCALE, useI18n } from "@/lib/i18n/provider";
import { Aperture, ArrowRight, LoaderCircle } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { completeLoginNavigation } from "./navigation";

type Tab = "login" | "register";
type FormError = { kind: "mismatch" } | { kind: "request"; message: string | null };

const TABS: Tab[] = ["login", "register"];
const FIELD_CLASS_NAME =
  "input h-12 min-w-0 bg-surface/60 px-4 text-16 motion-reduce:transition-none";

/**
 * 登录与注册共用一个表单组件，`tab` 决定提交到哪个接口。
 *
 * 唯一的本地校验是注册时两次密码一致；账号冲突、密码错误等服务端消息原样显示在表单里。
 * 提交期间 ref 同步挡住重复事件，`busy` 同时禁用字段与模式切换。
 */
export default function LoginPage() {
  const { t, locale, setLocale } = useI18n();
  const [tab, setTab] = useState<Tab>("login");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<FormError | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const confirmPasswordRef = useRef<HTMLInputElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const tabRefs = useRef<Record<Tab, HTMLButtonElement | null>>({ login: null, register: null });

  useEffect(() => setReady(true), []);

  useEffect(() => {
    if (error?.kind === "mismatch") confirmPasswordRef.current?.focus();
    else if (error) errorRef.current?.focus();
  }, [error]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting.current) return;
    setError(null);

    // 注册分支先做本地校验，避免为一次明显的输入错误建账号
    if (tab === "register" && password !== confirmPassword) {
      setError({ kind: "mismatch" });
      return;
    }

    submitting.current = true;
    setBusy(true);
    try {
      await api(`/api/auth/${tab}`, { method: "POST", json: { name, password } });
      completeLoginNavigation(window.location);
    } catch (err) {
      setError({ kind: "request", message: err instanceof Error ? err.message : null });
      submitting.current = false;
      setBusy(false);
    }
  }

  function switchTab(next: Tab) {
    if (submitting.current) return;
    setTab(next);
    // 切标签时清掉上一条错误，否则登录失败的红字会留在注册表单上
    setError(null);
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (submitting.current || event.altKey || event.ctrlKey || event.metaKey) return;
    let next: Tab;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowRight":
        next = tab === "login" ? "register" : "login";
        break;
      case "Home":
        next = "login";
        break;
      case "End":
        next = "register";
        break;
      default:
        return;
    }
    event.preventDefault();
    switchTab(next);
    tabRefs.current[next]?.focus();
  }

  const errorMessage =
    error?.kind === "mismatch" ? t.passwordMismatch : error?.message || t.operationFailed;

  return (
    <main className="flex min-h-svh w-full flex-col items-center bg-transparent px-4 py-8 sm:px-6 sm:py-12">
      <section
        aria-labelledby="login-title"
        className="my-auto w-full min-w-0 max-w-[440px] rounded-xl border border-line-strong/60 bg-panel/80 p-5 backdrop-blur-xl sm:p-8"
      >
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-line pb-6">
          <div className="flex min-w-0 items-center gap-3">
            <span
              aria-hidden="true"
              className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-[rgb(var(--studio-film-accent,var(--mal-status-running)))] text-control-fg"
            >
              <Aperture size={24} strokeWidth={1.5} />
            </span>
            <h1
              id="login-title"
              className="break-words font-display text-24 font-medium tracking-tight text-fg-heading"
            >
              {t.appName}
            </h1>
          </div>
          <label className="min-w-0 max-w-full">
            <span className="sr-only">{t.language}</span>
            <select
              className="input h-11 w-auto max-w-full cursor-pointer bg-transparent pl-3 pr-2 motion-reduce:transition-none"
              value={locale}
              onChange={(event) => setLocale(event.target.value as Locale)}
            >
              {LOCALES.map((option) => (
                <option
                  key={option.value}
                  value={option.value}
                  lang={HTML_LANG_BY_LOCALE[option.value]}
                >
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        </header>

        <form method="post" onSubmit={submit} aria-busy={!ready || busy} className="pt-6">
          <div
            role="tablist"
            aria-label={t.account}
            className="grid grid-cols-2 gap-4 border-b border-line"
          >
            {TABS.map((value) => (
              <button
                key={value}
                ref={(node) => {
                  tabRefs.current[value] = node;
                }}
                id={`auth-tab-${value}`}
                type="button"
                role="tab"
                aria-selected={tab === value}
                aria-controls="auth-panel"
                tabIndex={tab === value ? 0 : -1}
                disabled={!ready || busy}
                onClick={() => switchTab(value)}
                onKeyDown={handleTabKeyDown}
                className={`min-h-11 border-b-2 px-2 pb-3 pt-2 text-14 font-medium transition-colors duration-fast focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent disabled:cursor-wait disabled:opacity-50 motion-reduce:transition-none ${
                  tab === value
                    ? "border-[var(--studio-accent,rgb(var(--mal-status-running-fg)))] text-fg-heading"
                    : "border-transparent text-fg-muted hover:text-fg-heading"
                }`}
              >
                {t[value]}
              </button>
            ))}
          </div>

          <div
            id="auth-panel"
            role="tabpanel"
            aria-labelledby={`auth-tab-${tab}`}
            className="space-y-5 pt-5"
          >
            <p id="login-hint" className="text-13 leading-relaxed text-fg-muted">
              {t.loginHint}
            </p>

            <fieldset
              disabled={!ready || busy}
              className="min-w-0 space-y-4"
              aria-describedby="login-hint"
            >
              <legend className="sr-only">{t[tab]}</legend>
              <label className="block space-y-2">
                <span className="block text-13 font-medium text-fg">{t.username}</span>
                <input
                  className={FIELD_CLASS_NAME}
                  name="username"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder={t.username}
                  value={name}
                  onChange={(event) => {
                    setName(event.target.value);
                    setError(null);
                  }}
                />
              </label>
              <label className="block space-y-2">
                <span className="block text-13 font-medium text-fg">{t.password}</span>
                <input
                  className={FIELD_CLASS_NAME}
                  name="password"
                  type="password"
                  autoComplete={tab === "login" ? "current-password" : "new-password"}
                  placeholder={t.password}
                  value={password}
                  onChange={(event) => {
                    setPassword(event.target.value);
                    setError(null);
                  }}
                />
              </label>

              {tab === "register" && (
                <label className="block space-y-2">
                  <span className="block text-13 font-medium text-fg">{t.confirmPassword}</span>
                  <input
                    ref={confirmPasswordRef}
                    className={FIELD_CLASS_NAME}
                    name="confirmPassword"
                    type="password"
                    autoComplete="new-password"
                    placeholder={t.confirmPassword}
                    value={confirmPassword}
                    aria-invalid={error?.kind === "mismatch" || undefined}
                    aria-describedby={error?.kind === "mismatch" ? "login-error" : undefined}
                    onChange={(event) => {
                      setConfirmPassword(event.target.value);
                      setError(null);
                    }}
                  />
                </label>
              )}
            </fieldset>

            {error && (
              <p
                ref={errorRef}
                id="login-error"
                role="alert"
                tabIndex={-1}
                className="rounded-lg border border-status-danger-border bg-status-danger-soft p-3 text-13 leading-relaxed text-status-danger-fg [overflow-wrap:anywhere] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-status-danger"
              >
                {errorMessage}
              </p>
            )}

            <button
              type="submit"
              className="btn h-12 w-full justify-center gap-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-accent motion-reduce:transition-none"
              disabled={!ready || busy}
            >
              {busy ? (
                <LoaderCircle size={16} aria-hidden="true" className="motion-safe:animate-spin" />
              ) : null}
              {busy ? t.loading : t[tab]}
              {!busy && <ArrowRight size={16} aria-hidden="true" />}
            </button>
          </div>
        </form>
        <output aria-live="polite" aria-atomic="true" className="sr-only">
          {busy ? t.loading : ""}
        </output>
      </section>
    </main>
  );
}
