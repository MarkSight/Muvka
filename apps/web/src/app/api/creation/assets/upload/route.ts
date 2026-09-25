import { createHash } from "node:crypto";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { resolveCreationScope } from "@/lib/server/dataObjects/creationThreadCommands";
import {
  ensureScopeMembership,
  materializeMediaVersion,
} from "@/lib/server/dataObjects/mediaVersionCommands";
import { requireProject } from "@/lib/server/guard";
import { matchesDeclaredMediaType } from "@/lib/server/mediaSignature";
import { RequestBodyError, readFormDataBody } from "@/lib/server/requestSecurity";
import { type StorageCategory, discardStoredFile, storeBytes } from "@/lib/server/storage";
import { type CreationScopeSelection, MAX_GENERATED_MEDIA_BYTES } from "@markartland/shared";
import { NextResponse } from "next/server";

/** Scope-aware immutable media upload for the creation home (D-011). */

const MAX_FILES = 10;
const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
const MAX_IMAGE_AUDIO_BYTES = 50 * 1024 * 1024;

const MIME_KIND = {
  "image/png": "image",
  "image/jpeg": "image",
  "image/webp": "image",
  "image/gif": "image",
  "video/mp4": "video",
  "video/webm": "video",
  "video/quicktime": "video",
  "audio/mpeg": "audio",
  "audio/wav": "audio",
  "audio/mp4": "audio",
  "audio/ogg": "audio",
} as const;

type MediaKind = (typeof MIME_KIND)[keyof typeof MIME_KIND];

export interface UploadResultOk {
  id: string;
  name: string;
  size: number;
  type: string;
  mediaKind: MediaKind;
  reused: boolean;
}

export interface UploadResultError {
  error:
    | "unsupported_mime"
    | "spoofed_mime"
    | "file_too_large"
    | "invalid_filename"
    | "storage_error";
  name: string;
}

export type UploadResult = UploadResultOk | UploadResultError;

function validFilename(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 255 &&
    !name.includes("/") &&
    !name.includes("\\") &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control-char check for filename safety
    !/[\u0000-\u001f\u007f]/.test(name)
  );
}

function storageCategory(kind: MediaKind): StorageCategory {
  return kind === "image" ? "images" : kind === "video" ? "videos" : "audio";
}

function parseScope(form: FormData): CreationScopeSelection | null {
  const kind = String(form.get("scopeKind") ?? "private");
  if (kind === "private") return { kind: "private" };
  const projectId = String(form.get("projectId") ?? "").trim();
  if (kind === "project" && projectId) return { kind: "project", projectId };
  return null;
}

export async function POST(request: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const contentLength = Number.parseInt(request.headers.get("content-length") ?? "0", 10);
  if (!Number.isNaN(contentLength) && contentLength > MAX_GENERATED_MEDIA_BYTES) {
    return NextResponse.json({ error: "payload_too_large" }, { status: 413 });
  }
  let form: FormData;
  try {
    form = await readFormDataBody(request, MAX_GENERATED_MEDIA_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    return NextResponse.json({ error: "invalid_multipart" }, { status: 400 });
  }

  const scopeSelection = parseScope(form);
  if (!scopeSelection) return NextResponse.json({ error: "invalid_scope" }, { status: 400 });
  if (scopeSelection.kind === "project" && !(await requireProject(scopeSelection.projectId))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const rawFiles = form.getAll("files");
  const files = rawFiles.filter((value): value is File => value instanceof File);
  if (files.length === 0 || files.length !== rawFiles.length) {
    return NextResponse.json({ error: "invalid_file_count" }, { status: 400 });
  }
  if (files.length > MAX_FILES) {
    return NextResponse.json({ error: "too_many_files" }, { status: 400 });
  }

  const { db } = serverContext();
  const scope = resolveCreationScope(db, userId, scopeSelection);
  if (!scope.ok) {
    return NextResponse.json(
      { error: scope.code },
      { status: scope.code === "not_found" ? 404 : 500 },
    );
  }

  const versions: UploadResult[] = [];
  for (const file of files) {
    if (!validFilename(file.name)) {
      versions.push({ error: "invalid_filename", name: file.name });
      continue;
    }
    const mediaKind = MIME_KIND[file.type as keyof typeof MIME_KIND];
    if (!mediaKind) {
      versions.push({ error: "unsupported_mime", name: file.name });
      continue;
    }
    const maxBytes = mediaKind === "video" ? MAX_VIDEO_BYTES : MAX_IMAGE_AUDIO_BYTES;
    if (file.size > maxBytes) {
      versions.push({ error: "file_too_large", name: file.name });
      continue;
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!matchesDeclaredMediaType(bytes, file.type)) {
      versions.push({ error: "spoofed_mime", name: file.name });
      continue;
    }

    let stagedRef: string | null = null;
    let materialized = false;
    try {
      stagedRef = storeBytes(db, bytes, storageCategory(mediaKind), file.type);
      const version = materializeMediaVersion(db, {
        ownerUserId: userId,
        dataRef: stagedRef,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        byteLength: bytes.byteLength,
        mediaKind,
        mediaType: file.type,
        displayName: file.name,
      });
      materialized = true;
      if (version.reused) {
        discardStoredFile(stagedRef);
        stagedRef = null;
      }
      const membership = ensureScopeMembership(db, {
        scopeId: scope.value.id,
        mediaVersionId: version.id,
        sourceKind: "upload",
        sourceId: version.id,
      });
      if (!membership.ok) throw new Error(membership.kind);
      versions.push({
        id: version.id,
        name: file.name,
        size: file.size,
        type: file.type,
        mediaKind,
        reused: version.reused,
      });
    } catch {
      // A materialized version owns its stored bytes. Removing them here would
      // leave an immutable database row pointing at a missing object if the
      // subsequent membership write failed.
      if (stagedRef && !materialized) discardStoredFile(stagedRef);
      versions.push({ error: "storage_error", name: file.name });
    }
  }

  return NextResponse.json({ versions });
}
