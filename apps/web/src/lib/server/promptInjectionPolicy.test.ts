/**
 * 提示词注入策略的回归守卫：项目上下文、注入范围与图片意图编译，另含两条源码/skill 断言。
 *
 * 为何用源码断言：agent HTTP route 的上下文构建要 Next 请求上下文与会话，单测跑不到，只能锁
 * route 引用了 `buildProjectAgentTurnContext` 这一接线；技能库里的 `generate-assets` 是外部内容，
 * 断言它引用 `create_generation_task` 而不是退役工具名属于契约核对。
 * 被扫描文件（改它们注释前先读本文件）：`src/app/api/projects/[projectId]/agent/route.ts` 与技能库
 * 的 `generate-assets`；注释里不要写出退役的工具名。
 * 守护的契约：
 *   1. 基础资产与衍生资产的图片意图固定 16:9 加项目分辨率，旧画幅片段在发送前被替换；
 *   2. 衍生资产必须带基础主图作身份参考，旧数据缺 `referenceImagePath` 时回落主图；
 *   3. `assets.prompt` 为空或只有临时文本时，图片派发仍要给出三视图结构与项目风格锚点；
 *   4. 风格锚点对全部图片目标只注入一次；项目上下文只有一个入口。
 * 来源：`docs/fixlog/20260623-资产图片比例统一16-9.md`、
 * `docs/fixlog/20260623-衍生资产生成丢失主图参考.md`、
 * `docs/fixlog/20260905-角色三视图与风格锚定丢失.md`（原始失败：`intent.content.text` 只有
 * description 拼接画幅，不含 `front view` / `side view` / `back view`，也没有风格锚点）。
 * 夹具：`makeDb` 的项目行给全 `artStyle` / `genre` / `episodeCount` / `episodeDurationSec`（秒）/
 * `videoRatio` / `imageQuality`，这些字段就是上下文与注入文案的来源。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type MarkArtLandDb,
  assets,
  createDb,
  derivedAssets,
  imageFlows,
  mediaAssetVersions,
  projects,
  runMigrations,
  storyboardAssets,
  storyboards,
  users,
} from "@markartland/db";
import { FileSkillSource, builtinLibraryDir } from "@markartland/skills";
import { describe, expect, it } from "vitest";
import {
  buildGenerationEnvelope,
  buildProjectAgentTurnContext,
  compileImageGenerationIntent,
  compileImageGenerationRequest,
} from "./promptInjectionPolicy";

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Prompt Policy",
      intro: "A city romance mini drama",
      projectType: "comic_drama",
      artStyle: "realpeople_modern_city",
      genre: "urban_workplace_drama",
      episodeCount: 12,
      episodeDurationSec: 75,
      videoRatio: "16:9",
      imageQuality: "1080p",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

describe("prompt injection policy", () => {
  it("builds the same project turn context for all agent HTTP routes", () => {
    const route = readFileSync(
      join(process.cwd(), "src/app/api/projects/[projectId]/agent/route.ts"),
      "utf8",
    );

    expect(route).toContain("buildProjectAgentTurnContext");
    expect(route).toContain("session.send(parsed.data.message, {");
  });

  it("keeps the generate-assets skill aligned with the current task tool contract", () => {
    const source = new FileSkillSource([builtinLibraryDir()]);
    const skill = source.find("generate-assets")?.instructions ?? "";

    expect(skill).toContain("create_generation_task");
    expect(skill).not.toContain("generate_assets_images");
  });

  it("normalizes project context through one policy entrypoint", () => {
    const db = makeDb();

    const context = buildProjectAgentTurnContext(db, "prj_1", {
      stage: "production",
      route: "/p/prj_1/production",
      activeTab: "storyboards",
    });

    expect(context).toContain("[SYSTEM PROJECT CONTEXT]");
    expect(context).toContain("- art style: realpeople_modern_city");
    expect(context).toContain("- video ratio: 16:9");
    expect(context).toContain("- image quality: 1080p");
    expect(context).toContain("[SYSTEM SURFACE CONTEXT]");
    expect(context).toContain("- active tab: storyboards");
  });

  it("adds project style, negative prompt, aspect, and resolution once for storyboard frames", () => {
    const db = makeDb();
    const anchor = buildGenerationEnvelope(db, "prj_1", "storyboard").positiveStyle!;
    db.insert(storyboards)
      .values({
        id: "sb_1",
        projectId: "prj_1",
        episode: 1,
        sceneNo: 1,
        order: 1,
        durationSec: 4,
        visualPrompt: `Wide shot of two leads entering an office lobby, ${anchor}`,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const intent = compileImageGenerationIntent(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_1",
    });

    expect(intent.content.text.split(anchor).length - 1).toBe(1);
    expect(intent.content.negative).toContain("no 3D render");
    expect(intent.aspect).toBe("16:9");
    expect(intent.resolution).toBe("1080p");
  });

  it("regression: asset and derived asset image requests stay 16:9 with project resolution（2026-06-23）", () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "Lead",
        description: "Female lead, concise design notes",
        prompt: "character design sheet, aspect ratio 4:1, front side back views",
        generatedImagePath: "storage/images/lead-main.png",
        sheetConfirmedImagePath: "storage/images/lead-main.png",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(derivedAssets)
      .values({
        id: "drv_1",
        projectId: "prj_1",
        baseAssetId: "ast_1",
        kind: "costume",
        name: "Lead - rain coat",
        prompt: "same character wearing a yellow rain coat, 画面比例 1:1",
        createdAt: 1,
      })
      .run();

    const assetIntent = compileImageGenerationIntent(db, {
      projectId: "prj_1",
      targetKind: "asset",
      targetId: "ast_1",
    });
    const derivedIntent = compileImageGenerationIntent(db, {
      projectId: "prj_1",
      targetKind: "derived_asset",
      targetId: "drv_1",
    });

    expect(assetIntent.aspect).toBe("16:9");
    expect(derivedIntent.aspect).toBe("16:9");
    expect(assetIntent.resolution).toBe("1080p");
    expect(derivedIntent.resolution).toBe("1080p");
    expect(assetIntent.content.text).toContain("16:9 canvas");
    expect(assetIntent.content.text).not.toContain("4:1");
    expect(derivedIntent.content.text).toContain("16:9 canvas");
    expect(derivedIntent.content.text).not.toContain("1:1");
    expect(derivedIntent.content.negative).toContain("no 3D render");
  });

  it("regression: derived asset generation uses the base main image as identity reference（2026-06-23）", () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "Lead",
        description: "Female lead",
        prompt: "character design sheet",
        generatedImagePath: "storage/images/lead-main.png",
        sheetConfirmedImagePath: "storage/images/lead-main.png",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(derivedAssets)
      .values({
        id: "drv_1",
        projectId: "prj_1",
        baseAssetId: "ast_1",
        kind: "costume",
        name: "Lead - rain coat",
        prompt: "same character wearing a yellow rain coat",
        referenceImagePath: "storage/images/lead-main.png",
        generatedImagePath: "storage/images/old-rain-coat.png",
        createdAt: 1,
      })
      .run();

    const generateIntent = compileImageGenerationIntent(db, {
      projectId: "prj_1",
      targetKind: "derived_asset",
      targetId: "drv_1",
    });
    const editIntent = compileImageGenerationIntent(db, {
      projectId: "prj_1",
      targetKind: "derived_asset",
      targetId: "drv_1",
      instruction: "make the rain coat darker",
    });

    expect(generateIntent.material).toEqual([
      { role: "identity_ref", value: "storage/images/lead-main.png", label: "Lead" },
    ]);
    expect(editIntent.material.map((item) => item.value)).toEqual([
      "storage/images/old-rain-coat.png",
      "storage/images/lead-main.png",
    ]);
  });

  it("regression: legacy derived assets fall back to the base main image when reference is missing（2026-06-23）", () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "Lead",
        description: "Female lead",
        prompt: "character design sheet",
        generatedImagePath: "storage/images/lead-main.png",
        sheetConfirmedImagePath: "storage/images/lead-main.png",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(derivedAssets)
      .values({
        id: "drv_1",
        projectId: "prj_1",
        baseAssetId: "ast_1",
        kind: "costume",
        name: "Lead - rain coat",
        prompt: "same character wearing a yellow rain coat",
        createdAt: 1,
      })
      .run();

    const intent = compileImageGenerationIntent(db, {
      projectId: "prj_1",
      targetKind: "derived_asset",
      targetId: "drv_1",
    });

    expect(intent.material).toEqual([
      { role: "identity_ref", value: "storage/images/lead-main.png", label: "Lead" },
    ]);
  });

  it("applies project style policy to image-flow generations without overriding explicit aspect", () => {
    const db = makeDb();
    db.insert(imageFlows)
      .values({
        id: "flow_1",
        projectId: "prj_1",
        name: "Free composition",
        prompt: "A polished key visual for the main couple",
        model: "image-model",
        aspectRatio: "1:1",
        quality: "480p",
        createdAt: 1,
      })
      .run();

    const intent = compileImageGenerationIntent(db, {
      projectId: "prj_1",
      targetKind: "image_flow",
      targetId: "flow_1",
    });

    expect(intent.content.text).toContain("A polished key visual");
    expect(intent.content.text).toContain("live-action cinematic photography");
    expect(intent.content.negative).toContain("no 2D cartoon");
    expect(intent.aspect).toBe("1:1");
    expect(intent.resolution).toBe("480p");
  });

  it("regression: base asset image dispatch keeps turnaround structure when the prompt is empty or interim（2026-09-05）", () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_sunglasses",
        projectId: "prj_1",
        type: "character",
        name: "墨镜男",
        // 这里还没有 `prompt`：标准服务的 `prompt_generation` 是异步、尽力而为的
        //（`autoEnqueueObjectPrompt`），同一对象的图片任务可能先于它落地，也可能在它静默跳过
        //（缺风格技能或模型）之后才跑。两种情况都要求图片派发在 `assets.prompt` 为空时仍能兜住。
        description: "戴墨镜的男性角色，黑色皮夹克",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const intent = compileImageGenerationIntent(db, {
      projectId: "prj_1",
      targetKind: "asset",
      targetId: "ast_sunglasses",
    });

    expect(intent.content.text).toContain("front view");
    expect(intent.content.text).toContain("side view");
    expect(intent.content.text).toContain("back view");
    expect(intent.content.text).toContain("戴墨镜的男性角色，黑色皮夹克");
    expect(intent.content.text).toContain("16:9 canvas");
  });

  it("regression: base asset and derived asset images carry the project's positive style anchor same as storyboard/image_flow（2026-09-05）", () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "Lead",
        description: "Female lead",
        prompt: "character design sheet, front view, side view, back view",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(derivedAssets)
      .values({
        id: "drv_1",
        projectId: "prj_1",
        baseAssetId: "ast_1",
        kind: "costume",
        name: "Lead - rain coat",
        prompt: "same character wearing a yellow rain coat",
        createdAt: 1,
      })
      .run();

    const assetIntent = compileImageGenerationIntent(db, {
      projectId: "prj_1",
      targetKind: "asset",
      targetId: "ast_1",
    });
    const derivedIntent = compileImageGenerationIntent(db, {
      projectId: "prj_1",
      targetKind: "derived_asset",
      targetId: "drv_1",
    });

    expect(assetIntent.content.text).toContain("live-action cinematic photography");
    expect(derivedIntent.content.text).toContain("live-action cinematic photography");
  });

  it("does not resolve an image target from another project", () => {
    const db = makeDb();
    db.insert(projects)
      .values({ id: "prj_2", userId: "usr_1", name: "Other", createdAt: 1, updatedAt: 1 })
      .run();
    db.insert(assets)
      .values({
        id: "ast_foreign",
        projectId: "prj_2",
        type: "character",
        name: "Foreign",
        prompt: "should not be visible",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    expect(() =>
      compileImageGenerationIntent(db, {
        projectId: "prj_1",
        targetKind: "asset",
        targetId: "ast_foreign",
      }),
    ).toThrow("Asset not found");
  });

  it("keeps storyboard scene/character/prop semantics canonical and diagnoses legacy projection", () => {
    const db = makeDb();
    db.insert(assets)
      .values([
        {
          id: "scene_1",
          projectId: "prj_1",
          type: "scene",
          name: "Lobby",
          generatedImagePath: "https://assets.test/lobby.png",
          sheetConfirmedImagePath: "https://assets.test/lobby.png",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "char_1",
          projectId: "prj_1",
          type: "character",
          name: "Lead",
          generatedImagePath: "https://assets.test/lead.png",
          sheetConfirmedImagePath: "https://assets.test/lead.png",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "prop_1",
          projectId: "prj_1",
          type: "prop",
          name: "Briefcase",
          generatedImagePath: "https://assets.test/briefcase.png",
          sheetConfirmedImagePath: "https://assets.test/briefcase.png",
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    db.insert(mediaAssetVersions)
      .values(
        [
          ["scene", "https://assets.test/lobby.png"],
          ["char", "https://assets.test/lead.png"],
          ["prop", "https://assets.test/briefcase.png"],
        ].map(([id, dataRef], index) => ({
          id: `media_${id}`,
          ownerUserId: "usr_1",
          dataRef: dataRef!,
          sha256: `sha256_${id}`,
          byteLength: 100 + index,
          mediaKind: "image",
          mediaType: "image/png",
          createdAt: 1,
        })),
      )
      .run();
    db.insert(storyboards)
      .values({
        id: "sb_semantic",
        projectId: "prj_1",
        episode: 1,
        sceneNo: 1,
        order: 0,
        visualPrompt: "Lead enters the lobby carrying a briefcase",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(storyboardAssets)
      .values(
        ["scene_1", "char_1", "prop_1"].map((assetId, order) => ({
          id: `join_${order}`,
          projectId: "prj_1",
          storyboardId: "sb_semantic",
          assetId,
          assetKind: "asset",
          order,
        })),
      )
      .run();

    const result = compileImageGenerationRequest(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_semantic",
      strictContinuity: true,
    });

    expect(result.continuity?.manifest.materials.map((item) => item.semanticRole)).toEqual([
      "scene",
      "identity",
      "prop",
    ]);
    // 必需视觉参考限 2 个（场景 + 主角色）；道具只作文字提及，不进图片参考。
    expect(result.intent.material.map((item) => item.value)).toEqual([
      "https://assets.test/lobby.png",
      "https://assets.test/lead.png",
    ]);
    expect(result.projectionDiagnostics).toEqual([
      expect.objectContaining({ code: "semantic_role_projected", semanticRole: "scene" }),
      expect.objectContaining({ code: "text_material_not_transportable", semanticRole: "prop" }),
    ]);
  });

  describe("qwen_compose 方言（分镜图走 TextEncodeQwenImage21）", () => {
    function composeFixture() {
      const db = makeDb();
      db.insert(assets)
        .values([
          {
            id: "scene_1",
            projectId: "prj_1",
            type: "scene",
            name: "Lobby",
            generatedImagePath: "https://assets.test/lobby.png",
            sheetConfirmedImagePath: "https://assets.test/lobby.png",
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: "char_1",
            projectId: "prj_1",
            type: "character",
            name: "Lead",
            generatedImagePath: "https://assets.test/lead.png",
            sheetConfirmedImagePath: "https://assets.test/lead.png",
            createdAt: 1,
            updatedAt: 1,
          },
        ])
        .run();
      db.insert(mediaAssetVersions)
        .values(
          [
            ["scene", "https://assets.test/lobby.png"],
            ["char", "https://assets.test/lead.png"],
          ].map(([id, dataRef], index) => ({
            id: `media_${id}`,
            ownerUserId: "usr_1",
            dataRef: dataRef!,
            sha256: `sha256_${id}`,
            byteLength: 100 + index,
            mediaKind: "image",
            mediaType: "image/png",
            createdAt: 1,
          })),
        )
        .run();
      // 真实存库形态：参考图行 + 画面事实一行倾倒（枚举、衔接标记、动作链）+ LLM 正文（含「画面无字幕…」）。
      db.insert(storyboards)
        .values({
          id: "sb_compose",
          projectId: "prj_1",
          episode: 1,
          sceneNo: 1,
          order: 0,
          visualPrompt: `参考图：@[asset:scene_1]、@[asset:char_1]
画面事实：Lead 走进大堂；close_up；static；(开篇)Lead 走进大堂→停步；车厢低鸣；关联对象：@[asset:scene_1]、@[asset:char_1]
【画面】Wide lobby, @[asset:char_1] walks in from the left, @[asset:scene_1] glass doors behind.
【风格】真人实拍摄影，电影级画面质感，画面无字幕、无水印、无标题叠字、无UI元素。`,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      db.insert(storyboardAssets)
        .values(
          ["scene_1", "char_1"].map((assetId, order) => ({
            id: `join_${order}`,
            projectId: "prj_1",
            storyboardId: "sb_compose",
            assetId,
            assetKind: "asset",
            order,
          })),
        )
        .run();
      return db;
    }

    it("写 Picture N 前言、去掉倾倒行与否定句，风格锚点不再带 no subtitles", () => {
      const db = composeFixture();
      const { intent } = compileImageGenerationRequest(db, {
        projectId: "prj_1",
        targetKind: "storyboard",
        targetId: "sb_compose",
        strictContinuity: true,
        imagePromptDialect: "qwen_compose",
      });
      const text = intent.content.text;
      expect(text).toContain("Picture 1 is a photograph of the location Lobby");
      expect(text).toContain("Picture 2 is a character reference sheet of Lead");
      expect(text).toContain("Wide lobby, Lead walks in from the left");
      for (const junk of [
        "画面事实",
        "close_up",
        "(开篇)",
        "→",
        "关联对象",
        "字幕",
        "@图",
        "@[asset",
        "no subtitles",
        "no captions",
        "no watermark",
      ]) {
        expect(text).not.toContain(junk);
      }
    });

    it("默认方言保持旧行为：仍是 @图N 标签", () => {
      const db = composeFixture();
      const { intent } = compileImageGenerationRequest(db, {
        projectId: "prj_1",
        targetKind: "storyboard",
        targetId: "sb_compose",
        strictContinuity: true,
      });
      expect(intent.content.text).toContain("@图1 为Lobby场景");
      expect(intent.content.text).not.toContain("Picture 1 is");
    });
  });

  it("preserves an existing base asset image through the canonical manifest", () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_preserve",
        projectId: "prj_1",
        type: "character",
        name: "Lead",
        prompt: "character turnaround",
        generatedImagePath: "https://assets.test/lead-current.png",
        sheetConfirmedImagePath: "https://assets.test/lead-current.png",
        structured: {
          visualSpec: {
            version: 1,
            kind: "character",
            canonicalName: "Lead",
            aliases: [],
            sourceRefs: [],
            face: "oval face",
            immutableTraits: ["silver ear cuff"],
          },
        },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(mediaAssetVersions)
      .values({
        id: "media_preserve",
        ownerUserId: "usr_1",
        dataRef: "https://assets.test/lead-current.png",
        sha256: "sha256_current",
        byteLength: 100,
        mediaKind: "image",
        mediaType: "image/png",
        createdAt: 1,
      })
      .run();

    const result = compileImageGenerationRequest(db, {
      projectId: "prj_1",
      targetKind: "asset",
      targetId: "ast_preserve",
      strictContinuity: true,
    });

    expect(result.continuity?.manifest.materials[0]).toMatchObject({
      semanticRole: "identity",
      contentHash: "sha256_current",
      required: true,
    });
    expect(result.intent.material).toEqual([
      {
        role: "identity_ref",
        value: "https://assets.test/lead-current.png",
        label: "Lead",
      },
    ]);
  });
});
