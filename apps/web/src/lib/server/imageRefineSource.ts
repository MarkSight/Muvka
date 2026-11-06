/**
 * 精修 / 宫格切分的来源候选判定（D-706、D-711）：三个受理路由共用同一份「来源是否就绪」规则。
 *
 * 数据通道：路由 → 本模块 → `mediaCandidates` 行 + 本机像素探测（`probeImageDimensions`）。
 * 只读，不写库、不落盘。来源就绪 = 候选存在于本项目、已成功、有文件、是图片、挂在资产 / 衍生资产 / 分镜上，
 * 且文件确实是可读的图片。
 */
import { type MuvkaDb, mediaCandidates, resolveDataPath } from "@muvka/db";
import { and, eq } from "drizzle-orm";
import { probeImageDimensions } from "./ffmpeg";
import { REFINE_MAX_PIXELS } from "./imageRefineSpec";
import { mediaCandidateBodyHash } from "./mediaCandidates";

/** 精修与宫格切分支持的目标类别。 */
const REFINE_TARGET_KINDS = new Set(["asset", "derived_asset", "storyboard"]);

export type RefineSourceFailure =
  | "not_found"
  | "refine_source_not_ready"
  | "refine_source_too_large";

export type RefineSourceResult =
  | {
      ok: true;
      candidate: typeof mediaCandidates.$inferSelect & { filePath: string };
      width: number;
      height: number;
      /** 登记时对来源字节的摘要，供 worker 校验来源未被替换；读不到为 null。 */
      sha256: string | null;
    }
  | { ok: false; reason: RefineSourceFailure; width?: number; height?: number };

/**
 * 解析并校验来源候选。候选按 `projectId` 收窄，他人项目与不存在不区分（`not_found`）。
 * 探测失败（文件缺失、不是图片）一律按「来源未就绪」处理，不透出底层原因。
 */
export async function resolveRefineSource(
  db: MuvkaDb,
  projectId: string,
  candidateId: string,
  signal?: AbortSignal,
): Promise<RefineSourceResult> {
  const candidate = db
    .select()
    .from(mediaCandidates)
    .where(and(eq(mediaCandidates.id, candidateId), eq(mediaCandidates.projectId, projectId)))
    .get();
  if (!candidate) return { ok: false, reason: "not_found" };
  const filePath = candidate.filePath?.trim();
  if (
    candidate.state !== "succeeded" ||
    !filePath ||
    candidate.mediaKind !== "image" ||
    !REFINE_TARGET_KINDS.has(candidate.targetKind)
  ) {
    return { ok: false, reason: "refine_source_not_ready" };
  }
  let width: number;
  let height: number;
  try {
    ({ width, height } = await probeImageDimensions(resolveDataPath(filePath), signal));
  } catch (error) {
    if (signal?.aborted) throw error;
    return { ok: false, reason: "refine_source_not_ready" };
  }
  if (width * height > REFINE_MAX_PIXELS) {
    return { ok: false, reason: "refine_source_too_large", width, height };
  }
  return {
    ok: true,
    candidate: { ...candidate, filePath },
    width,
    height,
    sha256: mediaCandidateBodyHash({ filePath }),
  };
}
