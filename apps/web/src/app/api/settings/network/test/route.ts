import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
/**
 * 出站网络连接测试：用一份未保存的草稿配置，经生产同一出站入口探测几个目标是否经所选线路可达。
 *
 * 数据通道：设置页「测试连接」→ 本路由 → 草稿折叠成有效配置（`buildEffectiveConfig`）→
 * `fetchWithOutboundPolicy(…, { outboundConfig })` → 每个目标一个结果。
 * 目标：默认取已启用系统连接按 origin 去重（最多 8 个，用途 `provider`）；补充 `targets` 最多 3 个、只收 http(s)、
 * 用途 `remote_media`（只能测公网地址，与生产口径一致）。**不带任何 provider 凭证**，不写库、不改状态。
 * 鉴权：同设置路由（`requireNetworkSettingsManager`）。
 * 不变量：响应只含 origin、线路、码与状态，不含响应体、错误原文、凭证或用户名；并发 4、总预算 20 秒。
 * 错误：400 `invalid_input`（草稿非法、补充目标超限或非 http(s)）；没有可测目标时 200 + `results: []`。
 * @see docs/designs/2026-11-05-出站网络代理.md D-910
 */
import { requireNetworkSettingsManager } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import {
  buildEffectiveConfig,
  readOutboundNetworkStored,
} from "@/lib/server/outboundNetworkSettings";
import {
  OutboundPolicyError,
  OutboundProxyError,
  fetchWithOutboundPolicy,
  resolveSafeOutboundTarget,
} from "@/lib/server/outboundPolicy";
import {
  type DirectReason,
  type EffectiveOutboundConfig,
  type OutboundRoute,
  decideOutboundRoute,
} from "@/lib/server/outboundRoute";
import { enabledProviderConfigsForOwner } from "@/lib/server/providerConfigResolution";
import { visibleProviderDefinitions } from "@/lib/server/providerDefinitions";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { readNetworkSecret } from "@/lib/server/secrets";
import { readSystemProxy } from "@/lib/server/systemProxy";
import { providerBaseUrl } from "@muvka/providers";
import {
  OUTBOUND_PASSWORD_MASK,
  OutboundNetworkDraftSchema,
  type OutboundNetworkStored,
} from "@muvka/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const MAX_DEFAULT_TARGETS = 8;
const MAX_EXTRA_TARGETS = 3;
const CONCURRENCY = 4;
const TOTAL_BUDGET_MS = 20_000;
const TARGET_TIMEOUT_MS = 8_000;

const Body = z
  .object({
    draft: OutboundNetworkDraftSchema,
    targets: z.array(z.string().max(2048)).max(MAX_EXTRA_TARGETS).optional(),
  })
  .strict();

type Outcome =
  | "ok"
  | "proxy_unreachable"
  | "proxy_auth_failed"
  | "proxy_tunnel_refused"
  | "target_unreachable"
  | "timeout"
  | "policy_rejected"
  | "tls_failed"
  | "system_proxy_unsupported"
  | "system_proxy_unreadable"
  | "proxy_credentials_missing";

type TestTarget = { url: string; origin: string; purpose: "provider" | "remote_media" };

type TestResult = {
  target: string;
  purpose: TestTarget["purpose"];
  route: "proxy" | "direct";
  directReason?: DirectReason;
  outcome: Outcome;
  httpStatus?: number;
  elapsedMs: number;
};

/** 补充目标必须是 http(s) URL；返回规范化后的目标，非法返回 null。 */
function parseExtraTarget(raw: string): TestTarget | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return { url: url.toString(), origin: url.origin, purpose: "remote_media" };
  } catch {
    return null;
  }
}

/** 已启用系统连接的地址，按 origin 去重，最多 8 个；地址解析不了的连接跳过。 */
function defaultTargets(db: ReturnType<typeof serverContext>["db"]): TestTarget[] {
  const defs = new Map(visibleProviderDefinitions(db, null).map((def) => [def.id, def]));
  const seen = new Set<string>();
  const targets: TestTarget[] = [];
  for (const { config } of enabledProviderConfigsForOwner(db, null)) {
    const def = defs.get(config.providerId);
    if (!def) continue;
    try {
      const url = new URL(providerBaseUrl(def, config));
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      if (seen.has(url.origin)) continue;
      seen.add(url.origin);
      targets.push({ url: url.toString(), origin: url.origin, purpose: "provider" });
    } catch {
      // 地址缺失或占位符，不是可测目标
    }
    if (targets.length >= MAX_DEFAULT_TARGETS) break;
  }
  return targets;
}

/** 草稿折叠成有效配置：密码缺省 / 空串 / 掩码时沿用已存密码；系统模式现读一次系统代理。 */
async function configFromDraft(
  draft: z.infer<typeof OutboundNetworkDraftSchema>,
  stored: ReturnType<typeof readOutboundNetworkStored>,
): Promise<EffectiveOutboundConfig> {
  let password: string | null = null;
  const submitted = draft.custom?.password;
  if (draft.custom && !draft.clearPassword) {
    if (submitted !== undefined && submitted !== "" && submitted !== OUTBOUND_PASSWORD_MASK) {
      password = submitted;
    } else if (typeof stored !== "string" && stored.custom?.passwordRef) {
      try {
        password = readNetworkSecret(stored.custom.passwordRef);
      } catch {
        password = null;
      }
    }
  }
  const asStored: OutboundNetworkStored = {
    version: 1,
    mode: draft.mode,
    custom: draft.custom
      ? {
          scheme: draft.custom.scheme,
          host: draft.custom.host,
          port: draft.custom.port,
          username: draft.custom.username,
          passwordRef: password === null ? null : "secret://network/draft",
        }
      : null,
    bypass: draft.bypass.map((rule) => rule.trim()).filter((rule) => rule.length > 0),
    remoteMedia: draft.remoteMedia,
    revision: 0,
    updatedAt: 0,
    updatedBy: "",
  };
  let system: Parameters<typeof buildEffectiveConfig>[0]["system"] = null;
  if (draft.mode === "system") {
    try {
      system = await readSystemProxy();
    } catch {
      system = "unreadable";
    }
  }
  return buildEffectiveConfig({ stored: asStored, password, system });
}

/** 代理端点只回 `scheme://host:port`，不含凭证。 */
function effectiveSummary(config: EffectiveOutboundConfig) {
  if (config.kind === "unavailable") return { kind: "unavailable" as const, code: config.code };
  if (config.kind === "direct") return { kind: "direct" as const };
  const show = (endpoint: NonNullable<typeof config.http>) =>
    `${endpoint.scheme}://${endpoint.host.includes(":") ? `[${endpoint.host}]` : endpoint.host}:${endpoint.port}`;
  return {
    kind: "proxy" as const,
    ...(config.http ? { httpProxy: show(config.http) } : {}),
    ...(config.https ? { httpsProxy: show(config.https) } : {}),
  };
}

/** 报告用线路：与生产同一个判定函数；provider / 白名单目标在代理模式下先做一次本机解析（1.5 秒）。 */
async function routeOf(
  target: TestTarget,
  config: EffectiveOutboundConfig,
  pinnedAddress: { address: string; family: number } | undefined,
): Promise<OutboundRoute> {
  const url = new URL(target.url);
  let resolved: Parameters<typeof decideOutboundRoute>[0]["resolved"] = "not_needed";
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  if (config.kind === "proxy" && target.purpose === "provider" && isIP(host) === 0) {
    try {
      resolved = await Promise.race([
        lookup(url.hostname, { all: true }),
        new Promise<"unresolved">((resolve) => setTimeout(() => resolve("unresolved"), 1_500)),
      ]);
    } catch {
      resolved = "unresolved";
    }
  }
  return decideOutboundRoute({
    url,
    purpose: target.purpose,
    target: { ...(pinnedAddress ? { pinnedAddress } : {}) },
    allowedPrivateOrigin: false,
    config,
    resolved,
  });
}

/** 把失败翻成稳定的结果码；不转述错误原文。 */
function outcomeOf(error: unknown): { outcome: Outcome; httpStatus?: number } {
  if (error instanceof OutboundPolicyError) {
    // 手动重定向预算 0：拿到跳转响应就说明线路已通
    return error.code === "redirect_limit" ? { outcome: "ok" } : { outcome: "policy_rejected" };
  }
  if (error instanceof OutboundProxyError) {
    const status = error.detail?.status;
    const code = error.code;
    if (code === "outbound_network_config_invalid") return { outcome: "target_unreachable" };
    return { outcome: code, ...(status === undefined ? {} : { httpStatus: status }) };
  }
  const name = (error as { name?: unknown } | null)?.name;
  if (name === "TimeoutError" || name === "AbortError") return { outcome: "timeout" };
  let cursor: unknown = error;
  for (let depth = 0; depth < 4 && cursor; depth++) {
    const code = (cursor as { code?: unknown }).code;
    if (
      typeof code === "string" &&
      /^(CERT_|DEPTH_ZERO|ERR_TLS_|UNABLE_TO_|SELF_SIGNED)/.test(code)
    ) {
      return { outcome: "tls_failed" };
    }
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return { outcome: "target_unreachable" };
}

async function testOne(
  target: TestTarget,
  config: EffectiveOutboundConfig,
  signal: AbortSignal,
): Promise<TestResult> {
  const startedAt = Date.now();
  const elapsed = () => Date.now() - startedAt;
  let pinnedAddress: { address: string; family: number } | undefined;
  try {
    pinnedAddress = (await resolveSafeOutboundTarget(target.url, target.purpose)).pinnedAddress;
  } catch (error) {
    // 被放行判定拒绝的目标不会建立任何连接（也不会连到代理）
    const route = await routeOf(target, config, undefined);
    return {
      target: target.origin,
      purpose: target.purpose,
      route: route.kind === "direct" ? "direct" : "proxy",
      ...(route.kind === "direct" ? { directReason: route.reason } : {}),
      ...outcomeOf(error),
      elapsedMs: elapsed(),
    };
  }
  const route = await routeOf(target, config, pinnedAddress);
  const base = {
    target: target.origin,
    purpose: target.purpose,
    route: route.kind === "direct" ? ("direct" as const) : ("proxy" as const),
    ...(route.kind === "direct" ? { directReason: route.reason } : {}),
  };
  try {
    const response = await fetchWithOutboundPolicy(target.url, {
      purpose: target.purpose,
      init: { method: "GET" },
      signal,
      timeoutMs: TARGET_TIMEOUT_MS,
      maxRedirects: 0,
      outboundConfig: config,
    });
    await response.body?.cancel().catch(() => {});
    return { ...base, outcome: "ok", httpStatus: response.status, elapsedMs: elapsed() };
  } catch (error) {
    return { ...base, ...outcomeOf(error), elapsedMs: elapsed() };
  }
}

export async function POST(req: Request) {
  const auth = await requireNetworkSettingsManager();
  if (!auth.ok) return auth.response;
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "invalid_input",
        fields: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          code: issue.message,
        })),
      },
      { status: 400 },
    );
  }
  const extras: TestTarget[] = [];
  for (const raw of parsed.data.targets ?? []) {
    const target = parseExtraTarget(raw);
    if (!target) {
      return NextResponse.json(
        { error: "invalid_input", fields: [{ path: "targets", code: "target_not_http" }] },
        { status: 400 },
      );
    }
    extras.push(target);
  }
  const { db } = serverContext();
  const config = await configFromDraft(parsed.data.draft, readOutboundNetworkStored(db));
  const targets = [...defaultTargets(db), ...extras];

  const budget = AbortSignal.timeout(TOTAL_BUDGET_MS);
  const results: TestResult[] = new Array(targets.length);
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const index = next++;
      const target = targets[index] as TestTarget;
      results[index] = budget.aborted
        ? {
            target: target.origin,
            purpose: target.purpose,
            route: "direct",
            outcome: "timeout",
            elapsedMs: 0,
          }
        : await testOne(target, config, budget);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker));
  return NextResponse.json({ effective: effectiveSummary(config), results });
}
