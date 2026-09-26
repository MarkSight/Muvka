/**
 * 轨道关键帧入口：整份替换一条视频轨的关键帧序列。
 *
 * 边界：本层只做请求形状校验；取值域、引用归属与替换事务都在
 * `dataObjects/trackCommands.replaceTrackKeyframes`。被 `route.test.ts` 按源码文本扫描：必须保留
 * `replaceTrackKeyframes` 入口、`holdSec` / `segmentNote` 字段与 `max(10)` 上限。
 * 鉴权与隔离：`requireProject`；命令层再按 `projectId` 复查轨道与每个引用来源，跨项目引用按
 * `invalid_relation` 拒绝。
 */
import { serverContext } from "@/lib/server/context";
import { domainErrorStatus } from "@/lib/server/dataObjects/http";
import { replaceTrackKeyframes } from "@/lib/server/dataObjects/trackCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  /** 新序列，最多 10 帧；数组下标就是写入后的展示顺序。 */
  keyframes: z
    .array(
      z.object({
        /** 帧图来源：资产、衍生资产或分镜图。 */
        sourceKind: z.enum(["asset", "derived_asset", "storyboard_image"]),
        sourceId: z.string().min(1),
        /** 该帧停留时长，单位秒，闭区间 [1, 6]；超出由命令层再拒一次。 */
        holdSec: z.number().min(1).max(6),
        /** 段落说明，写进关键帧行供 UI 展示；缺省空串。 */
        segmentNote: z.string().default(""),
      }),
    )
    .max(10),
});

/**
 * 用给定序列整份替换该轨的关键帧。
 *
 * 输入：body 为上方 `Body`；`trackId` 取自路径。
 * 输出：`{count, keyframes}`，回显写入的序列。
 * 错误：404 `not_found`（项目不可见或轨道不存在）；400 `invalid_input`（body 不合法——空数组是合法的，
 * 等于清空关键帧）、`invalid_relation`（某个来源不属于本项目）。
 * 副作用：在一个事务里先清掉该轨 `role = keyframe` 的引用行，再按数组顺序插入新行；轨道本身不动。
 * 幂等：整份替换语义，同一份序列重复提交结果相同；`operationId` 固定为 `keyframes:{trackId}`，
 * 重复请求共享该键。
 */
export async function PUT(
  req: Request,
  ctx: { params: Promise<{ projectId: string; trackId: string }> },
) {
  const { projectId, trackId } = await ctx.params;
  if (!(await requireProject(projectId)))
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const result = replaceTrackKeyframes(
    serverContext().db,
    { projectId, actor: "user", source: "api", operationId: `keyframes:${trackId}` },
    trackId,
    parsed.data.keyframes,
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code, message: result.message },
      { status: domainErrorStatus(result.code) },
    );
  return NextResponse.json(result.value);
}
