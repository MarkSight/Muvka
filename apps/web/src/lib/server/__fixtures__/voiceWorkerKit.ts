/**
 * 音色相关 worker 测试的共用夹具：内存库 + 三个角色 + 一个启用的 TTS provider 配置，以及已就绪 / 草稿音色的播种。
 *
 * 不含任何 vi.mock：出站替身必须由各测试文件自己声明（vitest 的提升规则），这里只管库里的数据。
 * 假音频字节是占位（并非可解码的 wav），所以读音频时长与质检的地方一律由测试经 `deps` 注入。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type MarkArtLandDb,
  assets,
  characterBios,
  createDb,
  projects,
  providerConfigs,
  runMigrations,
  settings,
  toDataRef,
  users,
} from "@markartland/db";
import type { TaskRow } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { DEFAULT_COMMERCE_CONFIG, adjustAccount } from "../commerce";
import { materializeMediaVersion } from "../dataObjects/mediaVersionCommands";
import { createVoiceProfile, markVoiceProfileReady } from "../dataObjects/voiceProfileCommands";

const migrationsDirectory = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

export const VOICE_CONTEXT = {
  projectId: "prj_1",
  actor: "worker" as const,
  source: "task" as const,
  operationId: "op_test",
};

/** 三个角色：林晚、周岚（女）、陈屿（男），性别写在 `character_bios`；provider 配置按给定 id 启用。 */
export function makeVoiceDb(providers: readonly { id: string; models: readonly string[] }[]) {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_1", name: "U", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  if (providers.length > 0) {
    db.insert(providerConfigs)
      .values(
        providers.map(({ id: providerId }) => ({
          id: `pcf_${providerId}`,
          providerId,
          userId: null,
          enabled: true,
          inputValues: { apiKey: "key", baseUrl: "http://fake.provider.test" },
          enabledModels: [],
        })),
      )
      .run();
  }
  db.insert(settings)
    .values({
      key: "commerce.config.v1",
      value: JSON.stringify({
        ...DEFAULT_COMMERCE_CONFIG,
        tariffs: providers.flatMap(({ id: providerId, models }) =>
          models.map((model) => ({
            providerId,
            model,
            kind: "tts",
            unit: "character",
            creditsPerUnit: 1,
          })),
        ),
      }),
    })
    .run();
  adjustAccount(db, "usr_admin", {
    userId: "usr_1",
    tier: "free",
    targetBalance: 100000,
    expiresAt: null,
    reason: "test seed",
    requestId: "seed-balance",
  });
  const character = (id: string, name: string, createdAt: number) => ({
    id,
    projectId: "prj_1",
    type: "character",
    name,
    createdAt,
    updatedAt: createdAt,
  });
  db.insert(assets)
    .values([
      character("ast_lin", "林晚", 1),
      character("ast_zhou", "周岚", 2),
      character("ast_chen", "陈屿", 3),
    ])
    .run();
  db.insert(characterBios)
    .values([
      { id: "bio_1", projectId: "prj_1", name: "林晚", gender: "女", age: "young adult" },
      { id: "bio_2", projectId: "prj_1", name: "周岚", gender: "女", age: "adult" },
      { id: "bio_3", projectId: "prj_1", name: "陈屿", gender: "男", age: "adult" },
    ])
    .run();
  return db;
}

export type VoiceTestDb = ReturnType<typeof makeVoiceDb>;

/** 把占位音频字节落到 Data Root 并登记成音频媒体版本，返回版本 id。 */
export function seedAudioVersion(db: MarkArtLandDb, dataRoot: string, label: string): string {
  const directory = join(dataRoot, "audio");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `${label}.wav`);
  const bytes = Buffer.from(`anchor bytes ${label}`);
  writeFileSync(file, bytes);
  return materializeMediaVersion(db, {
    ownerUserId: "usr_1",
    dataRef: toDataRef(file),
    sha256: `sha_${label}`,
    byteLength: bytes.byteLength,
    mediaKind: "audio",
    mediaType: "audio/wav",
  }).id;
}

/** 播种一条已就绪的设计音色；`assetId` 给定时一并绑到该角色上。 */
export function seedReadyProfile(
  db: MarkArtLandDb,
  dataRoot: string,
  input: {
    name: string;
    gender: string;
    transcript?: string;
    assetId?: string;
    locked?: boolean;
    language?: string;
  },
) {
  const created = createVoiceProfile(db, VOICE_CONTEXT, {
    name: input.name,
    sourceKind: "designed",
    designInstructions: "温和的中年女声",
    gender: input.gender,
    ageHint: "adult",
    styleHint: "warm",
  });
  if (!created.ok) throw new Error(created.message);
  const ready = markVoiceProfileReady(db, VOICE_CONTEXT, created.value.id, {
    anchorMediaVersionId: seedAudioVersion(db, dataRoot, created.value.id),
    anchorTranscript: input.transcript ?? "这是锚点转写",
    language: input.language ?? "Chinese",
  });
  if (!ready.ok) throw new Error(ready.message);
  if (input.assetId) {
    db.update(assets)
      .set({
        voiceProfileId: created.value.id,
        voiceBindState: "succeeded",
        ...(input.locked ? { voiceLockedAt: 1 } : {}),
      })
      .where(eq(assets.id, input.assetId))
      .run();
  }
  return ready.value;
}

export function voiceTask(
  type: string,
  relatedObject: { kind: string; id: string },
  model: string,
  payload: Record<string, unknown> = {},
  id = `task_${type}`,
): TaskRow {
  return {
    id,
    projectId: "prj_1",
    type,
    state: "running",
    payload,
    relatedObject,
    model,
    createdAt: 1,
  } as unknown as TaskRow;
}
