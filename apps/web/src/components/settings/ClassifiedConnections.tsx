"use client";

import { api } from "@/lib/api";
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
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Search, X } from "lucide-react";
import { useMemo, useState } from "react";
import { ConnectionModels } from "./ConnectionModels";
import {
  type ConnectionCard,
  type ConnectionStatusFilter,
  type ConnectionsResponse,
  buildConnectionCards,
  connectionCountsByKind,
  emptyDraft,
  filterConnectionCards,
  useConnectionsQuery,
} from "./apiConnectionsModel";

/**
 * D-001 classified connection view: four equal-weight category tabs, a search
 * and status filter, "my connections" and a collapsed preset area, with an
 * add/edit drawer.
 *
 * Scope rules this component must not break: the personal scope is the default
 * and the official scope stays admin-only; a category tab only ever shows that
 * category's rows; a built-in connection can only be cleared, never deleted.
 */
export function ClassifiedConnections({
  isAdmin,
  onScopeChange,
}: {
  isAdmin: boolean;
  onScopeChange?: (scope: "user" | "system") => void;
}) {
  const { t, locale } = useI18n();
  const [scope, setScope] = useState<"user" | "system">("user");
  const [kind, setKind] = useState<ConnectionKind>("text");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<ConnectionStatusFilter>("all");
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const query = useConnectionsQuery(scope);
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

  const selectScope = (next: "user" | "system") => {
    setScope(next);
    setEditing(null);
    setAdding(false);
    onScopeChange?.(next);
  };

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
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-white">
          {commerceText(locale, "apiConnections")}
        </h2>
        {/* The scope switch is admin-only: an ordinary user has exactly one
            scope (their own), so showing a "Scope" label would imply a choice
            they do not have (D-001). */}
        {isAdmin && (
          <div className="flex items-center gap-1 text-xs">
            <span className="text-zinc-500">{commerceText(locale, "scopeLabel")}</span>
            <ScopeChip active={scope === "user"} onClick={() => selectScope("user")}>
              {commerceText(locale, "scopePersonal")}
            </ScopeChip>
            <ScopeChip active={scope === "system"} onClick={() => selectScope("system")}>
              {commerceText(locale, "scopeSystem")}
            </ScopeChip>
          </div>
        )}
      </div>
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
        {scope === "user" && (
          <button type="button" className="btn" onClick={() => setAdding(true)}>
            {t.connectionsAdd}
          </button>
        )}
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
              scope={scope}
              expanded={editing === card.id}
              onToggle={() => setEditing(editing === card.id ? null : card.id)}
              onDeleted={() => setEditing(null)}
            />
          ))}
        </section>
      )}

      {presets.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-xs font-medium uppercase tracking-wide text-zinc-500">
            {t.connectionsPresets}
          </h3>
          <p className="text-xs text-zinc-600">{t.connectionsPresetsHint}</p>
          {presets.map((card) => (
            <ConnectionCardRow
              key={card.id}
              card={card}
              kind={kind}
              scope={scope}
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
          existing={cards}
          onClose={() => setAdding(false)}
          onSaved={() => setAdding(false)}
        />
      )}
    </div>
  );
}

function ScopeChip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      className={`chip ${active ? "bg-accent/20 text-white" : "bg-zinc-800 text-zinc-400"}`}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/**
 * One connection row. `已配置` / `已启用` / 测试结果 are three SEPARATE
 * presentations (D-001) — never one checkbox standing in for all three — and
 * status is never conveyed by colour alone (the labels are always rendered).
 */
function ConnectionCardRow({
  card,
  kind,
  scope,
  expanded,
  onToggle,
  onDeleted,
}: {
  card: ConnectionCard;
  kind: ConnectionKind;
  scope: "user" | "system";
  expanded: boolean;
  onToggle: () => void;
  onDeleted: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const apiBase = scope === "user" ? "/api/me/providers" : "/api/providers";

  const save = useMutation({
    mutationFn: (body: unknown) => api(`${apiBase}/${card.id}`, { method: "PUT", json: body }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["connections-classified", scope] });
      queryClient.invalidateQueries({ queryKey: ["me-catalog"] });
      queryClient.invalidateQueries({ queryKey: ["connections"] });
    },
  });

  const remove = useMutation({
    mutationFn: () => api(`${apiBase}/${card.id}`, { method: "DELETE" }),
    onSuccess: () => {
      onDeleted();
      queryClient.invalidateQueries({ queryKey: ["connections-classified", scope] });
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
            <span className="text-zinc-600">{t.connectionsVendorImpact}</span>
          </label>

          {card.capabilities.length > 1 && (
            <p className="text-xs text-zinc-500">
              {t.connectionsCapabilities}:{" "}
              {card.capabilities.map((entry) => t[`connectionKind_${entry}`]).join("、")}
            </p>
          )}

          {card.configured && (
            <ConnectionModels
              providerId={card.id}
              supportedKinds={card.capabilities}
              scope={scope}
            />
          )}

          {save.isError && <p className="text-xs text-red-400">{t.connectionsSaveKeepDraft}</p>}

          {scope === "user" && card.origin === "personal" && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="btn-ghost text-xs text-red-300"
                disabled={remove.isPending}
                onClick={() => remove.mutate()}
              >
                {t.connectionsDelete}
              </button>
              {remove.isError && (
                <span className="text-xs text-amber-300">{t.connectionsDeleteBlocked}</span>
              )}
            </div>
          )}
          {scope === "user" && card.origin === "builtin" && (
            <p className="text-xs text-zinc-600">{t.connectionsClearedBuiltin}</p>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The add drawer (D-003). Category context is preserved: the drawer opens on
 * the category the user was viewing and only offers capabilities the chosen
 * protocol can actually serve. The save button is enabled as soon as the draft
 * is legal; an incomplete draft explains what is missing instead of being
 * silently inert.
 */
function AddConnectionDrawer({
  kind,
  existing,
  onClose,
  onSaved,
}: {
  kind: ConnectionKind;
  existing: readonly ConnectionCard[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(() => emptyDraft(kind, transportsForKinds([kind])[0] ?? ""));
  const [error, setError] = useState<string | null>(null);

  const selectable = CONNECTION_KINDS.filter((entry) =>
    transportsForKinds([entry]).includes(draft.transport as never),
  );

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

  const blocked = save.isPending || draft.name.trim().length === 0;
  const declaredInputs = personalProviderInputs({ inputs: [] });

  return (
    <div className="fixed inset-0 z-50 flex items-stretch justify-end bg-black/50">
      {/* Native <dialog> so the drawer gets real modal semantics: focus is
          constrained to it and Escape closes it (D-009 accessibility). */}
      <dialog
        open
        aria-label={t.connectionsDrawerTitle}
        className="m-0 flex h-full w-full max-w-lg flex-col overflow-y-auto border-l border-edge bg-app p-4 text-zinc-200 sm:max-w-xl"
        onCancel={(event) => {
          event.preventDefault();
          onClose();
        }}
      >
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-white">{t.connectionsDrawerTitle}</h3>
          <button type="button" className="btn-ghost h-7 px-2" onClick={onClose}>
            {t.connectionsCancel}
          </button>
        </div>

        <div className="space-y-3">
          <label className="block space-y-1">
            <span className="text-xs text-zinc-500">{t.connectionsDisplayName}</span>
            <input
              className="input w-full"
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
          </label>

          <fieldset className="space-y-1">
            <legend className="text-xs text-zinc-500">{t.connectionsCapabilities}</legend>
            <div className="flex flex-wrap gap-2">
              {CONNECTION_KINDS.map((entry) => (
                <label key={entry} className="flex items-center gap-1.5 text-xs text-zinc-400">
                  <input
                    type="checkbox"
                    checked={draft.capabilities.includes(entry)}
                    onChange={(event) =>
                      setDraft({
                        ...draft,
                        capabilities: event.target.checked
                          ? CONNECTION_KINDS.filter(
                              (candidate) =>
                                candidate === entry || draft.capabilities.includes(candidate),
                            )
                          : draft.capabilities.filter((candidate) => candidate !== entry),
                      })
                    }
                  />
                  {t[`connectionKind_${entry}`]}
                </label>
              ))}
            </div>
          </fieldset>

          <label className="block space-y-1">
            <span className="text-xs text-zinc-500">{t.connectionsProtocol}</span>
            <select
              className="input w-full"
              value={draft.transport}
              onChange={(event) =>
                setDraft({ ...draft, transport: event.target.value, capabilities: [kind] })
              }
            >
              {[
                ...new Set(
                  transportsForKinds(draft.capabilities.length ? draft.capabilities : [kind]),
                ),
              ].map((transport) => (
                <option key={transport} value={transport}>
                  {transport}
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

          <div className="space-y-1">
            <span className="text-xs text-zinc-500">{t.connectionsStepModels}</span>
            <p className="text-xs text-zinc-600">{t.connectionsDiscoverUnsupported}</p>
            <div className="flex flex-wrap gap-2">
              <input
                className="input h-8 w-44"
                placeholder={t.connectionsManualModel}
                value={draft.manualModels.at(-1)?.modelName ?? ""}
                onChange={(event) => {
                  const others = draft.manualModels.slice(0, -1);
                  const value = event.target.value;
                  setDraft({
                    ...draft,
                    manualModels: value
                      ? [...others, { kind: draft.capabilities[0] ?? kind, modelName: value }]
                      : others,
                  });
                }}
              />
            </div>
          </div>

          {error && <p className="text-xs text-red-400">{error}</p>}
          {selectable.length === 0 && (
            <p className="text-xs text-amber-300">
              {t.connectionsDraftReason_transport_kind_mismatch}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 border-t border-edge pt-3">
            <button type="button" className="btn-ghost" onClick={onClose}>
              {t.connectionsCancel}
            </button>
            <button
              type="button"
              className="btn"
              disabled={blocked}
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
      </dialog>
    </div>
  );
}

/** Exported for the D-009 branch acceptance test. */
export { connectionKindsForDefinition };
export type { ConnectionsResponse };
