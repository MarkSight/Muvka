"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "next/navigation";
import { useState } from "react";

interface Asset {
  id: string;
  type: string;
  name: string;
  description: string;
  prompt: string;
  generationState: string;
  errorReason: string | null;
}

interface DerivedAsset {
  id: string;
  baseAssetId: string;
  kind: string;
  name: string;
  usageScenario: string;
  generationState: string;
}

const TYPES = ["character", "scene", "prop", "clip", "audio"] as const;

export default function AssetsPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();
  const [typeFilter, setTypeFilter] = useState<string>("character");
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");

  const data = useQuery({
    queryKey: ["assets", projectId],
    queryFn: () =>
      api<{ assets: Asset[]; derivedAssets: DerivedAsset[] }>(`/api/projects/${projectId}/assets`),
    refetchInterval: 4000,
  });

  const create = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/assets`, {
        method: "POST",
        json: { type: typeFilter, name, prompt },
      }),
    onSuccess: () => {
      setName("");
      setPrompt("");
      queryClient.invalidateQueries({ queryKey: ["assets", projectId] });
    },
  });

  const generate = useMutation({
    mutationFn: (assetIds: string[]) =>
      api(`/api/projects/${projectId}/assets/generate`, { method: "POST", json: { assetIds } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["assets", projectId] }),
  });

  const typeLabels: Record<string, string> = {
    character: t.characters,
    scene: t.scenes,
    prop: t.props,
    clip: t.clips,
    audio: t.audio,
  };

  const filtered = data.data?.assets.filter((a) => a.type === typeFilter) ?? [];
  const derivedByBase = new Map<string, DerivedAsset[]>();
  for (const d of data.data?.derivedAssets ?? []) {
    derivedByBase.set(d.baseAssetId, [...(derivedByBase.get(d.baseAssetId) ?? []), d]);
  }

  return (
    <div className="space-y-4">
      <h1 className="text-lg font-semibold text-white">{t.assets}</h1>

      <div className="flex items-center gap-1 border-b border-edge">
        {TYPES.map((type) => (
          <button
            type="button"
            key={type}
            className={`tab ${typeFilter === type ? "tab-active" : ""}`}
            onClick={() => setTypeFilter(type)}
          >
            {typeLabels[type]}
          </button>
        ))}
      </div>

      <div className="panel flex gap-2 p-3">
        <input
          className="input flex-none w-48"
          placeholder={t.projectName}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <input
          className="input flex-1"
          placeholder="Prompt"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
        />
        <button
          type="button"
          className="btn"
          disabled={!name || create.isPending}
          onClick={() => create.mutate()}
        >
          {t.create}
        </button>
      </div>

      <div className="grid grid-cols-2 gap-3">
        {filtered.map((asset) => (
          <div key={asset.id} className="panel space-y-2 p-3">
            <div className="flex items-center justify-between">
              <h3 className="font-medium text-white">{asset.name}</h3>
              <div className="flex items-center gap-2">
                <StateChip state={asset.generationState} />
                <button
                  type="button"
                  className="btn-ghost px-2 py-1 text-xs"
                  onClick={() => generate.mutate([asset.id])}
                >
                  ▶
                </button>
              </div>
            </div>
            {asset.description && <p className="text-xs text-zinc-400">{asset.description}</p>}
            {asset.prompt && (
              <p className="line-clamp-2 font-mono text-[11px] text-zinc-500">{asset.prompt}</p>
            )}
            {asset.errorReason && <p className="text-xs text-red-400">{asset.errorReason}</p>}
            {(derivedByBase.get(asset.id) ?? []).length > 0 && (
              <div className="border-t border-edge pt-2">
                <p className="mb-1 text-[11px] uppercase tracking-wide text-zinc-500">
                  {t.derived}
                </p>
                {(derivedByBase.get(asset.id) ?? []).map((derived) => (
                  <div key={derived.id} className="flex items-center gap-2 text-xs text-zinc-300">
                    <span className="chip bg-zinc-800 text-zinc-400">{derived.kind}</span>
                    <span>{derived.name}</span>
                    <span className="ml-auto">
                      <StateChip state={derived.generationState} />
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
        {filtered.length === 0 && <p className="col-span-2 text-sm text-zinc-500">{t.empty}</p>}
      </div>
    </div>
  );
}

function StateChip({ state }: { state: string }) {
  const { t } = useI18n();
  const colors: Record<string, string> = {
    idle: "bg-zinc-700 text-zinc-300",
    queued: "bg-amber-900 text-amber-300",
    generating: "bg-blue-900 text-blue-300",
    succeeded: "bg-emerald-900 text-emerald-300",
    failed: "bg-red-900 text-red-300",
    cancelled: "bg-zinc-800 text-zinc-500",
  };
  const label = (t as Record<string, string>)[`state_${state}`] ?? state;
  return <span className={`chip ${colors[state] ?? colors.idle}`}>{label}</span>;
}
