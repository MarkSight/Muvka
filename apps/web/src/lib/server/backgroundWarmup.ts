/**
 * 启动后的后台预热：延迟一小段时间再跑一轮数据迁移/修复与内置库播种，不阻塞首个请求。
 *
 * 数据通道：`serverContext` 启动 → {@link startBackgroundWarmup}（setTimeout）→ {@link runBackgroundWarmup}
 * → `serverWarmup` 控制器（每个步骤只成功跑一次）→ 迁移与修复 owner。
 * 边界：预热失败只记 console.warn，不改变启动结果；幂等由目标函数自身加控制器的「已完成不再跑」共同保证。
 */

import {
  type MarkArtLandDb,
  directorStyles,
  genreStrategies,
  migrateLegacyEpisodeData,
} from "@markartland/db";
import { BUILTIN_DIRECTOR_STYLES, BUILTIN_GENRE_STRATEGIES } from "@markartland/skills";
import { runStartupDataRepairs } from "./dataObjects/maintenanceAdapters";
import { measured } from "./perf";
import { migrateStoredFileRefsToDataRoot } from "./storageMigration";
import { serverWarmup } from "./warmup";

/** 延迟 `delayMs`（默认 100ms）再触发预热；不 await，也不把失败传给调用方。 */
export function startBackgroundWarmup(db: MarkArtLandDb, delayMs = 100): void {
  setTimeout(() => {
    void runBackgroundWarmup(db).catch((err) => {
      console.warn("[warmup] background warmup failed", err);
    });
  }, delayMs);
}

/**
 * 按固定顺序跑四个预热步骤（顺序 = 依赖顺序：先把旧数据迁到位，再播种内置库，避免种子数据被迁移逻辑改写）。
 * 每个步骤都经 `serverWarmup.runOnce`，同进程内成功过就不再跑；步骤抛错会让本次调用 reject。
 */
export async function runBackgroundWarmup(db: MarkArtLandDb): Promise<void> {
  await serverWarmup.runOnce("legacy-episode-migration", () =>
    measured("warmup:legacy-episode-migration", () => migrateLegacyEpisodeData(db)),
  );
  await serverWarmup.runOnce("stored-file-ref-migration", () =>
    measured("warmup:stored-file-ref-migration", () => {
      migrateStoredFileRefsToDataRoot(db);
    }),
  );
  await serverWarmup.runOnce("data-owner-repairs", () =>
    measured("warmup:data-owner-repairs", () => runStartupDataRepairs(db)),
  );
  await serverWarmup.runOnce("seed-libraries", () =>
    measured("warmup:seed-libraries", () => seedLibraries(db)),
  );
}

/**
 * 播种内置导演风格与类型策略：在一个事务里逐行插入，主键冲突时跳过（不覆盖用户改过的行）。
 */
function seedLibraries(db: MarkArtLandDb): void {
  db.transaction(() => {
    for (const style of BUILTIN_DIRECTOR_STYLES) {
      db.insert(directorStyles).values(style).onConflictDoNothing().run();
    }
    for (const strategy of BUILTIN_GENRE_STRATEGIES) {
      db.insert(genreStrategies).values(strategy).onConflictDoNothing().run();
    }
  });
}
