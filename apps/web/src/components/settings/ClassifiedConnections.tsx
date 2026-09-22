"use client";

import { useConfirm } from "@/components/ConfirmDialog";
import { api, requestJson } from "@/lib/api";
import { commerceText } from "@/lib/i18n/commerce";
import { useI18n } from "@/lib/i18n/provider";
import {
  CONNECTION_KINDS,
  type ConnectionKind,
  PersonalProviderDefinitionInputSchema,
  buildPersonalProviderDefinition,
  connectionKindsForDefinition,
  personalProviderInputs,
  transportsForKinds,
} from "@markartland/shared";
import { useIsFetching, useMutation, useQueryClient } from "@tanstack/react-query";
import { PlugZap, RefreshCw, Search, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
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
  // Add-templates: the category's built-in presets, regardless of whether they
  // are configured — picking one prefills the add form (ZCode's provider
  // catalog), it never edits the preset row itself.
  const templates = useMemo(() => cards.filter((card) => card.origin === "builtin"), [cards]);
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
        <div className="h-9 w-64 animate-pulse rounded bg-surface/60" />
        <div className="h-24 animate-pulse rounded-md border border-edge bg-surface/40" />
      </div>
    );
  }
  if (query.isError) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-red-400">{t.connectionsLoadFailed}</p>
        <button type="button" className="btn-ghost" onClick={() => void query.refetch()}>
          {t.connectionsRetry}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <h2 className="text-base font-semibold text-white">
        {commerceText(locale, "apiConnections")}
      </h2>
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
        <label className="flex min-w-52 flex-1 items-center gap-2 rounded-md border border-edge bg-surface/40 px-2">
          <Search size={13} className="shrink-0 text-zinc-500" aria-hidden="true" />
          <input
            className="w-full bg-transparent py-1.5 text-sm text-zinc-200 outline-none"
            placeholder={t.connectionsSearchPlaceholder}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {filtered && (
            <button
              type="button"
              className="btn-ghost h-6 px-1 text-[10px]"
              onClick={() => {
                setSearch("");
                setStatus("all");
              }}
            >
              <X size={11} aria-hidden="true" />
              {t.connectionsSearchClear}
            </button>
          )}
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
        <p className="rounded-md border border-dashed border-edge px-3 py-6 text-center text-sm text-zinc-500">
          {filtered ? t.connectionsSearchEmpty : t.connectionsEmptyKind}
        </p>
      )}

      {mine.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-xs font-medium uppercase tracking-wide text-zinc-500">
            {t.connectionsMine}
          </h3>
          {mine.map((card) => (
            <ConnectionCardRow
              key={card.id}
              card={card}
              kind={kind}
              expanded={editing === card.id}
              onToggle={() => setEditing(editing === card.id ? null : card.id)}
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
              onDeleted={() => setEditing(null)}
            />
          ))}
        </section>
      )}

      {adding && (
        <AddConnectionDrawer
          kind={kind}
          templates={templates}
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
  onDeleted,
}: {
  card: ConnectionCard;
  kind: ConnectionKind;
  expanded: boolean;
  onToggle: () => void;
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
      api<{ status: { state: "connected" | "disconnected" | "unknown"; detail: string } }>(
        `${apiBase}/${card.id}/test`,
        { method: "POST" },
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["connections-classified", "user"] });
      queryClient.invalidateQueries({ queryKey: ["connections"] });
    },
  });
  const [credentialsDirty, setCredentialsDirty] = useState(false);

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
    },
  });

  const kindLabel = t[`connectionKind_${kind}`];

  return (
    <div className="rounded-md border border-edge">
      <div className="flex w-full items-center gap-3 px-3 py-2">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          onClick={onToggle}
          aria-expanded={expanded}
        >
          <span className="truncate text-sm font-medium text-white">{card.name}</span>
          <span className="chip shrink-0 bg-zinc-800 text-zinc-400">
            {card.origin === "personal" ? t.connectionsMethodCustom : t.connectionsMethodPreset}
          </span>
          {card.hostLabel && (
            <span className="min-w-0 truncate text-xs text-zinc-500">{card.hostLabel}</span>
          )}
        </button>

        {/* Three independent state labels, always textual. */}
        <span className="chip shrink-0 bg-zinc-800 text-zinc-400">
          {card.configured ? t.connectionsStatusConfigured : t.connectionsStatusNotConfigured}
        </span>
        <span
          className={`chip shrink-0 ${
            card.enabled ? "bg-emerald-900 text-emerald-300" : "bg-zinc-800 text-zinc-400"
          }`}
        >
          {card.enabled ? t.enabled : t.notEnabledLabel}
        </span>
        <span className="chip shrink-0 bg-zinc-800 text-zinc-400">
          {card.testOk === null
            ? t.connectionsUntested
            : card.testOk
              ? t.connectionsTestOk
              : t.connectionsTestFailed}
        </span>

        {card.isDraftForCurrentKind ? (
          <span className="chip shrink-0 bg-amber-950 text-amber-300">
            {t.connectionsDraftBadge}
          </span>
        ) : (
          <span className="shrink-0 text-xs text-zinc-500">
            {t.connectionsModelCount
              .replace("{count}", String(card.modelCountInCurrentKind))
              .replace("{kind}", kindLabel)}
          </span>
        )}

        <button type="button" className="btn-ghost h-7 px-2 text-xs" onClick={onToggle}>
          {t.connectionsManage}
        </button>
      </div>

      {expanded && (
        <div className="space-y-3 border-t border-edge bg-surface/40 px-3 py-3">
          {/* The provider-wide switch is labelled as such (D-003). */}
          <label className="flex items-center gap-2 text-xs text-zinc-400">
            <input
              type="checkbox"
              checked={card.enabled}
              disabled={save.isPending}
              onChange={(event) => save.mutate({ enabled: event.target.checked })}
            />
            {t.connectionsEnable}
          </label>

          {card.inputs.length > 0 && (
            <ConnectionCredentialsForm
              card={card}
              onDirtyChange={setCredentialsDirty}
              trailing={
                // Model DISCOVERY stays a built-in affordance: a preset ships
                // with a real vendor endpoint that lists models, while a
                // personal connection's models are the ones its owner declares
                // by hand (see PersonalConnectionModels).
                card.configured && card.origin === "builtin" ? (
                  <button
                    type="button"
                    className="btn-ghost h-7 px-2 text-xs"
                    title={commerceText(locale, "discoverModels")}
                    disabled={pullingModels || !card.capabilities.includes(kind)}
                    onClick={() => setAutoFetchKey((key) => key + 1)}
                  >
                    <RefreshCw size={12} className={pullingModels ? "animate-spin" : ""} />
                    {commerceText(locale, "discoverModels")}
                  </button>
                ) : null
              }
            />
          )}

          {card.configured && (
            <div className="flex flex-wrap items-center gap-2">
              {/* 测试连接 answers "can this connection be reached at all?" for
                  BOTH origins — it is the only thing that can move the card
                  off 未测试. It probes the SAVED version, so unsaved edits
                  block it with a reason rather than a stale verdict. */}
              <button
                type="button"
                className="btn-ghost h-7 px-2 text-xs"
                disabled={test.isPending || credentialsDirty}
                onClick={() => test.mutate()}
              >
                <PlugZap
                  size={12}
                  aria-hidden="true"
                  className={test.isPending ? "animate-pulse" : ""}
                />
                {test.isPending ? t.connectionsTestRunning : t.connectionsTest}
              </button>
              {credentialsDirty && (
                <span className="text-xs text-amber-300">{t.connectionsSaveFirst}</span>
              )}
            </div>
          )}

          {test.data && (
            <p
              className={`text-xs ${
                test.data.status.state === "connected"
                  ? "text-emerald-300"
                  : test.data.status.state === "disconnected"
                    ? "text-red-400"
                    : "text-zinc-500"
              }`}
            >
              {test.data.status.state === "connected"
                ? t.connectionsTestOk
                : test.data.status.state === "disconnected"
                  ? t.connectionsTestFailed
                  : t.connectionsTestUnknown}
              {test.data.status.detail ? ` · ${test.data.status.detail}` : ""}
            </p>
          )}
          {test.isError && (
            <p className="text-xs text-red-400">
              {t.connectionsTestFailed}
              {test.error instanceof Error && test.error.message ? ` · ${test.error.message}` : ""}
            </p>
          )}

          {card.capabilities.length > 1 && (
            <p className="text-xs text-zinc-500">
              {t.connectionsCapabilities}:{" "}
              {card.capabilities.map((entry) => t[`connectionKind_${entry}`]).join("、")}
            </p>
          )}

          {card.configured &&
            (card.origin === "personal" ? (
              <PersonalConnectionModels card={card} kind={kind} />
            ) : (
              <ConnectionModels
                providerId={card.id}
                supportedKinds={card.capabilities}
                kind={kind}
                autoFetchKey={autoFetchKey}
              />
            ))}

          {save.isError && <p className="text-xs text-red-400">{t.connectionsSaveKeepDraft}</p>}

          {card.origin === "personal" && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="btn-ghost text-xs text-red-300"
                disabled={remove.isPending}
                onClick={async () => {
                  // Deleting removes the stored key irreversibly — confirm first.
                  if (
                    !(await confirm({
                      message: t.connectionsDeleteConfirm,
                      destructive: true,
                    }))
                  ) {
                    return;
                  }
                  setBlockedBy([]);
                  remove.mutate();
                }}
              >
                {t.connectionsDelete}
              </button>
              {remove.isError && (
                <div className="space-y-1 text-xs text-amber-300">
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
          {dialog}
        </div>
      )}
    </div>
  );
}

/**
 * The URL/key editor inside the manage panel. Only the definition's DECLARED
 * inputs render, so a submission can never carry a key the API would reject.
 * The saved API key echoes back as the server's mask; submitting the mask (or
 * an empty field) means "keep the stored secret" on the server, so an untouched
 * key is never overwritten.
 */
function ConnectionCredentialsForm({
  card,
  trailing,
  onDirtyChange,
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
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const apiBase = "/api/me/providers";
  const savedValues = () =>
    Object.fromEntries(card.inputs.map((input) => [input.key, card.inputValues[input.key] ?? ""]));
  const [values, setValues] = useState<Record<string, string>>(savedValues);

  const saved = savedValues();
  const dirty = card.inputs.some((input) => (values[input.key] ?? "") !== (saved[input.key] ?? ""));
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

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
    <div className="space-y-2">
      {card.inputs.map((input) => (
        <label key={input.key} className="block space-y-1">
          <span className="text-xs text-zinc-500">{inputLabel(input.key, input.label)}</span>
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
      ))}
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="btn-ghost h-7 px-2 text-xs"
          disabled={save.isPending}
          onClick={() => save.mutate(values)}
        >
          {save.isPending ? t.connectionsSaving : t.connectionsSave}
        </button>
        {trailing}
        {save.isSuccess && <span className="text-xs text-emerald-300">{t.connectionsSaved}</span>}
        {save.isError && (
          <span className="text-xs text-red-400">{t.connectionsCredentialsFailed}</span>
        )}
      </div>
    </div>
  );
}

/**
 * The add flow (D-003), modeled on ZCode's provider catalog: step one is a
 * TEMPLATE PICKER — the category's built-in presets plus a trailing
 * "custom endpoint" card, with its own search — and step two is the form the
 * template prefills (display name, protocol, base URL, API key, and the model
 * list as a textarea, one model id per line). A template only PREFILLS: saving
 * always creates a new personal definition, never edits the preset row.
 *
 * The capability stays FIXED to the category tab the drawer was opened from;
 * the protocol list only offers transports that can serve it. The save button
 * is enabled as soon as the draft is legal; an incomplete draft explains what
 * is missing instead of being silently inert. A new connection is saved
 * DISABLED (no auto-test, no auto-billing, no silent default change).
 */
function AddConnectionDrawer({
  kind,
  templates,
  onClose,
  onSaved,
}: {
  kind: ConnectionKind;
  templates: readonly ConnectionCard[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [step, setStep] = useState<"template" | "form">("template");
  const [templateSearch, setTemplateSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const firstTransport = transportsForKinds([kind])[0] ?? "";
  const [draft, setDraft] = useState(() => emptyDraft(kind, firstTransport));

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

  // Picking a template starts a PREFILLED personal draft; the custom card
  // starts the same form blank. Either way the category stays fixed.
  const chooseTemplate = (template: ConnectionCard | null) => {
    setError(null);
    setDraft({
      ...emptyDraft(kind, template?.transport || firstTransport),
      ...(template
        ? {
            name: template.name,
            baseUrl: template.defaultBaseUrl,
            manualModels: template.modelsInCurrentKind.map((modelName) => ({ kind, modelName })),
          }
        : {}),
    });
    setStep("form");
  };

  const buildBody = () => {
    const input = PersonalProviderDefinitionInputSchema.safeParse({
      name: draft.name,
      description: "",
      capabilities: draft.capabilities,
      transport: draft.transport,
      endpoints: {},
      inputs: [],
      models: draft.manualModels,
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
  const term = templateSearch.trim().toLowerCase();
  const visibleTemplates = term
    ? templates.filter(
        (card) =>
          card.name.toLowerCase().includes(term) ||
          card.description.toLowerCase().includes(term) ||
          transportLabel(card.transport, label).toLowerCase().includes(term) ||
          card.modelsInCurrentKind.some((model) => model.toLowerCase().includes(term)),
      )
    : templates;

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
      {/* Clicking the dimmed backdrop closes, same as the other settings modals. */}
      <button
        type="button"
        className="absolute inset-0 h-full w-full bg-black/60"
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
        className="panel relative z-10 m-0 flex max-h-[90vh] w-full max-w-md flex-col overflow-y-auto p-4 text-zinc-200 shadow-2xl"
        onCancel={(event) => {
          event.preventDefault();
          onClose();
        }}
      >
        {step === "template" ? (
          <>
            <h3 className="mb-1 text-sm font-semibold text-white">{t.connectionsDrawerTitle}</h3>
            <p className="mb-3 text-xs text-zinc-500">{t.connectionsMethodPresetHint}</p>

            <label className="mb-3 flex items-center gap-2 rounded-md border border-edge bg-surface/40 px-2">
              <Search size={13} className="shrink-0 text-zinc-500" aria-hidden="true" />
              <input
                className="w-full bg-transparent py-1.5 text-sm text-zinc-200 outline-none"
                aria-label={t.connectionsTemplateSearch}
                placeholder={t.connectionsTemplateSearch}
                value={templateSearch}
                onChange={(event) => setTemplateSearch(event.target.value)}
              />
            </label>

            <div className="mb-3 space-y-2">
              {visibleTemplates.map((card) => (
                <button
                  key={card.id}
                  type="button"
                  className="w-full rounded-md border border-edge px-3 py-2 text-left transition-colors hover:bg-surface/60"
                  onClick={() => chooseTemplate(card)}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium text-white">{card.name}</span>
                    <span className="chip shrink-0 bg-zinc-800 text-zinc-400">
                      {transportLabel(card.transport, label)}
                    </span>
                  </span>
                  {card.description && (
                    <span className="mt-0.5 block truncate text-xs text-zinc-500">
                      {card.description}
                    </span>
                  )}
                  {card.modelsInCurrentKind.length > 0 && (
                    <span className="mt-1 block truncate text-[11px] text-zinc-600">
                      {card.modelsInCurrentKind.join(" · ")}
                    </span>
                  )}
                </button>
              ))}

              {/* The custom card survives any search so a blank form is always
                  one click away (ZCode's "Custom endpoint"). */}
              <button
                type="button"
                className="w-full rounded-md border border-dashed border-edge px-3 py-2 text-left transition-colors hover:bg-surface/60"
                onClick={() => chooseTemplate(null)}
              >
                <span className="block text-sm font-medium text-white">
                  {t.connectionsTemplateCustom}
                </span>
                <span className="mt-0.5 block text-xs text-zinc-500">
                  {t.connectionsTemplateCustomDesc}
                </span>
              </button>
            </div>

            <div className="flex items-center justify-end border-t border-edge pt-3">
              <button type="button" className="btn-ghost" onClick={onClose}>
                {t.connectionsCancel}
              </button>
            </div>
          </>
        ) : (
          <>
            <button
              type="button"
              className="btn-ghost mb-2 -ml-1 h-6 px-1 text-xs text-zinc-400"
              onClick={() => setStep("template")}
            >
              ← {t.connectionsTemplateBack}
            </button>
            <h3 className="mb-3 truncate text-sm font-semibold text-white">
              {draft.name || t.connectionsTemplateCustom}
            </h3>

            <div className="space-y-3">
              <label className="block space-y-1">
                <span className="text-xs text-zinc-500">{t.connectionsDisplayName}</span>
                <input
                  className="input w-full"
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

              {declaredInputs.map((input) => (
                <label key={input.key} className="block space-y-1">
                  <span className="text-xs text-zinc-500">
                    {input.key === "baseUrl" ? t.connectionsBaseUrl : t.connectionsApiKey}
                  </span>
                  <input
                    className="input w-full"
                    type={input.type === "password" ? "password" : "text"}
                    placeholder={input.type === "password" ? t.connectionsSecretKeep : ""}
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

              <label className="block space-y-1">
                <span className="text-xs text-zinc-500">{t.connectionsStepModels}</span>
                <textarea
                  className="input min-h-24 w-full font-mono text-xs"
                  placeholder={t.connectionsModelsPlaceholder}
                  value={draft.manualModels.map((model) => model.modelName).join("\n")}
                  onChange={(event) =>
                    setDraft({ ...draft, manualModels: parseModelLines(event.target.value, kind) })
                  }
                />
              </label>
              <p className="text-xs text-zinc-600">
                {draft.transport === "openai_compatible"
                  ? t.connectionsModelsHint
                  : t.connectionsDiscoverUnsupported}
              </p>
              {draft.manualModels.length === 0 && (
                <p className="text-xs text-amber-300">{t.connectionsModelReminder}</p>
              )}

              {error && <p className="text-xs text-red-400">{error}</p>}

              <div className="flex items-center justify-end gap-2 border-t border-edge pt-3">
                <button type="button" className="btn-ghost" onClick={onClose}>
                  {t.connectionsCancel}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={save.isPending || draft.name.trim().length === 0}
                  onClick={() => {
                    setError(null);
                    const body = buildBody();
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
          </>
        )}
      </dialog>
    </div>
  );
}

/** Exported for the D-009 branch acceptance test. */
export { connectionKindsForDefinition };
export type { ConnectionsResponse };
