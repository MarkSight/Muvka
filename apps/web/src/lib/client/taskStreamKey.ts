/**
 * 任务到生成流键的映射：队列卡据此订阅该任务正在写的那条流，从而尾随实时文本而不只是转圈。
 *
 * 数据通道：worker 用 `@/lib/generationStreamKey` 发布 → 项目级 SSE → `useGenerationStream`。
 * 不变量：每个键必须与发布点（`apps/web/src/lib/server/workers.ts`、
 * `apps/web/src/lib/server/creativeDocumentTasks.ts`）完全一致；键模板只在 `generationStreamKey`
 * 定义，本模块不得自己拼串，否则客户端一条文本都收不到。
 * 边界：不订阅、不缓存，只算键；不支持流式文本的任务类型（图片 / 视频、导出等）返回 null，
 * 调用方按「没有实时预览」处理。
 */

import { generationStreamKey } from "@/lib/generationStreamKey";
import type { TaskRow } from "./taskQueueStore";

type RelatedObject = TaskRow["relatedObject"];

/**
 * 按任务类型分派到对应的流键。
 *
 * 文本类任务用关联对象 id 组键；`asset_extraction` 按项目组键（worker 在项目范围内去重资产，
 * 不按集隔离）；`creative_document_generation` 还要看关联对象种类，见
 * {@link creativeDocumentStreamKey}。关联对象缺失时返回 null，不猜。
 */
export function taskStreamKey(
  task: Pick<TaskRow, "type" | "projectId" | "relatedObject">,
): string | null {
  const related = task.relatedObject;
  switch (task.type) {
    case "story_bible_generation":
      return related ? generationStreamKey.bible(related.id) : null;
    case "chapter_outline_generation":
      return related ? generationStreamKey.outline(related.id) : null;
    case "chapter_writing":
      return related ? generationStreamKey.chapter(related.id) : null;
    case "chapter_event_extraction":
      return related ? generationStreamKey.events(related.id) : null;
    case "asset_extraction":
      return generationStreamKey.assets(task.projectId);
    case "creative_document_generation":
      return creativeDocumentStreamKey(task.projectId, related);
    default:
      return null;
  }
}

/**
 * 创作文档任务的流键：同一个任务类型按关联对象种类落到不同流。
 *
 * 认不出的种类（或没有关联对象）返回 null。`script_workspace` 与 `episode_workspace` 的 id 带
 * 后缀标明是哪一个产物，流键只用主体 id，见下面各分支的说明。
 */
function creativeDocumentStreamKey(projectId: string, related: RelatedObject): string | null {
  if (!related) return null;
  switch (related.kind) {
    case "script_workspace":
      // id 形如 `<projectId>:skeleton` 或 `<projectId>:strategy`，按后缀判是不是策略。
      return related.id.endsWith(":strategy")
        ? generationStreamKey.strategy(projectId)
        : generationStreamKey.skeleton(projectId);
    case "script_episode":
      return generationStreamKey.episodeScript(related.id);
    case "episode_workspace":
      // id 形如 `<scriptEpisodeId>:shooting_plan`——流本身只按分集 id 组键，
      // 所以这里要摘掉后缀。
      return generationStreamKey.shootingPlan(related.id.replace(/:shooting_plan$/, ""));
    case "storyboard_table":
      return generationStreamKey.storyboard(related.id);
    default:
      return null;
  }
}
