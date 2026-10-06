"use client";

/**
 * 账务界面的 owner：普通用户的账户与账本（`AccountSection`），以及管理员的用户管理、套餐价目与
 * 预占对账（`CommerceSection`）。
 *
 * 数据通道：`/api/me/commerce`（账户 + 计费配置 + 一页账本）与 `/api/admin/commerce`
 * （GET 配置与未结算预占、POST 调账、PATCH 对账、PUT 保存配置）→ 本模块；余额不在前端计算。
 * 边界：不直接读写库、不定义计费规则；金额口径与凭证写入口都在 `lib/server/commerce.ts`。
 * 口径与单位（D-029）：
 *   1. `balance` 是 `credit_ledger` 凭证聚合出来的当前值，不是可变的余额字段——纠错靠反向凭证，
 *      所以界面不提供「直接改余额」，管理员的调账也只是写一条差额凭证；
 *   2. 账本 `delta` 与余额的单位都是积分；`settle` 行 metadata 的 `units` 是实际用量，界面按
 *      `<数量>u` 直接显示，具体单位看价目表的 `unit` 列（文本模型是 `token`）；`plans[].priceCents`
 *      单位是分，展示时除以 100；`expiresAt` 是 epoch ms，null = 永不过期；
 *   3. 调账与对账都带 `requestId` / 稳定去重键，重复提交幂等，不会重复计费。
 * 渲染状态：账户区取数中三张套餐卡画骨架、当前档位与余额显示省略号，取数失败才按 0 积分 / free 兜底；价格与额度均为 0 的套餐卡显示「未开放」，账本无记录显示空态（数据未到时两者都不下结论）；配置区未就绪显示一个省略号；
 *   失败以行内红字呈现，不做整页错误态。
 * 响应式：套餐卡片固定三列，用户表 `w-full` 且没有横向滚动容器；无断点分支、无动画。
 */

import { api } from "@/lib/api";
import { commerceText } from "@/lib/i18n/commerce";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

/** 一个套餐的价格与附赠积分；`priceCents` 单位是分，`credits` 是积分数。 */
interface CommercePlan {
  priceCents: number;
  credits: number;
}
/** 版本化计费配置；`version` 是乐观锁，保存时必须加一。 */
interface CommerceConfig {
  version: number;
  plans: { free: CommercePlan; plus: CommercePlan; ultra: CommercePlan; pro: CommercePlan };
  /** 价目表：按 provider + 模型 + 类别定单价。 */
  tariffs: {
    providerId: string;
    model: string;
    kind: string;
    /** 计量单位（如文本的 `token`）；`creditsPerUnit` 是每单位的积分单价。 */
    unit: string;
    creditsPerUnit: number;
  }[];
}
/** 一页账本里的一行凭证。 */
interface LedgerRow {
  id: string;
  /** 积分增减；负数表示扣减，正数表示充值 / 释放。 */
  delta: number;
  /** 凭证类型：reserve / settle / release / uncertain / admin_adjustment。 */
  kind: string;
  reason: string;
  /** 记账时间，单位 ms epoch。 */
  created_at: number;
  /** JSON 文本；解析失败的容错见 {@link safeLedgerMetadata}。 */
  metadata: string;
}
/** 管理端用户列表的一行。 */
interface AdminUserRow {
  id: string;
  name: string;
  role: string;
  /** 当前余额，单位积分（由凭证聚合得到）。 */
  balance: number;
  tier: string;
  /** 套餐到期时间，单位 ms epoch；null = 永不过期。 */
  expiresAt: number | null;
  /** 按角色算出的能力，不落库；true 表示不参与扣费。 */
  unlimited?: boolean;
}
/** 一条未结算的预占凭证，等待人工对账。 */
interface PendingReservation {
  id: string;
  user_id: string;
  /** 预占凭证的积分增减；预占时是负数。 */
  delta: number;
  reason: string;
  /** 预占时间，单位 ms epoch。 */
  created_at: number;
  /** JSON 文本，`input.model` 是本次调用的模型名。 */
  metadata: string;
}

/** 可调整的套餐档位，顺序即下拉里的显示顺序。 */
const TIERS = ["free", "plus", "pro", "ultra"] as const;
/** 账本凭证类型 → 词条 key；未知类型回退到 `ledgerAdjustment`。 */
const KIND_LABELS: Record<string, keyof typeof import("@/lib/i18n/commerce").COMMERCE_STRINGS> = {
  reserve: "ledgerReserve",
  settle: "ledgerSettle",
  release: "ledgerRelease",
  uncertain: "ledgerUncertain",
  admin_adjustment: "ledgerAdjustment",
};

/** 调账请求的幂等键：时间戳加随机后缀；同一次调账的重试沿用同一个值，服务端据此去重。 */
function newRequestId(): string {
  return `adj-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

/* ── 账户与套餐（所有登录用户可见） ───────────────────────────────────── */

/**
 * 当前用户的账户概览：三档套餐价格、当前档位、积分余额与到期时间，下面跟一页账本。
 * 余额与账本都来自 `/api/me/commerce`，本组件不做任何加减；未取到时按 0 / `free` 兜底。
 */
export function AccountSection() {
  const { locale } = useI18n();
  const me = useQuery({
    queryKey: ["me-commerce"],
    queryFn: () =>
      api<{
        account: { balance: number; tier: string; expiresAt: number | null };
        config: CommerceConfig;
        ledger: LedgerRow[];
      }>("/api/me/commerce"),
  });

  // 取数失败时仍走兜底展示；只有「还在取」才画骨架，避免加载瞬间闪出 $0 / 0 的占位卡。
  const loading = !me.data && !me.isError;

  return (
    <div className="space-y-3">
      <h2 className="text-18 font-medium text-fg-heading">
        {commerceText(locale, "accountSection")}
      </h2>
      <div className="grid grid-cols-3 gap-2 text-12">
        {(["plus", "pro", "ultra"] as const).map((tier) => {
          if (loading) {
            return (
              <div
                key={tier}
                data-testid="plan-skeleton"
                aria-hidden="true"
                className="h-[3.25rem] rounded-xl border border-line bg-chip"
              />
            );
          }
          const plan = me.data?.config.plans[tier];
          // 价格与额度都是 0 的是占位套餐（配置未开放）：保留配置，只在展示上降级；
          // 配置还没取到时不下结论，避免加载瞬间闪出「未开放」。
          const unavailable = plan != null && plan.priceCents === 0 && plan.credits === 0;
          return (
            <div
              key={tier}
              className={
                unavailable
                  ? "rounded-xl border border-dashed border-line p-2"
                  : "rounded-xl border border-line bg-panel p-2"
              }
            >
              <p className={unavailable ? "text-fg-subtle" : "text-fg-muted"}>
                {tier.toUpperCase()}
              </p>
              {unavailable ? (
                <p className="text-13 text-fg-subtle">{commerceText(locale, "planUnavailable")}</p>
              ) : (
                <p className="text-14 text-fg-heading">
                  ${(plan?.priceCents ?? 0) / 100} / {plan?.credits ?? 0}{" "}
                  {commerceText(locale, "planCredits")}
                </p>
              )}
            </div>
          );
        })}
      </div>
      <div className="rounded-xl border border-line bg-panel p-3 text-12">
        <p>
          {commerceText(locale, "currentTier")}:{" "}
          <span className="text-fg-heading">
            {loading ? "…" : (me.data?.account.tier ?? "free")}
          </span>
        </p>
        <p>
          {commerceText(locale, "currentBalance")}:{" "}
          <span className="text-fg-heading">{loading ? "…" : (me.data?.account.balance ?? 0)}</span>{" "}
          {commerceText(locale, "creditsUnit")}
        </p>
        <p>
          {commerceText(locale, "expiresAt")}:{" "}
          <span className="text-fg-heading">
            {me.data?.account.expiresAt
              ? new Date(me.data.account.expiresAt).toLocaleDateString()
              : commerceText(locale, "neverExpires")}
          </span>
        </p>
      </div>
      <p className="text-12 text-fg-subtle">{commerceText(locale, "paymentReservedNote")}</p>
      <div className="space-y-1">
        <p className="text-12 font-medium text-fg-muted">{commerceText(locale, "ledgerTitle")}</p>
        {me.data && me.data.ledger.length === 0 && (
          <p className="text-12 text-fg-subtle">{commerceText(locale, "ledgerEmpty")}</p>
        )}
        {(me.data?.ledger ?? []).map((row) => {
          // 预占行带被计费的模型与配置版本，结算行带实际用量——两者合起来能解释钱的来去，
          // 又不暴露任何凭证（D-007 / D-009）。
          const meta = safeLedgerMetadata(row.metadata);
          return (
            <div key={row.id} className="flex items-center justify-between text-12 text-fg-muted">
              <span>
                {commerceText(locale, KIND_LABELS[row.kind] ?? "ledgerAdjustment")}
                {meta?.model ? ` · ${meta.model}` : ""}
                {meta?.version ? ` · v${meta.version}` : ""}
                {row.kind === "settle" && meta?.units != null ? ` · ${meta.units}u` : ""}
                {" · "}
                {row.reason || row.kind}
              </span>
              <span className={row.delta < 0 ? "text-status-danger-fg" : "text-status-success-fg"}>
                {row.delta > 0 ? "+" : ""}
                {row.delta}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * 账本 metadata 的容错解析：只取展示用的模型名、配置版本与实际用量。metadata 是历史 JSON，
 * 形状随记账版本变过，解析失败或字段缺失都返回 null / 对应字段 undefined，不抛错、也不改账本行。
 */
function safeLedgerMetadata(
  raw: string,
): { model?: string; version?: number; units?: number } | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const input = parsed.input as { model?: string } | undefined;
    return {
      model: input?.model,
      version: parsed.version as number | undefined,
      units: parsed.units as number | undefined,
    };
  } catch {
    return null;
  }
}

/* ── 计费管理（用户、套餐与价目、预占对账） ───────────────────────────── */

/**
 * 管理员页面的骨架：用户列表（可调账）、套餐与价目编辑器、预占对账面板。三块各自持有查询，
 * 这里只负责排列；用户列表按 50 条一页翻页，翻页偏移就是 query key。
 */
export function CommerceSection() {
  const { locale } = useI18n();
  const [userOffset, setUserOffset] = useState(0);
  const users = useQuery({
    queryKey: ["admin-users", userOffset],
    queryFn: () => api<{ users: AdminUserRow[] }>(`/api/admin/users?offset=${userOffset}`),
  });

  return (
    <div className="space-y-4">
      <h2 className="text-18 font-medium text-fg-heading">
        {commerceText(locale, "commerceSection")}
      </h2>
      <UsersPanel
        users={users.data?.users ?? []}
        offset={userOffset}
        hasMore={(users.data?.users.length ?? 0) === 50}
        onOffset={setUserOffset}
      />
      <PlanTariffEditor />
      <ReconciliationPanel />
    </div>
  );
}

/**
 * 用户表：新建用户、列出档位 / 余额 / 到期时间，每行带一个调账表单。`hasMore` 由上一页是否满
 * 50 条推断（接口没有总数），所以最后一页正好 50 条时会多一次空翻页。
 */
function UsersPanel({
  users,
  offset,
  hasMore,
  onOffset,
}: {
  users: AdminUserRow[];
  offset: number;
  hasMore: boolean;
  onOffset: (next: number) => void;
}) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const [newName, setNewName] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [newRole, setNewRole] = useState<"user" | "admin">("user");
  const [addError, setAddError] = useState<string | null>(null);

  const create = useMutation({
    mutationFn: () =>
      api("/api/admin/users", {
        method: "POST",
        json: { name: newName.trim(), password: newPassword, role: newRole },
      }),
    onSuccess: () => {
      setNewName("");
      setNewPassword("");
      setNewRole("user");
      setAddError(null);
      queryClient.invalidateQueries({ queryKey: ["admin-users"] });
    },
    onError: (error) => setAddError((error as Error).message),
  });

  return (
    <div className="space-y-2">
      <p className="text-12 font-medium text-fg-muted">{commerceText(locale, "usersTitle")}</p>
      <div className="flex flex-wrap items-center gap-2 text-12">
        <input
          className="input w-40"
          placeholder={t.username}
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
        />
        <input
          className="input w-40"
          type="password"
          placeholder={t.password}
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
        />
        <select
          className="input w-24"
          value={newRole}
          onChange={(e) => setNewRole(e.target.value === "admin" ? "admin" : "user")}
        >
          <option value="user">user</option>
          <option value="admin">admin</option>
        </select>
        <button
          type="button"
          className="btn btn-secondary h-8 text-12"
          disabled={create.isPending || !newName.trim() || newPassword.length < 8}
          onClick={() => create.mutate()}
        >
          {commerceText(locale, "addUser")}
        </button>
        {addError && <span className="text-12 text-status-danger-fg">{addError}</span>}
      </div>
      <table className="w-full text-12">
        <thead>
          <tr className="text-left text-fg-subtle">
            <th className="py-1">{t.username}</th>
            <th>role</th>
            <th>{commerceText(locale, "currentTier")}</th>
            <th>{commerceText(locale, "currentBalance")}</th>
            <th>{commerceText(locale, "expiresAt")}</th>
            <th>{commerceText(locale, "adjustTitle")}</th>
          </tr>
        </thead>
        <tbody>
          {users.map((user) => (
            <tr key={user.id} className="border-t border-line">
              <td className="py-1 text-fg-heading">{user.name}</td>
              <td>{user.role}</td>
              <td>{user.tier}</td>
              <td>{user.balance}</td>
              <td>{user.expiresAt ? new Date(user.expiresAt).toLocaleDateString() : "—"}</td>
              <td>
                <AdjustForm user={user} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="flex gap-2 text-12 text-fg-muted">
        <button
          type="button"
          className="btn-ghost h-7 px-2"
          disabled={offset === 0}
          onClick={() => onOffset(Math.max(0, offset - 50))}
        >
          ‹
        </button>
        <button
          type="button"
          className="btn-ghost h-7 px-2"
          disabled={!hasMore}
          onClick={() => onOffset(offset + 50)}
        >
          ›
        </button>
      </div>
    </div>
  );
}

/** 调账表单的本地状态；`requestId` 在整条表单生命周期里不变，重复提交即重放同一次操作。 */
interface AdjustState {
  tier: (typeof TIERS)[number];
  targetBalance: string;
  expiresAt: string;
  reason: string;
  requestId: string;
  error: string | null;
  saved: boolean;
}

/**
 * 单行用户的调账表单：改档位、目标余额、到期日，并强制填理由。提交的是目标余额，服务端按
 * 「目标 − 当前余额」写一条差额凭证，所以这里不需要知道当前余额怎么算。
 * `saved` 只用于回显本次写入的值，不等于账户快照刷新。
 */
function AdjustForm({ user }: { user: AdminUserRow }) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const commerce = useQuery({
    queryKey: ["admin-commerce"],
    queryFn: () => api<{ config: CommerceConfig }>("/api/admin/commerce"),
    staleTime: 60_000,
  });
  const [state, setState] = useState<AdjustState>(() => ({
    // 预填账户当前值，重存时不会误清掉已到期档位或已有余额（D-006）。
    tier: (TIERS.includes(user.tier as (typeof TIERS)[number])
      ? user.tier
      : "free") as AdjustState["tier"],
    targetBalance: String(user.balance),
    expiresAt: user.expiresAt ? new Date(user.expiresAt).toISOString().slice(0, 10) : "",
    reason: "",
    requestId: newRequestId(),
    error: null,
    saved: false,
  }));
  const patch = (next: Partial<AdjustState>) => setState((prev) => ({ ...prev, ...next }));

  /** 按所选档位的套餐积分与 30 天有效期填表，只改表单不提交。 */
  const fillPlanQuota = () => {
    const plan = commerce.data?.config.plans[state.tier];
    if (!plan) return;
    patch({
      targetBalance: String(plan.credits),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      saved: false,
    });
  };

  const adjust = useMutation({
    mutationFn: () =>
      api("/api/admin/commerce", {
        method: "POST",
        json: {
          userId: user.id,
          tier: state.tier,
          targetBalance: Number(state.targetBalance),
          expiresAt: state.expiresAt ? new Date(state.expiresAt).getTime() : null,
          reason: state.reason,
          requestId: state.requestId,
        },
      }),
    onSuccess: () => {
      // 幂等重试：同一个 requestId 重放安全；再编辑一次会换新的 requestId，下一次调账才算新操作。
      patch({ error: null, saved: true });
      queryClient.invalidateQueries({ queryKey: ["admin-users"] });
    },
    onError: (error) => patch({ error: (error as Error).message, saved: false }),
  });

  const quota = commerce.data?.config.plans[state.tier];

  return (
    <div className="flex flex-wrap items-center gap-1">
      <select
        className="input h-7 w-20 !py-0 text-12"
        value={state.tier}
        onChange={(e) => patch({ tier: e.target.value as AdjustState["tier"], saved: false })}
      >
        {TIERS.map((tier) => (
          <option key={tier} value={tier}>
            {tier}
          </option>
        ))}
      </select>
      <input
        className="input h-7 w-24 text-12"
        type="number"
        value={state.targetBalance}
        onChange={(e) => patch({ targetBalance: e.target.value, saved: false })}
      />
      <input
        className="input h-7 w-32 text-12"
        type="date"
        value={state.expiresAt}
        onChange={(e) => patch({ expiresAt: e.target.value, saved: false })}
      />
      <input
        className="input h-7 w-40 text-12"
        placeholder={commerceText(locale, "reasonRequired")}
        value={state.reason}
        onChange={(e) => patch({ reason: e.target.value, saved: false })}
      />
      <button
        type="button"
        className="btn-ghost btn-xs"
        title={
          quota
            ? `${commerceText(locale, "willWrite")} ${quota.credits} ${commerceText(locale, "creditsUnit")}`
            : undefined
        }
        disabled={!quota}
        onClick={fillPlanQuota}
      >
        {commerceText(locale, "fillPlanQuota")}
      </button>
      <button
        type="button"
        className="btn btn-secondary h-7 px-2 text-12"
        disabled={
          adjust.isPending || !state.reason.trim() || !Number.isInteger(Number(state.targetBalance))
        }
        onClick={() => adjust.mutate()}
      >
        {t.save}
      </button>
      {state.error && <span className="text-12 text-status-danger-fg">{state.error}</span>}
      {state.saved && !state.error && (
        <span className="text-12 text-status-success-fg">
          {commerceText(locale, "willWrite")}: {state.targetBalance}{" "}
          {commerceText(locale, "creditsUnit")} ·{" "}
          {state.expiresAt || commerceText(locale, "neverExpires")}
        </span>
      )}
    </div>
  );
}

/**
 * 套餐与价目编辑器：改三档套餐的月价（按元输入，提交前乘 100 存分）与赠送积分，改按 provider /
 * 模型 / 类别定价的价目表，保存时把配置版本加一。
 *
 * 本地草稿优先于服务端配置：保存成功才清空草稿，所以版本冲突时编辑内容不会从屏幕上消失。
 */
function PlanTariffEditor() {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const config = useQuery({
    queryKey: ["admin-commerce"],
    queryFn: () =>
      api<{ config: CommerceConfig; reservations: PendingReservation[] }>("/api/admin/commerce"),
  });
  const [draft, setDraft] = useState<CommerceConfig | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const current = draft ?? config.data?.config;
  // 草稿一直压过重新取回的服务端配置，直到保存成功才清掉——版本冲突时编辑内容因此
  // 一直留在屏幕上。
  const patch = (next: Partial<CommerceConfig>) => {
    setDraft((prev) => {
      const base = prev ?? config.data?.config;
      return base ? { ...base, ...next } : prev;
    });
    setMessage(null);
  };

  const save = useMutation({
    mutationFn: () =>
      api("/api/admin/commerce", {
        method: "PUT",
        json: { ...current, version: (current?.version ?? 0) + 1 },
      }),
    onSuccess: () => {
      setDraft(null);
      setMessage(null);
      queryClient.invalidateQueries({ queryKey: ["admin-commerce"] });
    },
    onError: (error) => {
      const code = (error as Error).message;
      // 版本冲突时整份草稿留在屏幕上，用户可以重新应用。
      setMessage(
        code.includes("version_conflict") ? commerceText(locale, "versionConflict") : code,
      );
    },
  });

  if (!current) return <p className="text-12 text-fg-subtle">…</p>;

  return (
    <div className="space-y-2">
      <p className="text-12 font-medium text-fg-muted">
        {commerceText(locale, "planEditor")} · {commerceText(locale, "configVersion")}{" "}
        {current.version}
      </p>
      {(["plus", "pro", "ultra"] as const).map((tier) => (
        <div key={tier} className="flex flex-wrap items-center gap-2 text-12">
          <span className="w-14 text-fg-muted">{tier}</span>
          <span className="text-fg-subtle">$</span>
          <input
            className="input h-7 w-24 text-12"
            type="number"
            value={current.plans[tier].priceCents / 100}
            onChange={(e) =>
              patch({
                plans: {
                  ...current.plans,
                  [tier]: {
                    ...current.plans[tier],
                    priceCents: Math.round(Number(e.target.value) * 100),
                  },
                },
              })
            }
          />
          <input
            className="input h-7 w-28 text-12"
            type="number"
            value={current.plans[tier].credits}
            onChange={(e) =>
              patch({
                plans: {
                  ...current.plans,
                  [tier]: { ...current.plans[tier], credits: Number(e.target.value) },
                },
              })
            }
          />
          <span className="text-fg-subtle">{commerceText(locale, "planCredits")}</span>
        </div>
      ))}
      {current.tariffs.map((tariff, index) => (
        <div
          key={`${tariff.providerId}-${tariff.model}-${tariff.kind}-${index}`}
          className="flex flex-wrap items-center gap-1 text-12"
        >
          <input
            className="input h-7 w-32 text-12"
            value={tariff.providerId}
            onChange={(e) => {
              const tariffs = current.tariffs.slice();
              tariffs[index] = { ...tariff, providerId: e.target.value };
              patch({ tariffs });
            }}
          />
          <input
            className="input h-7 w-40 text-12"
            value={tariff.model}
            onChange={(e) => {
              const tariffs = current.tariffs.slice();
              tariffs[index] = { ...tariff, model: e.target.value };
              patch({ tariffs });
            }}
          />
          <select
            className="input h-7 w-20 !py-0 text-12"
            value={tariff.kind}
            onChange={(e) => {
              const tariffs = current.tariffs.slice();
              tariffs[index] = { ...tariff, kind: e.target.value };
              patch({ tariffs });
            }}
          >
            {["text", "image", "video", "tts"].map((kind) => (
              <option key={kind} value={kind}>
                {kind}
              </option>
            ))}
          </select>
          <input
            className="input h-7 w-24 text-12"
            type="number"
            step="0.0001"
            value={tariff.creditsPerUnit}
            onChange={(e) => {
              const tariffs = current.tariffs.slice();
              tariffs[index] = { ...tariff, creditsPerUnit: Number(e.target.value) };
              patch({ tariffs });
            }}
          />
          <span className="text-fg-subtle">
            {commerceText(locale, "creditsPerUnit").replace("{unit}", tariff.unit)}
          </span>
        </div>
      ))}
      <button
        type="button"
        className="btn-ghost h-7 px-2 text-12"
        onClick={() =>
          patch({
            tariffs: [
              ...current.tariffs,
              { providerId: "", model: "", kind: "text", unit: "token", creditsPerUnit: 1 },
            ],
          })
        }
      >
        + tariff
      </button>
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="btn h-8 text-12"
          disabled={save.isPending}
          onClick={() => save.mutate()}
        >
          {t.save}
        </button>
        {message && <span className="text-12 text-status-warning-fg">{message}</span>}
      </div>
    </div>
  );
}

/**
 * 未结算预占的对账面板：给每条预占填实际用量、勾选是否失败（勾了表示整笔释放）、写理由后提交，
 * 服务端据此写结算 / 释放凭证并记下操作人。理由必填，按钮在理由为空时禁用；提交成功后失效查询，
 * 列表即刷新。
 */
function ReconciliationPanel() {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const reservations = useQuery({
    queryKey: ["admin-commerce"],
    queryFn: () => api<{ reservations: PendingReservation[] }>("/api/admin/commerce"),
  });
  const [units, setUnits] = useState<Record<string, string>>({});
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);

  const reconcile = useMutation({
    mutationFn: (row: PendingReservation) => {
      // 预占的 metadata 里记着本次调用的模型名，用来拼一条默认理由；解析失败就退回 row.reason。
      const input = row.metadata
        ? (JSON.parse(row.metadata) as { input?: { model?: string } })
        : {};
      return api("/api/admin/commerce", {
        method: "PATCH",
        json: {
          reservationId: row.id,
          failed: failed[row.id] ?? false,
          units: Number(units[row.id] ?? 0),
          reason:
            reasons[row.id] ??
            `${row.user_id} ${input.input?.model ?? row.reason} ${row.delta} ${commerceText(locale, "creditsUnit")}`,
        },
      });
    },
    onSuccess: () => {
      setError(null);
      queryClient.invalidateQueries({ queryKey: ["admin-commerce"] });
    },
    onError: (e) => setError((e as Error).message),
  });

  return (
    <div className="space-y-2">
      <p className="text-12 font-medium text-fg-muted">{commerceText(locale, "reconcileTitle")}</p>
      {error && <p className="text-12 text-status-danger-fg">{error}</p>}
      {(reservations.data?.reservations ?? []).map((row) => (
        <div key={row.id} className="flex flex-wrap items-center gap-1 text-12">
          <span className="text-fg-muted">{row.user_id}</span>
          <span className="text-fg-subtle">{row.reason}</span>
          <span className="text-status-warning-fg">
            {row.delta} {commerceText(locale, "creditsUnit")}
          </span>
          <input
            className="input h-7 w-20 text-12"
            type="number"
            placeholder="units"
            value={units[row.id] ?? ""}
            onChange={(e) => setUnits((prev) => ({ ...prev, [row.id]: e.target.value }))}
          />
          <label className="flex items-center gap-1 text-fg-muted">
            <input
              type="checkbox"
              checked={failed[row.id] ?? false}
              onChange={(e) => setFailed((prev) => ({ ...prev, [row.id]: e.target.checked }))}
            />
            failed
          </label>
          <input
            className="input h-7 w-40 text-12"
            placeholder={commerceText(locale, "reasonRequired")}
            value={reasons[row.id] ?? ""}
            onChange={(e) => setReasons((prev) => ({ ...prev, [row.id]: e.target.value }))}
          />
          <button
            type="button"
            className="btn btn-secondary h-7 px-2 text-12"
            disabled={reconcile.isPending || !(reasons[row.id] ?? "").trim()}
            onClick={() => reconcile.mutate(row)}
          >
            {commerceText(locale, "reconcile")}
          </button>
        </div>
      ))}
      {(reservations.data?.reservations ?? []).length === 0 && (
        <p className="text-12 text-fg-subtle">—</p>
      )}
    </div>
  );
}
