/**
 * 宫格切分回填 worker（D-711）：把一张宫格图按几何切成格子，每个被指派的格子恰好多一条 `grid_split` 候选。
 *
 * 纯本地确定性步骤，不调模型、不计费：候选登记按 `derivation_key = grid:<taskId>:r<row>c<col>` 幂等，
 * `new_derived` 经既有衍生资产 owner 按（基础 + 类别 + 名称）幂等，所以重启整段重放不会重复登记。
 * 部分失败：目标在入队后被删只影响该格（记 `gridSplit.destinationMissing`），其他格照常；
 * 全部格子都没产出才让任务失败（`grid_split_no_output`）。取消时已登记的格子候选保留。
 * `adopt` 的格子以人工确认方式选中（用户在预览里逐格勾选本身就是人工决定）；门判 `fail` 的格子不采用，
 * 记 `gridSplit.adoptRejected`，任务仍成功。
 *
 * @see docs/designs/2026-11-05-图像精修.md（D-710、D-711）
 */
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  type MuvkaDb,
  assets,
  derivedAssets,
  materializeForProvider,
  mediaCandidates,
  storyboards,
} from "@muvka/db";
import {
  type GridCell,
  type GridLayout,
  GridLayoutSchema,
  computeGridCells,
  gridDerivationKey,
  newId,
} from "@muvka/shared";
import { type TaskRow, recordTaskOutputDiagnostic } from "@muvka/tasks";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { deriveAsset } from "./dataObjects/assetCommands";
import { cropImageRects, probeImageDimensions } from "./ffmpeg";
import { RefineError, assertSourceUnchanged } from "./imageRefinementWorker";
import { recordDerivedMediaCandidate, selectMediaCandidate } from "./mediaCandidates";
import { storageRoot, storeBytes } from "./storage";

const Destination = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("asset"), id: z.string() }).strict(),
  z.object({ kind: z.literal("derived_asset"), id: z.string() }).strict(),
  z.object({ kind: z.literal("storyboard"), id: z.string() }).strict(),
  z
    .object({
      kind: z.literal("new_derived"),
      baseAssetId: z.string(),
      derivedKind: z.enum(["pose", "expression"]),
      name: z.string().min(1).max(80),
    })
    .strict(),
]);

/** 宫格任务 payload 里冻结的请求（D-711 路由校验之后）。 */
const GridSplitPayloadSchema = z.object({
  sourceCandidateId: z.string().min(1),
  sourceRef: z.string().min(1),
  sourceSha256: z.string().nullable().default(null),
  layout: GridLayoutSchema,
  assignments: z
    .array(
      z.object({
        cell: z.object({ row: z.number().int().min(0), col: z.number().int().min(0) }),
        destination: Destination,
        adopt: z.boolean().default(false),
      }),
    )
    .min(1),
  /** 提交者 id，入队时冻结；`adopt` 的人工确认以它署名。缺省退回固定标识。 */
  actorId: z.string().min(1).optional(),
});

type Assignment = z.infer<typeof GridSplitPayloadSchema>["assignments"][number];
type TargetKind = "asset" | "derived_asset" | "storyboard";

/** 任务诊断 `gridSplit` 的写入形状；UI 与排障只读它。 */
interface GridSplitDiagnostics {
  registered: number;
  destinationMissing: { row: number; col: number }[];
  adoptRejected: { row: number; col: number; error: string }[];
}

/** 目标是否仍存在于本项目（入队后可能被删）。 */
function targetExists(db: MuvkaDb, projectId: string, kind: TargetKind, id: string): boolean {
  if (kind === "asset") {
    return Boolean(
      db
        .select({ id: assets.id })
        .from(assets)
        .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
        .get(),
    );
  }
  if (kind === "derived_asset") {
    return Boolean(
      db
        .select({ id: derivedAssets.id })
        .from(derivedAssets)
        .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, id)))
        .get(),
    );
  }
  return Boolean(
    db
      .select({ id: storyboards.id })
      .from(storyboards)
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, id)))
      .get(),
  );
}

/** 解出格子的回填目标；`new_derived` 经衍生资产 owner 幂等创建。目标不存在返回 null。 */
function resolveDestination(
  db: MuvkaDb,
  projectId: string,
  destination: Assignment["destination"],
): { kind: TargetKind; id: string } | null {
  if (destination.kind !== "new_derived") {
    return targetExists(db, projectId, destination.kind, destination.id)
      ? { kind: destination.kind, id: destination.id }
      : null;
  }
  const derived = deriveAsset(
    db,
    { projectId, actor: "worker", source: "task", operationId: newId("op") },
    { baseAssetId: destination.baseAssetId, kind: destination.derivedKind, name: destination.name },
  );
  return derived.ok ? { kind: "derived_asset", id: derived.value.id } : null;
}

/** 执行一次宫格切分任务（本地步骤，不计费、不派发）。 */
export async function runImageGridSplit(
  db: MuvkaDb,
  task: TaskRow,
  signal: AbortSignal | undefined,
): Promise<void> {
  const parsed = GridSplitPayloadSchema.safeParse(task.payload.gridSplit);
  if (!parsed.success) {
    throw new RefineError("grid_assignment_invalid", "the grid split request is malformed");
  }
  const payload = parsed.data;
  assertSourceUnchanged(payload);

  const srcPath = materializeForProvider(payload.sourceRef);
  const size = await probeImageDimensions(srcPath, signal);
  const layout: GridLayout = payload.layout;
  const grid = computeGridCells(size.width, size.height, layout);
  if (!grid.ok) throw new RefineError(grid.code, "the grid layout does not fit the source image");
  const cellOf = new Map<string, GridCell>(
    grid.cells.map((cell) => [`${cell.row}:${cell.col}`, cell]),
  );

  const diagnostics: GridSplitDiagnostics = {
    registered: 0,
    destinationMissing: [],
    adoptRejected: [],
  };
  type Planned = {
    assignment: Assignment;
    cell: GridCell;
    key: string;
    target: { kind: TargetKind; id: string };
  };
  const planned: Planned[] = [];
  for (const assignment of payload.assignments) {
    const cell = cellOf.get(`${assignment.cell.row}:${assignment.cell.col}`);
    if (!cell) {
      throw new RefineError("grid_assignment_invalid", "a cell is outside the grid");
    }
    const target = resolveDestination(db, task.projectId, assignment.destination);
    if (!target) {
      diagnostics.destinationMissing.push({ row: cell.row, col: cell.col });
      continue;
    }
    planned.push({
      assignment,
      cell,
      key: gridDerivationKey(task.id, cell.row, cell.col),
      target,
    });
  }

  const existingByKey = (key: string) =>
    db
      .select()
      .from(mediaCandidates)
      .where(
        and(eq(mediaCandidates.projectId, task.projectId), eq(mediaCandidates.derivationKey, key)),
      )
      .get();

  // 已登记的格子（重放）不再裁切、不再落盘，只补做采用
  const pending = planned.filter((item) => !existingByKey(item.key));
  const workDir = join(storageRoot(db), "work", newId("grd"));
  const refs = new Map<string, string>();
  try {
    if (pending.length > 0) {
      mkdirSync(workDir, { recursive: true });
      const outPaths = pending.map((_, index) => join(workDir, `cell-${index}.png`));
      await cropImageRects(
        srcPath,
        pending.map((item) => item.cell.rect),
        outPaths,
        signal,
      );
      pending.forEach((item, index) => {
        const path = outPaths[index];
        if (path) refs.set(item.key, storeBytes(db, readFileSync(path), "images", "image/png"));
      });
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  for (const item of planned) {
    signal?.throwIfAborted();
    let candidate = existingByKey(item.key);
    if (!candidate) {
      const filePath = refs.get(item.key);
      if (!filePath) continue;
      // 目标可能在裁切期间被删：只影响这一格
      if (!targetExists(db, task.projectId, item.target.kind, item.target.id)) {
        diagnostics.destinationMissing.push({ row: item.cell.row, col: item.cell.col });
        continue;
      }
      const recorded = recordDerivedMediaCandidate(db, {
        projectId: task.projectId,
        targetKind: item.target.kind,
        targetId: item.target.id,
        mediaKind: "image",
        filePath,
        derivation: {
          params: {
            kind: "grid_split",
            layout,
            cell: { row: item.cell.row, col: item.cell.col },
            rect: item.cell.rect,
          },
          key: item.key,
        },
        sources: [
          {
            role: "base",
            sourceCandidateId: payload.sourceCandidateId,
            sourceRef: payload.sourceRef,
          },
        ],
        snapshot: "none",
      });
      if ("error" in recorded) {
        throw new RefineError(recorded.error, "a grid cell candidate could not be recorded");
      }
      candidate = recorded.candidate;
      diagnostics.registered += 1;
    }
    if (!item.assignment.adopt) continue;
    const selected = selectMediaCandidate(db, {
      projectId: task.projectId,
      candidateId: candidate.id,
      confirmation: {
        confirmed: true,
        actor: payload.actorId ?? "grid_split",
        reason: "grid_split_assignment",
      },
    });
    if ("error" in selected) {
      diagnostics.adoptRejected.push({
        row: item.cell.row,
        col: item.cell.col,
        error: selected.error,
      });
    }
  }

  recordTaskOutputDiagnostic(db, task, "gridSplit", diagnostics);
  const produced = planned.filter((item) => existingByKey(item.key)).length;
  if (produced === 0) {
    throw new RefineError("grid_split_no_output", "no cell could be written to its destination");
  }
}
