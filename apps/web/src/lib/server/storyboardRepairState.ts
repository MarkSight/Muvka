/** 已有分镜修订的技能适配器：复用原读取/审批，写入仍只经过分镜命令 owner。 */
import type { ProjectStateAccess } from "@muvka/agent";
import { type MuvkaDb, scriptEpisodes } from "@muvka/db";
import {
  StoryboardRowInputSchema,
  projectChangeResult,
  storyboardRowInputToWriteRow,
} from "@muvka/shared";
import { and, eq } from "drizzle-orm";
import { writeStoryboards } from "./dataObjects/storyboardCommands";
import { collectStoryboardPlanFindings } from "./storyboardPlanFindings";
import { storyboardRepairSource } from "./storyboardRepairContract";

export function createStoryboardRepairState(
  db: MuvkaDb,
  projectId: string,
  episodeId: string,
  sourceFingerprint: string,
  base: Pick<ProjectStateAccess, "read" | "write">,
  onCommitted?: (kind: "storyboards" | "workspace") => void,
): Pick<ProjectStateAccess, "read" | "write"> {
  let committed = false;
  return {
    read: async (kind, query = {}) => {
      const result = await base.read(kind, query);
      return kind === "storyboards"
        ? {
            storyboards: result,
            storyboardAssets: storyboardRepairSource(db, projectId, episodeId).refs,
            planFindings: collectStoryboardPlanFindings(db, projectId, episodeId),
          }
        : result;
    },
    write: async (kind, data, action) => {
      if (data.scriptEpisodeId !== episodeId || action === "delete" || action === "replace")
        return { error: "background_generation_write_out_of_scope" };
      if (kind === "episode_production_workspace" && data.kind === "storyboard_table") {
        if (!committed || collectStoryboardPlanFindings(db, projectId, episodeId).length)
          return { error: "generated_content_missing" };
        const result = await base.write(kind, data, action);
        if (result && typeof result === "object" && !("error" in result))
          onCommitted?.("workspace");
        return result;
      }
      if (kind !== "storyboards") return { error: "background_generation_write_out_of_scope" };
      if (committed) return { error: "content_exists" };
      const episode = db
        .select()
        .from(scriptEpisodes)
        .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
        .get();
      if (!episode) return { error: "episode_not_found" };
      let rows = Array.isArray(data.rows) ? data.rows : [];
      if (data.storyboardSchemaVersion === 1) {
        const parsed = rows.map((row) => StoryboardRowInputSchema.safeParse(row));
        const errors = parsed.flatMap((result, index) =>
          result.success
            ? []
            : result.error.issues.map((issue) => ({
                path: `rows[${index}].${issue.path.join(".")}`,
                message: issue.message,
              })),
        );
        if (errors.length) return { error: "invalid_input", repairHints: errors };
        rows = parsed.flatMap((result) =>
          result.success ? [storyboardRowInputToWriteRow(result.data)] : [],
        );
      }
      if (!rows.length)
        return {
          error: "invalid_input",
          message: "Provide the complete repaired storyboard rows.",
        };
      const written = writeStoryboards(
        db,
        { projectId, actor: "agent", source: "task", operationId: "storyboard-repair" },
        episode,
        rows,
        false,
        undefined,
        { sourceFingerprint },
      );
      if (!written.ok)
        return {
          error: written.code,
          message: written.message,
          ...((written.details as object) ?? {}),
        };
      committed = true;
      onCommitted?.("storyboards");
      return projectChangeResult(written.changes, written.value);
    },
  };
}
