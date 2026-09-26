/**
 * provider 模型清单发现的缓存：把 `/models` 一类远端发现结果按「范围 + 凭证指纹」存进 settings 表，
 * 免得每次打开设置页都打一次远端。
 *
 * 数据通道：发现路由 → `cachedModelDiscovery` → `settings` 表的一行（key 前缀 `model_discovery:`）
 * → 下一次同 key 的读取。
 * 不变量：缓存 key 必须绑定 owner 范围与凭证指纹（`modelDiscoveryCacheKey`），两个用户用同一个
 *   provider 也不能互相读到对方的清单；只缓存含远端结果的清单，纯本地探测结果不落库。
 * 边界：缓存过期或内容坏掉就当没缓存，重新发现；错误映射保持稳定 code 给界面展示。
 */
import { createHash } from "node:crypto";
import { type MarkArtLandDb, settings } from "@markartland/db";
import { ModelDiscoveryError, type ModelDiscoveryFailureCode } from "@markartland/providers";
import type { DiscoveredProviderModel } from "@markartland/providers";
import type { ModelKind, ProviderConfig, ProviderDef } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

interface CachedModelsPayload {
  /** 写入时刻（epoch ms），用于 TTL 判断。 */
  updatedAt: number;
  models: DiscoveredProviderModel[];
}

const SETTINGS_PREFIX = "model_discovery:";
/** 发现的模型清单 15 分钟内视为新鲜，过期后下一次读取重新拉取。 */
export const MODEL_DISCOVERY_CACHE_TTL_MS = 15 * 60 * 1000;

/**
 * 一条发现结果的缓存 key：绑定所属范围（`system` 或用户 id）、配置行 id，以及
 * baseURL + 凭证材料的指纹，所以同一 provider 的两个用户永远不会读到彼此的清单，凭证一改自然
 * 落到冷 key（D-004）。
 *
 * `definitionToken` 另外绑定定义声明（D-007）：改了定义的模型或传输方式后，不能再返回旧清单。
 * 它是内部修订号/计数器，不是凭证材料。
 */
export function modelDiscoveryCacheKey(
  def: ProviderDef,
  config: ProviderConfig | null | undefined,
  kind: ModelKind,
  scope: string,
  definitionToken?: string,
): string {
  const baseUrl = config?.inputValues.baseUrl || def.endpoints.baseUrl;
  const apiKey = config?.inputValues.apiKey ?? "";
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        providerId: def.id,
        kind,
        baseUrl,
        authHeader: def.endpoints.authHeader,
        authPrefix: def.endpoints.authPrefix,
        apiKey,
        // 内置定义没有修订号时当成稳定常量，避免无谓地把已有缓存变成孤儿。
        definition: definitionToken ?? "static",
      }),
    )
    .digest("hex");
  return `${def.id}:${kind}:${scope}:${config?.id ?? "none"}:${fingerprint}`;
}

/**
 * 读缓存，缺失或过期就调 `discover` 重新发现。
 *
 * `forceRefresh` 让用户主动刷新时跳过缓存（但仍然回写）。只有清单里含 `remote` 来源的条目才写入
 * 缓存——纯本地/离线结果写进去会把临时失败固化 15 分钟。发现抛错不缓存，原样抛给调用方。
 */
export async function cachedModelDiscovery(
  db: MarkArtLandDb,
  key: string,
  discover: () => Promise<DiscoveredProviderModel[]>,
  options: {
    forceRefresh?: boolean;
  } = {},
): Promise<DiscoveredProviderModel[]> {
  const settingsKey = `${SETTINGS_PREFIX}${key}`;
  const cached = options.forceRefresh ? null : readCachedModels(db, settingsKey);
  if (cached) {
    return cached;
  }

  const models = await discover();
  if (models.some((model) => model.source === "remote")) {
    writeCachedModels(db, settingsKey, {
      updatedAt: Date.now(),
      models,
    });
  }
  return models;
}

/** 把显式发现失败映射成界面能展示的稳定 HTTP 错误；不认识的错误原样抛，交给上层兜底。 */
export function discoveryFailureResponse(error: unknown): NextResponse {
  const code: ModelDiscoveryFailureCode | null =
    error instanceof ModelDiscoveryError ? error.code : null;
  if (code) {
    return NextResponse.json(
      { error: code, detail: error instanceof Error ? error.message : "" },
      { status: 502 },
    );
  }
  throw error;
}

/**
 * 读一条缓存；没有行、JSON 坏掉、结构不对或过期（TTL 是毫秒）都返回 null，交给调用方重新发现。
 * 这里刻意不删坏行：读写竞争下删行可能删掉别人刚写的新值，过期不读就够了。
 */
function readCachedModels(
  db: MarkArtLandDb,
  settingsKey: string,
): DiscoveredProviderModel[] | null {
  const row = db.select().from(settings).where(eq(settings.key, settingsKey)).get();
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as CachedModelsPayload;
    if (!Array.isArray(parsed.models)) return null;
    if (Date.now() - parsed.updatedAt > MODEL_DISCOVERY_CACHE_TTL_MS) return null;
    return parsed.models;
  } catch {
    return null;
  }
}

/** 写一条缓存；同 key 覆盖（`settings.key` 是主键）。 */
function writeCachedModels(
  db: MarkArtLandDb,
  settingsKey: string,
  payload: CachedModelsPayload,
): void {
  const value = JSON.stringify(payload);
  db.insert(settings)
    .values({ key: settingsKey, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } })
    .run();
}
