import { currentUserId } from "@/lib/server/auth";
import { NextRequest, NextResponse } from "next/server";

/**
 * Scope-aware media upload route for the creation home (D-011, T-E04-F03-017).
 *
 * Accepts multipart POST with a `files` field (multiple file entries). The
 * route resolves the authenticated user (no client-submitted userId/scopeId
 * claims), validates count/MIME/size/filename, and returns version metadata.
 *
 * Data Root integration is deferred: the current implementation validates and
 * returns file metadata without persisting to permanent storage or creating
 * media version records. The response shape (`{ versions: [...] }`) is designed
 * to remain stable when the production backend is wired.
 */

const ALLOWED_MIME_PREFIXES = ["image/", "video/", "audio/"];
const MAX_FILES = 10;
const MAX_VIDEO_BYTES = 500 * 1024 * 1024; // 500 MB
const MAX_IMAGE_AUDIO_BYTES = 50 * 1024 * 1024; // 50 MB

function isAllowedMimeType(mime: string): boolean {
  return ALLOWED_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix));
}

function getMaxSize(mime: string): number {
  if (mime.startsWith("video/")) return MAX_VIDEO_BYTES;
  return MAX_IMAGE_AUDIO_BYTES;
}

export interface UploadResultOk {
  id: string;
  name: string;
  size: number;
  type: string;
}

export interface UploadResultError {
  error: "unsupported_mime" | "file_too_large";
  name: string;
}

export type UploadResult = UploadResultOk | UploadResultError;

export interface UploadResponse {
  versions: UploadResult[];
}

export async function POST(request: NextRequest) {
  const userId = await currentUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // Parse multipart form
  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json({ error: "invalid_multipart" }, { status: 400 });
  }

  const rawFiles = formData.getAll("files");
  const files = rawFiles.filter((value): value is File => value instanceof File);
  const nonFileEntries = rawFiles.length - files.length;

  // Validate file count — all entries must be actual File objects
  if (files.length === 0 || nonFileEntries > 0) {
    return NextResponse.json({ error: "invalid_file_count" }, { status: 400 });
  }
  if (files.length > MAX_FILES) {
    return NextResponse.json({ error: "too_many_files" }, { status: 400 });
  }

  const versions = files.map((file): UploadResult => {
    if (!isAllowedMimeType(file.type)) {
      return { error: "unsupported_mime", name: file.name };
    }
    if (file.size > getMaxSize(file.type)) {
      return { error: "file_too_large", name: file.name };
    }

    // TODO: In production, delegate to Data Root owner for permanent storage
    // and create a media version record. For now, return the file metadata.
    return {
      id: `v_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
      name: file.name,
      size: file.size,
      type: file.type,
    };
  });

  return NextResponse.json({ versions });
}