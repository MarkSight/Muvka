"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { api, requestJson } from "@/lib/api";
import { commerceText } from "@/lib/i18n/commerce";
import { useI18n } from "@/lib/i18n/provider";
import {
  CONNECTION_KINDS,
  type ConnectionInputAdvice,
  type ConnectionKind,
  PersonalProviderDefinitionInputSchema,
  buildPersonalProviderDefinition,
  connectionKindsForDefinition,
  personalProviderInputs,
  transportsForKinds,
} from "@markartland/shared";
import { useIsFetching, useMutation, useQueryClient } from "@tanstack/react-query";
import { PlugZap, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ConnectionModels } from "./ConnectionModels";
import { PersonalConnectionModels } from "./PersonalConnectionModels";
import {
  type ConnectionCard,
  type ConnectionReferenceDto,
  type ConnectionStatusFilter,
  type ConnectionsResponse,
  type DeleteBlockedBody,
  buildConnectionCards,
  connectionCountsByKind,
  emptyDraft,
  filterConnectionCards,
  parseModelLines,
  transportLabel,
  useConnectionsQuery,
} from "./apiConnectionsModel";
import { providerInputAttributes } from "./providerInputState";

/**
 * D-001 classified connection view: four equal-weight category tabs, a search
 * and status filter, "my connections" and a collapsed preset area, with an
 * add/edit drawer.
 *
 * Scope rules this component must not break: every user — admin included —
 * manages exactly one scope, their own personal connections; a category tab
 * only ever shows that category's rows; a built-in connection can only be
 * cleared, never deleted.
 */
export function ClassifiedConnections() {
  const { t, locale } = useI18n();
  const [kind, setKind] = useState<ConnectionKind>("text");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<ConnectionStatusFilter>("all");
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const query = useConnectionsQuery();
  const data = query.data;

  const counts = useMemo(() => (data ? connectionCountsByKind(data) : null), [data]);
  const cards = useMemo(() => (data ? buildConnectionCards(data, kind) : []), [data, kind]);
  const visible = useMemo(
    () => filterConnectionCards(cards, { kind, search, status }),
    [cards, kind, search, status],
  );
  const mine = visible.filter((card) => card.configured);
  const presets = visible.filter((card) => !card.configured);
  const filtered = search.trim().length > 0 || status !== "all";

  if (!data && query.isLoading) {
    // Loading skeleton — never a blank panel (D-009).
    return (
      <div className="space-y-3">
        <div className="h-9 w-64 animate-pulse rounded-lg bg-surface/60" />
        <div className="h-24 animate-pulse rounded-xl border border-edge bg-surface/40" />
      </div>
    );
  }
  if (query.isError) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-status-danger-fg">{t.connectionsLoadFailed}</p>
        <button type="button" className="btn-ghost" onClick={() => void query.refetch()}>
          {t.connectionsRetry}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <h2 className="text-base font-medium text-white">{commerceText(locale, "apiConnections")}</h2>
      <p className="text-xs text-zinc-500">{t.connectionsScopeHint}</p>

      {/* Four equal-weight category tabs (D-001). */}
      <div
        role="tablist"
        aria-label={commerceText(locale, "apiConnections")}
        className="flex flex-wrap gap-1 border-b border-edge"
      >
        {CONNECTION_KINDS.map((entry) => {
          const active = entry === kind;
          return (
            <button
              key={entry}
              type="button"
              role="tab"
              aria-selected={active}
              className={`-mb-px border-b-2 px-3 py-2 text-sm ${
                active
                  ? "border-accent font-medium text-white"
                  : "border-transparent text-zinc-400 hover:text-zinc-200"
              }`}
              onClick={() => setKind(entry)}
            >
              {t[`connectionKind_${entry}`]}
              {counts ? (
                <span className="ml-1.5 text-xs text-zinc-500">{counts[entry]}</span>
              ) : null}
            </button>
          );
        })}
      </div>
      {kind === "tts" && <p className="text-xs text-zinc-500">{t.connectionsTabHint}</p>}

      <div className="flex flex-wrap items-center gap-2">
        <label className="flex min-w-52 flex-1 items-center gap-2 rounded-full border border-line bg-panel px-2">
          <Search size={13} className="shrink-0 text-fg-subtle" aria-hidden="true" />
          <input
            className="w-full bg-transparent py-1.5 text-sm text-zinc-200 outline-none"
            placeholder={t.connectionsSearchPlaceholder}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <select
          className="input h-8 w-28"
          value={status}
          onChange={(event) => setStatus(event.target.value as ConnectionStatusFilter)}
          aria-label={t.connectionsFilterAll}
        >
          <option value="all">{t.connectionsFilterAll}</option>
          <option value="configured">{t.connectionsFilterConfigured}</option>
          <option value="enabled">{t.connectionsFilterEnabled}</option>
        </select>
        <button type="button" className="btn" onClick={() => setAdding(true)}>
          {t.connectionsAdd}
        </button>
      </div>

      {visible.length === 0 && (
        <p className="rounded-xl border border-dashed border-line px-3 py-6 text-center text-sm text-zinc-500">
          {filtered ? t.connectionsSearchEmpty : t.connectionsEmptyKind}
        </p>
      )}

      {mine.length > 0 && (
        <section className="space-y-2">
          {mine.map((card) => (
            <ConnectionCardRow
              key={card.id}
              card={card}
              kind={kind}
              expanded={editing === card.id}
              onToggle={() => setEditing(editing === card.id ? null : card.id)}
              onExpand={() => setEditing(card.id)}
              onDeleted={() => setEditing(null)}
            />
          ))}
        </section>
      )}

      {presets.length > 0 && (
        <section className="space-y-2">
          {presets.map((card) => (
            <ConnectionCardRow
              key={card.id}
              card={card}
              kind={kind}
              expanded={editing === card.id}
              onToggle={() => setEditing(editing === card.id ? null : card.id)}
              onExpand={() => setEditing(card.id)}
              onDeleted={() => setEditing(null)}
            />
          ))}
        </section>
      )}

      {adding && (
        <AddConnectionDrawer
          kind={kind}
          onClose={() => setAdding(false)}
          onSaved={() => setAdding(false)}
        />
      )}
    </div>
  );
}

/**
 * Thrown when DELETE answers 409 `provider_in_use` — carries the blocking
 * references so the panel can name what still points at the connection
 * instead of a bare "in use" (D-006's actionable summary).
 */
class DeleteBlockedError extends Error {
  readonly references: ConnectionReferenceDto[];
  constructor(references: ConnectionReferenceDto[]) {
    super("provider_in_use");
    this.references = references;
  }
}

/**
 * One connection row. `已配置` / `已启用` / 测试结果 are three SEPARATE
 * presentations (D-001) — never one checkbox standing in for all three — and
 * status is never conveyed by colour alone (the labels are always rendered).
 */
function ConnectionCardRow({
  card,
  kind,
  expanded,
  onToggle,
  onExpand,
  onDeleted,
}: {
  card: ConnectionCard;
  kind: ConnectionKind;
  expanded: boolean;
  onToggle: () => void;
  /** Opens the panel without toggling — used when a blocked delete needs to show its references. */
  onExpand: () => void;
  onDeleted: () => void;
}) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const apiBase = "/api/me/providers";
  // Bumped when the connection is enabled (auto-pull) and by the 拉取模型
  // button beside 保存连接 (manual re-pull); a failed pull stays silent inside
  // ConnectionModels.
  const [autoFetchKey, setAutoFetchKey] = useState(0);
  // What still points at this connection, from the delete route's 409 body.
  const [blockedBy, setBlockedBy] = useState<ConnectionReferenceDto[]>([]);
  // Progress for that button, read straight from the models query's fetching
  // state (partial key match — any kind/nonce for this provider counts).
  const pullingModels = useIsFetching({ queryKey: ["connection-models", card.id] }) > 0;

  const save = useMutation({
    mutationFn: (body: unknown) => api(`${apiBase}/${card.id}`, { method: "PUT", json: body }),
    onSuccess: (_result, variables) => {
      queryClient.invalidateQueries({ queryKey: ["connections-classified", "user"] });
      queryClient.invalidateQueries({ queryKey: ["me-catalog"] });
      queryClient.invalidateQueries({ queryKey: ["connections"] });
      if ((variables as { enabled?: boolean } | undefined)?.enabled) {
        setAutoFetchKey((key) => key + 1);
      }
    },
  });

  // 测试连接 probes the SAVED version only (the route reads the stored
  // credential), so the button is blocked while the URL/key form holds
  // unsaved edits — a verdict rendered against unsaved values would validate
  // a connection that does not exist yet.
  const test = useMutation({
    mutationFn: () =>
      api<{
        status: { state: "connected" | "disconnected" | "unknown"; detail: string };
        inputAdvice?: ConnectionInputAdvice[];
      }>(`${apiBase}/${card.id}/test`, { method: "POST" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["connections-classified", "user"] });
      queryClient.invalidateQueries({ queryKey: ["connections"] });
    },
  });
  const [credentialsDirty, setCredentialsDirty] = useState(false);
  /** Set by ConnectionCredentialsForm so a test advice can pre-fill the fix. */
  const applyAdviceRef = useRef<((advice: ConnectionInputAdvice) => void) | null>(null);

  const remove = useMutation({
    mutationFn: async () => {
      // requestJson (not api()) because the 409 body carries the reference
      // summary the blocked message renders.
      const result = await requestJson<null, DeleteBlockedBody>(`${apiBase}/${card.id}`, {
        method: "DELETE",
      });
      if (!result.ok) {
        if (result.failure.status === 409 && result.failure.body?.references) {
          throw new DeleteBlockedError(result.failure.body.references);
        }
        throw new Error(result.failure.body?.error ?? `request_failed_${result.failure.status}`);
      }
      return null;
    },
    onSuccess: () => {
      onDeleted();
      queryClient.invalidateQueries({ queryKey: ["connections-classified", "user"] });
      queryClient.invalidateQueries({ queryKey: ["me-catalog"] });
    },
    onError: (error) => {
      setBlockedBy(error instanceof DeleteBlockedError ? error.references : []);
      // The reference summary renders inside the expanded panel; a delete
      // started from the collapsed row's trash icon would otherwise fail
      // silently, so open the panel to show why.
      onExpand();
    },
  });

  // Only the row's trash icon starts a delete — deleting removes the stored
  // key irreversibly, so confirm first.
  const handleDelete = async () => {
    if (!(await confirm({ message: t.connectionsDeleteConfirm, destructive: true }))) {
      return;
    }
    setBlockedBy([]);
    remove.mutate();
  };

  return (
    <div className="rounded-xl border border-line">
      <div className="flex w-full items-center gap-3 px-3 py-2">
        {/* The enable switch is a property of the connection — it lives in the
            row header before the name and saves immediately on toggle. The
            已启用/未启用 chip on the right stays the textual state, and the
            aria-label keeps the bare checkbox named for screen readers. */}
        <input
          type="checkbox"
          className="shrink-0"
          aria-label={t.connectionsEnable}
          checked={card.enabled}
          disabled={save.isPending}
          onChange={(event) => save.mutate({ enabled: event.target.checked })}
        />
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          onClick={onToggle}
          aria-expanded={expanded}
        >
          <span className="truncate text-sm font-medium text-white">{card.name}</span>
        </button>

        {/* A personal connection can be deleted straight from the row; a
            built-in one never shows the icon (only its config is clearable). */}
        {card.origin === "personal" && (
          <button
            type="button"
            className="btn-ghost btn-xs shrink-0 text-status-danger-fg"
            title={t.connectionsDelete}
            aria-label={t.connectionsDelete}
            disabled={remove.isPending}
            onClick={handleDelete}
          >
            <Trash2 size={13} aria-hidden="true" />
          </button>
        )}

        {/* Three independent state labels, always textual. */}
        <span
          className={`chip shrink-0 ${
            card.configured
              ? "bg-status-success-soft text-status-success-fg"
              : "bg-chip text-fg-muted"
          }`}
        >
          {card.configured ? t.connectionsStatusConfigured : t.connectionsStatusNotConfigured}
        </span>
        <span
          className={`chip shrink-0 ${
            card.enabled ? "bg-status-success-soft text-status-success-fg" : "bg-chip text-fg-muted"
          }`}
        >
          {card.enabled ? t.enabled : t.notEnabledLabel}
        </span>
        <span
          className={`chip shrink-0 ${
            card.testOk === null
              ? "bg-chip text-fg-muted"
              : card.testOk
                ? "bg-status-success-soft text-status-success-fg"
                : "bg-status-danger-soft text-status-danger-fg"
          }`}
        >
          {card.testOk === null
            ? t.connectionsUntested
            : card.testOk
              ? t.connectionsTestOk
              : t.connectionsNotConnected}
        </span>

        {/* The declared-model count used to sit here ("2 个文本模型" / "待添加模型").
            It duplicated information the expanded panel already shows as a real
            model list, so the row now ends at the three state labels. */}
        <button type="button" className="btn-ghost btn-xs" onClick={onToggle}>
          {t.connectionsManage}
        </button>
      </div>

      {expanded && (
        <div className="bg-surface/40 px-4 py-4">
          {/* The panel is capped rather than filling the 860px modal: at full
              width every input row carried 300-400px of dead space, which read
              as a stretched form instead of a dense one. */}
          <div className="max-w-xl space-y-4">
            {card.inputs.length > 0 && (
              <ConnectionCredentialsForm
                card={card}
                onDirtyChange={setCredentialsDirty}
                applyRef={applyAdviceRef}
                trailing={
                  // Model DISCOVERY stays a built-in affordance: a preset
                  // ships with a real vendor endpoint that lists models,
                  // while a personal connection's models are the ones its
                  // owner declares by hand (see PersonalConnectionModels).
                  <>
                    {card.configured && (
                      <button
                        type="button"
                        className="btn-ghost btn-sm px-2.5"
                        disabled={test.isPending || credentialsDirty}
                        title={credentialsDirty ? t.connectionsSaveFirst : undefined}
                        onClick={() => test.mutate()}
                      >
                        <PlugZap
                          size={12}
                          aria-hidden="true"
                          className={test.isPending ? "animate-pulse" : ""}
                        />
                        {test.isPending ? t.connectionsTestRunning : t.connectionsTest}
                      </button>
                    )}
                    {card.configured && card.origin === "builtin" ? (
                      <button
                        type="button"
                        className="btn-ghost btn-sm px-2.5"
                        title={commerceText(locale, "discoverModels")}
                        disabled={pullingModels || !card.capabilities.includes(kind)}
                        onClick={() => setAutoFetchKey((key) => key + 1)}
                      >
                        <RefreshCw size={12} className={pullingModels ? "animate-spin" : ""} />
                        {commerceText(locale, "discoverModels")}
                      </button>
                    ) : null}
                  </>
                }
              />
            )}

            {/* 测试连接 answers "can this connection be reached at all?" for
                  BOTH origins — it is the only thing that can move the card
                  off 未测试. It probes the SAVED version, so unsaved edits
                  block it with a reason rather than a stale verdict. */}
            {!card.configured && card.inputs.length === 0 && card.origin === "personal" && (
              <p className="rounded-lg border border-dashed border-line px-3 py-2 text-xs text-zinc-500">
                {t.connectionsStatusNotConfigured}
              </p>
            )}
            {credentialsDirty && (
              <p className="text-xs text-status-warning-fg">{t.connectionsSaveFirst}</p>
            )}

            {test.data && (
              <p
                className={`rounded-lg border px-2.5 py-1.5 text-xs ${
                  test.data.status.state === "connected"
                    ? "border-status-success-border bg-status-success-soft text-status-success-fg"
                    : test.data.status.state === "disconnected"
                      ? "border-status-danger-border bg-status-danger-soft text-status-danger-fg"
                      : "border-line text-zinc-500"
                }`}
              >
                {test.data.status.state === "connected"
                  ? t.connectionsTestOk
                  : test.data.status.state === "disconnected"
                    ? t.connectionsNotConnected
                    : t.connectionsTestUnknown}
              </p>
            )}
            {test.data?.inputAdvice?.map((advice) => (
              <div
                key={`${advice.key}-${advice.reason}`}
                className="rounded-lg border border-status-warning-border bg-status-warning-soft px-2.5 py-1.5 text-xs text-status-warning-fg"
              >
                <span className="font-medium">{advice.key}</span>
                {" · "}
                {advice.message}
                {advice.suggestion ? (
                  <>
                    {" "}
                    <button
                      type="button"
                      className="underline underline-offset-2"
                      onClick={() => applyAdviceRef.current?.(advice)}
                    >
                      {t.connectionsAdviceApply} {advice.suggestion}
                    </button>
                  </>
                ) : null}
              </div>
            ))}
            {test.isError && (
              <p className="rounded-lg border border-status-danger-border bg-status-danger-soft px-2.5 py-1.5 text-xs text-status-danger-fg">
                {t.connectionsTestFailed}
                {test.error instanceof Error && test.error.message
                  ? ` · ${test.error.message}`
                  : ""}
              </p>
            )}

            {card.capabilities.length > 1 && (
              <p className="text-xs text-zinc-500">
                {t.connectionsCapabilities}:{" "}
                {card.capabilities.map((entry) => t[`connectionKind_${entry}`]).join("、")}
              </p>
            )}

            {card.configured && (
              <section className="space-y-2">
                {/* The personal panel carries its own 模型列表 header with the
                    add action on the right; the built-in discovery list keeps
                    the plain heading. */}
                {card.origin === "personal" ? (
                  <PersonalConnectionModels card={card} kind={kind} />
                ) : (
                  <>
                    <h4 className="text-11 font-medium uppercase tracking-wide text-zinc-500">
                      {t.connectionsStepModels}
                    </h4>
                    <ConnectionModels
                      providerId={card.id}
                      supportedKinds={card.capabilities}
                      kind={kind}
                      autoFetchKey={autoFetchKey}
                    />
                  </>
                )}
              </section>
            )}

            {/* Deletion lives on the row's trash icon only; this footer just
                reports failures — a blocked delete (409) opened the panel to
                show WHY via the reference summary below. */}
            {(save.isError || remove.isError) && (
              <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3">
                {save.isError && (
                  <p className="text-xs text-status-danger-fg">{t.connectionsSaveKeepDraft}</p>
                )}
                {remove.isError && (
                  <div className="space-y-1 text-xs text-status-warning-fg">
                    <span>{t.connectionsDeleteBlocked}</span>
                    {blockedBy.length > 0 && (
                      <ul className="list-disc space-y-0.5 pl-4 text-zinc-400">
                        {blockedBy.map((ref) => (
                          <li key={`${ref.kind}-${ref.id}`}>
                            {t[`connectionRef_${ref.kind}`]}
                            {ref.label ? `：${ref.label}` : ""}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
      {/* Rendered outside the expanded panel so the confirm dialog also works
          when the delete was started from the collapsed row's trash icon. */}
      {dialog}
    </div>
  );
}

/**
 * The URL/key editor inside the manage panel. Only the definition's DECLARED
 * inputs render, so a submission can never carry a key the API would reject.
 * Inputs marked `fixed` (a built-in vendor's official base URL) are owned by
 * the definition — they never render and never ride along on a submission;
 * runtime resolves them from the definition itself.
 * The saved API key echoes back as the server's mask; submitting the mask (or
 * an empty field) means "keep the stored secret" on the server, so an untouched
 * key is never overwritten.
 */
function ConnectionCredentialsForm({
  card,
  trailing,
  onDirtyChange,
  applyRef,
}: {
  card: ConnectionCard;
  /** Rendered right after 保存连接 — 测试连接 / 拉取模型. */
  trailing?: React.ReactNode;
  /**
   * Reports whether the form holds edits the server has not seen yet, so the
   * card can block 测试连接 (which probes the SAVED version) with a reason
   * instead of returning a verdict for a connection that does not exist.
   */
  onDirtyChange?: (dirty: boolean) => void;
  /**
   * Lets a test-verdict advice (e.g. "your base URL already contains the
   * submit path — use this") write the corrected value into the form, so the
   * user can review and save it rather than retyping a URL by hand.
   */
  applyRef?: React.MutableRefObject<((advice: ConnectionInputAdvice) => void) | null>;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const apiBase = "/api/me/providers";
  const editableInputs = card.inputs.filter((input) => !input.fixed);
  const savedValues = () =>
    Object.fromEntries(
      editableInputs.map((input) => [input.key, card.inputValues[input.key] ?? ""]),
    );
  const [values, setValues] = useState<Record<string, string>>(savedValues);

  const saved = savedValues();
  const dirty = editableInputs.some(
    (input) => (values[input.key] ?? "") !== (saved[input.key] ?? ""),
  );
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  // Expose the advice applier to the card. Only fields this form actually
  // renders are writable: a `fixed` input (a cloud vendor's official base URL)
  // is definition-owned and has no field, so an advice about it is shown but
  // never auto-applied.
  useEffect(() => {
    if (!applyRef) return;
    applyRef.current = (advice) => {
      const target = advice.suggestion ? advice.key : null;
      if (!target || !editableInputs.some((input) => input.key === target)) return;
      setValues((current) => ({ ...current, [target]: advice.suggestion as string }));
    };
    return () => {
      applyRef.current = null;
    };
  }, [applyRef, editableInputs]);

  const save = useMutation({
    mutationFn: (inputValues: Record<string, string>) =>
      api(`${apiBase}/${card.id}`, { method: "PUT", json: { inputValues } }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["connections-classified", "user"] });
      queryClient.invalidateQueries({ queryKey: ["me-catalog"] });
      queryClient.invalidateQueries({ queryKey: ["connections"] });
    },
  });

  const inputLabel = (key: string, fallback: string | undefined) =>
    key === "baseUrl"
      ? t.connectionsBaseUrl
      : key === "apiKey"
        ? t.connectionsApiKey
        : (fallback ?? key);

  return (
    <div className="space-y-3">
      {/* Fields on a two-column grid so the panel reads top-down instead of
          stacking five full-bleed rows; a long URL keeps a row of its own. */}
      <div className="grid gap-3 sm:grid-cols-2">
        {editableInputs.map((input) => {
          const wide = input.type === "url" || input.key === "baseUrl";
          return (
            <label key={input.key} className={`block space-y-1 ${wide ? "sm:col-span-2" : ""}`}>
              <span className="text-xs font-medium text-zinc-400">
                {inputLabel(input.key, input.label)}
              </span>
              <input
                className="input w-full"
                type={input.type === "password" ? "password" : "text"}
                placeholder={input.type === "password" ? t.connectionsSecretKeep : ""}
                value={values[input.key] ?? ""}
                onChange={(event) =>
                  setValues((current) => ({ ...current, [input.key]: event.target.value }))
                }
                {...providerInputAttributes(card.id, input)}
              />
            </label>
          );
        })}
      </div>

      {/* Primary action row: 保存连接 carries the weight, 测试连接 / 拉取模型
          sit beside it as secondary, and the verdict rides along on the right. */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="btn"
          disabled={save.isPending}
          onClick={() =>
            save.mutate(
              Object.fromEntries(
                editableInputs.map((input) => [input.key, values[input.key] ?? ""]),
              ),
            )
          }
        >
          {save.isPending ? t.connectionsSaving : t.connectionsSave}
        </button>
        {trailing}
        {save.isSuccess && (
          <output className="text-xs text-status-success-fg">{t.connectionsSaved}</output>
        )}
        {save.isError && (
          <span className="text-xs text-status-danger-fg">{t.connectionsCredentialsFailed}</span>
        )}
      </div>
    </div>
  );
}

/**
 * The add flow (D-003): a single custom-endpoint form opened directly —
 * display name, protocol, base URL, API key, and the model list as one
 * single-line input per model with an 添加模型 button that appends an empty
 * row. Saving always creates a new personal definition, never edits a preset
 * row.
 *
 * The capability stays FIXED to the category tab the drawer was opened from;
 * the protocol list only offers transports that can serve it. The save button
 * stays clickable on an incomplete draft — clicking it pops a red validation
 * toast in the bottom-right corner that fades away over 5s, naming what is
 * missing (name / base URL / API key / at least one model). A new connection
 * is saved DISABLED (no auto-test, no auto-billing, no silent default change).
 */

/** How long the validation toast lives before it is unmounted (fades 3.5s→5s). */
const VALIDATION_TOAST_MS = 5000;

function AddConnectionDrawer({
  kind,
  onClose,
  onSaved,
}: {
  kind: ConnectionKind;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const firstTransport = transportsForKinds([kind])[0] ?? "";
  const [draft, setDraft] = useState(() => emptyDraft(kind, firstTransport));
  // One single-line input per model; empty rows are dropped on save. Starts
  // with exactly one empty row; 添加模型 appends another. Rows are keyed by a
  // stable id, not their index.
  const [modelRows, setModelRows] = useState<{ id: number; value: string }[]>([
    { id: 0, value: "" },
  ]);
  const nextRowId = useRef(1);
  // Bottom-right validation toast: `key` remounts the node so a repeat click
  // restarts the fade animation.
  const [toast, setToast] = useState<{ key: number; message: string } | null>(null);
  const toastKey = useRef(0);
  const toastTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    },
    [],
  );

  const showValidationToast = (message: string) => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastKey.current += 1;
    setToast({ key: toastKey.current, message });
    toastTimer.current = window.setTimeout(() => setToast(null), VALIDATION_TOAST_MS);
  };

  const save = useMutation({
    mutationFn: (body: unknown) => api("/api/me/providers", { method: "POST", json: body }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["connections-classified", "user"] });
      queryClient.invalidateQueries({ queryKey: ["me-catalog"] });
      onSaved();
    },
    onError: (mutationError) => {
      const message =
        mutationError instanceof Error ? mutationError.message : String(mutationError);
      // A failed save KEEPS the draft (D-003) — only the error is surfaced.
      setError(
        message.includes("request_conflict")
          ? t.connectionsRevisionConflict
          : message.includes("provider_in_use")
            ? t.connectionsDuplicateModel
            : t.connectionsSaveKeepDraft,
      );
    },
  });

  const label = (key: string) => (t as Record<string, string>)[key] ?? key;

  const buildBody = (models: { kind: ConnectionKind; modelName: string }[]) => {
    const input = PersonalProviderDefinitionInputSchema.safeParse({
      name: draft.name,
      description: "",
      capabilities: draft.capabilities,
      transport: draft.transport,
      endpoints: {},
      inputs: [],
      models,
    });
    if (!input.success) return null;
    buildPersonalProviderDefinition(input.data, "personal_draft");
    return {
      requestId: draft.requestId,
      definition: input.data,
      inputValues: {
        baseUrl: draft.baseUrl,
        ...(draft.apiKey ? { apiKey: draft.apiKey } : {}),
      },
      // A new connection is saved DISABLED (D-003): no auto-test, no
      // auto-billing, no silent default change.
      enabled: false,
    };
  };

  const declaredInputs = personalProviderInputs({ inputs: [] });

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      {/* Clicking the dimmed backdrop closes, same as the other settings modals. */}
      <button
        type="button"
        className="absolute inset-0 h-full w-full bg-media-scrim"
        onClick={onClose}
        aria-label={t.connectionsCancel}
      />
      {/* Native <dialog> so the form gets real modal semantics: focus is
          constrained to it and Escape closes it (D-009 accessibility).
          `relative` is required — the UA stylesheet otherwise absolutely
          positions open <dialog>s at inset-inline-start: 0, which pins it
          to the left edge and defeats the flex centering. */}
      <dialog
        open
        aria-label={t.connectionsDrawerTitle}
        className="panel relative z-10 m-0 flex max-h-[90vh] w-full max-w-md flex-col overflow-y-auto p-4 text-zinc-200 shadow-modal"
        onCancel={(event) => {
          event.preventDefault();
          onClose();
        }}
      >
        <h3 className="mb-3 text-sm font-medium text-white">{t.connectionsDrawerTitle}</h3>

        <div className="space-y-3">
          <label className="block space-y-1">
            <span className="text-xs text-zinc-500">{t.connectionsDisplayName}</span>
            <input
              className="input w-full"
              autoComplete="off"
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
          </label>

          <label className="block space-y-1">
            <span className="text-xs text-zinc-500">{t.connectionsProtocol}</span>
            <select
              className="input w-full"
              value={draft.transport}
              onChange={(event) => setDraft({ ...draft, transport: event.target.value })}
            >
              {[...new Set(transportsForKinds([kind]))].map((transport) => (
                <option key={transport} value={transport}>
                  {transportLabel(transport, label)}
                </option>
              ))}
            </select>
          </label>

          {/* No prefilled values and no browser autofill: a new connection
              starts blank — the URL and key are typed fresh (and validated). */}
          {declaredInputs.map((input) => (
            <label key={input.key} className="block space-y-1">
              <span className="text-xs text-zinc-500">
                {input.key === "baseUrl" ? t.connectionsBaseUrl : t.connectionsApiKey}
              </span>
              <input
                className="input w-full"
                type={input.type === "password" ? "password" : "text"}
                autoComplete={input.type === "password" ? "new-password" : "off"}
                value={input.key === "baseUrl" ? draft.baseUrl : draft.apiKey}
                onChange={(event) =>
                  setDraft(
                    input.key === "baseUrl"
                      ? { ...draft, baseUrl: event.target.value }
                      : { ...draft, apiKey: event.target.value },
                  )
                }
              />
            </label>
          ))}

          {/* One single-line input per model, 添加模型 at the section's top
              right appends an empty row; empty rows are dropped on save. */}
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-zinc-500">{t.connectionsStepModels}</span>
              <button
                type="button"
                className="btn-ghost btn-xs"
                onClick={() =>
                  setModelRows((rows) => [...rows, { id: nextRowId.current++, value: "" }])
                }
              >
                <Plus size={12} aria-hidden="true" />
                {t.connectionsAddModel}
              </button>
            </div>
            {modelRows.map((row) => (
              <input
                key={row.id}
                className="input w-full font-mono text-xs"
                aria-label={t.connectionsManualModel}
                placeholder={t.connectionsModelInputPlaceholder}
                autoComplete="off"
                value={row.value}
                onChange={(event) =>
                  setModelRows((rows) =>
                    rows.map((entry) =>
                      entry.id === row.id ? { ...entry, value: event.target.value } : entry,
                    ),
                  )
                }
              />
            ))}
          </div>

          {error && <p className="text-xs text-status-danger-fg">{error}</p>}

          <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
            <button type="button" className="btn-ghost" onClick={onClose}>
              {t.connectionsCancel}
            </button>
            <button
              type="button"
              className="btn"
              disabled={save.isPending}
              onClick={() => {
                setError(null);
                const models = parseModelLines(modelRows.map((row) => row.value).join("\n"), kind);
                // Every required field is checked on click; whatever is
                // missing is named in one bottom-right toast (5s fade).
                const missing: string[] = [];
                if (draft.name.trim().length === 0) {
                  missing.push(t.connectionsDraftReason_name_required);
                }
                if (draft.baseUrl.trim().length === 0) {
                  missing.push(t.connectionsDraftReason_base_url_required);
                }
                if (draft.apiKey.trim().length === 0) {
                  missing.push(t.connectionsDraftReason_api_key_required);
                }
                if (models.length === 0) {
                  missing.push(t.connectionsDraftReason_model_required);
                }
                if (missing.length > 0) {
                  showValidationToast(missing.join(" "));
                  return;
                }
                const body = buildBody(models);
                if (!body) {
                  setError(t.connectionsDraftReason_capabilities_required);
                  return;
                }
                save.mutate(body);
              }}
            >
              {save.isPending ? t.connectionsSaving : t.connectionsSave}
            </button>
          </div>
        </div>
      </dialog>

      {/* Red validation toast pinned to the viewport's bottom-right, above the
          drawer overlay; the CSS animation holds it ~3.5s then fades it out
          so it is gone within 5s. */}
      {toast && (
        <div className="pointer-events-none fixed right-4 bottom-4 z-[70]">
          <p
            key={toast.key}
            role="alert"
            className="validation-toast max-w-sm rounded-xl border border-status-danger-border bg-status-destructive px-4 py-3 text-sm text-white shadow-menu"
          >
            {toast.message}
          </p>
        </div>
      )}
    </div>
  );
}

/** Exported for the D-009 branch acceptance test. */
export { connectionKindsForDefinition };
export type { ConnectionsResponse };
