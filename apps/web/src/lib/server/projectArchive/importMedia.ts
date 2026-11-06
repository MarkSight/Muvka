/**
 * 项目包媒体登记（D-1112 第 3 步）：把包内（或克隆源）的媒体字节登记成目标 owner 的媒体版本，
 * 产出 `refMap`（旧 data ref → 新 data ref）与 `versionMap`（旧版本 id → 新版本 id）供行重映射使用。
 *
 * 数据通道：
 * - 包来源 `registerArchiveMedia`：`openEntryStream` → `storeLocalStream`（边写边算哈希）→ 文件头签名核验
 *   → `materializeMediaVersion`；命中去重时删掉刚写的文件，复用既有版本。
 * - 克隆来源 `registerCloneMedia`：不复制字节；同 owner 已有该 data ref 的版本行直接复用，否则对既有文件
 *   算哈希后以**既有 data ref** 登记版本（共享文件的安全由彻底删除的「版本持有者保留」规则保证）。
 * 不变量：不信清单——声明的 mediaType 必须与文件头一致、字节数必须与清单一致，否则 `archive_media_corrupt`
 * 并删文件；不写业务行与成员关系（写入事务归导入编排）；存储分类按 mediaKind 取既有分类，不新增。
 */
import { createHash } from "node:crypto";
import { closeSync, createReadStream, existsSync, openSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";
import {
  type MuvkaDb,
  materializeForProvider,
  mediaAssetVersions,
  normalizeStoredRef,
} from "@muvka/db";
import { and, eq } from "drizzle-orm";
import { materializeMediaVersion } from "../dataObjects/mediaVersionCommands";
import { matchesDeclaredMediaType } from "../mediaSignature";
import { type StorageCategory, discardStoredFile, storeLocalStream } from "../storage";
import type { ZipArchiveReader } from "../zipArchiveReader";
import { ProjectImportError } from "./importErrors";
import type { ProjectArchiveManifest } from "./manifest";

type ManifestMedia = ProjectArchiveManifest["media"][number];

/** 媒体登记结果：映射 + 计数。 */
export interface ArchiveMediaRegistration {
  /** 旧 data ref → 新 data ref。 */
  refMap: Map<string, string>;
  /** 旧媒体版本 id → 新媒体版本 id。 */
  versionMap: Map<string, string>;
  /** 新插入的版本行数。 */
  registered: number;
  /** 命中去重、复用既有版本的条目数。 */
  reused: number;
  /** 克隆来源下，既有文件已不存在的旧 ref。 */
  missing: string[];
}

/** 读签名所需的文件头字节数（覆盖 webp 偏移 8～11、`ftyp` 偏移 4～7）。 */
const SIGNATURE_BYTES = 32;

const CATEGORY_BY_KIND: Record<ManifestMedia["mediaKind"], StorageCategory> = {
  image: "images",
  video: "videos",
  audio: "audio",
};

function emptyRegistration(): ArchiveMediaRegistration {
  return { refMap: new Map(), versionMap: new Map(), registered: 0, reused: 0, missing: [] };
}

function readHeader(ref: string): Buffer {
  const fd = openSync(materializeForProvider(ref), "r");
  try {
    const header = Buffer.alloc(SIGNATURE_BYTES);
    const read = readSync(fd, header, 0, SIGNATURE_BYTES, 0);
    return header.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

function metaFields(entry: ManifestMedia) {
  const meta = entry.meta;
  return {
    width: meta?.width ?? null,
    height: meta?.height ?? null,
    durationMs: meta?.durationMs ?? null,
    fps: meta?.fps ?? null,
    audioCodec: meta?.audioCodec ?? null,
    audioSampleRateHz: meta?.audioSampleRateHz ?? null,
    audioChannels: meta?.audioChannels ?? null,
  };
}

/** 包内条目名形如 `media/<n>-<basename>`，还原成上传时的展示名。 */
function displayNameOf(entry: ManifestMedia): string | null {
  const name = basename(entry.entry).replace(/^\d+-/, "");
  return name || null;
}

/**
 * 登记包内全部媒体条目。条目按清单顺序逐个处理；任何一个失败立即抛出（已登记的版本留给媒体 GC）。
 * `signal` 中止时原样抛出，不留新写的文件。
 */
export async function registerArchiveMedia(
  db: MuvkaDb,
  reader: ZipArchiveReader,
  manifest: ProjectArchiveManifest,
  options: { ownerUserId: string; signal?: AbortSignal },
): Promise<ArchiveMediaRegistration> {
  const out = emptyRegistration();
  const signalOption = options.signal ? { signal: options.signal } : {};
  for (const entry of manifest.media) {
    options.signal?.throwIfAborted();
    const stored = await storeLocalStream(
      db,
      reader.openEntryStream(entry.entry, signalOption),
      CATEGORY_BY_KIND[entry.mediaKind],
      entry.mediaType,
      signalOption,
    );
    if (
      stored.byteLength !== entry.byteLength ||
      !matchesDeclaredMediaType(readHeader(stored.ref), entry.mediaType)
    ) {
      discardStoredFile(stored.ref);
      throw new ProjectImportError("archive_media_corrupt", entry.entry);
    }
    let version: ReturnType<typeof materializeMediaVersion>;
    try {
      version = materializeMediaVersion(db, {
        ownerUserId: options.ownerUserId,
        dataRef: stored.ref,
        sha256: stored.sha256,
        byteLength: stored.byteLength,
        mediaKind: entry.mediaKind,
        mediaType: entry.mediaType,
        displayName: displayNameOf(entry),
        ...metaFields(entry),
      });
    } catch (error) {
      discardStoredFile(stored.ref);
      throw error;
    }
    if (version.reused) {
      discardStoredFile(stored.ref);
      out.reused += 1;
    } else {
      out.registered += 1;
    }
    for (const oldRef of entry.refs) out.refMap.set(oldRef, version.dataRef);
    for (const oldVersionId of entry.versionIds) out.versionMap.set(oldVersionId, version.id);
  }
  return out;
}

async function sha256OfFile(ref: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(materializeForProvider(ref))) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

function normalizedRef(ref: string): string | null {
  try {
    return normalizeStoredRef(ref);
  } catch {
    return null;
  }
}

/**
 * 登记克隆源的媒体：不复制字节。同 owner 已有该 data ref 的版本行直接复用；
 * 否则对既有文件计算 sha256 后以既有 data ref 登记版本。既有文件已不存在的旧 ref 进 `missing`、不进映射。
 * 清单里同一份字节的多个 ref / 版本 id 全部映射到同一个版本。
 * `sourceProjectId` 只用于调用方与诊断对齐，登记本身只看文件与版本行。
 */
export async function registerCloneMedia(
  db: MuvkaDb,
  manifest: ProjectArchiveManifest,
  options: { ownerUserId: string; sourceProjectId: string },
): Promise<ArchiveMediaRegistration> {
  const out = emptyRegistration();
  for (const entry of manifest.media) {
    let versionId: string | undefined;
    let entryReused = false;
    for (const oldRef of entry.refs) {
      const ref = normalizedRef(oldRef);
      if (!ref || !existsSync(materializeForProvider(ref))) {
        out.missing.push(oldRef);
        continue;
      }
      const existing = db
        .select()
        .from(mediaAssetVersions)
        .where(
          and(
            eq(mediaAssetVersions.ownerUserId, options.ownerUserId),
            eq(mediaAssetVersions.dataRef, ref),
          ),
        )
        .get();
      let row: { id: string; dataRef: string };
      if (existing) {
        row = existing;
        entryReused = true;
      } else {
        const version = materializeMediaVersion(db, {
          ownerUserId: options.ownerUserId,
          dataRef: ref,
          sha256: await sha256OfFile(ref),
          byteLength: statSync(materializeForProvider(ref)).size,
          mediaKind: entry.mediaKind,
          mediaType: entry.mediaType,
          displayName: displayNameOf(entry),
          ...metaFields(entry),
        });
        row = version;
        if (version.reused) entryReused = true;
      }
      versionId ??= row.id;
      out.refMap.set(oldRef, row.dataRef);
    }
    if (versionId === undefined) continue;
    for (const oldVersionId of entry.versionIds) out.versionMap.set(oldVersionId, versionId);
    if (entryReused) out.reused += 1;
    else out.registered += 1;
  }
  return out;
}
