/**
 * 生成媒体的本地对象存储：provider 产出的图片、视频、音频都落到这里，运行时不再依赖远端还在线。
 *
 * 布局：根目录 = `dataRoot()` 下的 `storage`（Data Root 的取值只由 `packages/db/src/dataRoot.ts` 决定，
 * 本模块不复述默认路径），下面按用途分七个分类目录——`images` 生成图、`videos` 生成片段、
 * `audio` 生成或绑定的音频、`intermediate` 保留的中间产物、`final` 剪辑与导出结果、`library` 音效素材库、
 * `preview_cache` 浏览器放不了的媒体的兼容预览副本（可随时重建）。
 * 库里的引用一律是 data-root 相对 ref（如 `storage/images/obj_xxx.png`），不是宿主绝对路径；
 * ref 与宿主路径的换算统一走 `toDataRef` / `materializeForProvider`。
 * 原子性：下载先写 `<最终名>.<临时 id>`，成功后 `rename` 成最终名，读者不会看到半个文件；
 * 落盘失败（含超限）会把临时文件删掉，不会留下半成品。
 * 失败语义：远端响应非 2xx 与 fetch 异常抛 `RemoteMediaDownloadError`（带分类）；超过 `MAX_GENERATED_MEDIA_BYTES` 抛 `ResourceBudgetError`（HTTP 413）。
 */
import { createHash } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  type MuvkaDb,
  dataRoot,
  materializeForProvider,
  normalizeStoredRef,
  toDataRef,
  writeBootstrapDataRoot,
} from "@muvka/db";
import { newId } from "@muvka/shared";
import { MAX_GENERATED_MEDIA_BYTES } from "@muvka/shared";
import { OutboundPolicyError, fetchWithOutboundPolicy } from "./outboundPolicy";
import { ResourceBudgetError, writeResponseToFile } from "./resourceBudget";

/**
 * 七个存储分类目录名，同时是 `/api/settings/storage` 展示与清理的分类口径。
 * `intermediate`/`final` 与生成产物的 `images`/`videos`/`audio` 分开，便于按阶段清理而不误删成片；
 * `library` 放用户上传与程序合成的音效素材，单列是为了清理 `audio` 时不误删素材库（D-413）。
 * `preview_cache` 只放可重建的兼容预览副本，单列让清理缓存不碰任何原始产物（D-1118）。
 */
export const STORAGE_CATEGORIES = [
  "images",
  "videos",
  "audio",
  "intermediate",
  "final",
  "library",
  "preview_cache",
] as const;

/** 存储分类名，取值只能是 {@link STORAGE_CATEGORIES} 里的一个。 */
export type StorageCategory = (typeof STORAGE_CATEGORIES)[number];

/** 存储根目录：`dataRoot()` 下的 `storage`。调用方拿它拼宿主路径时不要再假设别的相对位置。 */
export function defaultStorageRoot(): string {
  return join(dataRoot(), "storage");
}

/**
 * 存储根目录。`db` 参数已不参与计算，保留只是为了不动既有调用方签名。
 *
 * Legacy: 历史上根目录是 `settings` 表里的 `storage_root` 行（可被用户改到任意目录），
 * 现在只由 Data Root 决定；改根目录走 {@link setStorageRoot}。
 */
export function storageRoot(_db: MuvkaDb): string {
  return defaultStorageRoot();
}

/**
 * 校验 Data Root 候选目录的结果：通过时 `kind` 说明是完整库目录还是全新空目录；
 * 失败时带稳定 code，`root` 仍是 `resolve` 后的绝对路径，便于回显给用户。
 */
export type DataRootCandidate =
  | { ok: true; root: string; kind: "complete" | "empty" }
  | { ok: false; root: string; code: "inaccessible" | "not_directory" | "missing_database" };

/**
 * 切换 Data Root 之前的候选目录校验：通过后由 {@link setStorageRoot} 写进引导配置。
 *
 * 目录不存在会先创建（`recursive`）；有 `muvka.sqlite`（或改名前的 `markartland.sqlite`）视为完整库目录，
 * 空目录视为全新安装，其他情况（有文件但没有库）按 `missing_database` 拒绝——避免把用户的普通目录当成数据目录写坏。
 * 旧库文件名在这里仍然识别，是为了让用户选中旧数据目录后能交给启动迁移改名，不是运行期双读。
 * 任何 IO 异常统一归为 `inaccessible`；本函数不写引导配置，只做判定。
 */
export function validateDataRootCandidate(root: string): DataRootCandidate {
  const resolved = resolve(root.trim());
  try {
    if (!existsSync(resolved)) mkdirSync(resolved, { recursive: true });
    if (!statSync(resolved).isDirectory()) {
      return { ok: false, root: resolved, code: "not_directory" };
    }
    const entries = readdirSync(resolved);
    if (entries.includes("muvka.sqlite") || entries.includes("markartland.sqlite")) {
      return { ok: true, root: resolved, kind: "complete" };
    }
    if (entries.length === 0) {
      return { ok: true, root: resolved, kind: "empty" };
    }
    return { ok: false, root: resolved, code: "missing_database" };
  } catch {
    return { ok: false, root: resolved, code: "inaccessible" };
  }
}

/**
 * 把用户选定的根目录写进引导配置，返回解析后的绝对路径；校验不通过抛 `DataRootCandidate` 的 code。
 *
 * 空串回落到当前 `dataRoot()`（等于不改位置）。写入的是引导配置而不是数据库，所以随后所有
 * `dataRoot()` 调用都会切到新目录；但环境变量 `MUVKA_DATA_DIR` 优先级更高——它一旦设置，
 * 这次写入不会改变当前生效的 Data Root（见 `packages/db/src/dataRoot.ts`）。既有文件不会自动搬迁。
 */
export function setStorageRoot(_db: MuvkaDb, root: string): string {
  const candidate = validateDataRootCandidate(root.trim() || dataRoot());
  if (!candidate.ok) throw new Error(candidate.code);
  return writeBootstrapDataRoot(candidate.root);
}

/**
 * 取分类目录并建好它（新建时权限 0700），返回宿主绝对路径。
 * 目录已存在时不改权限，所以别把这里当权限修复入口。
 */
function categoryDir(db: MuvkaDb, category: StorageCategory): string {
  const dir = join(storageRoot(db), category);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** 允许落盘的 content-type → 扩展名映射；未命中时先看 URL 里的文件名，最后退到 `.bin`。 */
const EXT_BY_TYPE: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/mp4": ".m4a",
  "audio/ogg": ".ogg",
};

/**
 * 从 URL 猜文件扩展名：优先取 `?filename=` 参数（ComfyUI 的 `/view` 链接靠它带真实文件名），
 * 否则用 pathname 的后缀；没有后缀或 URL 解析失败返回 `undefined`，由调用方回退 `.bin`。
 */
function extFromUrl(url: string): string | undefined {
  try {
    const match = /filename=([^&]+)/.exec(url);
    const name = match?.[1] ? decodeURIComponent(match[1]) : new URL(url).pathname;
    return extname(name) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 生成物回传下载的超时预算。产物可能是一段几分钟的 H3 视频（几十 MB），而部署常经
 * Tailscale 中继慢速链路取回；出站策略默认 30 秒会把「已生成成功、正在回传」的大文件
 * 误判成失败。15 分钟与 ComfyUI 轮询预算（comfyClient.ts）对齐。
 */
const REMOTE_MEDIA_DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

/**
 * 远端下载失败的分类：恢复循环据此决定重查链接、退避重试还是放弃。
 * `link_expired` 链接过期或无权访问；`transient` 值得稍后重试；`rejected` 重试也不会好；
 * `too_large` 超过资源预算。
 */
export type RemoteDownloadFailureKind = "link_expired" | "transient" | "rejected" | "too_large";

/** 带分类的下载失败；`message` 保留原文（非 2xx 为 `Could not download generated asset (<status>)`）。 */
export class RemoteMediaDownloadError extends Error {
  readonly kind: RemoteDownloadFailureKind;
  readonly httpStatus?: number;

  constructor(
    kind: RemoteDownloadFailureKind,
    message: string,
    options: { httpStatus?: number; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "RemoteMediaDownloadError";
    this.kind = kind;
    if (options.httpStatus !== undefined) this.httpStatus = options.httpStatus;
  }
}

/**
 * HTTP 状态 / 异常 → 失败分类。401 / 403 / 404 / 410 是签名过期或撤销；408 / 425 / 429 / 5xx、
 * 网络错误与下载超时都当瞬时故障；其余 4xx（含意外的非 2xx）和出站策略拒绝重试无益；
 * 预算超限单列。纯函数，不知道调用方有没有取消——调用方 signal 中止由 `storeRemoteAsset`
 * 在分类之前原样抛出，不会进到这里。
 */
export function classifyRemoteDownloadFailure(input: {
  httpStatus?: number;
  error?: unknown;
}): RemoteDownloadFailureKind {
  if (input.error instanceof ResourceBudgetError) return "too_large";
  if (input.error instanceof OutboundPolicyError) return "rejected";
  const status = input.httpStatus;
  if (status === undefined) return "transient";
  if (status === 401 || status === 403 || status === 404 || status === 410) return "link_expired";
  if (status === 408 || status === 425 || status === 429 || status >= 500) return "transient";
  return "rejected";
}

/**
 * 把远端 URL 或 `data:` URL 下载进本地存储，返回 data-root 相对 ref。
 *
 * 已经是本地 ref 或宿主路径时原样返回（先过 `normalizeStoredRef` 归一化），重复调用不会重复下载。
 * 下载走 `fetchWithOutboundPolicy`（出站策略校验）并受 `MAX_GENERATED_MEDIA_BYTES` 限制；
 * 响应非 2xx 与 fetch 异常包成 {@link RemoteMediaDownloadError}（消息保留原文）；超限仍抛
 * `ResourceBudgetError`；调用方 `signal` 中止的异常原样抛出。任何一种都不会留下半成品文件。
 * `signal` 取消与 `allowedPrivateOrigins` 私有源白名单直接透传给出站策略。
 */
export async function storeRemoteAsset(
  db: MuvkaDb,
  url: string,
  category: StorageCategory,
  signal?: AbortSignal,
  allowedPrivateOrigins: string[] = [],
): Promise<string> {
  if (!/^https?:|^data:/i.test(url)) return normalizeStoredRef(url) ?? url;
  let res: Response;
  try {
    res = await fetchWithOutboundPolicy(url, {
      purpose: "remote_media",
      signal,
      allowedPrivateOrigins,
      timeoutMs: REMOTE_MEDIA_DOWNLOAD_TIMEOUT_MS,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new RemoteMediaDownloadError(
      classifyRemoteDownloadFailure({ error }),
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new RemoteMediaDownloadError(
      classifyRemoteDownloadFailure({ httpStatus: res.status }),
      `Could not download generated asset (${res.status})`,
      { httpStatus: res.status },
    );
  }
  const contentType = res.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
  const ext = EXT_BY_TYPE[contentType] ?? extFromUrl(url) ?? ".bin";
  const file = join(categoryDir(db, category), `${newId("obj")}${ext}`);
  const temporary = `${file}.${newId("tmp")}`;
  await writeResponseToFile(res, temporary, MAX_GENERATED_MEDIA_BYTES, "generated_media");
  renameSync(temporary, file);
  return toDataRef(file);
}

/**
 * 把已在内存里的字节写进本地存储（例如同步 TTS 的响应体），返回 data-root 相对 ref。
 *
 * 超过 `MAX_GENERATED_MEDIA_BYTES` 直接抛 `ResourceBudgetError`，不做截断；
 * 扩展名按 content-type 查表，未知类型落 `.bin`。文件权限 0600。
 */
export function storeBytes(
  db: MuvkaDb,
  bytes: Uint8Array,
  category: StorageCategory,
  contentType: string,
): string {
  if (bytes.byteLength > MAX_GENERATED_MEDIA_BYTES) {
    throw new ResourceBudgetError("generated_media", MAX_GENERATED_MEDIA_BYTES);
  }
  const ext = EXT_BY_TYPE[contentType.split(";")[0]?.trim() ?? ""] ?? ".bin";
  const file = join(categoryDir(db, category), `${newId("obj")}${ext}`);
  writeFileSync(file, Buffer.from(bytes), { mode: 0o600 });
  return toDataRef(file);
}

/**
 * 把本地可读流写进存储（例如项目包里的媒体条目），边写边算 sha256，返回 ref、哈希与字节数。
 *
 * 先写 `<最终名>.<临时 id>` 再 `rename`，读者看不到半个文件；文件权限 0600。
 * 超过 `options.maxBytes`（缺省 `MAX_GENERATED_MEDIA_BYTES`）抛 `ResourceBudgetError`；
 * `options.signal` 中止时原样抛出（`AbortError`）；任何失败都会删掉临时文件。
 */
export async function storeLocalStream(
  db: MuvkaDb,
  stream: Readable,
  category: StorageCategory,
  mediaType: string,
  options: { maxBytes?: number; signal?: AbortSignal } = {},
): Promise<{ ref: string; sha256: string; byteLength: number }> {
  const maxBytes = options.maxBytes ?? MAX_GENERATED_MEDIA_BYTES;
  const ext = EXT_BY_TYPE[mediaType.split(";")[0]?.trim() ?? ""] ?? ".bin";
  const file = join(categoryDir(db, category), `${newId("obj")}${ext}`);
  const temporary = `${file}.${newId("tmp")}`;
  const hash = createHash("sha256");
  let total = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        callback(new ResourceBudgetError("generated_media", maxBytes));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      stream,
      meter,
      createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
      options.signal ? { signal: options.signal } : {},
    );
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  renameSync(temporary, file);
  return { ref: toDataRef(file), sha256: hash.digest("hex"), byteLength: total };
}

/**
 * 删掉一份刚暂存、但数据库行被复用时丢弃（或写库失败）的存储对象。
 *
 * 只允许删 `defaultStorageRoot()` 下的文件：远端/data/blob 引用直接跳过，
 * 解析后落在存储根之外的路径也跳过，避免误删用户别处的文件。删除是尽力而为，
 * 失败静默——数据库行才是权威，留一个孤儿文件不会让界面显示错误。
 */
export function discardStoredFile(ref: string): void {
  if (/^(https?:|data:|blob:)/i.test(ref)) return;
  try {
    const full = resolve(materializeForProvider(ref));
    const root = resolve(defaultStorageRoot());
    const rel = relative(root, full);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) return;
    rmSync(full, { force: true });
  } catch {
    // 清理是尽力而为；源数据库行仍是权威。
  }
}

/** 一个存储分类的占用统计：`files` 是文件数，`bytes` 是总字节数。 */
export interface CategoryStat {
  /** 分类目录名。 */
  category: StorageCategory;
  /** 该分类下的文件数（递归子目录）。 */
  files: number;
  /** 该分类下所有文件的字节数之和。 */
  bytes: number;
}

/**
 * 递归统计目录里的文件数与字节数，目录不存在返回 0。
 * 符号链接不计入（`Dirent` 既不算文件也不算目录），所以链接指向的外部大文件不会污染统计。
 */
function statDir(dir: string): { files: number; bytes: number } {
  if (!existsSync(dir)) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const sub = statDir(join(dir, entry.name));
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      files += 1;
      bytes += statSync(join(dir, entry.name)).size;
    }
  }
  return { files, bytes };
}

/**
 * 统计各分类目录的占用，供设置页展示。
 *
 * 返回的 `root` 是 Data Root 本身（不是 `storage` 目录），设置页用它显示数据位置；
 * 只读，不创建目录，缺失的分类按 0 计。
 */
export function storageStats(db: MuvkaDb): { root: string; categories: CategoryStat[] } {
  const root = dataRoot();
  const storage = storageRoot(db);
  return {
    root,
    categories: STORAGE_CATEGORIES.map((category) => ({
      category,
      ...statDir(join(storage, category)),
    })),
  };
}

/**
 * 清空一个分类目录里的全部内容，目录本身保留；目录不存在时直接返回。
 *
 * 只删文件、不动数据库行：设置页的「清理存储」路由清完会调用 `reconcileAllAssets`，
 * 把指向已删文件的资产行重置为未生成；对账范围只有资产与衍生资产，分镜图、视频候选等
 * 不在其中，其他调用方若不配对应的对账步骤就会留下指向缺失文件的引用。
 */
export function clearCategory(db: MuvkaDb, category: StorageCategory): void {
  const dir = join(storageRoot(db), category);
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    rmSync(join(dir, entry), { recursive: true, force: true });
  }
}

/**
 * 媒体路由允许读取的根目录列表（Data Root 与存储根），已 `realpath`，用于前缀比较。
 *
 * 目录还不存在时跳过而不是失败：首次启动时存储目录尚未创建，不该因此拒绝所有媒体请求。
 * 返回宿主绝对路径，交给 `resolveLocalMedia` 与 realpath 后的文件路径做比较。
 */
export function allowedMediaRoots(db: MuvkaDb): string[] {
  const roots = new Set<string>();
  for (const r of [dataRoot(), storageRoot(db)]) {
    try {
      roots.add(realpathSync(resolve(r)));
    } catch {
      // 目录还没创建，跳过。
    }
  }
  return [...roots];
}

/**
 * 这个存储引用是否指向一个已经不存在的本地文件：用于资产对账与导出前的可用性检查。
 *
 * 空值返回 false（没引用不算缺失）；远端/data/blob 引用返回 false（不是本地文件，不归本函数追踪）。
 * 注意：非法引用（Data Root 之外的绝对路径）会让 `materializeForProvider` 抛错，本函数不吞这个错——
 * 调用方拿到的是异常而不是 true。
 */
export function isMissingLocalFile(path: string | null | undefined): boolean {
  if (!path) return false;
  if (/^(https?:|data:|blob:)/i.test(path)) return false; // 远端引用不归本地追踪
  return !existsSync(materializeForProvider(path));
}
