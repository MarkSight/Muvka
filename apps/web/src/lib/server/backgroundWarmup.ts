import {
  type MarkArtLandDb,
  directorStyles,
  genreStrategies,
  migrateLegacyEpisodeData,
} from "@markartland/db";
import { BUILTIN_DIRECTOR_STYLES, BUILTIN_GENRE_STRATEGIES } from "@markartland/skills";
import { ensureMediaCandidatesBackfilled } from "./mediaCandidates";
import { measured } from "./perf";
import { migrateStoredFileRefsToDataRoot } from "./storageMigration";
import { ensureStoryboardRowsRepaired } from "./storyboardsMaintenance";
import { serverWarmup } from "./warmup";

export function startBackgroundWarmup(db: MarkArtLandDb, delayMs = 100): void {
  setTimeout(() => {
    void runBackgroundWarmup(db).catch((err) => {
      console.warn("[warmup] background warmup failed", err);
    });
  }, delayMs);
}

export async function runBackgroundWarmup(db: MarkArtLandDb): Promise<void> {
  await serverWarmup.runOnce("legacy-episode-migration", () =>
    measured("warmup:legacy-episode-migration", () => migrateLegacyEpisodeData(db)),
  );
  await serverWarmup.runOnce("stored-file-ref-migration", () =>
    measured("warmup:stored-file-ref-migration", () => {
      migrateStoredFileRefsToDataRoot(db);
    }),
  );
  await serverWarmup.runOnce("storyboard-row-repair", () =>
    measured("warmup:storyboard-row-repair", () => ensureStoryboardRowsRepaired(db)),
  );
  await serverWarmup.runOnce("media-candidate-backfill", () =>
    measured("warmup:media-candidate-backfill", () => ensureMediaCandidatesBackfilled(db)),
  );
  await serverWarmup.runOnce("seed-libraries", () =>
    measured("warmup:seed-libraries", () => seedLibraries(db)),
  );
}

function seedLibraries(db: MarkArtLandDb): void {
  for (const style of BUILTIN_DIRECTOR_STYLES) {
    db.insert(directorStyles).values(style).onConflictDoNothing().run();
  }
  for (const strategy of BUILTIN_GENRE_STRATEGIES) {
    db.insert(genreStrategies).values(strategy).onConflictDoNothing().run();
  }
}
