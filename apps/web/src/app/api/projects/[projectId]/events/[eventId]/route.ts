/**
 * 单条章节事件的编辑入口：确认/拒绝/撤回确认，以及改写抽取出来的事件字段。
 *
 * 数据通道：事件列表与时间线面板 → 本路由 → `patchChapterEvent`（`narrativeCommands`，章节事件的
 * 唯一命令 owner）→ `chapterEvents`。
 * 边界：本路由只鉴权、校验 body 与翻错误码；确认状态迁移与 `confirmedAt` 的取值规则在 `applyEventPatch`。
 * 不变量：事件必须属于本项目（查询与更新都带 `projectId`），跨项目 id 按不存在处理。
 * 错误码取舍：四个 0–10 评分字段越界回 `score_out_of_range`，其他非法输入回 `invalid_action`，
 * 两者都是 400——前端靠 code 决定提示文案。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描（该测试扫描整个
 *   `app/api`）：事件写入必须留在 `narrativeCommands`，本文件不得直接写表。
 */
import { serverContext } from "@/lib/server/context";
import {
  type ChapterEventPatchInput,
  patchChapterEvent,
} from "@/lib/server/dataObjects/narrativeCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { skeletonSourceLockError } from "@/lib/server/skeletonSourceLock";
import { NextResponse } from "next/server";
import { PatchBody } from "./contract";

type Params = { params: Promise<{ projectId: string; eventId: string }> };

/**
 * 改写一条章节事件。
 *
 * 鉴权：`requireProject`；命令层再按 `projectId` 收窄，跨项目 id 与不存在的 id 都返回 404。
 * 输入：`PatchBody`（见 `./contract`）。
 * 输出：`{ event }`，更新后的行。
 * 错误：400 `score_out_of_range`（评分越界）/ `invalid_action`（其他 schema 不过）、404 `event_not_found`。
 * 副作用：写一行 `chapterEvents`；`Date.now()` 由路由取一次再透传，保证一次请求里的确认/编辑时间一致。
 * 幂等：`confirm`/`unreject` 重复执行结果一致（`confirmedAt` 沿用首次确认时间）；`edit` 重复提交同一份
 * 字段不会产生额外变化。
 */
export async function PATCH(req: Request, ctx: Params) {
  const { projectId, eventId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const body = await readJsonBodyOrNull(req);
  const parsed = PatchBody.safeParse(body);
  if (!parsed.success) {
    // 评分越界与 action 非法都是 400，但要回不同 code：前者提示改数值，后者提示动作不认识。
    const hasScoreError = Array.isArray(body)
      ? false
      : Boolean(
          body &&
            typeof body === "object" &&
            [
              "mainPlotRelevance",
              "informationDensity",
              "emotionalIntensity",
              "adaptationValue",
            ].some((field) => field in body),
        );
    return NextResponse.json(
      { error: hasScoreError ? "score_out_of_range" : "invalid_action" },
      { status: 400 },
    );
  }

  const { db } = serverContext();
  // 骨架生成期间事件属于被锁来源（D-004）；先拒绝再进命令层，避免误报 404。
  const skeletonLock = skeletonSourceLockError(db, projectId);
  if (skeletonLock) return NextResponse.json({ error: "skeleton_source_locked" }, { status: 409 });
  const event = patchChapterEvent(
    db,
    projectId,
    eventId,
    parsed.data as ChapterEventPatchInput,
    Date.now(),
  );
  if (!event) return NextResponse.json({ error: "event_not_found" }, { status: 404 });
  return NextResponse.json({ event });
}
