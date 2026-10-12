import { join } from "node:path";
import {
  type MarkArtLandDb,
  assets,
  createDb,
  eq,
  imageFlows,
  projects,
  providerConfigs,
  runMigrations,
  tasks,
  users,
  voiceProfiles,
} from "@markartland/db";
import { DEFAULT_RESOLUTION, DEFAULT_VIDEO_RATIO } from "@markartland/shared/projectOptions";
import { TaskCenter } from "@markartland/tasks";
import { describe, expect, it } from "vitest";

import {
  PromptGenerationError,
  autoEnqueueObjectPrompt,
  resolveObjectPrompt,
} from "./promptGeneration";
import { skillSource } from "./skills";

/**
 * Coverage regression (2026-06-22 注入链统一): every object that owns a prompt
 * field must be classified by the standard service — no silent gap. Covers the
 * new clip / audio (assets.type) and image_flow target kinds, plus the
 * skill-reference contract the service depends on.
 */

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, join(process.cwd(), "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "zh", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Coverage fixture",
      artStyle: "2d_flat_design",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(providerConfigs)
    .values([
      {
        id: "pc_text",
        providerId: "openai-compatible",
        enabled: true,
        inputValues: { baseUrl: "http://127.0.0.1:1", apiKey: "test" },
        enabledModels: ["custom"],
      },
      {
        id: "pc_image",
        providerId: "generic-image",
        enabled: true,
        inputValues: {},
        enabledModels: ["default"],
      },
      {
        id: "pc_video",
        providerId: "generic-video",
        enabled: true,
        inputValues: {},
        enabledModels: ["first-frame-default"],
      },
    ])
    .run();
  return db;
}

function insertAsset(db: MarkArtLandDb, id: string, type: string) {
  if (type === "audio")
    db.insert(voiceProfiles)
      .values({
        id: "voice_1",
        projectId: "prj_1",
        name: "preset",
        sourceKind: "preset",
        sourceVoiceId: "vivian",
        consent: { kind: "synthetic" },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  db.insert(assets)
    .values({
      id,
      projectId: "prj_1",
      type,
      name: `${type} 资产`,
      description: `${type} 描述`,
      voiceProfileId: type === "audio" ? "voice_1" : null,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

describe("提示词覆盖：clip / audio / image_flow 全部进入标准服务", () => {
  it("clip 资产解析视频风格标签闭包，不再报 prompt_target_unsupported", () => {
    const db = makeDb();
    insertAsset(db, "ast_clip", "clip");
    const resolved = resolveObjectPrompt(db, "prj_1", { kind: "asset", id: "ast_clip" });
    const ids = resolved.manifest.nodes.map((n) => n.id);
    expect(resolved.manifest.closed).toBe(true);
    expect(ids).toContain("style_video_tags");
    expect(ids).toContain("target_profile");
    expect(resolved.system.length).toBeGreaterThan(0);
  });

  it("audio 资产解析音频闭包，voiceProfileId 作绑定审计且不入正文", () => {
    const db = makeDb();
    insertAsset(db, "ast_audio", "audio");
    const resolved = resolveObjectPrompt(db, "prj_1", { kind: "asset", id: "ast_audio" });
    const ids = resolved.manifest.nodes.map((n) => n.id);
    expect(resolved.manifest.closed).toBe(true);
    expect(ids).toContain("voice_binding");
    expect(resolved.source).not.toContain("voice_1"); // 绑定信息不写入生成正文
  });

  it("image_flow 解析图片风格锚定闭包并落点 image_flows.prompt", () => {
    const db = makeDb();
    db.insert(imageFlows)
      .values({
        id: "flw_1",
        projectId: "prj_1",
        name: "封面构图",
        prompt: "旧提示词",
        model: "generic-image::default",
        aspectRatio: DEFAULT_VIDEO_RATIO,
        quality: DEFAULT_RESOLUTION,
        styleNote: "强调留白",
        createdAt: 1,
      })
      .run();
    const resolved = resolveObjectPrompt(db, "prj_1", { kind: "image_flow", id: "flw_1" });
    const ids = resolved.manifest.nodes.map((n) => n.id);
    expect(resolved.manifest.closed).toBe(true);
    expect(ids).toContain("style_anchor");
    expect(resolved.currentPrompt).toBe("旧提示词");
  });

  it("每个 assets.type 取值都被分类：仅未知类型才拒绝", () => {
    const db = makeDb();
    for (const type of ["character", "scene", "prop", "clip", "audio"]) {
      insertAsset(db, `ast_${type}`, type);
      expect(() =>
        resolveObjectPrompt(db, "prj_1", { kind: "asset", id: `ast_${type}` }),
      ).not.toThrow();
    }
    insertAsset(db, "ast_unknown", "totally_unknown");
    expect(() =>
      resolveObjectPrompt(db, "prj_1", { kind: "asset", id: "ast_unknown" }),
    ).toThrowError(PromptGenerationError);
  });
});

describe("首次创建自动注入：事实落库后经标准服务授权提示词", () => {
  it("新建资产自动 enqueue prompt_generation 任务", () => {
    const db = makeDb();
    insertAsset(db, "ast_new", "character");
    const center = new TaskCenter(db);
    autoEnqueueObjectPrompt(db, center, "prj_1", { kind: "asset", id: "ast_new" });
    const rows = db.select().from(tasks).where(eq(tasks.type, "prompt_generation")).all();
    expect(rows.length).toBe(1);
    expect(rows[0]?.relatedObject).toMatchObject({ kind: "asset", id: "ast_new" });
  });

  it("缺少风格 skill 时静默跳过：不抛错、不建任务（观察者不杀主流程）", () => {
    const db = makeDb();
    db.update(projects)
      .set({ artStyle: "no_such_style_pack" })
      .where(eq(projects.id, "prj_1"))
      .run();
    insertAsset(db, "ast_new", "character");
    const center = new TaskCenter(db);
    expect(() =>
      autoEnqueueObjectPrompt(db, center, "prj_1", { kind: "asset", id: "ast_new" }),
    ).not.toThrow();
    const rows = db.select().from(tasks).where(eq(tasks.type, "prompt_generation")).all();
    expect(rows.length).toBe(0);
  });
});

describe("skill 引用契约：服务依赖的 skill 必须存在、启用、可发现", () => {
  it("分镜通用技法 skill 可被服务发现且启用", () => {
    const skill = skillSource().find("storyboard-prompt-techniques");
    expect(skill).toBeDefined();
    expect(skill?.enabled).toBe(true);
    // 通用技法不是 overview 折叠层，且未被禁用模型调用导致不可发现。
    expect(skill?.isOverview).toBe(false);
  });

  it("至少存在一个启用的 style-* 风格 skill 供服务注入", () => {
    const styles = skillSource()
      .all()
      .filter((s) => s.name.startsWith("style-") && s.enabled);
    expect(styles.length).toBeGreaterThan(0);
  });
});
