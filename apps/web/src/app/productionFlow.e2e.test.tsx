import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Route, expect, test } from "@playwright/test";
import Database from "better-sqlite3";

/** Replace paid generators with fixed outputs. Reads, navigation, adoption and media serving use the real app. */
test("a creator can finish one episode using only Next and its candidate picker", async ({
  page,
}) => {
  const root = process.env.MUVKA_HOME_E2E_DATA_DIR;
  if (!root || root !== process.env.MUVKA_DATA_DIR)
    throw new Error("Isolated UI test data root required");
  await page.goto("/login");
  const { projectId, episodeId, otherEpisodeId } = await page.evaluate(async () => {
    async function post(path: string, data: object) {
      const response = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      if (!response.ok) throw new Error(`${path}: ${response.status}`);
      return response.json();
    }
    await post("/api/auth/login", { name: "Mark", password: "HomeUiTest123" });
    localStorage.setItem("mal_locale", "zh");
    const { project } = await post("/api/projects", { name: "单集制作验收" });
    const path = `/api/projects/${project.id}/episodes`;
    const other = await post(path, { name: "另一集", content: "另一份剧本" });
    const current = await post(path, { name: "竹林", content: "无名在竹林中抬头。" });
    return {
      projectId: project.id,
      episodeId: current.episode.id,
      otherEpisodeId: other.episode.id,
    };
  });
  const db = new Database(join(root, "muvka.sqlite"));
  try {
    const base = `/api/projects/${projectId}`;
    const asset = `ast_${episodeId}`;
    const variant = `variant_${episodeId}`;
    const shot = `shot_${episodeId}`;
    const poster = `storage/images/${asset}.png`;
    const clip = `storage/videos/${shot}.webm`;
    mkdirSync(dirname(join(root, poster)), { recursive: true });
    mkdirSync(dirname(join(root, clip)), { recursive: true });
    copyFileSync(join(process.cwd(), "public", "favicon.png"), join(root, poster));
    copyFileSync(
      join(process.cwd(), "src/app/__fixtures__/production-preview.webm"),
      join(root, clip),
    );
    const submitted: string[] = [];
    async function complete(route: Route, key: string) {
      submitted.push(key);
      await route.fulfill({ json: { taskIds: [key], createdTaskIds: [key], failures: [] } });
    }
    await page.route(`**${base}/episodes/${episodeId}/extract`, async (route) => {
      db.prepare(
        "INSERT INTO assets(id,project_id,type,name,created_at,updated_at) VALUES(?,?,'character','无名',1,1)",
      ).run(asset, projectId);
      db.prepare(
        "INSERT INTO script_episode_assets(id,project_id,script_episode_id,asset_id,created_at) VALUES(?,?,?,?,1)",
      ).run(asset, projectId, episodeId, asset);
      await complete(route, "extract");
    });
    await page.route(`**${base}/creative-documents/generate`, async (route) => {
      const { target, episodeId: targetId } = route.request().postDataJSON();
      expect(targetId).toBe(episodeId);
      if (target === "shooting_plan") {
        db.prepare(
          "INSERT INTO episode_production_workspaces(id,project_id,script_episode_id,kind,content,updated_at) VALUES(?,?,?,'shooting_plan','竹林近景。⑦ 衍生资产预划清单：无名夜行装',1)",
        ).run(`plan_${episodeId}`, projectId, episodeId);
      } else if (target === "derived_assets") {
        db.prepare(
          "INSERT INTO derived_assets(id,project_id,base_asset_id,kind,name,prompt,created_at) VALUES(?,?,?,'outfit','夜行装','黑色外袍',1)",
        ).run(variant, projectId, asset);
        db.prepare(
          "INSERT INTO script_episode_assets(id,project_id,script_episode_id,asset_kind,asset_id,created_at) VALUES(?,?,?,'derived_asset',?,1)",
        ).run(variant, projectId, episodeId, variant);
      } else {
        expect(target).toBe("storyboard_table");
        db.prepare(
          "INSERT INTO storyboards(id,project_id,script_episode_id,ord,scene_no,visual_prompt,created_at,updated_at) VALUES(?,?,?,0,1,'竹林近景',1,1)",
        ).run(shot, projectId, episodeId);
      }
      await complete(route, target);
    });
    await page.route(`**${base}/assets/generate`, async (route) => {
      const { assetIds, derivedAssetIds } = route.request().postDataJSON();
      if (derivedAssetIds.length) {
        expect(derivedAssetIds).toEqual([variant]);
        db.prepare(
          "UPDATE derived_assets SET generated_image_path=?, generation_state='succeeded' WHERE id=?",
        ).run(poster, variant);
        return complete(route, "variant-image");
      }
      expect(assetIds).toEqual([asset]);
      db.prepare(
        "UPDATE assets SET generated_image_path=?, generation_state='succeeded' WHERE id=?",
      ).run(poster, asset);
      await complete(route, "asset-image");
    });
    await page.route(`**${base}/storyboards/generate`, async (route) => {
      expect(route.request().postDataJSON().storyboardIds).toEqual([shot]);
      db.prepare(
        "UPDATE storyboards SET image_path=?, generation_state='succeeded' WHERE id=?",
      ).run(poster, shot);
      await complete(route, "frame");
    });
    await page.route(`**${base}/prompts/generate`, async (route) => {
      const { target } = route.request().postDataJSON();
      expect(target.kind).toBe("video_track");
      db.prepare("UPDATE video_tracks SET prompt='镜头推近' WHERE id=? AND storyboard_id=?").run(
        target.id,
        shot,
      );
      await complete(route, "video-prompt");
    });
    await page.route(`**${base}/tracks/generate`, async (route) => {
      const [trackId] = route.request().postDataJSON().trackIds;
      db.prepare(
        "INSERT INTO video_candidates(id,track_id,project_id,file_path,state,created_at) VALUES(?,?,?,?,'succeeded',1)",
      ).run(`take_${shot}`, trackId, projectId, clip);
      await complete(route, "video");
    });

    await page.goto(`/p/${projectId}/production?scriptEpisodeId=${episodeId}`);
    const guide = page.getByTestId("production-next-step");
    const next = (label: string) =>
      guide.getByRole("button", { name: `下一步 · ${label}`, exact: true }).click();
    await next("提取资产");
    await next("拍摄计划");
    await next("生成拍摄计划");
    await next("素材补图");
    await expect(page).toHaveURL(/tab=material_images/);
    await page.reload();
    await expect(page.getByRole("combobox", { name: "剧集" })).toHaveValue(episodeId);
    await next("生成缺少的图片（1）");
    await next("分析衍生资产");
    await next("生成「夜行装」的图片");
    await next("分镜表");
    await next("生成分镜表");
    await test.step("the shot preview and two-row image key have independent surfaces", async () => {
      const card = page.locator(".production-shot-card").first();
      const keys = card.locator(".production-card-rack > button");
      await expect(keys).toHaveCount(5);
      const original = page.viewportSize();
      try {
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 820 });
          const [image, edit, , basis] = await keys.evaluateAll((buttons) =>
            buttons.map((button) => {
              const { top, bottom, left, right, height } = button.getBoundingClientRect();
              return { top, bottom, left, right, height };
            }),
          );
          expect(image.top).toBeCloseTo(edit.top, 0);
          expect(image.bottom).toBeCloseTo(basis.bottom, 0);
          expect(image.right).toBeLessThan(edit.left);
          if (width === 390) expect(edit.height).toBeGreaterThanOrEqual(44);
          const media = card.locator(".production-card-media");
          await expect(media.locator(".production-monitor-frame")).toHaveCSS("pointer-events", "none");
          const housing = await media.boundingBox();
          const deck = await card.locator(".production-card-footer").boundingBox();
          if (!housing || !deck) throw new Error("Missing storyboard preview or controls");
          if (width === 1280) expect(housing.x + housing.width).toBeLessThan(deck.x);
          else expect(housing.y + housing.height).toBeLessThan(deck.y);
        }
      } finally {
        if (original) await page.setViewportSize(original);
      }
    });
    await next("补齐分镜图（1 镜）");
    const quote = page.getByRole("dialog", { name: "确认批量生成" });
    await expect(quote).toContainText("1 张分镜图");
    expect(submitted).not.toContain("frame");
    await quote.getByRole("button", { name: "确认", exact: true }).click();
    await next("视频轨道");
    await next("生成缺少的视频提示词（1 条）");
    await next("生成缺少的视频（1 条）");
    await next("选用「#1」的版本");
    await guide.getByRole("button", { name: "采用", exact: true }).click();
    await page.getByRole("dialog").getByRole("button").last().click();
    await expect(guide.getByText("本集 1 条视频轨道均已采用片段")).toBeVisible();
    await guide.getByRole("button", { name: "预览 #1", exact: true }).click();
    const preview = page.getByRole("dialog", { name: "#1", exact: true });
    await preview.getByRole("button", { name: "播放", exact: true }).click();
    const player = preview.locator("video");
    await expect
      .poll(() => player.evaluate((video) => (video as HTMLVideoElement).videoWidth))
      .toBe(96);
    await expect
      .poll(() => player.evaluate((video) => (video as HTMLVideoElement).currentTime))
      .toBeGreaterThan(0);
    await preview.getByRole("button", { name: "关闭", exact: true }).click();
    expect(submitted).toEqual([
      "extract",
      "shooting_plan",
      "asset-image",
      "derived_assets",
      "variant-image",
      "storyboard_table",
      "frame",
      "video-prompt",
      "video",
    ]);
    await page.getByRole("combobox", { name: "剧集" }).selectOption(otherEpisodeId);
    await expect(guide.getByRole("button", { name: /前往分镜表/ })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("combobox", { name: "剧集" })).toHaveValue(otherEpisodeId);
    await expect(guide.getByText("本集 1 条视频轨道均已采用片段")).toHaveCount(0);
  } finally {
    db.close();
  }
});
