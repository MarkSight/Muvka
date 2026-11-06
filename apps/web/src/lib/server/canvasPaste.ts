/**
 * 画布粘贴媒体入项目的编排（D-1102）：字节核验 → 落盘 → 同一事务内建媒体版本、项目范围成员、
 * 本集挂载的资产行与画布位置。
 *
 * 数据通道：`canvas/paste` 路由（一次一个文件）→ 本模块 → `storeBytes` 落盘 → 同步事务内依次调用
 * `materializeMediaVersion`（按内容复用）→ `ensureScopeMembership`（项目作用域，来源 `canvas_paste`）→
 * `uniqueAssetName` + `createAsset` → `linkEpisodeAsset` → `mergeCanvasPositions`。全部写入委托既有命令，
 * 本模块不直接写任何表，也不复用跨项目复制的 `assets/import`。
 * 不变量：任一步失败整个事务回滚，暂存字节随之丢弃；命中复用的版本其字节归旧版本行所有，只丢弃本次
 * 刚落的那份重复字节。同一字节粘贴两次得到同一个媒体版本、两行资产（用户确实粘贴了两次）。
 */
import { createHash } from "node:crypto";
import { type MuvkaDb, type assets, scriptEpisodes } from "@muvka/db";
import { type UploadMediaKind, newId } from "@muvka/shared";
import { and, eq } from "drizzle-orm";
import { mergeCanvasPositions } from "./canvasNodes";
import { createAsset, linkEpisodeAsset, uniqueAssetName } from "./dataObjects/assetCommands";
import { resolveCreationScope } from "./dataObjects/creationThreadCommands";
import { ensureScopeMembership, materializeMediaVersion } from "./dataObjects/mediaVersionCommands";
import { matchesDeclaredMediaType } from "./mediaSignature";
import {
  UPLOAD_MIME_KIND,
  isValidUploadFilename,
  uploadLimitBytes,
  uploadStorageCategory,
} from "./mediaUploadPolicy";
import { API_MUTATION_MAX_BYTES } from "./requestSecurity";
import { discardStoredFile, storeBytes } from "./storage";

/** 图片粘贴时允许选择的资产类型；视频固定 `clip`，音频固定 `audio`。 */
export const CANVAS_PASTE_IMAGE_ASSET_TYPES = ["character", "scene", "prop"] as const;
export type CanvasPasteImageAssetType = (typeof CANVAS_PASTE_IMAGE_ASSET_TYPES)[number];

/** 粘贴失败的稳定码；路由原样返回，不透内部错误。 */
export type CanvasPasteFailureCode =
  | "not_found"
  | "invalid_filename"
  | "unsupported_mime"
  | "spoofed_mime"
  | "invalid_asset_type"
  | "file_too_large"
  | "storage_error";

export interface CanvasPasteInput {
  userId: string;
  projectId: string;
  episodeId: string;
  file: { name: string; type: string; bytes: Uint8Array };
  /** 图片必填；视频 / 音频忽略。 */
  assetType?: string;
  /** 文件名是剪贴板通用名时用的本地化基名（前端按当前语言随表单传）。 */
  baseName?: string;
  /** 世界坐标。 */
  position: { x: number; y: number };
}

export type CanvasPasteResult =
  | {
      ok: true;
      value: {
        nodeId: string;
        asset: typeof assets.$inferSelect;
        mediaVersionId: string;
        reusedVersion: boolean;
        positions: Record<string, { x: number; y: number }>;
      };
    }
  | { ok: false; code: CanvasPasteFailureCode };

/** 事务内抛出，用来回滚整个事务；只在本模块内部使用。 */
class PasteAbort extends Error {
  constructor(readonly code: CanvasPasteFailureCode) {
    super(code);
  }
}

/** 浏览器剪贴板给截图 / 复制图片的通用文件名：`image`、`blob`、空、纯数字。 */
const GENERIC_FILE_BASENAME = /^(image|blob|\d*)$/i;

const FALLBACK_BASE_NAME: Record<UploadMediaKind, string> = {
  image: "Pasted image",
  video: "Pasted video",
  audio: "Pasted audio",
};

/** 资产名基名：文件名去扩展名；通用名退回前端给的本地化基名，再退回固定英文名。 */
export function pasteAssetBaseName(
  fileName: string,
  kind: UploadMediaKind,
  localizedBase?: string,
): string {
  const stem = fileName.replace(/\.[^/.]+$/, "").trim();
  if (stem && !GENERIC_FILE_BASENAME.test(stem)) return stem;
  return localizedBase?.trim() || FALLBACK_BASE_NAME[kind];
}

/** 写入资产行用的类型：图片按所选类型，视频 `clip`，音频 `audio`；图片选了别的类型返回 null。 */
function resolveAssetType(kind: UploadMediaKind, assetType: string | undefined): string | null {
  if (kind === "video") return "clip";
  if (kind === "audio") return "audio";
  return (CANVAS_PASTE_IMAGE_ASSET_TYPES as readonly string[]).includes(assetType ?? "")
    ? (assetType as string)
    : null;
}

/**
 * 把一个媒体文件粘贴进分集画布。
 *
 * 校验顺序：分集属于项目（否则 `not_found`）→ 文件名 → MIME 白名单 → 大小（种类上限与单次写请求上限取
 * 较小值）→ 资产类型 → 字节核验伪造 MIME；全部通过才落盘。
 */
export function pasteMediaIntoCanvas(db: MuvkaDb, input: CanvasPasteInput): CanvasPasteResult {
  const { file } = input;
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(
      and(eq(scriptEpisodes.projectId, input.projectId), eq(scriptEpisodes.id, input.episodeId)),
    )
    .get();
  if (!episode) return { ok: false, code: "not_found" };
  if (!isValidUploadFilename(file.name)) return { ok: false, code: "invalid_filename" };
  const kind = UPLOAD_MIME_KIND[file.type];
  if (!kind) return { ok: false, code: "unsupported_mime" };
  if (file.bytes.byteLength > Math.min(uploadLimitBytes(kind), API_MUTATION_MAX_BYTES)) {
    return { ok: false, code: "file_too_large" };
  }
  const assetType = resolveAssetType(kind, input.assetType);
  if (!assetType) return { ok: false, code: "invalid_asset_type" };
  // 声明的 MIME 可能是伪造的：再按文件头字节核对一次真实类型。
  if (!matchesDeclaredMediaType(file.bytes, file.type)) return { ok: false, code: "spoofed_mime" };

  // 作用域解析可能首次建行且依赖连接句柄（事务句柄没有），放在事务与落盘之前；建行幂等。
  const scope = resolveCreationScope(db, input.userId, {
    kind: "project",
    projectId: input.projectId,
  });
  if (!scope.ok) return { ok: false, code: "not_found" };

  let stagedRef: string | null = null;
  try {
    stagedRef = storeBytes(db, file.bytes, uploadStorageCategory(kind), file.type);
    const staged = stagedRef;
    const written = db.transaction((tx) => {
      // 版本 / 成员命令按 `MuvkaDb` 声明，事务句柄与它结构相同。
      const txDb = tx as unknown as MuvkaDb;
      const version = materializeMediaVersion(txDb, {
        ownerUserId: input.userId,
        dataRef: staged,
        sha256: createHash("sha256").update(file.bytes).digest("hex"),
        byteLength: file.bytes.byteLength,
        mediaKind: kind,
        mediaType: file.type,
        displayName: file.name,
      });
      const context = {
        projectId: input.projectId,
        actor: "user" as const,
        source: "canvas" as const,
        operationId: newId("op"),
      };
      const name = uniqueAssetName(
        tx,
        input.projectId,
        assetType,
        pasteAssetBaseName(file.name, kind, input.baseName),
      );
      const assetId = newId("ast");
      const created = createAsset(tx, context, {
        id: assetId,
        type: assetType,
        name,
        ...(kind === "image"
          ? { referenceImagePath: version.dataRef }
          : { filePath: version.dataRef }),
        structured: {
          provenance: "imported",
          originalFileName: file.name,
          mimeType: file.type,
        },
      });
      if (!created.ok || created.reused) throw new PasteAbort("storage_error");
      const membership = ensureScopeMembership(txDb, {
        scopeId: scope.value.id,
        mediaVersionId: version.id,
        sourceKind: "canvas_paste",
        sourceId: assetId,
      });
      if (!membership.ok) throw new PasteAbort("storage_error");
      const linked = linkEpisodeAsset(tx, context, {
        scriptEpisodeId: input.episodeId,
        assetId,
        assetKind: "asset",
      });
      if (!linked.ok) throw new PasteAbort("storage_error");

      const nodeId = `as:${assetId}`;
      const positions = { [nodeId]: { x: input.position.x, y: input.position.y } };
      mergeCanvasPositions(tx, {
        projectId: input.projectId,
        episodeId: input.episodeId,
        positions,
      });
      return { version, asset: created.value, nodeId, positions };
    });
    // 命中复用：版本行指向旧字节，本次刚落的那份重复字节没有任何引用，事务提交后丢弃。
    if (written.version.reused) discardStoredFile(staged);
    stagedRef = null;
    return {
      ok: true,
      value: {
        nodeId: written.nodeId,
        asset: written.asset,
        mediaVersionId: written.version.id,
        reusedVersion: written.version.reused,
        positions: written.positions,
      },
    };
  } catch (error) {
    // 事务已回滚，暂存字节没有任何行引用：丢弃（复用的旧版本字节是另一份，不受影响）。
    if (stagedRef) discardStoredFile(stagedRef);
    return {
      ok: false,
      code: error instanceof PasteAbort ? error.code : "storage_error",
    };
  }
}
