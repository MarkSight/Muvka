"use client";

import { api } from "@/lib/api";
import { commerceText } from "@/lib/i18n/commerce";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { modelDisplayName } from "./modelDisplay";

const KINDS = ["text", "image", "video", "tts"] as const;
type Kind = (typeof KINDS)[number];

interface ModelsResponse {
  models: { modelName: string; name: string; source: string }[];
}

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
 * The kind is controlled by the category tab above the card, so no kind chips
 * render here. Fetching and prices are kind-scoped so switching tabs never
 * leaves a stale model on screen. Enabling the connection — or clicking the
 * 拉取模型 button beside 保存连接 — bumps `autoFetchKey` to pull the listing
 * from the server. A failed pull stays silent by design — the upstream server
 * may simply be unreachable — and the last successful listing stays on screen
 * instead of blanking out.
 */
export function ConnectionModels({
  providerId,
  supportedKinds,
  kind,
  autoFetchKey = 0,
}: {
  providerId: string;
  supportedKinds: string[];
  /** Which kind's models to list — driven by the category tab above the card. */
  kind: Kind;
  /** Bump to re-pull the listing from the server without a manual click. */
  autoFetchKey?: number;
}) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const kinds = KINDS.filter((supported) => supportedKinds.includes(supported));
  const [refreshNonce, setRefreshNonce] = useState(0);

  useEffect(() => {
    if (autoFetchKey > 0) setRefreshNonce((nonce) => nonce + 1);
  }, [autoFetchKey]);

  const models = useQuery({
    queryKey: ["connection-models", providerId, kind, refreshNonce],
    queryFn: () =>
      api<ModelsResponse>(
        `/api/me/providers/${providerId}/models?kind=${kind}${refreshNonce ? "&refresh=1" : ""}`,
      ),
    enabled: kinds.includes(kind),
    staleTime: 60_000,
  });

  // A failed re-pull must neither print an error nor blank the chips: keep the
  // last successful listing for this kind on screen (scoped per kind so a kind
  // switch still loads its own list).
  const [lastGood, setLastGood] = useState<{ kind: Kind; models: ModelsResponse }>();
  useEffect(() => {
    if (models.data) setLastGood({ kind, models: models.data });
  }, [models.data, kind]);
  const visibleModels = models.data ?? (lastGood?.kind === kind ? lastGood.models : undefined);

  const catalog = useQuery({
    queryKey: ["me-catalog"],
    queryFn: () => api<{ models: CatalogModel[] }>("/api/me/catalog"),
    staleTime: 60_000,
  });

  const defaults = useQuery({
    queryKey: ["model-defaults"],
    queryFn: () => api<Defaults>("/api/me/model-defaults"),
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
      {currentDefault && (
        <p className="text-xs text-zinc-500">
          {commerceText(locale, "isDefault")}: {currentDefault.providerId} ·{" "}
          {currentDefault.modelName}
        </p>
      )}
      {/* No loading placeholder: the 拉取模型 button beside 保存连接 already
          spins while a pull is in flight, and an extra "…" here reads as a
          broken row. The last successful listing (or an empty chip row) stays
          on screen. */}
      <div className="flex flex-wrap gap-1.5">
        {(visibleModels?.models ?? []).map((model) => {
          const price = catalog.data?.models.find(
            (c) =>
              c.providerId === providerId &&
              c.modelName === model.modelName &&
              c.kind === kind &&
              c.tier === "system",
          );
          const isDefault =
            currentDefault?.providerId === providerId &&
            currentDefault?.modelName === model.modelName;
          return (
            <span
              key={model.modelName}
              className="chip flex items-center gap-1 bg-zinc-800 text-zinc-400"
            >
              {modelDisplayName(model.modelName, model.name, t)}
              {model.source === "remote" && <span title="remote">·</span>}
              {price?.creditsPerUnit != null ? (
                <span className="text-emerald-400">
                  {price.creditsPerUnit}{" "}
                  {commerceText(locale, "creditsPerUnit").replace("{unit}", price.unit ?? kind)}
                </span>
              ) : (
                <span>{commerceText(locale, "personalNoCharge")}</span>
              )}
              <button
                type="button"
                className="btn-ghost h-5 px-1 text-[10px]"
                disabled={setDefault.isPending}
                onClick={() => setDefault.mutate({ providerId, modelName: model.modelName })}
              >
                {isDefault ? commerceText(locale, "isDefault") : commerceText(locale, "setDefault")}
              </button>
            </span>
          );
        })}
        {(visibleModels?.models ?? []).length === 0 && !models.isError && (
          <span className="chip bg-zinc-800 text-zinc-400">{commerceText(locale, "unpriced")}</span>
        )}
      </div>
    </div>
  );
}
