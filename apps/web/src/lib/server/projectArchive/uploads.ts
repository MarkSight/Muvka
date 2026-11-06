/**
 * 项目包分块上传暂存：把数 GB 的项目包拆成 ≤ 16 MiB 的块，经 multipart 分次送到 Data Root 的 `imports/` 下。
 *
 * 为什么分块：写请求体上限（`API_MUTATION_MAX_BYTES`，32 MiB）是 middleware 层的安全边界，
 * 项目包远超它；分块让每次请求都落在现有边界内，不需要放宽边界（设计 D-1111）。
 * 暂存布局：`dataPath("imports", uploadId)` 下 `upload.json`（元数据与已收块）与 `archive.part`（按偏移写入）。
 * 这是 Data Root 下的运行期暂存，不进存储分类；commit 后文件改名为
 * `dataPath("imports", projectId, "archive.zip")` 交给导入任务。
 * 隔离：上传归属 `userId`，别人的上传一律表现为 `not_found`，不泄漏它是否存在；uploadId 只接受安全字符。
 * 不变量：
 *   1. 每块长度必须等于期望值（末块是剩余字节数），长度不符拒绝，不写入；
 *   2. 同一块重复上传按偏移覆盖，结果幂等，`received` 只记一次；
 *   3. 全部块到齐且 `archive.part` 大小等于声明大小才算完整；
 *   4. 本模块不解析包内容。
 * 失败不抛给调用方：返回 `{ ok: false, code }`，路由按 code 映射状态码。
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dataPath, dataRoot } from "@muvka/db";
import { newId } from "@muvka/shared";
import { PROJECT_ARCHIVE_MAX_BYTES } from "./manifest";

/** 项目包体积上限，单位 bytes（8 GiB）；从 manifest 复用常量并重导出。 */
export { PROJECT_ARCHIVE_MAX_BYTES };
/** 单块字节数（16 MiB），低于写请求体上限，留出 multipart 开销。 */
export const PROJECT_ARCHIVE_UPLOAD_CHUNK_BYTES = 16 * 1024 * 1024;
/** 超过这个时长仍未完成的上传会在同一用户下一次建上传时被清掉（24 h）。 */
const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000;
/** 导入需要约 2 倍包体积的磁盘（暂存 + 解出的媒体），外加固定余量（1 GiB）。 */
const DISK_RESERVE_BYTES = 1024 * 1024 * 1024;
/** uploadId 只接受 `newId` 产出的字符集，防止路径穿越。 */
const UPLOAD_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export type UploadFailureCode =
  | "invalid_input"
  | "not_found"
  | "archive_too_large"
  | "archive_disk_space"
  | "chunk_length_mismatch"
  | "upload_incomplete";

/** 失败码对应的 HTTP 状态；四个上传路由共用，保证同一个 code 在各处映射一致。 */
export const UPLOAD_FAILURE_STATUS: Record<UploadFailureCode, number> = {
  invalid_input: 400,
  chunk_length_mismatch: 400,
  not_found: 404,
  upload_incomplete: 409,
  archive_too_large: 413,
  archive_disk_space: 507,
};

export type UploadResult<T> = { ok: true; value: T } | { ok: false; code: UploadFailureCode };

interface UploadMeta {
  userId: string;
  fileName: string;
  byteLength: number;
  chunkBytes: number;
  /** 已收到的块序号，升序、不重复。 */
  received: number[];
  createdAt: number;
}

export interface UploadStatus {
  uploadId: string;
  byteLength: number;
  chunkBytes: number;
  chunkCount: number;
  received: number[];
}

const fail = (code: UploadFailureCode): { ok: false; code: UploadFailureCode } => ({
  ok: false,
  code,
});

function uploadDir(uploadId: string): string {
  return dataPath("imports", uploadId);
}

function chunkCountOf(meta: Pick<UploadMeta, "byteLength" | "chunkBytes">): number {
  return Math.ceil(meta.byteLength / meta.chunkBytes);
}

function readMeta(uploadId: string): UploadMeta | null {
  if (!UPLOAD_ID_PATTERN.test(uploadId)) return null;
  try {
    const parsed = JSON.parse(
      readFileSync(`${uploadDir(uploadId)}/upload.json`, "utf8"),
    ) as Partial<UploadMeta>;
    if (
      typeof parsed.userId !== "string" ||
      typeof parsed.fileName !== "string" ||
      typeof parsed.byteLength !== "number" ||
      typeof parsed.chunkBytes !== "number" ||
      !Array.isArray(parsed.received) ||
      typeof parsed.createdAt !== "number"
    ) {
      return null;
    }
    return parsed as UploadMeta;
  } catch {
    return null;
  }
}

/** 先写临时文件再改名，进程中断时 `upload.json` 不会停在半截。 */
function writeMeta(uploadId: string, meta: UploadMeta): void {
  const path = `${uploadDir(uploadId)}/upload.json`;
  writeFileSync(`${path}.tmp`, JSON.stringify(meta), "utf8");
  renameSync(`${path}.tmp`, path);
}

/** 取归属当前用户的上传元数据；不存在、非本人、id 非法都当 `not_found`。 */
function ownedMeta(userId: string, uploadId: string): UploadMeta | null {
  const meta = readMeta(uploadId);
  return meta && meta.userId === userId ? meta : null;
}

/** Data Root 所在卷的可用字节；读不到时按 0 处理（宁可拒绝也不在不明空间上写大文件）。 */
function availableDiskBytes(): number {
  try {
    const stat = statfsSync(dataRoot());
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return 0;
  }
}

/** 删掉该用户超过 24 h 仍未完成的上传暂存；别人的上传与无法解析的目录不动。 */
function removeStaleUploads(userId: string, nowMs: number): void {
  const root = dataPath("imports");
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const meta = readMeta(entry.name);
    if (meta && meta.userId === userId && nowMs - meta.createdAt > STALE_UPLOAD_MS) {
      rmSync(uploadDir(entry.name), { recursive: true, force: true });
    }
  }
}

/** 建一个上传：校验体积与磁盘空间，清本人过期暂存，落 `upload.json` 与空的 `archive.part`。 */
export function createUpload(input: {
  userId: string;
  fileName: string;
  byteLength: number;
  now?: number;
}): UploadResult<UploadStatus> {
  const fileName = input.fileName.trim();
  if (!fileName || !Number.isInteger(input.byteLength) || input.byteLength <= 0) {
    return fail("invalid_input");
  }
  if (input.byteLength > PROJECT_ARCHIVE_MAX_BYTES) return fail("archive_too_large");
  if (availableDiskBytes() < input.byteLength * 2 + DISK_RESERVE_BYTES) {
    return fail("archive_disk_space");
  }
  const nowMs = input.now ?? Date.now();
  removeStaleUploads(input.userId, nowMs);
  const uploadId = newId("upl");
  const meta: UploadMeta = {
    userId: input.userId,
    fileName,
    byteLength: input.byteLength,
    chunkBytes: PROJECT_ARCHIVE_UPLOAD_CHUNK_BYTES,
    received: [],
    createdAt: nowMs,
  };
  mkdirSync(uploadDir(uploadId), { recursive: true });
  writeFileSync(`${uploadDir(uploadId)}/archive.part`, "");
  writeMeta(uploadId, meta);
  return { ok: true, value: statusOf(uploadId, meta) };
}

function statusOf(uploadId: string, meta: UploadMeta): UploadStatus {
  return {
    uploadId,
    byteLength: meta.byteLength,
    chunkBytes: meta.chunkBytes,
    chunkCount: chunkCountOf(meta),
    received: [...meta.received],
  };
}

/** 断点续传用：已收到哪些块。 */
export function getUploadStatus(userId: string, uploadId: string): UploadResult<UploadStatus> {
  const meta = ownedMeta(userId, uploadId);
  return meta ? { ok: true, value: statusOf(uploadId, meta) } : fail("not_found");
}

/**
 * 收一块：按 `index × chunkBytes` 定位写入，长度必须等于期望值（末块是剩余字节数）。
 * 同一块重复上传覆盖写，`received` 里只留一份。
 */
export function receiveUploadChunk(input: {
  userId: string;
  uploadId: string;
  index: number;
  bytes: Uint8Array;
}): UploadResult<{ received: number[] }> {
  const meta = ownedMeta(input.userId, input.uploadId);
  if (!meta) return fail("not_found");
  const chunkCount = chunkCountOf(meta);
  if (!Number.isInteger(input.index) || input.index < 0 || input.index >= chunkCount) {
    return fail("invalid_input");
  }
  const offset = input.index * meta.chunkBytes;
  const expected = Math.min(meta.chunkBytes, meta.byteLength - offset);
  if (input.bytes.byteLength !== expected) return fail("chunk_length_mismatch");
  const fd = openSync(`${uploadDir(input.uploadId)}/archive.part`, "r+");
  try {
    let written = 0;
    while (written < expected) {
      written += writeSync(fd, input.bytes, written, expected - written, offset + written);
    }
  } finally {
    closeSync(fd);
  }
  if (!meta.received.includes(input.index)) {
    meta.received = [...meta.received, input.index].sort((left, right) => left - right);
    writeMeta(input.uploadId, meta);
  }
  return { ok: true, value: { received: [...meta.received] } };
}

/** 删暂存目录；幂等，非本人的上传返回 `not_found`。 */
export function deleteUpload(userId: string, uploadId: string): UploadResult<true> {
  if (!ownedMeta(userId, uploadId)) return fail("not_found");
  rmSync(uploadDir(uploadId), { recursive: true, force: true });
  return { ok: true, value: true };
}

/** 全部块到齐且 `archive.part` 大小一致才算完整；否则 `upload_incomplete`。 */
export function assertUploadComplete(userId: string, uploadId: string): UploadResult<UploadStatus> {
  const meta = ownedMeta(userId, uploadId);
  if (!meta) return fail("not_found");
  const complete = meta.received.length === chunkCountOf(meta);
  let sizeMatches = false;
  try {
    sizeMatches = statSync(`${uploadDir(uploadId)}/archive.part`).size === meta.byteLength;
  } catch {
    sizeMatches = false;
  }
  return complete && sizeMatches
    ? { ok: true, value: statusOf(uploadId, meta) }
    : fail("upload_incomplete");
}

/**
 * 把完整的暂存文件改名为 `imports/<projectId>/archive.zip` 并删掉暂存目录，返回新位置。
 * 先过 {@link assertUploadComplete}，不完整不动文件。
 */
export function finalizeUpload(input: {
  userId: string;
  uploadId: string;
  projectId: string;
}): UploadResult<{ archivePath: string; fileName: string; byteLength: number }> {
  const complete = assertUploadComplete(input.userId, input.uploadId);
  if (!complete.ok) return complete;
  const meta = readMeta(input.uploadId);
  if (!meta || !UPLOAD_ID_PATTERN.test(input.projectId)) return fail("invalid_input");
  const target = dataPath("imports", input.projectId);
  mkdirSync(target, { recursive: true });
  const archivePath = `${target}/archive.zip`;
  renameSync(`${uploadDir(input.uploadId)}/archive.part`, archivePath);
  rmSync(uploadDir(input.uploadId), { recursive: true, force: true });
  return { ok: true, value: { archivePath, fileName: meta.fileName, byteLength: meta.byteLength } };
}
