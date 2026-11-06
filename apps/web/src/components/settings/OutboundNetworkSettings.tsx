"use client";

/**
 * 设置 → 通用 →「网络代理」块（出站网络代理设计 D-911）：服务端连接模型服务、下载远程素材所走的线路。
 *
 * 数据通道：React Query 读写 `/api/settings/network`（query key 由本组件独占）与
 * `/api/settings/network/test`（连接测试，不写库）。守卫在服务端（`requireNetworkSettingsManager`：本地 /
 * 试用发行任意已登录用户，服务器部署仅系统管理员）；入口是否渲染由 `SettingsModal` 判定，本组件不再判权限。
 * 渲染状态：加载（200 ms 后才显示 spinner）/ 加载失败（内联错误 + 重试）/ 表单（保存中按钮 loading，
 * 409 显示冲突提示 +「重新加载」）/ 测试结果（`aria-live="polite"`）。
 * 不变量：密码输入框永远只保存用户刚输入的值，不回填服务端——已存密码只以占位文案与「已保存」状态表达；
 * 表单脏时切换模式不丢已填的自定义字段。
 */

import { requestJson } from "@/lib/api";
import { useFeedback } from "@/lib/feedback/useFeedback";
import { useI18n } from "@/lib/i18n/provider";
import { isValidBypassRule } from "@muvka/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

type Mode = "direct" | "system" | "custom";
type Scheme = "http" | "https";

interface NetworkView {
  mode: Mode;
  custom: {
    scheme: Scheme;
    host: string;
    port: number;
    username: string;
    passwordSet: boolean;
  } | null;
  bypass: string[];
  remoteMedia: "proxy" | "direct_pinned";
  revision: number;
  configError?: string;
}

interface HostPort {
  host: string;
  port: number;
  hasAuth: boolean;
}

type SystemView =
  | { readError: string }
  | {
      source: "os" | "environment" | "none";
      http: HostPort | null;
      https: HostPort | null;
      bypass: string[];
      unsupported: string[];
    };

interface NetworkResponse {
  settings: NetworkView;
  system: SystemView;
  builtinDirect: string[];
}

interface TestResult {
  target: string;
  route: "proxy" | "direct";
  outcome: string;
  httpStatus?: number;
  elapsedMs: number;
}

interface TestResponse {
  effective: { kind: "direct" | "proxy" | "unavailable"; code?: string };
  results: TestResult[];
}

interface FieldIssue {
  path: string;
  code: string;
}

interface Form {
  mode: Mode;
  scheme: Scheme;
  host: string;
  port: string;
  username: string;
  password: string;
  clearPassword: boolean;
  bypass: string;
  remoteMedia: boolean;
  extraTargets: string;
}

/** 本组件独占的 query key。 */
const NETWORK_QUERY_KEY = ["settings-network"] as const;
const SPINNER_DELAY_MS = 200;
const MODES: Mode[] = ["direct", "system", "custom"];
const MAX_EXTRA_TARGETS = 3;

function toForm(view: NetworkView): Form {
  return {
    mode: view.mode,
    scheme: view.custom?.scheme ?? "http",
    host: view.custom?.host ?? "",
    port: view.custom ? String(view.custom.port) : "",
    username: view.custom?.username ?? "",
    password: "",
    clearPassword: false,
    bypass: view.bypass.join("\n"),
    remoteMedia: view.remoteMedia === "proxy",
    extraTargets: "",
  };
}

function lines(text: string): string[] {
  return text.split("\n").map((line) => line.replace(/\r$/, ""));
}

function nonEmptyLines(text: string): string[] {
  return lines(text).filter((line) => line.trim().length > 0);
}

/** 主机名 / IP：不带协议、路径、空白与认证串；与服务端 `isProxyHost` 同口径的粗筛，最终以服务端为准。 */
function hostLooksValid(host: string): boolean {
  const text = host.trim();
  return (
    text.length > 0 && text.length <= 253 && !/[\s@/\\?#[\]]/.test(text) && !text.includes("://")
  );
}

function parsePort(text: string): number | null {
  if (!/^\d{1,5}$/.test(text.trim())) return null;
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : null;
}

/** 表单里的自定义字段是否都合法（切到非自定义模式时据此决定是否一并保存）。 */
function customFieldsValid(form: Form): boolean {
  return (
    hostLooksValid(form.host) && parsePort(form.port) !== null && !/[:\r\n]/.test(form.username)
  );
}

/** 保存前的本地校验：返回字段 → 文案键；空对象表示通过。 */
function validate(form: Form): Record<string, { key: string; line?: number }> {
  const errors: Record<string, { key: string; line?: number }> = {};
  if (form.mode === "custom") {
    if (!hostLooksValid(form.host)) errors.host = { key: "networkProxyInvalidHost" };
    if (parsePort(form.port) === null) errors.port = { key: "networkProxyInvalidPort" };
  }
  if (/[:\r\n]/.test(form.username) || /[\r\n]/.test(form.password)) {
    errors.credential = { key: "networkProxyInvalidCredential" };
  }
  lines(form.bypass).forEach((line, index) => {
    if (line.trim() && !isValidBypassRule(line) && !errors.bypass) {
      errors.bypass = { key: "networkProxyInvalidBypass", line: index + 1 };
    }
  });
  return errors;
}

function buildDraft(form: Form) {
  const useCustom = form.mode === "custom" || customFieldsValid(form);
  return {
    mode: form.mode,
    custom: useCustom
      ? {
          scheme: form.scheme,
          host: form.host.trim(),
          port: parsePort(form.port) ?? 0,
          username: form.username,
          ...(form.password ? { password: form.password } : {}),
        }
      : null,
    ...(form.clearPassword ? { clearPassword: true } : {}),
    bypass: nonEmptyLines(form.bypass).map((line) => line.trim()),
    remoteMedia: form.remoteMedia ? ("proxy" as const) : ("direct_pinned" as const),
  };
}

/** 200 ms 后才显示 spinner，加载很快时不闪烁。 */
function useDelayedFlag(active: boolean): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) {
      setShown(false);
      return;
    }
    const timer = setTimeout(() => setShown(true), SPINNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [active]);
  return shown;
}

const OUTCOME_OWN_KEYS = new Set([
  "ok",
  "target_unreachable",
  "timeout",
  "policy_rejected",
  "tls_failed",
]);

function outcomeTone(outcome: string): "success" | "warning" | "danger" {
  if (outcome === "ok") return "success";
  if (outcome === "policy_rejected" || outcome === "system_proxy_unsupported") return "warning";
  return "danger";
}

const TONE_CLASS = {
  success: "bg-status-success-soft text-status-success-fg",
  warning: "bg-status-warning-soft text-status-warning-fg",
  danger: "bg-status-danger-soft text-status-danger-fg",
} as const;

export function OutboundNetworkSettings() {
  const { t } = useI18n();
  const dict = t as Record<string, string>;
  const queryClient = useQueryClient();
  const feedback = useFeedback();

  const query = useQuery({
    queryKey: NETWORK_QUERY_KEY,
    queryFn: async () => {
      const result = await requestJson<NetworkResponse>("/api/settings/network");
      if (!result.ok) throw new Error("load_failed");
      return result.data;
    },
  });
  const spinnerShown = useDelayedFlag(query.isLoading);

  const [form, setForm] = useState<Form | null>(null);
  const loadedRevision = useRef<number | null>(null);
  const [conflict, setConflict] = useState(false);
  const [serverIssues, setServerIssues] = useState<FieldIssue[]>([]);
  const [tested, setTested] = useState<TestResponse | null>(null);
  const [testFailed, setTestFailed] = useState(false);

  // 首次到达、或重新加载后拿到新 revision 才重置表单；保存成功后的回写走同一条路径。
  const data = query.data;
  useEffect(() => {
    if (!data) return;
    if (loadedRevision.current === data.settings.revision && form) return;
    loadedRevision.current = data.settings.revision;
    setForm(toForm(data.settings));
  }, [data, form]);

  const save = useMutation({
    mutationFn: async (current: Form) => {
      const result = await requestJson<
        { settings: NetworkView },
        { error?: string; fields?: FieldIssue[] }
      >("/api/settings/network", {
        method: "PUT",
        json: { expectedRevision: data?.settings.revision ?? 0, ...buildDraft(current) },
      });
      if (!result.ok) throw result.failure;
      return result.data;
    },
    onSuccess: (saved) => {
      setConflict(false);
      setServerIssues([]);
      queryClient.setQueryData(NETWORK_QUERY_KEY, (previous: NetworkResponse | undefined) =>
        previous ? { ...previous, settings: saved.settings } : previous,
      );
      loadedRevision.current = saved.settings.revision;
      // 密码输入框只保存刚输入的值：保存后清空，已存状态由 passwordSet 表达。
      setForm((current) =>
        current ? { ...current, password: "", clearPassword: false } : current,
      );
      try {
        feedback.notify({
          tone: "success",
          message: t.networkProxySaved,
          mergeKey: "network-proxy",
        });
      } catch {
        // 反馈栈未挂载（测试或错误边界）时不影响保存结果。
      }
    },
    onError: (failure: { status?: number; body?: { fields?: FieldIssue[] } | null }) => {
      if (failure.status === 409) setConflict(true);
      else if (failure.status === 400) setServerIssues(failure.body?.fields ?? []);
    },
  });

  const test = useMutation({
    mutationFn: async (current: Form) => {
      const result = await requestJson<TestResponse>("/api/settings/network/test", {
        method: "POST",
        json: {
          draft: buildDraft(current),
          targets: nonEmptyLines(current.extraTargets).slice(0, MAX_EXTRA_TARGETS),
        },
      });
      if (!result.ok) throw new Error("test_failed");
      return result.data;
    },
    onMutate: () => {
      setTestFailed(false);
    },
    onSuccess: (response) => setTested(response),
    onError: () => {
      setTested(null);
      setTestFailed(true);
    },
  });

  if (query.isError) {
    return (
      <section className="space-y-2" data-network-proxy="error">
        <h3 className="text-14 font-medium text-fg-heading">{t.networkProxySection}</h3>
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-status-danger-border bg-status-danger-soft px-3 py-2 text-13 text-status-danger-fg"
        >
          <span>{t.networkProxyLoadFailed}</span>
          <button type="button" className="btn-ghost btn-xs" onClick={() => void query.refetch()}>
            {t.networkProxyReload}
          </button>
        </div>
      </section>
    );
  }
  if (!data || !form) {
    return (
      <section className="space-y-2" data-network-proxy="loading">
        <h3 className="text-14 font-medium text-fg-heading">{t.networkProxySection}</h3>
        {spinnerShown && (
          <Loader2 size={14} className="animate-spin text-fg-muted" aria-hidden="true" />
        )}
      </section>
    );
  }

  const localErrors = validate(form);
  const issueFor = (path: string) => serverIssues.find((issue) => issue.path === path);
  const serverBypassIssue = serverIssues.find((issue) => issue.path.startsWith("bypass."));
  const update = (patch: Partial<Form>) => setForm({ ...form, ...patch });
  const savedPassword = data.settings.custom?.passwordSet === true && !form.clearPassword;
  const plaintextWarning =
    form.mode === "custom" &&
    form.scheme === "http" &&
    (form.username.trim() !== "" || form.password !== "" || savedPassword);
  const system = data.system;
  const busy = save.isPending || test.isPending;
  const invalid = Object.keys(localErrors).length > 0;

  const fieldError = (key: "host" | "port" | "credential" | "bypass") => {
    const local = localErrors[key];
    if (local) {
      const text = dict[local.key] ?? local.key;
      return local.line ? text.replace("{line}", String(local.line)) : text;
    }
    if (key === "host" && issueFor("custom.host")) return t.networkProxyInvalidHost;
    if (key === "port" && issueFor("custom.port")) return t.networkProxyInvalidPort;
    if (key === "credential" && (issueFor("custom.username") || issueFor("custom.password"))) {
      return t.networkProxyInvalidCredential;
    }
    if (key === "bypass" && serverBypassIssue) {
      const line = Number(serverBypassIssue.path.split(".")[1] ?? 0) + 1;
      return t.networkProxyInvalidBypass.replace("{line}", String(line));
    }
    return null;
  };

  return (
    <section className="space-y-3 border-t border-line pt-4" data-network-proxy="ready">
      <div className="space-y-1">
        <h3 className="text-14 font-medium text-fg-heading">{t.networkProxySection}</h3>
        <p className="text-12 text-fg-subtle">{t.networkProxyDescription}</p>
      </div>

      {data.settings.configError && (
        <p role="alert" className="text-12 text-status-danger-fg">
          {dict[`diagnosticCode_${data.settings.configError}`]}
        </p>
      )}

      <div
        role="radiogroup"
        aria-label={t.networkProxySection}
        className="segmented"
        onKeyDown={(event) => {
          if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
          event.preventDefault();
          const step = event.key === "ArrowRight" ? 1 : -1;
          const next = MODES[(MODES.indexOf(form.mode) + step + MODES.length) % MODES.length];
          if (next) update({ mode: next });
        }}
      >
        {MODES.map((mode) => (
          <button
            key={mode}
            type="button"
            // biome-ignore lint/a11y/useSemanticElements: 分段控件是 ARIA radiogroup，原生 radio 输入无法渲染成这个形态。
            role="radio"
            aria-checked={form.mode === mode}
            aria-selected={form.mode === mode}
            tabIndex={form.mode === mode ? 0 : -1}
            className="segmented-option"
            onClick={() => update({ mode })}
          >
            {mode === "direct"
              ? t.networkProxyModeDirect
              : mode === "system"
                ? t.networkProxyModeSystem
                : t.networkProxyModeCustom}
          </button>
        ))}
      </div>

      {form.mode === "system" && (
        <div
          className="space-y-1 rounded-lg bg-panel p-3 text-12 text-fg-muted"
          data-network-system
        >
          <p>{t.networkProxyServerDeviceNote}</p>
          {"readError" in system ? (
            <p role="alert" className="text-status-danger-fg">
              {t.networkProxySystemUnreadable}
            </p>
          ) : (
            <>
              <p>
                {t.networkProxySource}:{" "}
                {system.source === "os"
                  ? t.networkProxySourceOs
                  : system.source === "environment"
                    ? t.networkProxySourceEnv
                    : t.networkProxySourceNone}
              </p>
              {system.http && (
                <p className="font-mono text-12">
                  {t.networkProxyHttp}: {system.http.host}:{system.http.port}
                </p>
              )}
              {system.https && (
                <p className="font-mono text-12">
                  {t.networkProxyHttps}: {system.https.host}:{system.https.port}
                </p>
              )}
              {(system.http?.hasAuth || system.https?.hasAuth) && (
                <p>{t.networkProxySystemEnvCredentials}</p>
              )}
              {system.unsupported.length > 0 && (
                <p
                  role="alert"
                  className="rounded-lg bg-status-warning-soft px-3 py-2 text-status-warning-fg"
                >
                  {t.networkProxySystemUnsupported}
                </p>
              )}
            </>
          )}
        </div>
      )}

      {form.mode === "custom" && (
        <div className="space-y-3" data-network-custom>
          <div className="grid grid-cols-[7rem_1fr_6rem] gap-2 max-sm:grid-cols-1">
            <label className="space-y-1 text-12 text-fg-muted">
              <span>{t.networkProxyScheme}</span>
              <select
                className="input w-full py-1 text-12"
                value={form.scheme}
                onChange={(event) => update({ scheme: event.target.value as Scheme })}
              >
                <option value="http">HTTP</option>
                <option value="https">HTTPS</option>
              </select>
            </label>
            <div>
              <label className="space-y-1 text-12 text-fg-muted">
                <span>{t.networkProxyHost}</span>
                <input
                  className="input w-full py-1 text-12"
                  value={form.host}
                  autoComplete="off"
                  aria-invalid={fieldError("host") !== null}
                  onChange={(event) => update({ host: event.target.value })}
                />
              </label>
              {fieldError("host") && <p className="field-error">{fieldError("host")}</p>}
            </div>
            <div>
              <label className="space-y-1 text-12 text-fg-muted">
                <span>{t.networkProxyPort}</span>
                <input
                  className="input w-full py-1 text-12"
                  inputMode="numeric"
                  value={form.port}
                  autoComplete="off"
                  aria-invalid={fieldError("port") !== null}
                  onChange={(event) => update({ port: event.target.value })}
                />
              </label>
              {fieldError("port") && <p className="field-error">{fieldError("port")}</p>}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
            <label className="space-y-1 text-12 text-fg-muted">
              <span>{t.networkProxyUsername}</span>
              <input
                className="input w-full py-1 text-12"
                value={form.username}
                autoComplete="off"
                onChange={(event) => update({ username: event.target.value })}
              />
            </label>
            <div className="space-y-1 text-12 text-fg-muted">
              <label className="block space-y-1">
                <span>{t.networkProxyPassword}</span>
                <input
                  type="password"
                  className="input w-full py-1 text-12"
                  value={form.password}
                  autoComplete="off"
                  placeholder={savedPassword ? t.networkProxyPasswordSaved : ""}
                  onChange={(event) => update({ password: event.target.value })}
                />
              </label>
              {savedPassword && (
                <button
                  type="button"
                  className="btn-ghost btn-xs"
                  onClick={() => update({ clearPassword: true, password: "" })}
                >
                  {t.networkProxyPasswordClear}
                </button>
              )}
            </div>
          </div>
          {fieldError("credential") && <p className="field-error">{fieldError("credential")}</p>}
          {plaintextWarning && (
            <p
              role="alert"
              data-network-plaintext-warning
              className="rounded-lg bg-status-warning-soft px-3 py-2 text-12 text-status-warning-fg"
            >
              {t.networkProxyPlaintextWarning}
            </p>
          )}
        </div>
      )}

      <div className="space-y-1">
        <label className="block space-y-1 text-12 text-fg-muted">
          <span>{t.networkProxyBypass}</span>
          <textarea
            className="input w-full text-12"
            rows={3}
            value={form.bypass}
            aria-invalid={fieldError("bypass") !== null}
            onChange={(event) => update({ bypass: event.target.value })}
          />
        </label>
        <p className="text-12 text-fg-subtle">{t.networkProxyBypassHint}</p>
        {fieldError("bypass") && <p className="field-error">{fieldError("bypass")}</p>}
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-11 text-fg-subtle">{t.networkProxyBuiltinDirect}</span>
          {data.builtinDirect.map((item) => (
            <span key={item} className="chip bg-chip font-mono text-11 text-fg-subtle">
              {item}
            </span>
          ))}
        </div>
      </div>

      {form.mode !== "direct" && (
        <label className="flex items-start gap-2 text-12 text-fg-muted">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={form.remoteMedia}
            onChange={(event) => update({ remoteMedia: event.target.checked })}
          />
          <span className="space-y-0.5">
            <span className="block text-fg">{t.networkProxyRemoteMedia}</span>
            <span className="block text-fg-subtle">{t.networkProxyRemoteMediaHint}</span>
          </span>
        </label>
      )}

      <label className="block space-y-1 text-12 text-fg-muted">
        <span>{t.networkProxyExtraTargets}</span>
        <textarea
          className="input w-full font-mono text-12"
          rows={2}
          value={form.extraTargets}
          placeholder="https://example.com"
          onChange={(event) => update({ extraTargets: event.target.value })}
        />
      </label>

      {conflict && (
        <div
          role="alert"
          data-network-conflict
          className="flex items-center justify-between gap-3 rounded-lg border border-status-danger-border bg-status-danger-soft px-3 py-2 text-13 text-status-danger-fg"
        >
          <span>{t.networkProxyConflict}</span>
          <button
            type="button"
            className="btn-ghost btn-xs"
            onClick={() => {
              setConflict(false);
              setServerIssues([]);
              loadedRevision.current = null;
              setForm(null);
              void query.refetch();
            }}
          >
            {t.networkProxyReload}
          </button>
        </div>
      )}

      <div className="flex items-center gap-2">
        <button
          type="button"
          className="btn-secondary"
          disabled={busy || invalid}
          onClick={() => test.mutate(form)}
        >
          {test.isPending ? t.networkProxyTesting : t.networkProxyTest}
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy || invalid}
          onClick={() => save.mutate(form)}
        >
          {save.isPending && <Loader2 size={14} className="mr-1 animate-spin" aria-hidden="true" />}
          {t.networkProxySave}
        </button>
      </div>

      <div aria-live="polite" className="space-y-1">
        {testFailed && <p className="text-12 text-status-danger-fg">{t.networkProxyTestFailed}</p>}
        {tested && tested.results.length === 0 && (
          <p className="text-12 text-fg-subtle">{t.networkProxyNoTargets}</p>
        )}
        {tested?.results.map((result) => {
          const tone = outcomeTone(result.outcome);
          const text = OUTCOME_OWN_KEYS.has(result.outcome)
            ? dict[`networkProxyOutcome_${result.outcome}`]
            : dict[`diagnosticCode_${result.outcome}`];
          return (
            <div
              key={result.target}
              data-network-result={result.outcome}
              className="flex flex-wrap items-center gap-2 text-12"
            >
              <span className="font-mono text-fg-muted">{result.target}</span>
              <span className="chip bg-chip text-fg-subtle">
                {result.route === "proxy" ? t.networkProxyRouteProxy : t.networkProxyRouteDirect}
              </span>
              <span className={`chip ${TONE_CLASS[tone]}`}>{text ?? result.outcome}</span>
            </div>
          );
        })}
      </div>
    </section>
  );
}
