import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { extname, sep } from "node:path";
import { Readable } from "node:stream";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { isProjectMediaRef, parseSingleByteRangeHeader } from "@/lib/server/mediaPathPolicy";
import { measured, measuredAsync } from "@/lib/server/perf";
import { allowedMediaRoots } from "@/lib/server/storage";
import { materializeForProvider, toDataRef } from "@markartland/db";
import { NextResponse } from "next/server";

/**
 * Serves locally-stored media (reference uploads, locally-rendered outputs) so
 * the browser can preview them by absolute path. Remote/data URLs are used
 * directly by the client and never reach here.
 *
 * Safety: the resolved real path must live inside the app data dir, so a
 * crafted `path` can't escape to arbitrary files. Range requests are supported
 * so <video> seeking works.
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

export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await measuredAsync("media:require-project", () => requireProject(projectId));
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const raw = new URL(req.url).searchParams.get("path");
  if (!raw) return NextResponse.json({ error: "missing_path" }, { status: 400 });

  // Resolve and validate the real path before applying the project-specific
  // Data Root scope. The first check also protects against symlink escapes.
  const { db } = serverContext();
  const roots = measured("media:allowed-roots", () => allowedMediaRoots(db));
  let full: string;
  try {
    full = measured("media:realpath", () => realpathSync(materializeForProvider(raw)));
  } catch {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  if (!roots.some((root) => full === root || full.startsWith(root + sep))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  let dataRef: string;
  try {
    dataRef = toDataRef(full);
  } catch {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  if (!isProjectMediaRef(dataRef, projectId)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const stat = measured("media:stat", () => (existsSync(full) ? statSync(full) : null));
  if (!stat?.isFile()) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const type = CONTENT_TYPES[extname(full).toLowerCase()] ?? "application/octet-stream";
  const activeContent = type === "image/svg+xml";
  const responseType = activeContent ? "application/octet-stream" : type;
  const isolationHeaders: Record<string, string> = activeContent
    ? {
        "Content-Disposition": `attachment; filename="${encodeURIComponent(full.split(sep).at(-1) ?? "media.svg")}"`,
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "X-Content-Type-Options": "nosniff",
      }
    : {};
  const size = stat.size;
  // Cheap validator keyed to size+mtime: regeneration changes both, so a
  // matching ETag means the bytes are unchanged and we can answer 304 without
  // touching the file. Keeps caching aggressive without serving stale media.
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
        "Content-Type": responseType,
        "Content-Length": "0",
        ETag: etag,
        ...isolationHeaders,
      },
    });
  }

  // Stream the bytes straight off disk instead of reading the whole file into
  // memory. This is what makes large images and (range-seeked) videos fast and
  // keeps one big asset from blocking every other request on the event loop.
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
        "Content-Type": responseType,
        "Content-Length": String(end - start + 1),
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": cacheControl,
        ETag: etag,
        ...isolationHeaders,
      },
    });
  }

  return new NextResponse(toBody(0, size - 1), {
    status: 200,
    headers: {
      "Content-Type": responseType,
      "Content-Length": String(size),
      "Accept-Ranges": "bytes",
      "Cache-Control": cacheControl,
      ETag: etag,
      ...isolationHeaders,
    },
  });
}
