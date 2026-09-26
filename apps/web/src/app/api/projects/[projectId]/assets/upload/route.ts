/**
 * 资产上传入口，两种契约并存：单文件（`file` 字段，走 promo 类型白名单）与批量参考图
 * （`files` 字段，最多 100 张）。
 *
 * 数据通道：资产库与推广素材面板 → 本路由 → `storage.storeBytes` 落盘 + `assetCommands.createAsset`
 * 写行。
 * 隔离：`requireProject`；落盘目录与建行都带 `projectId`。
 * 不变量：
 *   1. 先落盘再建行；建行失败或命中复用都要 `discardStoredFile` 删掉刚写的文件，不留孤儿文件；
 *   2. 批量路径逐文件判定，单个文件不合格只进 `rejected`，不影响同批其他文件；
 *   3. 单文件路径先判，`files` 存在时走批量路径，两条路径的字段名与校验都不同。
 * 被 `apps/web/src/lib/server/promoLiteralBoundaries.test.ts` 按源码文本扫描：上传上限必须用
 * 具名常量 `PROMO_IMAGE_MAX_BYTES` 与 `PROMO_IMAGE_MAX_FILES`，不得退回字面量。
 */

import { serverContext } from "@/lib/server/context";
import { createAsset } from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import {
  type PromoUploadAssetType,
  promoUploadStorageCategory,
  validatePromoAssetUpload,
} from "@/lib/server/promoAssetUpload";
import {
  API_MUTATION_MAX_BYTES,
  RequestBodyError,
  readFormDataBody,
} from "@/lib/server/requestSecurity";
import { discardStoredFile, storeBytes } from "@/lib/server/storage";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";

/** 批量参考图允许的资产类型：只给角色、场景、道具挂参考图。 */
const PROMO_IMAGE_TYPES = new Set(["character", "scene", "prop"]);
/** 批量参考图允许的 MIME 白名单。 */
const PROMO_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
/** 单张参考图大小上限，单位字节（20 MiB）；超过进 `rejected` 而不是整批失败。 */
const PROMO_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
/** 单次批量上传的文件数上限。 */
const PROMO_IMAGE_MAX_FILES = 100;

/** 用文件名去掉扩展名当资产名；文件名只剩空白时退回固定名。 */
function defaultAssetName(file: File): string {
  const withoutExtension = file.name.replace(/\.[^/.]+$/, "").trim();
  return withoutExtension || "promo asset";
}

/** 批量路径里被拒文件的回报形状：`reason` 是稳定错误码，前端按它提示。 */
function rejectedFile(file: File, reason: string) {
  return { name: file.name, reason };
}

/**
 * 上传资产文件（单文件或批量参考图）。
 *
 * 鉴权与隔离：`requireProject`。
 * 输入：multipart，上限 `API_MUTATION_MAX_BYTES`；单文件路径读 `file` + `type`，批量路径读
 * `files` + `type` + `sheetKind`。
 * 成功：单文件 `{asset}`（新建 201、命中复用 200）；批量 `{created, rejected}`（200，逐文件结果）。
 * 错误：体超限 413 `payload_too_large`；不是合法 multipart 400 `invalid_multipart`；没有文件或混入
 * 非文件项 400 `files_required`；超过 100 张 400 `too_many_files`；类型不在白名单 400
 * `invalid_type`；`sheetKind` 不是 `single`/`three_view` 400 `invalid_sheet_kind`；单文件路径的校验
 * 失败按 `validatePromoAssetUpload` 的 code（超限 413，其余 400）。
 * 副作用与幂等：落盘加写一行 `assets`；落盘文件在失败或命中复用时删除；批量路径不做整体回滚。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  let form: FormData;
  try {
    form = await readFormDataBody(req, API_MUTATION_MAX_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError && error.code === "payload_too_large") {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    return NextResponse.json({ error: "invalid_multipart" }, { status: 400 });
  }
  const { db } = serverContext();
  const typeValue = String(form.get("type") ?? "");
  const legacyFile = form.get("file");
  const rawFiles = form.getAll("files");
  const files = rawFiles.filter((value): value is File => value instanceof File);

  // 保留原有的单文件（gameplay/card/ui）上传契约，同时加上下面 game_promo 参考图的批量契约。
  if (rawFiles.length === 0 && legacyFile instanceof File) {
    const type = typeValue as PromoUploadAssetType;
    const validation = validatePromoAssetUpload({
      type,
      mimeType: legacyFile.type,
      bytes: legacyFile.size,
    });
    if (!validation.ok) {
      return NextResponse.json(
        { error: validation.code },
        { status: validation.code === "file_too_large" ? 413 : 400 },
      );
    }

    const filePath = storeBytes(
      db,
      new Uint8Array(await legacyFile.arrayBuffer()),
      promoUploadStorageCategory(type),
      legacyFile.type,
    );
    let created: ReturnType<typeof createAsset>;
    try {
      created = createAsset(
        db,
        { projectId, actor: "user", source: "api", operationId: newId("op") },
        {
          type,
          name: String(form.get("name") ?? "").trim() || defaultAssetName(legacyFile),
          description: String(form.get("description") ?? ""),
          filePath,
          structured: {
            provenance: "imported",
            originalFileName: legacyFile.name,
            mimeType: legacyFile.type,
          },
        },
      );
    } catch (error) {
      discardStoredFile(filePath);
      throw error;
    }
    if (!created.ok || created.reused) discardStoredFile(filePath);
    if (!created.ok) return NextResponse.json({ error: created.code }, { status: 400 });
    return NextResponse.json({ asset: created.value }, { status: created.reused ? 200 : 201 });
  }

  if (rawFiles.length === 0 || rawFiles.length !== files.length) {
    return NextResponse.json({ error: "files_required" }, { status: 400 });
  }
  if (files.length > PROMO_IMAGE_MAX_FILES) {
    return NextResponse.json({ error: "too_many_files" }, { status: 400 });
  }
  if (!PROMO_IMAGE_TYPES.has(typeValue)) {
    return NextResponse.json({ error: "invalid_type" }, { status: 400 });
  }
  const sheetKind = String(form.get("sheetKind") ?? "single");
  if (sheetKind !== "single" && sheetKind !== "three_view") {
    return NextResponse.json({ error: "invalid_sheet_kind" }, { status: 400 });
  }

  const created = [];
  const rejected = [];
  for (const file of files) {
    if (!PROMO_IMAGE_MIME_TYPES.has(file.type)) {
      rejected.push(rejectedFile(file, "unsupported_media_type"));
      continue;
    }
    if (file.size > PROMO_IMAGE_MAX_BYTES) {
      rejected.push(rejectedFile(file, "file_too_large"));
      continue;
    }

    try {
      const referenceImagePath = storeBytes(
        db,
        new Uint8Array(await file.arrayBuffer()),
        "images",
        file.type,
      );
      const result = createAsset(
        db,
        { projectId, actor: "user", source: "api", operationId: newId("op") },
        {
          type: typeValue,
          name: defaultAssetName(file),
          description: String(form.get("description") ?? ""),
          referenceImagePath,
          generationState: "idle",
          sheetKind,
          structured: {
            provenance: "imported",
            originalFileName: file.name,
            mimeType: file.type,
          },
        },
      );
      if (result.ok) {
        if (result.reused) discardStoredFile(referenceImagePath);
        created.push(result.value);
      } else {
        discardStoredFile(referenceImagePath);
        rejected.push(rejectedFile(file, result.code));
      }
    } catch {
      rejected.push(rejectedFile(file, "storage_error"));
    }
  }
  return NextResponse.json({ created, rejected }, { status: 200 });
}
