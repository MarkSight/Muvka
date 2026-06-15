import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, sep } from "node:path";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { allowedMediaRoots } from "@/lib/server/storage";
import { materializeForProvider } from "@markartland/db";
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
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const raw = new URL(req.url).searchParams.get("path");
  if (!raw) return NextResponse.json({ error: "missing_path" }, { status: 400 });

  // Serve only from the app data dir or the (possibly custom) storage root, so
  // a crafted `path` can't escape to arbitrary files.
  const { db } = serverContext();
  const roots = allowedMediaRoots(db);
  let full: string;
  try {
    full = realpathSync(materializeForProvider(raw));
  } catch {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  if (!roots.some((root) => full === root || full.startsWith(root + sep))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  if (!existsSync(full) || !statSync(full).isFile()) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const type = CONTENT_TYPES[extname(full).toLowerCase()] ?? "application/octet-stream";
  const data = readFileSync(full);
  const size = data.length;

  const range = req.headers.get("range");
  const match = range ? /bytes=(\d*)-(\d*)/.exec(range) : null;
  if (match) {
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (start > end || start >= size) {
      return new NextResponse(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${size}` },
      });
    }
    return new NextResponse(data.subarray(start, end + 1), {
      status: 206,
      headers: {
        "Content-Type": type,
        "Content-Length": String(end - start + 1),
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=3600",
      },
    });
  }

  return new NextResponse(data, {
    status: 200,
    headers: {
      "Content-Type": type,
      "Content-Length": String(size),
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=3600",
    },
  });
}
