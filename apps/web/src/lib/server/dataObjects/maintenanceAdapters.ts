import type { MarkArtLandDb } from "@markartland/db";
import { projects } from "@markartland/db";
import { reconcileProjectAssets } from "../assetReconcile";
import { ensureMediaCandidatesBackfilled } from "../mediaCandidates";
import { ensureStoryboardRowsRepaired } from "../storyboardsMaintenance";

export interface MaintenanceWriteContract {
  id: string;
  path: string;
  trigger: "startup_once" | "project_purge" | "append_only";
  tables: readonly string[];
  action: string;
  settlement: string;
}

export const MAINTENANCE_WRITE_CONTRACTS: readonly MaintenanceWriteContract[] = [
  {
    id: "legacy_rows",
    path: "packages/db/src/legacy.ts",
    trigger: "startup_once",
    tables: ["scriptWorkspaces", "scriptEpisodes", "storyboards", "videoTracks"],
    action: "convert legacy episode and relation projections before normal owners run",
    settlement: "idempotent once legacy rows and missing joins no longer exist",
  },
  {
    id: "data_root_refs",
    path: "apps/web/src/lib/server/storageMigration.ts",
    trigger: "startup_once",
    tables: ["settings", "imageFlows", "agentSessions", "skillRegistry"],
    action: "rewrite machine-specific file references to Data Root-relative references",
    settlement: "idempotent once every stored reference is portable",
  },
  {
    id: "storyboard_repair",
    path: "apps/web/src/lib/server/storyboardsMaintenance.ts",
    trigger: "startup_once",
    tables: ["storyboards", "videoTracks"],
    action: "merge duplicate storyboard rows and rewire normalized relations",
    settlement: "idempotent once duplicate logical keys and dangling pointers are absent",
  },
  {
    id: "project_purge",
    path: "apps/web/src/lib/server/projectDeletion.ts",
    trigger: "project_purge",
    tables: ["project-scoped aggregates"],
    action: "coordinate cross-aggregate deletion and selected Data Root cleanup",
    settlement: "project row and all project-scoped rows are absent",
  },
  {
    id: "usage_append",
    path: "apps/web/src/lib/server/usage.ts",
    trigger: "append_only",
    tables: ["usageRecords"],
    action: "append immutable metering observations",
    settlement: "records are never updated; project purge may delete the project partition",
  },
];

export function runStartupDataRepairs(db: MarkArtLandDb): void {
  ensureStoryboardRowsRepaired(db);
  ensureMediaCandidatesBackfilled(db);
  for (const project of db.select({ id: projects.id }).from(projects).all())
    reconcileProjectAssets(db, project.id);
}
