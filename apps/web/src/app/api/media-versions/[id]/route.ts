import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, sep } from "node:path";
import { Readable } from "node:stream";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { allowedMediaRoots } from "@/lib/server/storage";
import {
  type MarkArtLandDb,
  creationScopes,
  materializeForProvider,
  mediaAssetMemberships,
  mediaAssetVersions,
} from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * Serves stored media by version ID so creation candidates can preview images,
 * videos and audio through an authorized route (D-011).
 *
 * Authorization is the same visibility check used by the archive endpoint: the
 * version must be owned by the caller, or the caller must hold an active
 * membership. Missing or invisible versions return 404 (no probing).
 *
 * Range requests are supported so <video> seeking works. The file is streamed
 * straight off disk — no full-file buffering.
 */

const CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
};

type Params = { params: Promise<{ id: string }> };

export async function GET(req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await ctx.params;

  const { db } = serverContext();

  // Look up the version — must exist and be visible to the user.
  const version = db
    .select({
      dataRef: mediaAssetVersions.dataRef,
      ownerUserId: mediaAssetVersions.ownerUserId,
      mediaKind: mediaAssetVersions.mediaKind,
      byteLength: mediaAssetVersions.byteLength,
    })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.id, id))
    .get();
  if (!version) return NextResponse.json({ error: "not_found" }, { status: 404 });

  // Authorization: owner matches, or caller has an active membership.
  if (version.ownerUserId !== userId && !isVersionVisibleViaMembership(db, userId, id)) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // Resolve the physical file path from the stored data ref.
  let full: string;
  try {
    full = materializeForProvider(version.dataRef);
  } catch {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // Security: the resolved path must live inside an allowed media root.
  const roots = allowedMediaRoots(db);
  if (!roots.some((root) => full === root || full.startsWith(root + sep))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  // Verify the file exists on disk.
  const stat = existsSync(full) ? statSync(full) : null;
  if (!stat?.isFile()) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const ext = extname(full).toLowerCase();
  const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";
  const size = stat.size;

  // ETag based on size + mtime — regeneration changes both, so a matching ETag
  // means the bytes are unchanged and we can answer 304 without touching the file.
  const etag = `"${size}-${Math.round(stat.mtimeMs)}"`;
  const cacheControl = "private, max-age=3600, must-revalidate";

  if (req.headers.get("if-none-match") === etag) {
    return new NextResponse(null, {
      status: 304,
      headers: { ETag: etag, "Cache-Control": cacheControl },
    });
  }

  if (size === 0) {
    return new NextResponse(null, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": "0",
        ETag: etag,
      },
    });
  }

  // Stream the file contents — supports range requests for video seeking.
  const toBody = (start: number, end: number) =>
    Readable.toWeb(createReadStream(full, { start, end })) as ReadableStream<Uint8Array>;

  const range = parseSingleByteRangeHeader(req.headers.get("range"), size);
  if (range === "invalid") {
    return new NextResponse(null, {
      status: 416,
      headers: { "Content-Range": `bytes */${size}` },
    });
  }
  if (range) {
    const { start, end } = range;
    return new NextResponse(toBody(start, end), {
      status: 206,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(end - start + 1),
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": cacheControl,
        ETag: etag,
      },
    });
  }

  return new NextResponse(toBody(0, size - 1), {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(size),
      "Accept-Ranges": "bytes",
      "Cache-Control": cacheControl,
      ETag: etag,
    },
  });
}

/* -- Shared helpers ------------------------------------------------------- */

/**
 * Check whether the caller has an active membership for this media version.
 * Mirrors the visibility logic in copy-to-project/route.ts.
 */
function isVersionVisibleViaMembership(
  db: MarkArtLandDb,
  userId: string,
  mediaVersionId: string,
): boolean {
  const memberships = db
    .select({
      kind: creationScopes.kind,
      projectId: creationScopes.projectId,
      ownerUserId: creationScopes.ownerUserId,
    })
    .from(mediaAssetMemberships)
    .innerJoin(creationScopes, eq(creationScopes.id, mediaAssetMemberships.scopeId))
    .where(
      and(
        eq(mediaAssetMemberships.mediaVersionId, mediaVersionId),
        eq(mediaAssetMemberships.state, "active"),
      ),
    )
    .all();
  if (memberships.length === 0) return false;

  const projectOwnerStmt = db.$client.prepare(
    "SELECT user_id, deleted_at FROM projects WHERE id = ?",
  );

  return memberships.some((membership) => {
    if (membership.kind === "private") return membership.ownerUserId === userId;
    if (!membership.projectId) return false;
    const project = projectOwnerStmt.get(membership.projectId) as
      | { user_id: string; deleted_at: number }
      | undefined;
    return project !== undefined && project.deleted_at === 0 && project.user_id === userId;
  });
}

/** Simple byte-range parser (same logic as mediaPathPolicy). */
type ByteRange = { start: number; end: number };

function parseSingleByteRangeHeader(
  value: string | null,
  size: number,
): ByteRange | "invalid" | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(size) || size <= 0) return "invalid";
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return "invalid";

  const first = match[1] ? Number(match[1]) : null;
  const last = match[2] ? Number(match[2]) : null;
  if (
    (first !== null && !Number.isSafeInteger(first)) ||
    (last !== null && !Number.isSafeInteger(last))
  ) {
    return "invalid";
  }

  if (first === null) {
    if (last === null || last <= 0) return "invalid";
    return { start: Math.max(size - last, 0), end: size - 1 };
  }
  if (first >= size) return "invalid";
  const end = last === null ? size - 1 : Math.min(last, size - 1);
  return first <= end ? { start: first, end } : "invalid";
}
