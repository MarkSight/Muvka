import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { resolveLocalMedia } from "@/lib/server/localMediaResolve";
import { allowedMediaRoots } from "@/lib/server/storage";
import { planTrackArchive } from "@/lib/server/trackArchiveSelection";
import { type ZipFileEntry, createZipStream, planZipEntries } from "@/lib/server/zipArchive";
import { scriptEpisodes, videoCandidates, videoTracks } from "@markartland/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * D-011: batch download of a project's finished video takes as one ZIP.
 *
 * A plain GET so the browser streams it straight to disk instead of buffering
 * a blob in the page. Scope is `?scriptEpisodeId=` and/or `?trackIds=a,b,c`;
 * both are intersected with the project, so an id from another project simply
 * drops out rather than leaking anything.
 *
 * Every candidate path goes through the same realpath + allowed-root +
 * project-ref check the media route uses. A candidate that fails it (a remote
 * URL a provider left behind, a file the user deleted) is skipped, not fatal -
 * one missing clip must not cost the user the other twenty.
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(req.url);
  const scriptEpisodeId = url.searchParams.get("scriptEpisodeId");
  const requestedIds = (url.searchParams.get("trackIds") ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);

  const { db } = serverContext();
  const scope = [eq(videoTracks.projectId, projectId)];
  if (scriptEpisodeId) scope.push(eq(videoTracks.scriptEpisodeId, scriptEpisodeId));
  if (requestedIds.length > 0) scope.push(inArray(videoTracks.id, requestedIds));
  const tracks = db
    .select()
    .from(videoTracks)
    .where(and(...scope))
    .orderBy(asc(videoTracks.order))
    .all();
  if (tracks.length === 0) return NextResponse.json({ error: "no_media" }, { status: 404 });

  const candidates = db
    .select()
    .from(videoCandidates)
    .where(
      inArray(
        videoCandidates.trackId,
        tracks.map((track) => track.id),
      ),
    )
    .all();

  const episode = scriptEpisodeId
    ? db
        .select()
        .from(scriptEpisodes)
        .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
        .get()
    : undefined;
  const episodeLabel = episode ? `EP${String(episode.episode).padStart(2, "0")}` : "video";

  const plan = planTrackArchive({
    tracks: tracks.map((track) => ({
      id: track.id,
      order: track.order,
      selectedCandidateId: track.selectedCandidateId,
      state: track.state,
    })),
    candidates: candidates.map((candidate) => ({
      id: candidate.id,
      trackId: candidate.trackId,
      filePath: candidate.filePath,
      state: candidate.state,
      createdAt: candidate.createdAt,
    })),
    episodeLabel,
  });

  const roots = allowedMediaRoots(db);
  const readable: ZipFileEntry[] = [];
  let skipped = plan.skippedTrackIds.length;
  for (const entry of plan.entries) {
    const resolved = resolveLocalMedia(entry.filePath, roots, projectId);
    if (!resolved) {
      skipped += 1;
      continue;
    }
    readable.push({
      name: entry.name,
      path: resolved.path,
      size: resolved.size,
      mtimeMs: resolved.mtimeMs,
    });
  }
  if (readable.length === 0) {
    return NextResponse.json({ error: "no_media" }, { status: 404 });
  }

  const filename = `${episodeLabel}-videos.zip`;
  return new NextResponse(createZipStream(planZipEntries(readable)), {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Cache-Control": "no-store",
      "X-Archive-Entry-Count": String(readable.length),
      "X-Archive-Skipped": String(skipped),
    },
  });
}
