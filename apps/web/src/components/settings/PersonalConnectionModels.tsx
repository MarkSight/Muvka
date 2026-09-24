"use client";

import { api } from "@/lib/api";
import { commerceText } from "@/lib/i18n/commerce";
import { useI18n } from "@/lib/i18n/provider";
import { type ConnectionKind, transportAllowsKind, transportsForKinds } from "@markartland/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Pencil, PlugZap, Plus, Trash2, X } from "lucide-react";
import { useState } from "react";
import {
  type ConnectionCard,
  type DeclaredConnectionModel,
  isLastEnabledModel,
  isModelDeclared,
  isModelEnabled,
  nextEnabledModels,
  personalDefinitionUpdate,
  transportLabel,
  withModelAdded,
  withModelRemoved,
} from "./apiConnectionsModel";

interface Defaults {
  defaults: Partial<
    Record<ConnectionKind, { providerId: string; modelName: string; scope: string }>
  >;
}

/** Per-model 链接测试 outcome for one row. */
type ModelTestState = { state: "running" } | { state: "verdict"; ok: boolean; text: string };

/** Draft behind a row's 编辑 mode, keyed by the model id being edited. */
interface ModelEditDraft {
  modelName: string;
  name: string;
  transport: string;
}

/**
 * Model management for a PERSONAL connection — the owner's own list, not a
 * remote listing.
 *
 * A custom endpoint has no reason to expose a discovery API, and even when it
 * happens to answer `/models` (Volcengine Ark does) the answer is not the
 * contract: what this connection may generate is exactly what its definition
 * declares. So this panel reads and writes the DECLARED models through the
 * definition itself.
 *
 * Each row shows the model id alone and carries four icon-only actions —
 * 链接测试, 编辑, 移除 and an enable switch. The switch writes the
 * connection's `enabledModels` whitelist (empty = all enabled — the semantic
 * `ProviderRegistry.enabledModels` serves generation with); a per-row 链接测试
 * re-pulls the endpoint's own listing and reports whether the model id is
 * actually returned. The parent card decides whether the connection is
 * reachable at all (测试连接); this panel never claims the connection works.
 */
export function PersonalConnectionModels({
  card,
  kind,
}: {
  card: ConnectionCard;
  /** The category tab above the card — the category a new model joins. */
  kind: ConnectionKind;
}) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const label = (key: string) => (t as Record<string, string>)[key] ?? key;
  const [adding, setAdding] = useState(false);
  const [modelName, setModelName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<ModelEditDraft | null>(null);
  const [tests, setTests] = useState<Record<string, ModelTestState>>({});
  const [error, setError] = useState<string | null>(null);

  // A model may inherit the provider's protocol only when that protocol can
  // actually serve this category. A multimodal connection routes its other
  // categories through per-model overrides, so the forms have to offer one —
  // otherwise a text-only protocol would make every other tab a dead end.
  const inherits = transportAllowsKind(card.transport as never, kind);
  const protocols = transportsForKinds([kind]);
  const [transport, setTransport] = useState(() => protocols[0] ?? "");

  const models = card.declaredModels.filter((model) => model.kind === kind);
  const declaredNames = card.declaredModels.map((model) => model.modelName);

  const defaults = useQuery({
    queryKey: ["model-defaults"],
    queryFn: () => api<Defaults>("/api/me/model-defaults"),
  });
  const currentDefault = defaults.data?.defaults?.[kind];

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["connections-classified", "user"] });
    queryClient.invalidateQueries({ queryKey: ["me-catalog"] });
    queryClient.invalidateQueries({ queryKey: ["connections"] });
  };

  const save = useMutation({
    mutationFn: (input: {
      models: readonly DeclaredConnectionModel[];
      enabledModels?: string[];
    }) => {
      const body = personalDefinitionUpdate(card, input.models);
      // A card that cannot produce a body is not an editable personal row;
      // failing loudly beats writing a definition the API would reject.
      if (!body) throw new Error("invalid_input");
      return api(`/api/me/providers/${card.id}`, {
        method: "PUT",
        json: input.enabledModels ? { ...body, enabledModels: input.enabledModels } : body,
      });
    },
    onSuccess: () => {
      setAdding(false);
      setModelName("");
      setDisplayName("");
      setEditingId(null);
      setEditDraft(null);
      setError(null);
      invalidate();
    },
    onError: (mutationError) => setError(saveErrorText(mutationError)),
  });

  // The switch writes ONLY the config's whitelist — no definition, so no
  // revision is needed and a stale settings page can still flip a model off.
  const toggleEnabled = useMutation({
    mutationFn: (enabledModels: string[]) =>
      api(`/api/me/providers/${card.id}`, { method: "PUT", json: { enabledModels } }),
    onSuccess: () => {
      setError(null);
      invalidate();
    },
    onError: (mutationError) => setError(saveErrorText(mutationError)),
  });

  // 链接测试 answers "does the ENDPOINT list this model?" — a forced re-pull
  // of the connection's own discovery, checked for this one id. Discovery is
  // auxiliary (its failure never blocks generation), so the verdict says
  // exactly what was probed and nothing more.
  const testModel = useMutation({
    mutationFn: async (id: string) => {
      setTests((current) => ({ ...current, [id]: { state: "running" } }));
      try {
        const listing = await api<{ models: { modelName: string }[] }>(
          `/api/me/providers/${card.id}/models?kind=${kind}&refresh=1`,
        );
        const found =
          Array.isArray(listing.models) && listing.models.some((m) => m.modelName === id);
        setTests((current) => ({
          ...current,
          [id]: {
            state: "verdict",
            ok: found,
            text: found ? t.connectionsModelTestOk : t.connectionsModelTestMissing,
          },
        }));
      } catch (mutationError) {
        const message =
          mutationError instanceof Error ? mutationError.message : String(mutationError);
        setTests((current) => ({
          ...current,
          [id]: {
            state: "verdict",
            ok: false,
            text: `${t.connectionsModelTestFailed} · ${message}`,
          },
        }));
      }
    },
  });

  const setDefault = useMutation({
    mutationFn: (input: { providerId: string; modelName: string }) =>
      api("/api/me/model-defaults", {
        method: "PUT",
        json: { kind, scope: "user", ...input },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["model-defaults"] });
      invalidate();
    },
  });

  /** Stable error codes → the sentence that tells the user what to do. */
  const saveErrorText = (mutationError: unknown): string => {
    const message = mutationError instanceof Error ? mutationError.message : String(mutationError);
    if (message.includes("revision_conflict")) return t.connectionsRevisionConflict;
    if (message.includes("provider_in_use")) return t.connectionsDuplicateModel;
    // The definition validator refuses a change that would leave a declared
    // category with no reachable model or protocol — almost always "you are
    // removing the last model of this category".
    if (message.includes("unsupported_transport_kind")) return t.connectionsModelLastForKind;
    return t.connectionsModelAddFailed;
  };

  const addModel = () => {
    const id = modelName.trim();
    if (!id) return;
    if (isModelDeclared(card.declaredModels, kind, id)) {
      setError(t.connectionsModelAlreadyAdded);
      return;
    }
    setError(null);
    save.mutate({
      models: withModelAdded(card.declaredModels, {
        kind,
        modelName: id,
        name: displayName,
        ...(inherits ? {} : { transport }),
      }),
    });
  };

  const startEdit = (model: DeclaredConnectionModel) => {
    setError(null);
    setAdding(false);
    setEditingId(model.modelName);
    setEditDraft({
      modelName: model.modelName,
      name: model.name === model.modelName ? "" : model.name,
      transport: model.transport ?? protocols[0] ?? card.transport,
    });
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditDraft(null);
    setError(null);
  };

  const saveEdit = (original: DeclaredConnectionModel) => {
    if (!editDraft) return;
    const id = editDraft.modelName.trim();
    // A display-name-only edit keeps the id; a renamed id must not collide
    // with another model of this category.
    if (!id) return;
    if (id !== original.modelName && isModelDeclared(card.declaredModels, kind, id)) {
      setError(t.connectionsModelAlreadyAdded);
      return;
    }
    setError(null);
    const next = card.declaredModels.map((model) =>
      model.kind === kind && model.modelName === original.modelName
        ? {
            ...model,
            modelName: id,
            name: editDraft.name.trim() || id,
            ...(inherits ? {} : { transport: editDraft.transport }),
          }
        : model,
    );
    // A whitelisted model that is renamed stays whitelisted under its new id —
    // the whitelist travels bare names, so the same PUT renames the entry.
    const enabledModels =
      id !== original.modelName &&
      card.enabledModels.length > 0 &&
      card.enabledModels.includes(original.modelName)
        ? card.enabledModels.map((name) => (name === original.modelName ? id : name))
        : undefined;
    save.mutate({ models: next, enabledModels });
  };

  const removeModel = (id: string) => {
    setError(null);
    save.mutate({ models: withModelRemoved(card.declaredModels, kind, id) });
  };

  return (
    <div className="space-y-2">
      {/* 模型列表 header with the add action on the right — the list is the
          section's subject and adding is its one obvious gesture. */}
      <div className="flex items-center justify-between">
        <h4 className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">
          {t.connectionsModelsTitle}
        </h4>
        <button
          type="button"
          className="btn-ghost h-7 px-2 text-xs"
          aria-expanded={adding}
          onClick={() => {
            setError(null);
            cancelEdit();
            setAdding((value) => !value);
          }}
        >
          <Plus size={12} aria-hidden="true" />
          {t.connectionsAddModel}
        </button>
      </div>

      {models.length === 0 && !adding ? (
        <p className="rounded-md border border-dashed border-edge px-3 py-3 text-center text-xs text-zinc-500">
          {t.connectionsModelsEmpty}
        </p>
      ) : (
        models.length > 0 && (
          <ul className="divide-y divide-edge overflow-hidden rounded-md border border-edge">
            {models.map((model) => {
              if (editingId === model.modelName && editDraft) {
                const draft = editDraft;
                const id = draft.modelName.trim();
                const duplicate =
                  id !== model.modelName && isModelDeclared(card.declaredModels, kind, id);
                const isDefault =
                  currentDefault?.providerId === card.id &&
                  currentDefault?.modelName === model.modelName;
                return (
                  <li key={model.modelName} className="space-y-2 bg-surface/40 px-2.5 py-2">
                    <div className="flex flex-wrap items-end gap-2">
                      <label className="min-w-36 flex-1 space-y-1">
                        <span className="text-xs text-zinc-400">{t.connectionsManualModel}</span>
                        <input
                          className="input w-full font-mono text-xs"
                          value={draft.modelName}
                          onChange={(event) =>
                            setEditDraft({ ...draft, modelName: event.target.value })
                          }
                        />
                      </label>
                      <label className="min-w-36 flex-1 space-y-1">
                        <span className="text-xs text-zinc-400">
                          {t.connectionsManualModelName}
                        </span>
                        <input
                          className="input w-full"
                          value={draft.name}
                          onChange={(event) => setEditDraft({ ...draft, name: event.target.value })}
                        />
                      </label>
                      {!inherits && (
                        <label className="space-y-1">
                          <span className="text-xs text-zinc-400">{t.connectionsProtocol}</span>
                          <select
                            className="input"
                            value={draft.transport}
                            onChange={(event) =>
                              setEditDraft({ ...draft, transport: event.target.value })
                            }
                          >
                            {protocols.map((protocol) => (
                              <option key={protocol} value={protocol}>
                                {transportLabel(protocol, label)}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      <span className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          className="btn h-8 px-2.5 text-xs"
                          disabled={save.isPending || id.length === 0 || duplicate}
                          onClick={() => saveEdit(model)}
                        >
                          <Check size={12} aria-hidden="true" />
                          {t.connectionsModelSave}
                        </button>
                        <button
                          type="button"
                          className="btn-ghost h-8 px-2 text-xs"
                          onClick={cancelEdit}
                        >
                          <X size={12} aria-hidden="true" />
                          {t.connectionsCancel}
                        </button>
                      </span>
                    </div>
                    <div className="flex items-center gap-2 text-xs">
                      {duplicate && (
                        <span className="text-red-400">{t.connectionsModelAlreadyAdded}</span>
                      )}
                      {isDefault ? (
                        <span className="chip border border-accent/40 bg-accent/10 text-accent">
                          {commerceText(locale, "isDefault")}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="btn-ghost h-6 px-1.5 text-[11px]"
                          disabled={setDefault.isPending}
                          onClick={() =>
                            setDefault.mutate({
                              providerId: card.id,
                              modelName: draft.modelName.trim() || model.modelName,
                            })
                          }
                        >
                          {commerceText(locale, "setDefault")}
                        </button>
                      )}
                    </div>
                  </li>
                );
              }

              const enabled = isModelEnabled(card.enabledModels, model.modelName);
              const lastEnabled = isLastEnabledModel(
                card.enabledModels,
                declaredNames,
                model.modelName,
              );
              const test = tests[model.modelName];
              return (
                <li key={model.modelName} className="bg-surface/40 px-2.5 py-2">
                  <div className="flex items-center gap-2">
                    {/* The row shows the declared model id — exactly the string
                        the endpoint expects — with nothing appended. */}
                    <span className="min-w-0 flex-1 truncate text-sm text-zinc-100">
                      {model.modelName}
                    </span>
                    <span className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        className="btn-ghost h-7 w-7 p-0"
                        title={t.connectionsModelLinkTest}
                        aria-label={`${t.connectionsModelLinkTest} ${model.modelName}`}
                        disabled={testModel.isPending}
                        onClick={() => testModel.mutate(model.modelName)}
                      >
                        <PlugZap
                          size={13}
                          aria-hidden="true"
                          className={test?.state === "running" ? "animate-pulse" : ""}
                        />
                      </button>
                      <button
                        type="button"
                        className="btn-ghost h-7 w-7 p-0"
                        title={t.connectionsModelEdit}
                        aria-label={`${t.connectionsModelEdit} ${model.modelName}`}
                        disabled={save.isPending}
                        onClick={() => startEdit(model)}
                      >
                        <Pencil size={13} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="btn-ghost h-7 w-7 p-0 text-zinc-500 hover:border-red-900 hover:text-red-300"
                        aria-label={`${t.connectionsModelRemove} ${model.modelName}`}
                        disabled={save.isPending}
                        onClick={() => removeModel(model.modelName)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={enabled}
                        aria-label={`${
                          enabled ? t.connectionsModelDisable : t.connectionsModelEnable
                        } ${model.modelName}`}
                        title={
                          enabled && lastEnabled
                            ? t.connectionsModelLastEnabled
                            : enabled
                              ? t.connectionsModelDisable
                              : t.connectionsModelEnable
                        }
                        disabled={toggleEnabled.isPending || (enabled && lastEnabled)}
                        onClick={() => {
                          const next = nextEnabledModels(
                            card.enabledModels,
                            declaredNames,
                            model.modelName,
                            !enabled,
                          );
                          if (next) toggleEnabled.mutate(next);
                        }}
                        className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full px-0.5 transition-colors disabled:opacity-50 ${
                          enabled ? "bg-accent" : "bg-zinc-700"
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`inline-block h-3 w-3 rounded-full bg-white transition-transform ${
                            enabled ? "translate-x-3" : "translate-x-0"
                          }`}
                        />
                      </button>
                    </span>
                  </div>
                  {test?.state === "verdict" && (
                    <p
                      className={`mt-1 text-[11px] ${
                        test.ok ? "text-emerald-300" : "text-red-400"
                      }`}
                    >
                      {test.text}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )
      )}

      {/* The add form opens from the header button: two fields and the action
          on one line, so adding a model is a single obvious gesture. */}
      {adding && (
        <div className="rounded-md border border-edge bg-surface/40 p-2.5">
          <div className="flex flex-wrap items-end gap-2">
            <label className="min-w-36 flex-1 space-y-1">
              <span className="text-xs text-zinc-400">{t.connectionsManualModel}</span>
              <input
                className="input w-full font-mono text-xs"
                value={modelName}
                onChange={(event) => setModelName(event.target.value)}
              />
            </label>
            <label className="min-w-36 flex-1 space-y-1">
              <span className="text-xs text-zinc-400">{t.connectionsManualModelName}</span>
              <input
                className="input w-full"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
              />
            </label>
            {!inherits && (
              <label className="space-y-1">
                <span className="text-xs text-zinc-400">{t.connectionsProtocol}</span>
                <select
                  className="input"
                  value={transport}
                  onChange={(event) => setTransport(event.target.value)}
                >
                  {protocols.map((protocol) => (
                    <option key={protocol} value={protocol}>
                      {transportLabel(protocol, label)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button
              type="button"
              className="btn h-8 shrink-0 px-2.5 text-xs"
              disabled={save.isPending || modelName.trim().length === 0}
              onClick={addModel}
            >
              <Plus size={12} aria-hidden="true" />
              {t.connectionsModelConfirmAdd}
            </button>
            <button
              type="button"
              className="btn-ghost h-8 shrink-0 px-2 text-xs"
              onClick={() => {
                setAdding(false);
                setModelName("");
                setDisplayName("");
                setError(null);
              }}
            >
              {t.connectionsCancel}
            </button>
          </div>
          <p className="mt-2 text-xs text-zinc-600">{t.connectionsAddModelHint}</p>
        </div>
      )}

      {error && <p className="text-xs text-red-400">{error}</p>}
    </div>
  );
}
