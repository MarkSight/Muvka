/**
 * 拉片的只读查询 owner：列表、报告与分镜上的待处理建议（拉片设计 D-801、D-806、D-807）。
 *
 * 数据通道：拉片路由与页面 → 本模块 → `referenceBreakdowns` / `referenceBreakdownShots` /
 * `storyboardReferenceSuggestions`；所有写入归 `dataObjects/referenceBreakdownCommands.ts`。
 * 边界：只读、全部查询带 `projectId`；不返回宿主路径，代表帧与参考片只给 data ref / 版本 id，
 * 由路由层换成 URL。不做 HTTP 鉴权。
 */
import {
  type MuvkaDb,
  referenceBreakdownShots,
  referenceBreakdowns,
  storyboardReferenceSuggestions,
  storyboards,
} from "@muvka/db";
import { and, asc, desc, eq, inArray } from "drizzle-orm";

/** 列表卡片摘要：行字段投影加镜头数与第一张代表帧。 */
export interface BreakdownSummary {
  id: string;
  title: string;
  sourceMediaVersionId: string;
  state: string;
  phase: string;
  visionState: string;
  dialogueState: string;
  durationMs: number | null;
  shotCount: number;
  coverKeyframeRef: string | null;
  failureCode: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 报告视图：行字段投影，不含 checkpoint 与任务内部细节。 */
export type BreakdownView = Omit<typeof referenceBreakdowns.$inferSelect, "scanCheckpoint">;

/** 镜头视图。 */
export type BreakdownShotView = typeof referenceBreakdownShots.$inferSelect;

/** 按创建时间倒序列出项目内的拉片，附镜头数与封面代表帧（首个有代表帧的镜头）。 */
export function listReferenceBreakdowns(db: MuvkaDb, projectId: string): BreakdownSummary[] {
  const rows = db
    .select()
    .from(referenceBreakdowns)
    .where(eq(referenceBreakdowns.projectId, projectId))
    .orderBy(desc(referenceBreakdowns.createdAt), desc(referenceBreakdowns.id))
    .all();
  if (rows.length === 0) return [];
  const shots = db
    .select({
      breakdownId: referenceBreakdownShots.breakdownId,
      ord: referenceBreakdownShots.ord,
      keyframeRef: referenceBreakdownShots.keyframeRef,
    })
    .from(referenceBreakdownShots)
    .where(
      and(
        eq(referenceBreakdownShots.projectId, projectId),
        inArray(
          referenceBreakdownShots.breakdownId,
          rows.map((row) => row.id),
        ),
      ),
    )
    .orderBy(asc(referenceBreakdownShots.ord))
    .all();
  const counts = new Map<string, number>();
  const covers = new Map<string, string>();
  for (const shot of shots) {
    counts.set(shot.breakdownId, (counts.get(shot.breakdownId) ?? 0) + 1);
    if (shot.keyframeRef && !covers.has(shot.breakdownId)) {
      covers.set(shot.breakdownId, shot.keyframeRef);
    }
  }
  return rows.map((row) => {
    const facts = row.sourceFacts as { durationMs?: unknown } | null;
    const dialogue = row.dialogue as { state?: unknown };
    return {
      id: row.id,
      title: row.title,
      sourceMediaVersionId: row.sourceMediaVersionId,
      state: row.state,
      phase: row.phase,
      visionState: row.visionState,
      dialogueState: typeof dialogue.state === "string" ? dialogue.state : "unrecognized",
      durationMs: typeof facts?.durationMs === "number" ? facts.durationMs : null,
      shotCount: counts.get(row.id) ?? 0,
      coverKeyframeRef: covers.get(row.id) ?? null,
      failureCode: row.failureCode,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  });
}

/** 读一份报告与按序排列的镜头；不存在或不属于本项目返回 `null`（路由统一回 404）。 */
export function getReferenceBreakdown(
  db: MuvkaDb,
  projectId: string,
  breakdownId: string,
): { breakdown: BreakdownView; shots: BreakdownShotView[] } | null {
  const row = db
    .select()
    .from(referenceBreakdowns)
    .where(
      and(eq(referenceBreakdowns.id, breakdownId), eq(referenceBreakdowns.projectId, projectId)),
    )
    .get();
  if (!row) return null;
  const { scanCheckpoint: _checkpoint, ...breakdown } = row;
  const shots = db
    .select()
    .from(referenceBreakdownShots)
    .where(
      and(
        eq(referenceBreakdownShots.breakdownId, breakdownId),
        eq(referenceBreakdownShots.projectId, projectId),
      ),
    )
    .orderBy(asc(referenceBreakdownShots.ord))
    .all();
  return { breakdown, shots };
}

/** 一条待处理建议的读模型：建议行加镜头代表帧、拉片标题与分镜当前三字段。 */
export interface PendingSuggestionView {
  id: string;
  storyboardId: string;
  breakdownId: string;
  breakdownTitle: string;
  shotId: string;
  keyframeRef: string | null;
  suggested: Record<string, unknown>;
  baseline: Record<string, unknown>;
  current: Record<string, unknown>;
  fieldStates: Record<string, string>;
}

/** 某一集全部分镜上的待处理建议（只读；已处理与被替代的不返回）。 */
export function listPendingSuggestions(
  db: MuvkaDb,
  projectId: string,
  scriptEpisodeId: string,
): PendingSuggestionView[] {
  const rows = db
    .select({
      suggestion: storyboardReferenceSuggestions,
      shot: referenceBreakdownShots,
      breakdownTitle: referenceBreakdowns.title,
      board: storyboards,
    })
    .from(storyboardReferenceSuggestions)
    .innerJoin(storyboards, eq(storyboards.id, storyboardReferenceSuggestions.storyboardId))
    .innerJoin(
      referenceBreakdownShots,
      eq(referenceBreakdownShots.id, storyboardReferenceSuggestions.shotId),
    )
    .innerJoin(
      referenceBreakdowns,
      eq(referenceBreakdowns.id, storyboardReferenceSuggestions.breakdownId),
    )
    .where(
      and(
        eq(storyboardReferenceSuggestions.projectId, projectId),
        eq(storyboardReferenceSuggestions.state, "pending"),
        eq(storyboards.scriptEpisodeId, scriptEpisodeId),
      ),
    )
    .orderBy(asc(storyboards.order), asc(storyboardReferenceSuggestions.id))
    .all();
  return rows.map(({ suggestion, shot, breakdownTitle, board }) => {
    const desc = board.videoDesc as Record<string, unknown>;
    return {
      id: suggestion.id,
      storyboardId: suggestion.storyboardId,
      breakdownId: suggestion.breakdownId,
      breakdownTitle,
      shotId: suggestion.shotId,
      keyframeRef: shot.keyframeRef,
      suggested: suggestion.suggested,
      baseline: suggestion.baseline,
      current: {
        ...(typeof desc.shotSize === "string" ? { shotSize: desc.shotSize } : {}),
        ...(typeof desc.cameraMovement === "string" ? { cameraMovement: desc.cameraMovement } : {}),
        durationSec: board.durationSec,
      },
      fieldStates: suggestion.fieldStates,
    };
  });
}
