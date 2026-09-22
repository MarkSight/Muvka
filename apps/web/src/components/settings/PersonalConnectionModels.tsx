"use client";

import { api } from "@/lib/api";
import { commerceText } from "@/lib/i18n/commerce";
import { useI18n } from "@/lib/i18n/provider";
import { type ConnectionKind, transportAllowsKind, transportsForKinds } from "@markartland/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { useState } from "react";
import {
  type ConnectionCard,
  type DeclaredConnectionModel,
  isModelDeclared,
  personalDefinitionUpdate,
  transportLabel,
  withModelAdded,
  withModelRemoved,
} from "./apiConnectionsModel";
import { modelDisplayName } from "./modelDisplay";

interface Defaults {
  defaults: Partial<
    Record<ConnectionKind, { providerId: string; modelName: string; scope: string }>
  >;
}

/**
 * Model management for a PERSONAL connection — the owner's own list, not a
 * remote listing.
 *
 * A custom endpoint has no reason to expose a discovery API, and even when it
 * happens to answer `/models` (Volcengine Ark does) the answer is not the
 * contract: what this connection may generate is exactly what its definition
 * declares. So this panel reads and writes the DECLARED models through the
 * definition itself, and offers the two actions a hand-written list actually
 * needs — add one, remove one — plus "set as this category's default".
 *
 * The parent card decides whether the connection is reachable at all
 * (测试连接); this panel never claims a model works.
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
  const [modelName, setModelName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [error, setError] = useState<string | null>(null);

  // A model may inherit the provider's protocol only when that protocol can
  // actually serve this category. A multimodal connection routes its other
  // categories through per-model overrides, so the add form has to offer one —
  // otherwise a text-only protocol would make every other tab a dead end.
  const inherits = transportAllowsKind(card.transport as never, kind);
  const protocols = transportsForKinds([kind]);
  const [transport, setTransport] = useState(() => protocols[0] ?? "");

  const models = card.declaredModels.filter((model) => model.kind === kind);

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
    mutationFn: (nextModels: readonly DeclaredConnectionModel[]) => {
      const body = personalDefinitionUpdate(card, nextModels);
      // A card that cannot produce a body is not an editable personal row;
      // failing loudly beats writing a definition the API would reject.
      if (!body) throw new Error("invalid_input");
      return api(`/api/me/providers/${card.id}`, { method: "PUT", json: body });
    },
    onSuccess: () => {
      setModelName("");
      setDisplayName("");
      setError(null);
      invalidate();
    },
    onError: (mutationError) => setError(saveErrorText(mutationError)),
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
    save.mutate(
      withModelAdded(card.declaredModels, {
        kind,
        modelName: id,
        name: displayName,
        ...(inherits ? {} : { transport }),
      }),
    );
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="text-xs text-zinc-500">{t.connectionsStepModels}</span>
        {currentDefault && (
          <span className="text-xs text-zinc-500">
            {commerceText(locale, "isDefault")}: {currentDefault.modelName}
          </span>
        )}
      </div>

      <div className="flex flex-wrap gap-1.5">
        {models.map((model) => {
          const isDefault = currentDefault?.modelName === model.modelName;
          return (
            <span
              key={model.modelName}
              className="chip flex items-center gap-1 bg-zinc-800 text-zinc-400"
            >
              {modelDisplayName(model.modelName, model.name, t)}
              <span>{commerceText(locale, "personalNoCharge")}</span>
              <button
                type="button"
                className="btn-ghost h-5 px-1 text-[10px]"
                disabled={setDefault.isPending}
                onClick={() =>
                  setDefault.mutate({ providerId: card.id, modelName: model.modelName })
                }
              >
                {isDefault ? commerceText(locale, "isDefault") : commerceText(locale, "setDefault")}
              </button>
              <button
                type="button"
                className="btn-ghost h-5 px-1 text-[10px]"
                aria-label={`${t.connectionsModelRemove} ${model.modelName}`}
                disabled={save.isPending}
                onClick={() => {
                  setError(null);
                  save.mutate(withModelRemoved(card.declaredModels, kind, model.modelName));
                }}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </span>
          );
        })}
        {models.length === 0 && (
          <span className="chip bg-zinc-800 text-zinc-400">{t.connectionsModelsEmpty}</span>
        )}
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <label className="min-w-40 flex-1 space-y-1">
          <span className="text-xs text-zinc-500">{t.connectionsManualModel}</span>
          <input
            className="input w-full"
            value={modelName}
            onChange={(event) => setModelName(event.target.value)}
          />
        </label>
        <label className="min-w-40 flex-1 space-y-1">
          <span className="text-xs text-zinc-500">{t.connectionsManualModelName}</span>
          <input
            className="input w-full"
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
          />
        </label>
        {!inherits && (
          <label className="space-y-1">
            <span className="text-xs text-zinc-500">{t.connectionsProtocol}</span>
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
          className="btn-ghost h-7 px-2 text-xs"
          disabled={save.isPending || modelName.trim().length === 0}
          onClick={addModel}
        >
          <Plus size={12} aria-hidden="true" />
          {t.connectionsAddModel}
        </button>
      </div>
      <p className="text-xs text-zinc-600">{t.connectionsAddModelHint}</p>
      {error && <p className="text-xs text-red-400">{error}</p>}
    </div>
  );
}
