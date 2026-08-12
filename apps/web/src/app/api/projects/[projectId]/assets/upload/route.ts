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

const PROMO_IMAGE_TYPES = new Set(["character", "scene", "prop"]);
const PROMO_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const PROMO_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const PROMO_IMAGE_MAX_FILES = 100;

function defaultAssetName(file: File): string {
  const withoutExtension = file.name.replace(/\.[^/.]+$/, "").trim();
  return withoutExtension || "promo asset";
}

function rejectedFile(file: File, reason: string) {
  return { name: file.name, reason };
}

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

  // Preserve the existing single-file gameplay/card/ui upload contract while
  // adding the game_promo reference-image batch contract below.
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
