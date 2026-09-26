/**
 * 视觉一致性面板的只读查询出口：按页面当前显示的行批量取一致性卡片数据。
 *
 * 数据通道：制作页把可见行的 `kind` + `id` 发过来 → 本模块校验取值域与数量 → 组合逻辑在
 * `lib/server/visualContinuityView.ts`，那里复用各连续性 owner 的判定 → 本模块只回 `items`。
 * 边界：不重算任何一致性结论，不写库。
 */
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import {
  VISUAL_CONTINUITY_TARGET_KINDS,
  type VisualContinuityTargetKind,
  isVisualContinuityTargetKind,
  loadVisualContinuityItems,
} from "@/lib/server/visualContinuityView";
import { NextResponse } from "next/server";

/** 单次请求的目标上限；200 是本路由的约定值，没有外部来源，用来挡住无界读取。 */
const MAX_TARGETS = 200;

/**
 * 读一批目标（资产、衍生资产、分镜、视频轨）的视觉一致性信息。
 *
 * 鉴权与隔离：`requireProject`；`loadVisualContinuityItems` 内部按 `projectId` 查行。
 * 输入：query `kind`（取值域见 `VISUAL_CONTINUITY_TARGET_KINDS`）与一个或多个 `id`（逗号分隔或
 * 重复出现均可，去重后使用）。
 * 输出：`{ items }`；行已被删的目标直接跳过，所以过期页面 id 只表现为少一张卡。
 * 错误：项目不可见 404 `not_found`；400 `invalid_input`——`kind` 不在取值域时附 `expectedKind`，
 * `id` 超过 `MAX_TARGETS` 时附 `maxTargets` 与 `requested`。`id` 为空返回 `{ items: [] }` 而不是错误。
 * 副作用：无，只读。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(req.url);
  const kindParam = url.searchParams.get("kind") ?? "";
  if (!isVisualContinuityTargetKind(kindParam)) {
    return NextResponse.json(
      { error: "invalid_input", expectedKind: VISUAL_CONTINUITY_TARGET_KINDS },
      { status: 400 },
    );
  }
  const kind: VisualContinuityTargetKind = kindParam;
  const ids = [
    ...new Set(
      url.searchParams
        .getAll("id")
        .flatMap((value) => value.split(","))
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ];
  if (ids.length === 0) return NextResponse.json({ items: [] });
  if (ids.length > MAX_TARGETS) {
    return NextResponse.json(
      { error: "invalid_input", maxTargets: MAX_TARGETS, requested: ids.length },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  const items = loadVisualContinuityItems(db, {
    projectId,
    targets: ids.map((id) => ({ kind, id })),
  });
  return NextResponse.json({ items });
}
