/**
 * 音色 / 素材库路由测试的共用夹具：内存库 + 两个用户、三个项目、角色与场景资产，以及播种音色 / 素材的小工具。
 *
 * 不含任何 vi.mock（提升规则要求出站替身由各测试文件自己声明）。项目归属：
 * `prj_1` 与 `prj_3` 属于 `usr_1`，`prj_2` 属于 `usr_2`；`prj_3` 用来断言「同一用户的另一个项目」也被隔离。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type MarkArtLandDb,
  assets,
  createDb,
  projects,
  runMigrations,
  toDataRef,
  users,
} from "@markartland/db";
import { materializeMediaVersion } from "../dataObjects/mediaVersionCommands";
import { createVoiceProfile, markVoiceProfileReady } from "../dataObjects/voiceProfileCommands";

export const USER_ID = "usr_1";

export function projectContext(projectId = "prj_1") {
  return { projectId, actor: "user" as const, source: "api" as const, operationId: "op_kit" };
}

export function makeRouteKitDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db);
  db.insert(users)
    .values([
      { id: "usr_1", name: "U1", passwordHash: "h", locale: "en", createdAt: 1 },
      { id: "usr_2", name: "U2", passwordHash: "h", locale: "en", createdAt: 1 },
    ])
    .run();
  db.insert(projects)
    .values([
      { id: "prj_1", userId: "usr_1", name: "P1", createdAt: 1, updatedAt: 1 },
      { id: "prj_2", userId: "usr_2", name: "P2", createdAt: 1, updatedAt: 1 },
      { id: "prj_3", userId: "usr_1", name: "P3", createdAt: 1, updatedAt: 1 },
    ])
    .run();
  const asset = (id: string, projectId: string, type: string, name: string) => ({
    id,
    projectId,
    type,
    name,
    createdAt: 1,
    updatedAt: 1,
  });
  db.insert(assets)
    .values([
      asset("ast_lin", "prj_1", "character", "林晚"),
      asset("ast_zhou", "prj_1", "character", "周岚"),
      asset("ast_scene", "prj_1", "scene", "画室"),
      asset("ast_foreign", "prj_3", "character", "别项目角色"),
    ])
    .run();
  return db;
}

/** 把占位音频字节落到 Data Root（调用方需已设置 `MARKARTLAND_DATA_DIR`）并登记成 usr_1 的音频媒体版本。 */
export function seedAudioVersion(db: MarkArtLandDb, dataRoot: string, label: string): string {
  const directory = join(dataRoot, "storage", "audio");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `${label}.wav`);
  const bytes = Buffer.from(`audio bytes ${label}`);
  writeFileSync(file, bytes);
  return materializeMediaVersion(db, {
    ownerUserId: USER_ID,
    dataRef: toDataRef(file),
    sha256: `sha_${label}`,
    byteLength: bytes.byteLength,
    mediaKind: "audio",
    mediaType: "audio/wav",
  }).id;
}

/** 播种一条草稿音色（设计来源）。 */
export function seedDraftProfile(db: MarkArtLandDb, projectId: string, name: string) {
  const created = createVoiceProfile(db, projectContext(projectId), {
    name,
    sourceKind: "designed",
    designInstructions: "温和的女声",
    gender: "女",
  });
  if (!created.ok) throw new Error(created.message);
  return created.value;
}

/** 播种一条已就绪的设计音色。 */
export function seedReadyProfile(
  db: MarkArtLandDb,
  dataRoot: string,
  projectId: string,
  name: string,
) {
  const draft = seedDraftProfile(db, projectId, name);
  const ready = markVoiceProfileReady(db, projectContext(projectId), draft.id, {
    anchorMediaVersionId: seedAudioVersion(db, dataRoot, draft.id),
    anchorTranscript: "锚点转写",
    language: "Chinese",
  });
  if (!ready.ok) throw new Error(ready.message);
  return ready.value;
}
