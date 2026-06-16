import {
  type MarkArtLandDb,
  createDb,
  directorStyles,
  genreStrategies,
  migrateLegacyEpisodeData,
  runMigrations,
} from "@markartland/db";
import { BUILTIN_DIRECTOR_STYLES, BUILTIN_GENRE_STRATEGIES } from "@markartland/skills";
import { TaskCenter } from "@markartland/tasks";
import { ensureMediaCandidatesBackfilled } from "./mediaCandidates";
import { buildPoolPolicy, startHealthLoop } from "./schedulerPolicy";
import { migrateStoredFileRefsToDataRoot } from "./storageMigration";
import { ensureStoryboardRowsRepaired } from "./storyboardsMaintenance";
import { registerWorkers } from "./workers";

/**
 * Server-side singleton: one db connection + one task center per process.
 * Survives Next.js dev-mode module reloads via globalThis.
 */

interface ServerContext {
  db: MarkArtLandDb;
  taskCenter: TaskCenter;
}

const globalRef = globalThis as unknown as { __markartland?: ServerContext };

export function serverContext(): ServerContext {
  if (globalRef.__markartland) return globalRef.__markartland;

  const db = createDb();
  // The db package self-locates its bundled migrations via import.meta.url
  // (it runs unbundled as a server-external package).
  runMigrations(db);
  // Convert pre-episode-layer rows (legacy "script" workspaces, JSON
  // relationship arrays) into the episode model. Idempotent.
  migrateLegacyEpisodeData(db);
  // Convert machine-specific absolute file paths to Data Root-relative refs.
  migrateStoredFileRefsToDataRoot(db);
  // Repair legacy storyboard duplicates created by append-only regeneration.
  ensureStoryboardRowsRepaired(db);
  // Promote existing single media fields into selectable generated versions.
  ensureMediaCandidatesBackfilled(db);
  seedLibraries(db);

  // Each model connection is a managed pool; the scheduler reads per-provider
  // concurrency/rate/health live via this policy. maxConcurrency is the overall
  // safety cap across all pools.
  const taskCenter = new TaskCenter(db, {
    pollMs: 1500,
    maxConcurrency: 16,
    policy: buildPoolPolicy(db),
  });
  // Without registered workers the center polls forever and every task stays
  // "pending" — registration must happen before the loop starts.
  registerWorkers(db, taskCenter);
  taskCenter.start();
  startHealthLoop(db);

  globalRef.__markartland = { db, taskCenter };
  return globalRef.__markartland;
}

function seedLibraries(db: MarkArtLandDb): void {
  for (const style of BUILTIN_DIRECTOR_STYLES) {
    db.insert(directorStyles).values(style).onConflictDoNothing().run();
  }
  for (const strategy of BUILTIN_GENRE_STRATEGIES) {
    db.insert(genreStrategies).values(strategy).onConflictDoNothing().run();
  }
}
