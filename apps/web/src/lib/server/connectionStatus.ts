import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";

const execFile = promisify(execFileCallback);

export type LocalDependencyProbeCode =
  | "lmstudio_unreachable"
  | "comfyui_unreachable"
  | "ffmpeg_not_found";

export type LocalDependencyProbeResult =
  | { ok: true }
  | { ok: false; code: LocalDependencyProbeCode };

export type LocalDependencyProbeOptions = {
  lmstudioBaseUrl?: string;
  comfyuiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  runCommand?: (command: string, args: string[]) => Promise<unknown>;
};

const DEFAULT_LMSTUDIO_BASE_URL = "http://127.0.0.1:1234/v1";
const DEFAULT_COMFYUI_BASE_URL = "http://127.0.0.1:8188";

function endpointUrl(baseUrl: string, path: string): string {
  return new URL(path, `${baseUrl.replace(/\/$/, "")}/`).toString();
}

async function probeEndpoint(
  baseUrl: string,
  path: string,
  code: Extract<LocalDependencyProbeCode, "lmstudio_unreachable" | "comfyui_unreachable">,
  fetchImpl: typeof fetch,
): Promise<LocalDependencyProbeResult> {
  try {
    const response = await fetchImpl(endpointUrl(baseUrl, path), {
      method: "GET",
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return { ok: false, code };
    return { ok: true };
  } catch {
    return { ok: false, code };
  }
}

/** Probes local runtime dependencies once; failures are deterministic and never retried. */
export async function probeLocalDependencies(options: LocalDependencyProbeOptions = {}): Promise<{
  lmstudio: LocalDependencyProbeResult;
  comfyui: LocalDependencyProbeResult;
  ffmpeg: LocalDependencyProbeResult;
}> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const runCommand =
    options.runCommand ??
    (async (command: string, args: string[]) => {
      await execFile(command, args, { windowsHide: true });
    });
  const [lmstudio, comfyui, ffmpeg] = await Promise.all([
    probeEndpoint(
      options.lmstudioBaseUrl ?? DEFAULT_LMSTUDIO_BASE_URL,
      "models",
      "lmstudio_unreachable",
      fetchImpl,
    ),
    probeEndpoint(
      options.comfyuiBaseUrl ?? DEFAULT_COMFYUI_BASE_URL,
      "system_stats",
      "comfyui_unreachable",
      fetchImpl,
    ),
    runCommand("ffmpeg", ["-version"])
      .then((): LocalDependencyProbeResult => ({ ok: true }))
      .catch((): LocalDependencyProbeResult => ({ ok: false, code: "ffmpeg_not_found" })),
  ]);
  return { lmstudio, comfyui, ffmpeg };
}

export type ConnectionModelKind = "text" | "image" | "video" | "tts";

export function providerForModelRef(
  kind: ConnectionModelKind,
  modelRef: string | null | undefined,
  configs: ProviderConfig[],
  defs: ProviderDef[],
): { def: ProviderDef; config: ProviderConfig } | null {
  const enabled = configs.filter((config) => config.enabled);
  const parsed = parseModelRef(modelRef);
  if (parsed.providerId) {
    const config = enabled.find((candidate) => candidate.providerId === parsed.providerId);
    const def = defs.find((candidate) => candidate.id === parsed.providerId);
    if (config && def?.models.some((model) => model.kind === kind)) return { def, config };
  }
  if (parsed.modelName) {
    for (const config of enabled) {
      const def = defs.find((candidate) => candidate.id === config.providerId);
      if (!def?.models.some((model) => model.kind === kind)) continue;
      const knownModel = def.models.some(
        (model) => model.kind === kind && model.modelName === parsed.modelName,
      );
      const enabledModel = config.enabledModels.includes(parsed.modelName);
      if (knownModel || enabledModel) return { def, config };
    }
  }
  return firstEnabledProvider(kind, enabled, defs);
}

function firstEnabledProvider(
  kind: ConnectionModelKind,
  enabled: ProviderConfig[],
  defs: ProviderDef[],
): { def: ProviderDef; config: ProviderConfig } | null {
  for (const config of enabled) {
    const def = defs.find((candidate) => candidate.id === config.providerId);
    if (def?.models.some((model) => model.kind === kind)) return { def, config };
  }
  return null;
}

function parseModelRef(modelRef: string | null | undefined): {
  providerId: string | null;
  modelName: string | null;
} {
  if (!modelRef) return { providerId: null, modelName: null };
  const index = modelRef.indexOf("::");
  if (index === -1) return { providerId: null, modelName: modelRef };
  return {
    providerId: modelRef.slice(0, index) || null,
    modelName: modelRef.slice(index + 2) || null,
  };
}
