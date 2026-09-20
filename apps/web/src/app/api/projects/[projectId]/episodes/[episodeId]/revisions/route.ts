import { serverContext } from "@/lib/server/context";
import {
  restoreEpisodeRevision,
  saveEpisodeRevision,
} from "@/lib/server/dataObjects/episodeRevisionCommands";
import { diffEpisodeRevisions } from "@/lib/server/episodeRevisionDiff";
import { EPISODE_AUTOMATIC_SNAPSHOT_LIMIT } from "@/lib/server/episodeRevisionRetention";
import {
  episodeRevisionObjectKind,
  parseEpisodeRevisionSnapshot,
  serializeEpisodeRevision,
} from "@/lib/server/episodeRevisionSerializer";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { episodeRevisionHeads, scriptEpisodes, versionSnapshots } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, desc, eq, lt, or } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; episodeId: string }> };
async function resolve(projectId: string, episodeId: string) {
  if (!(await requireProject(projectId))) return null;
  const { db } = serverContext();
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  return episode ? db : null;
}

export async function GET(req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  const db = await resolve(projectId, episodeId);
  if (!db) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const url = new URL(req.url);
  const cursor = url.searchParams.get("cursor")?.trim() || null;
  const baseWhere = and(
    eq(versionSnapshots.projectId, projectId),
    eq(versionSnapshots.objectKind, episodeRevisionObjectKind(episodeId)),
    eq(versionSnapshots.objectId, episodeId),
  );
  const cursorRow = cursor
    ? db
        .select({ id: versionSnapshots.id, createdAt: versionSnapshots.createdAt })
        .from(versionSnapshots)
        .where(and(baseWhere, eq(versionSnapshots.id, cursor)))
        .get()
    : null;
  if (cursor && !cursorRow) return NextResponse.json({ error: "invalid_cursor" }, { status: 400 });
  const pageSize = 50;
  const rowsWithLookahead = db
    .select()
    .from(versionSnapshots)
    .where(
      cursorRow
        ? and(
            baseWhere,
            or(
              lt(versionSnapshots.createdAt, cursorRow.createdAt),
              and(
                eq(versionSnapshots.createdAt, cursorRow.createdAt),
                lt(versionSnapshots.id, cursorRow.id),
              ),
            ),
          )
        : baseWhere,
    )
    .orderBy(desc(versionSnapshots.createdAt), desc(versionSnapshots.id))
    .limit(pageSize + 1)
    .all();
  const hasNext = rowsWithLookahead.length > pageSize;
  const rows = rowsWithLookahead.slice(0, pageSize);
  const nextCursor = hasNext ? (rows.at(-1)?.id ?? null) : null;
  const head = db
    .select({ version: episodeRevisionHeads.version })
    .from(episodeRevisionHeads)
    .where(
      and(
        eq(episodeRevisionHeads.projectId, projectId),
        eq(episodeRevisionHeads.episodeId, episodeId),
      ),
    )
    .get();
  const compareTo = url.searchParams.get("compareTo");
  let diff = null;
  if (compareTo) {
    const selected = db
      .select()
      .from(versionSnapshots)
      .where(and(baseWhere, eq(versionSnapshots.id, compareTo)))
      .get();
    const before = selected ? parseEpisodeRevisionSnapshot(selected.snapshot) : null;
    if (!before) return NextResponse.json({ error: "snapshot_not_found" }, { status: 404 });
    const current = serializeEpisodeRevision(db, projectId, episodeId);
    if (current) diff = diffEpisodeRevisions(before, current);
  }
  return NextResponse.json({
    version: head?.version ?? 0,
    revisions: rows.map(({ snapshot: _snapshot, ...row }) => ({
      ...row,
      named: row.note.trim().length > 0,
    })),
    nextCursor,
    diff,
    retention: { automaticLimit: EPISODE_AUTOMATIC_SNAPSHOT_LIMIT },
  });
}

const Body = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("save_point"),
    expectedVersion: z.number().int().nonnegative(),
    note: z.string().trim().min(1).max(200),
  }),
  z.object({
    action: z.literal("restore"),
    snapshotId: z.string().trim().min(1),
    expectedVersion: z.number().int().nonnegative(),
    confirmDestructive: z.literal(true),
    note: z.string().max(200).optional(),
  }),
]);
export async function POST(req: Request, ctx: Params) {
  const { projectId, episodeId } = await ctx.params;
  const db = await resolve(projectId, episodeId);
  if (!db) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const context = {
    projectId,
    actor: "user" as const,
    source: "api" as const,
    operationId: newId("op"),
    expectedVersion: parsed.data.expectedVersion,
  };
  const result =
    parsed.data.action === "save_point"
      ? saveEpisodeRevision(db, context, episodeId, {
          reason: "save_point",
          note: parsed.data.note,
        })
      : restoreEpisodeRevision(db, context, episodeId, parsed.data.snapshotId, {
          confirmDestructive: true,
          note: parsed.data.note,
        });
  if (!result.ok)
    return NextResponse.json(
      { error: result.code, message: result.message, details: result.details },
      {
        status: result.code === "version_conflict" ? 409 : result.code === "not_found" ? 404 : 400,
      },
    );
  return NextResponse.json({ ok: true, ...result.value, version: result.version });
}
