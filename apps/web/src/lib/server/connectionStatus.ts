/**
 * 本机依赖探测（LM Studio / ComfyUI / ffmpeg）与模型引用到连接的归属解析。
 *
 * 数据通道：调用方（如 `/api/status/connections`）把已按用户折叠过层级的 `configs` 和可见定义传进来，
 * 本模块只做选择，不查库、不发请求。
 * 边界：探测带 3s 超时、不重试、不缓存；状态灯的缓存与陈旧刷新在 `healthCache.ts`。
 * 不变量：解析只在已启用的连接里选，且只选提供目标 kind 的定义。
 */
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { BUILTIN_PROVIDERS } from "@muvka/providers";
import type { ProviderConfig, ProviderDef } from "@muvka/shared";

const execFile = promisify(execFileCallback);

/** 本机依赖探测的失败码：lmstudio/comfyui 是 HTTP 探测失败，ffmpeg 是命令不可用。 */
export type LocalDependencyProbeCode =
  | "lmstudio_unreachable"
  | "comfyui_unreachable"
  | "ffmpeg_not_found";

/** 一次探测的结果；`ok: false` 时 `code` 说明是哪个依赖、哪种失败。 */
export type LocalDependencyProbeResult =
  | { ok: true }
  | { ok: false; code: LocalDependencyProbeCode };

/** 探测入参；测试用来替换真实网络与进程调用，生产走默认实现。 */
export type LocalDependencyProbeOptions = {
  lmstudioBaseUrl?: string;
  comfyuiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  runCommand?: (command: string, args: string[]) => Promise<unknown>;
};

// LM Studio 与 ComfyUI 的出厂监听地址（ComfyUI 指向 studio 生产网关）。
const DEFAULT_LMSTUDIO_BASE_URL = "http://127.0.0.1:1234/v1";
// 探针跟随供应商目录，避免设置页和实际生成连接到不同的旧端口。
const DEFAULT_COMFYUI_BASE_URL =
  BUILTIN_PROVIDERS.find((provider) => provider.id === "comfyui")?.endpoints.baseUrl ?? "";

/** 按 baseUrl 拼出某个相对路径的绝对 URL；baseUrl 末尾有没有斜杠都能拼对。 */
function endpointUrl(baseUrl: string, path: string): string {
  return new URL(path, `${baseUrl.replace(/\/$/, "")}/`).toString();
}

/**
 * 对本地服务发一次 GET：非 2xx 与抛错都算不可达，3s 超时。
 *
 * 失败是确定性的——探测不做重试，避免用户点一下要等很久；恢复靠用户重试。
 */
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

/** 同时探测三项本地依赖；单项失败不影响其余两项的结论，探测结果不重试。 */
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

/** 状态灯要显示的模型类型（不含 agent，agent 用 text）。 */
export type ConnectionModelKind = "text" | "image" | "video" | "tts";

/**
 * 把一条模型引用落到「哪条已启用连接提供它」，用于状态灯的 provider 归属。
 *
 * 命中顺序：引用带 providerId 且该定义确实提供这类模型 → 按模型名在已启用连接里找
 * （定义里声明过或连接自己启用的都算）→ 第一个提供该 kind 的已启用连接。都不命中返回 null。
 * 传进来的 `configs` 应已按用户做过层级折叠（个人连接 → 系统连接）。
 */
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

/** 按传入顺序取第一个提供该 kind 模型的已启用连接；`configs` 顺序即优先级。 */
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

/**
 * 拆开 `providerId::modelName`。
 *
 * 没有分隔符时整串按模型名算（旧数据只存模型名）；分隔符任一侧为空则那一侧为 null，
 * 所以 `lmstudio::` 与 `::x` 都不会被当成合法引用。
 */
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
