/**
 * 单集修订历史：快照列表（游标分页）、与当前状态的字段级 diff，以及打保存点与整集恢复两个写动作。
 *
 * 数据通道：剧集「历史版本」面板 → 本路由 → `versionSnapshots`（`objectKind` 为
 * `episode_revision:<epsid>`）与 `episodeRevisionHeads`；保存/恢复命令在 `episodeRevisionCommands`。
 * 边界：本路由只做鉴权、参数校验、分页与错误码翻译；快照内容、保留策略、恢复载荷校验都在命令与序列化模块。
 * 不变量：恢复是「把旧载荷写成新修订」，修订号只增不减；`restore` 必须显式 `confirmDestructive: true`。
 * 性能/时序：列表固定 50 条一页，用多读一条判断是否还有下一页；游标是上一页最后一行的 id。
 */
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

/** 项目归属与剧集归属一起校验；任一步不过返回 null，调用方统一按 404 处理（不区分两种失败）。 */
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

/**
 * 列出某集的修订快照，可选与其中一个快照做字段级 diff。
 *
 * 鉴权：{@link resolve} 先 `requireProject` 再校验剧集属于该项目，任一不过返回 404。
 * 输入：查询参数 `cursor`（上一页最后一行的 id）与 `compareTo`（要比对的快照 id）。
 * 输出：`{ version, revisions, nextCursor, diff, retention }`；`revisions` 剥掉了快照正文，
 * 只给元数据与 `named`（是否有备注）；`retention.automaticLimit` 是自动快照保留上限。
 * 错误：400 `invalid_cursor`（游标行不存在）、404 `snapshot_not_found`（比对目标不存在）。
 * 副作用：无；只读。
 */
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
  const pageSize = 50; // 每页条数；多读一条只用来判断 hasNext，省掉一次 count 查询。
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

/**
 * 写动作请求体（判别联合）：`save_point` 给当前状态打一个命名快照；`restore` 把指定快照恢复成新修订。
 * `expectedVersion` 是乐观并发守卫；`confirmDestructive` 必须是字面量 true——恢复会先清掉当前工作区内容。
 */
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

/**
 * 打保存点或恢复某个快照。
 *
 * 鉴权：同 {@link GET}；命令层再用 `expectedVersion` 做 compare-and-set。
 * 输入：`Body`。输出：`{ ok: true, ...result.value, version }`，`version` 是操作后的修订号。
 * 错误：404 `not_found`（快照不属于本集或不存在）、409 `version_conflict`（版本过期，可重试），
 * 其余命令层失败按 400，`details` 一并透出。
 * 副作用：保存在一个事务里写快照并推进修订头；恢复会先给当前状态打一个 `restore` 快照，再重写正文、
 * 工作区、分镜与视频轨，任一步失败整笔回滚。
 */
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
