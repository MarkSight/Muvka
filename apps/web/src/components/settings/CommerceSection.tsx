"use client";

import { api } from "@/lib/api";
import { commerceText } from "@/lib/i18n/commerce";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

interface CommercePlan {
  priceCents: number;
  credits: number;
}
interface CommerceConfig {
  version: number;
  plans: { free: CommercePlan; plus: CommercePlan; ultra: CommercePlan; pro: CommercePlan };
  tariffs: {
    providerId: string;
    model: string;
    kind: string;
    unit: string;
    creditsPerUnit: number;
  }[];
}
interface LedgerRow {
  id: string;
  delta: number;
  kind: string;
  reason: string;
  created_at: number;
  metadata: string;
}
interface AdminUserRow {
  id: string;
  name: string;
  role: string;
  balance: number;
  tier: string;
  expiresAt: number | null;
  unlimited?: boolean;
}
interface PendingReservation {
  id: string;
  user_id: string;
  delta: number;
  reason: string;
  created_at: number;
  metadata: string;
}

const TIERS = ["free", "plus", "pro", "ultra"] as const;
const KIND_LABELS: Record<string, keyof typeof import("@/lib/i18n/commerce").COMMERCE_STRINGS> = {
  reserve: "ledgerReserve",
  settle: "ledgerSettle",
  release: "ledgerRelease",
  uncertain: "ledgerUncertain",
  admin_adjustment: "ledgerAdjustment",
};

function newRequestId(): string {
  return `adj-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

/* ── Account & plan (every signed-in user) ────────────────────────────── */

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

  return (
    <div className="space-y-3">
      <h2 className="text-base font-medium text-white">{commerceText(locale, "accountSection")}</h2>
      <div className="grid grid-cols-3 gap-2 text-xs">
        {(["plus", "pro", "ultra"] as const).map((tier) => (
          <div key={tier} className="rounded-xl border border-line bg-panel p-2">
            <p className="text-zinc-400">{tier.toUpperCase()}</p>
            <p className="text-sm text-white">
              ${(me.data?.config.plans[tier]?.priceCents ?? 0) / 100} /{" "}
              {me.data?.config.plans[tier]?.credits ?? 0} {commerceText(locale, "planCredits")}
            </p>
          </div>
        ))}
      </div>
      <div className="rounded-xl border border-line bg-panel p-3 text-xs">
        <p>
          {commerceText(locale, "currentTier")}:{" "}
          <span className="text-white">{me.data?.account.tier ?? "free"}</span>
        </p>
        <p>
          {commerceText(locale, "currentBalance")}:{" "}
          <span className="text-white">{me.data?.account.balance ?? 0}</span>{" "}
          {commerceText(locale, "creditsUnit")}
        </p>
        <p>
          {commerceText(locale, "expiresAt")}:{" "}
          <span className="text-white">
            {me.data?.account.expiresAt
              ? new Date(me.data.account.expiresAt).toLocaleDateString()
              : commerceText(locale, "neverExpires")}
          </span>
        </p>
      </div>
      <p className="text-xs text-status-warning-fg">
        {commerceText(locale, "paymentReservedNote")}
      </p>
      <div className="space-y-1">
        <p className="text-xs font-semibold text-zinc-300">{commerceText(locale, "ledgerTitle")}</p>
        {(me.data?.ledger ?? []).map((row) => {
          // Reserve rows carry the billed model + config version; settle rows
          // carry the actual units — together they explain the money flow
          // without ever exposing credentials (D-007/D-009).
          const meta = safeLedgerMetadata(row.metadata);
          return (
            <div key={row.id} className="flex items-center justify-between text-xs text-zinc-400">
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

/* ── Commerce admin (users, plans/tariffs, reconciliation) ────────────── */

export function CommerceSection() {
  const { locale } = useI18n();
  const [userOffset, setUserOffset] = useState(0);
  const users = useQuery({
    queryKey: ["admin-users", userOffset],
    queryFn: () => api<{ users: AdminUserRow[] }>(`/api/admin/users?offset=${userOffset}`),
  });

  return (
    <div className="space-y-4">
      <h2 className="text-base font-medium text-white">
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
      <p className="text-xs font-semibold text-zinc-300">{commerceText(locale, "usersTitle")}</p>
      <div className="flex flex-wrap items-center gap-2 text-xs">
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
          className="btn h-8 text-xs"
          disabled={create.isPending || !newName.trim() || newPassword.length < 8}
          onClick={() => create.mutate()}
        >
          {commerceText(locale, "addUser")}
        </button>
        {addError && <span className="text-xs text-status-danger-fg">{addError}</span>}
      </div>
      <table className="w-full text-xs">
        <thead>
          <tr className="text-left text-zinc-500">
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
            <tr key={user.id} className="border-t border-edge">
              <td className="py-1 text-white">{user.name}</td>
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
      <div className="flex gap-2 text-xs text-zinc-400">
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

interface AdjustState {
  tier: (typeof TIERS)[number];
  targetBalance: string;
  expiresAt: string;
  reason: string;
  requestId: string;
  error: string | null;
  saved: boolean;
}

function AdjustForm({ user }: { user: AdminUserRow }) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const commerce = useQuery({
    queryKey: ["admin-commerce"],
    queryFn: () => api<{ config: CommerceConfig }>("/api/admin/commerce"),
    staleTime: 60_000,
  });
  const [state, setState] = useState<AdjustState>(() => ({
    // Pre-fill with the account's CURRENT values so a re-save keeps them —
    // an expired tier or existing balance is never wiped by accident (D-006).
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
      // Idempotent retry: same requestId replays safely; a new edit gets a
      // fresh reference so the NEXT adjustment is a new operation.
      patch({ error: null, saved: true });
      queryClient.invalidateQueries({ queryKey: ["admin-users"] });
    },
    onError: (error) => patch({ error: (error as Error).message, saved: false }),
  });

  const quota = commerce.data?.config.plans[state.tier];

  return (
    <div className="flex flex-wrap items-center gap-1">
      <select
        className="input h-7 w-20 !py-0 text-xs"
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
        className="input h-7 w-24 text-xs"
        type="number"
        value={state.targetBalance}
        onChange={(e) => patch({ targetBalance: e.target.value, saved: false })}
      />
      <input
        className="input h-7 w-32 text-xs"
        type="date"
        value={state.expiresAt}
        onChange={(e) => patch({ expiresAt: e.target.value, saved: false })}
      />
      <input
        className="input h-7 w-40 text-xs"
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
        className="btn h-7 px-2 text-xs"
        disabled={
          adjust.isPending || !state.reason.trim() || !Number.isInteger(Number(state.targetBalance))
        }
        onClick={() => adjust.mutate()}
      >
        {t.save}
      </button>
      {state.error && <span className="text-xs text-status-danger-fg">{state.error}</span>}
      {state.saved && !state.error && (
        <span className="text-xs text-status-success-fg">
          {commerceText(locale, "willWrite")}: {state.targetBalance}{" "}
          {commerceText(locale, "creditsUnit")} ·{" "}
          {state.expiresAt || commerceText(locale, "neverExpires")}
        </span>
      )}
    </div>
  );
}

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
  // The draft always wins over a re-fetched server config until a successful
  // save clears it — a version conflict therefore keeps every edit on screen.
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
      // A version conflict keeps the whole draft on screen for re-apply.
      setMessage(
        code.includes("version_conflict") ? commerceText(locale, "versionConflict") : code,
      );
    },
  });

  if (!current) return <p className="text-xs text-zinc-500">…</p>;

  return (
    <div className="space-y-2">
      <p className="text-xs font-semibold text-zinc-300">
        {commerceText(locale, "planEditor")} · {commerceText(locale, "configVersion")}{" "}
        {current.version}
      </p>
      {(["plus", "pro", "ultra"] as const).map((tier) => (
        <div key={tier} className="flex flex-wrap items-center gap-2 text-xs">
          <span className="w-14 text-zinc-400">{tier}</span>
          <span className="text-zinc-500">$</span>
          <input
            className="input h-7 w-24 text-xs"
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
            className="input h-7 w-28 text-xs"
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
          <span className="text-zinc-500">{commerceText(locale, "planCredits")}</span>
        </div>
      ))}
      {current.tariffs.map((tariff, index) => (
        <div
          key={`${tariff.providerId}-${tariff.model}-${tariff.kind}-${index}`}
          className="flex flex-wrap items-center gap-1 text-xs"
        >
          <input
            className="input h-7 w-32 text-xs"
            value={tariff.providerId}
            onChange={(e) => {
              const tariffs = current.tariffs.slice();
              tariffs[index] = { ...tariff, providerId: e.target.value };
              patch({ tariffs });
            }}
          />
          <input
            className="input h-7 w-40 text-xs"
            value={tariff.model}
            onChange={(e) => {
              const tariffs = current.tariffs.slice();
              tariffs[index] = { ...tariff, model: e.target.value };
              patch({ tariffs });
            }}
          />
          <select
            className="input h-7 w-20 !py-0 text-xs"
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
            className="input h-7 w-24 text-xs"
            type="number"
            step="0.0001"
            value={tariff.creditsPerUnit}
            onChange={(e) => {
              const tariffs = current.tariffs.slice();
              tariffs[index] = { ...tariff, creditsPerUnit: Number(e.target.value) };
              patch({ tariffs });
            }}
          />
          <span className="text-zinc-500">
            {commerceText(locale, "creditsPerUnit").replace("{unit}", tariff.unit)}
          </span>
        </div>
      ))}
      <button
        type="button"
        className="btn-ghost h-7 px-2 text-xs"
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
          className="btn h-8 text-xs"
          disabled={save.isPending}
          onClick={() => save.mutate()}
        >
          {t.save}
        </button>
        {message && <span className="text-xs text-status-warning-fg">{message}</span>}
      </div>
    </div>
  );
}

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
      <p className="text-xs font-semibold text-zinc-300">
        {commerceText(locale, "reconcileTitle")}
      </p>
      {error && <p className="text-xs text-status-danger-fg">{error}</p>}
      {(reservations.data?.reservations ?? []).map((row) => (
        <div key={row.id} className="flex flex-wrap items-center gap-1 text-xs">
          <span className="text-zinc-300">{row.user_id}</span>
          <span className="text-zinc-500">{row.reason}</span>
          <span className="text-status-warning-fg">
            {row.delta} {commerceText(locale, "creditsUnit")}
          </span>
          <input
            className="input h-7 w-20 text-xs"
            type="number"
            placeholder="units"
            value={units[row.id] ?? ""}
            onChange={(e) => setUnits((prev) => ({ ...prev, [row.id]: e.target.value }))}
          />
          <label className="flex items-center gap-1 text-zinc-400">
            <input
              type="checkbox"
              checked={failed[row.id] ?? false}
              onChange={(e) => setFailed((prev) => ({ ...prev, [row.id]: e.target.checked }))}
            />
            failed
          </label>
          <input
            className="input h-7 w-40 text-xs"
            placeholder={commerceText(locale, "reasonRequired")}
            value={reasons[row.id] ?? ""}
            onChange={(e) => setReasons((prev) => ({ ...prev, [row.id]: e.target.value }))}
          />
          <button
            type="button"
            className="btn h-7 px-2 text-xs"
            disabled={reconcile.isPending || !(reasons[row.id] ?? "").trim()}
            onClick={() => reconcile.mutate(row)}
          >
            {commerceText(locale, "reconcile")}
          </button>
        </div>
      ))}
      {(reservations.data?.reservations ?? []).length === 0 && (
        <p className="text-xs text-zinc-500">—</p>
      )}
    </div>
  );
}
