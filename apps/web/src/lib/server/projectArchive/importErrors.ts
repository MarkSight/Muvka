/**
 * 项目包导入 / 克隆的类型化失败（D-1112）。
 *
 * 用途：导入编排与媒体登记把「包本身有问题」「会话复制失败」「克隆源不存在」统一抛成 `ProjectImportError`，
 * 任务中心按 `retry` 判定不重试，诊断码文案由 `code` 在 `diagnosticCodeText.ts` 与三语字典里登记。
 * 不变量：`message` 只含 `code`，不含用户内容与路径；排查细节放进 `detail`，只进导入报告、不进消息。
 */

/** 导入失败码，逐行字面量以便诊断码登记扫描。 */
export type ProjectImportErrorCode =
  | "archive_invalid"
  | "archive_format_unsupported"
  | "archive_schema_newer"
  | "archive_media_corrupt"
  | "archive_session_copy_failed"
  | "clone_source_missing";

/** 判定类失败：包或源不会因重试变好，任务中心据 `retry` 直接终止。 */
export class ProjectImportError extends Error {
  readonly retry = { retry: false as const };

  constructor(
    readonly code: ProjectImportErrorCode,
    readonly detail?: string,
  ) {
    super(code);
    this.name = "ProjectImportError";
  }
}
