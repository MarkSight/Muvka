"use client";

import { api } from "@/lib/api";
import { useQuery } from "@tanstack/react-query";

interface ProviderDef {
  id: string;
  name: string;
  models: { kind: string; name: string; modelName: string }[];
}
interface ProviderConfig {
  providerId: string;
  enabled: boolean;
}
interface ComfyFile {
  id: string;
  name: string;
  kind: string;
}

/**
 * Two-level model selector: the first level lists enabled providers that
 * serve the requested kind; the second level lists that provider's models.
 * For ComfyUI the second level lists the registered workflow API files of
 * the matching kind (value: "comfyui-<kind>:<fileId>").
 */
export function ModelPicker({
  kind,
  value,
  onChange,
}: {
  kind: "text" | "image" | "video" | "tts";
  value: { providerId: string; modelName: string } | null;
  onChange: (next: { providerId: string; modelName: string }) => void;
}) {
  const providers = useQuery({
    queryKey: ["providers"],
    queryFn: () => api<{ providers: ProviderDef[]; configs: ProviderConfig[] }>("/api/providers"),
  });
  const comfy = useQuery({
    queryKey: ["comfy-files"],
    queryFn: () => api<{ files: ComfyFile[] }>("/api/comfy-files"),
    enabled: kind === "image" || kind === "video",
  });

  const enabledIds = new Set(
    (providers.data?.configs ?? []).filter((c) => c.enabled).map((c) => c.providerId),
  );
  const level1 = (providers.data?.providers ?? []).filter(
    (p) => enabledIds.has(p.id) && p.models.some((m) => m.kind === kind),
  );

  const selectedProvider = level1.find((p) => p.id === value?.providerId) ?? level1[0] ?? null;

  const level2: { label: string; value: string }[] =
    selectedProvider?.id === "comfyui"
      ? (comfy.data?.files ?? [])
          .filter((f) => f.kind === kind)
          .map((f) => ({ label: f.name, value: `comfyui-${kind}:${f.id}` }))
      : (selectedProvider?.models ?? [])
          .filter((m) => m.kind === kind)
          .map((m) => ({ label: m.name, value: m.modelName }));

  return (
    <div className="flex gap-2">
      <select
        className="input w-40"
        value={selectedProvider?.id ?? ""}
        onChange={(e) => {
          const provider = level1.find((p) => p.id === e.target.value);
          if (!provider) return;
          const firstModel =
            provider.id === "comfyui"
              ? (comfy.data?.files ?? []).filter((f) => f.kind === kind)[0]
              : provider.models.filter((m) => m.kind === kind)[0];
          onChange({
            providerId: provider.id,
            modelName:
              provider.id === "comfyui"
                ? firstModel
                  ? `comfyui-${kind}:${(firstModel as ComfyFile).id}`
                  : ""
                : ((firstModel as { modelName?: string })?.modelName ?? ""),
          });
        }}
      >
        {level1.length === 0 && <option value="">—</option>}
        {level1.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
      <select
        className="input flex-1"
        value={value?.modelName ?? ""}
        onChange={(e) =>
          selectedProvider &&
          onChange({ providerId: selectedProvider.id, modelName: e.target.value })
        }
      >
        {level2.length === 0 && <option value="">—</option>}
        {level2.map((m) => (
          <option key={m.value} value={m.value}>
            {m.label}
          </option>
        ))}
      </select>
    </div>
  );
}
