"use client";

import { api } from "@/lib/api";
import { commerceText } from "@/lib/i18n/commerce";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { modelDisplayName } from "./modelDisplay";

const KINDS = ["text", "image", "video", "tts"] as const;
type Kind = (typeof KINDS)[number];

interface CatalogModel {
  providerId: string;
  modelName: string;
  kind: string;
  source: "remote" | "static";
  tier: string;
  creditsPerUnit: number | null;
  unit: string | null;
}

interface Defaults {
  defaults: Partial<Record<Kind, { providerId: string; modelName: string; scope: string }>>;
}

/**
 * Model discovery + personal default selection for one connection row
 * (D-004 lifecycle: save → test → discover → pick default → enable).
 * Fetching, defaults and prices are all kind-scoped so switching kinds never
 * leaves a stale model on screen. Failures surface as explicit errors —
 * discovery never silently degrades.
 */
export function ConnectionModels({
  providerId,
  supportedKinds,
  scope,
}: {
  providerId: string;
  supportedKinds: string[];
  scope: "user" | "system";
}) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const kinds = KINDS.filter((kind) => supportedKinds.includes(kind));
  const [kind, setKind] = useState<Kind>(kinds[0] ?? "text");
  const [refreshNonce, setRefreshNonce] = useState(0);

  const modelsPath =
    scope === "user"
      ? `/api/me/providers/${providerId}/models`
      : `/api/providers/${providerId}/models`;

  const models = useQuery({
    queryKey: ["connection-models", scope, providerId, kind, refreshNonce],
    queryFn: () =>
      api<{ models: { modelName: string; name: string; source: string }[] }>(
        `${modelsPath}?kind=${kind}${refreshNonce ? "&refresh=1" : ""}`,
      ),
    enabled: kinds.includes(kind),
    staleTime: 60_000,
  });

  const catalog = useQuery({
    queryKey: ["me-catalog"],
    queryFn: () => api<{ models: CatalogModel[] }>("/api/me/catalog"),
    enabled: scope === "user",
    staleTime: 60_000,
  });

  const defaults = useQuery({
    queryKey: ["model-defaults"],
    queryFn: () => api<Defaults>("/api/me/model-defaults"),
    enabled: scope === "user",
  });

  const setDefault = useMutation({
    mutationFn: (input: { providerId: string; modelName: string }) =>
      api("/api/me/model-defaults", {
        method: "PUT",
        json: { kind, scope: "user", ...input },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["model-defaults"] });
      queryClient.invalidateQueries({ queryKey: ["connections"] });
    },
  });

  const currentDefault = defaults.data?.defaults[kind ?? "text"];

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-zinc-500">{t.modelServices}</span>
        {kinds.map((k) => (
          <button
            key={k}
            type="button"
            className={`chip ${
              kind === k ? "bg-accent/20 text-white" : "bg-zinc-800 text-zinc-400"
            }`}
            onClick={() => setKind(k)}
          >
            {k}
          </button>
        ))}
        <button
          type="button"
          className="btn-ghost h-7 px-2 text-xs"
          title={commerceText(locale, "discoverModels")}
          disabled={models.isFetching || !kinds.includes(kind)}
          onClick={() => setRefreshNonce((n) => n + 1)}
        >
          <RefreshCw size={12} className={models.isFetching ? "animate-spin" : ""} />
          {commerceText(locale, "discoverModels")}
        </button>
      </div>
      {scope === "user" && currentDefault && (
        <p className="text-xs text-zinc-500">
          {commerceText(locale, "isDefault")}: {currentDefault.providerId} ·{" "}
          {currentDefault.modelName}
        </p>
      )}
      {models.isError && (
        <p className="text-xs text-red-400">
          {commerceText(locale, "discoverFailed")}
          {typeof models.error === "object" && models.error !== null && "message" in models.error
            ? `: ${(models.error as { message: string }).message}`
            : ""}
        </p>
      )}
      {models.isLoading ? (
        <p className="text-xs text-zinc-500">…</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {(models.data?.models ?? []).map((model) => {
            const price = catalog.data?.models.find(
              (c) =>
                c.providerId === providerId &&
                c.modelName === model.modelName &&
                c.kind === kind &&
                c.tier === "system",
            );
            const isDefault =
              scope === "user" &&
              currentDefault?.providerId === providerId &&
              currentDefault?.modelName === model.modelName;
            return (
              <span
                key={model.modelName}
                className="chip flex items-center gap-1 bg-zinc-800 text-zinc-400"
              >
                {modelDisplayName(model.modelName, model.name, t)}
                {model.source === "remote" && <span title="remote">·</span>}
                {scope === "user" ? (
                  price?.creditsPerUnit != null ? (
                    <span className="text-emerald-400">
                      {price.creditsPerUnit}{" "}
                      {commerceText(locale, "creditsPerUnit").replace("{unit}", price.unit ?? kind)}
                    </span>
                  ) : (
                    <span>{commerceText(locale, "personalNoCharge")}</span>
                  )
                ) : null}
                {scope === "user" && (
                  <button
                    type="button"
                    className="btn-ghost h-5 px-1 text-[10px]"
                    disabled={setDefault.isPending}
                    onClick={() => setDefault.mutate({ providerId, modelName: model.modelName })}
                  >
                    {isDefault
                      ? commerceText(locale, "isDefault")
                      : commerceText(locale, "setDefault")}
                  </button>
                )}
              </span>
            );
          })}
          {(models.data?.models ?? []).length === 0 && !models.isError && (
            <span className="chip bg-zinc-800 text-zinc-400">
              {commerceText(locale, "unpriced")}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
