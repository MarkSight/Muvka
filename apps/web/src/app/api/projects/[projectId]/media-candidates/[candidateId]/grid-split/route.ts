/**
 * 宫格切分受理：把一张宫格图按用户指派的格子回填到各目标，冻结进 `image_grid_split` 任务。
 *
 * 数据通道：宫格切分面板 → 本路由（JSON）→ 校验 → `taskCenter.createOrReuseActive` →
 * `imageGridSplitWorker`。本地处理，不调模型、不计费。
 * 边界：回填目标完全由用户指派，未指派的格子不切；校验全部在入队前完成，失败不留任务。
 * 安全：`requireProject`；每个目的地按 `projectId` 校验存在性，他人项目与不存在不区分（404）。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { resolveRefineSource } from "@/lib/server/imageRefineSource";
import { RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { assets, derivedAssets, storyboards } from "@muvka/db";
import { GridLayoutSchema, computeGridCells } from "@muvka/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; candidateId: string }> };

/** 请求体读取上限：36 个指派加版式远小于 1 MiB。 */
const GRID_SPLIT_BODY_MAX_BYTES = 1024 * 1024;

const Body = z
  .object({
    layout: GridLayoutSchema,
    assignments: z
      .array(
        z
          .object({
            cell: z.object({ row: z.number().int().min(0), col: z.number().int().min(0) }),
            destination: z.discriminatedUnion("kind", [
              z.object({ kind: z.literal("asset"), id: z.string().min(1) }).strict(),
              z.object({ kind: z.literal("derived_asset"), id: z.string().min(1) }).strict(),
              z.object({ kind: z.literal("storyboard"), id: z.string().min(1) }).strict(),
              z
                .object({
                  kind: z.literal("new_derived"),
                  baseAssetId: z.string().min(1),
                  derivedKind: z.enum(["pose", "expression"]),
                  name: z.string().trim().min(1).max(80),
                })
                .strict(),
            ]),
            adopt: z.boolean().default(false),
          })
          .strict(),
      )
      .min(1)
      .max(36),
  })
  .strict();

type Destination = z.infer<typeof Body>["assignments"][number]["destination"];

function error(code: string, status: number) {
  return NextResponse.json({ error: code }, { status });
}

/**
 * 受理一次宫格切分。
 *
 * 输入：`{ layout, assignments[1..36] }`（strict）。
 * 输出：200 `{ ...TaskSubmissionResponse, taskId }`。
 * 错误：404 `not_found` / `grid_destination_not_found`；400 `invalid_input` / `grid_layout_invalid` /
 * `grid_cell_too_small` / `grid_assignment_invalid`（格子越界或重复）；409 `refine_source_not_ready` /
 * `refine_source_too_large`；413 `payload_too_large`。
 * 副作用：入队一个 `image_grid_split` 任务，`payload.gridSplit` 冻结提交者 id（采用格子时以它署名确认）。
 */
export async function POST(req: Request, ctx: Params) {
  const { projectId, candidateId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return error("not_found", 404);

  let raw: unknown;
  try {
    raw = await readJsonBody(req, GRID_SPLIT_BODY_MAX_BYTES);
  } catch (caught) {
    if (caught instanceof RequestBodyError) {
      return error(
        caught.code === "payload_too_large" ? caught.code : "invalid_input",
        caught.status,
      );
    }
    throw caught;
  }
  const parsed = Body.safeParse(raw);
  if (!parsed.success) return error("invalid_input", 400);
  const body = parsed.data;

  const { db, taskCenter } = serverContext();
  const source = await resolveRefineSource(db, projectId, candidateId, req.signal);
  if (!source.ok) {
    return source.reason === "not_found" ? error("not_found", 404) : error(source.reason, 409);
  }

  const cells = computeGridCells(source.width, source.height, body.layout);
  if (!cells.ok) return error(cells.code, 400);
  const seen = new Set<string>();
  for (const assignment of body.assignments) {
    const key = `${assignment.cell.row}:${assignment.cell.col}`;
    const inRange = cells.cells.some(
      (cell) => cell.row === assignment.cell.row && cell.col === assignment.cell.col,
    );
    if (!inRange || seen.has(key)) return error("grid_assignment_invalid", 400);
    seen.add(key);
  }

  const destinationExists = (destination: Destination): boolean => {
    switch (destination.kind) {
      case "asset":
      case "new_derived": {
        const id = destination.kind === "asset" ? destination.id : destination.baseAssetId;
        return Boolean(
          db
            .select({ id: assets.id })
            .from(assets)
            .where(and(eq(assets.id, id), eq(assets.projectId, projectId)))
            .get(),
        );
      }
      case "derived_asset":
        return Boolean(
          db
            .select({ id: derivedAssets.id })
            .from(derivedAssets)
            .where(
              and(eq(derivedAssets.id, destination.id), eq(derivedAssets.projectId, projectId)),
            )
            .get(),
        );
      case "storyboard":
        return Boolean(
          db
            .select({ id: storyboards.id })
            .from(storyboards)
            .where(and(eq(storyboards.id, destination.id), eq(storyboards.projectId, projectId)))
            .get(),
        );
    }
  };
  if (!body.assignments.every((assignment) => destinationExists(assignment.destination))) {
    return error("grid_destination_not_found", 404);
  }

  assertTaskEntrypoint("image_grid_split", "page_route");
  const result = taskCenter.createOrReuseActive({
    projectId,
    type: "image_grid_split",
    relatedObject: { kind: source.candidate.targetKind, id: source.candidate.targetId },
    description: "Split image grid",
    payload: {
      gridSplit: {
        sourceCandidateId: source.candidate.id,
        sourceRef: source.candidate.filePath,
        sourceSha256: source.sha256,
        layout: body.layout,
        assignments: body.assignments,
        actorId: project.userId,
      },
    },
  });
  const submission = emptyTaskSubmission();
  addTaskSubmission(submission, result);
  return NextResponse.json({ ...submission, taskId: result.task.id });
}
