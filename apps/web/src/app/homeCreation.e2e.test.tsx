import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Page, expect, test } from "@playwright/test";

/**
 * T-E05-F02-022 四档视觉、位置与无障碍浏览器验收。
 *
 * 使用独立 Data Root + 系统 Chrome；不调用任何真实 provider。截图是人工视觉审查
 * 的固定输入，axe 与 DOM 几何负责可重复的机械裁决。
 *
 * 覆盖：D-001（四档 composer 坐标）、D-002/D-003（桌面左栏结构与右上空缺）、
 * D-004（移动 56px 顶栏与抽屉）、D-010/D-014（axe 可访问性）、两主题、三语言、
 * 匿名重定向与已登录用户视图。
 */

const SCREENSHOT_DIR = join(process.cwd(), "test-results/homeCreation/screenshots");
const AXE_SOURCE = readFileSync(join(process.cwd(), "node_modules/axe-core/axe.min.js"), "utf8");
mkdirSync(SCREENSHOT_DIR, { recursive: true });

async function login(page: Page): Promise<void> {
  await page.goto("/login", { waitUntil: "networkidle" });
  await page.getByPlaceholder("Username").fill("Mark");
  await page.getByPlaceholder("Password").fill("Mark123");
  await page.locator('form button[type="submit"]').click();
  // Wait for the post-login redirect to `/` to finish
  await page.waitForURL("**/", { timeout: 15_000 });
  await expect(page.locator(".creation-shell")).toBeVisible({ timeout: 15_000 });
}

async function assertNoSeriousAxeViolations(page: Page): Promise<void> {
  await page.addScriptTag({ content: AXE_SOURCE });
  const results = await page.evaluate(async () => {
    const axe = (
      globalThis as unknown as {
        axe: {
          run: (
            context: Element,
            options: unknown,
          ) => Promise<{ violations: { impact: string | null; id: string; nodes: unknown[] }[] }>;
        };
      }
    ).axe;
    const shell = document.querySelector(".creation-shell");
    if (!shell) throw new Error("creation shell missing");
    return axe.run(shell, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
    });
  });
  expect(
    results.violations
      .filter((violation) => violation.impact === "critical" || violation.impact === "serious")
      .map(({ id, impact, nodes }) => ({
        id,
        impact,
        nodes: nodes.map((node) => {
          const detail = node as { target?: string[]; html?: string };
          return { target: detail.target, html: detail.html?.slice(0, 160) };
        }),
      })),
  ).toEqual([]);
}

test.describe.configure({ mode: "serial" });

// ---------------------------------------------------------------------------
// 1. Regression: session behaviour (复用既有测试，未变更)
// ---------------------------------------------------------------------------
test("regression: 会话点击、刷新恢复与新建空草稿不产生孤儿 thread（2026-09-12）", async ({
  page,
}) => {
  await login(page);
  const threadTitles = ["Mountain lake trailer", "Lantern city concept"] as const;
  for (const title of threadTitles) {
    const response = await page.evaluate(async (threadTitle) => {
      const result = await fetch("/api/creation/threads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: { kind: "private" }, title: threadTitle }),
      });
      return { status: result.status, body: await result.text() };
    }, title);
    expect(response.status, response.body).toBe(200);
  }
  await page.reload();
  const sessions = page.locator(".creation-session-item");
  await expect(sessions).toHaveCount(2);
  const firstSession = page.locator(`button[title="${threadTitles[1]}"]`);
  await firstSession.click();
  await expect(page.getByRole("region", { name: "Requests" })).toBeVisible();
  await expect(firstSession).toHaveAttribute("aria-current", "true");

  await page.reload();
  await expect(page.getByRole("region", { name: "Requests" })).toBeVisible();
  await expect(page.locator('button[aria-current="true"]')).toHaveCount(1);

  await page.getByRole("button", { name: "New session", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Imagine it. Create it." })).toBeVisible();
  await expect(page.locator('button[aria-current="true"]')).toHaveCount(0);
  await expect(sessions).toHaveCount(2);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Imagine it. Create it." })).toBeVisible();
  await expect(page.locator('button[aria-current="true"]')).toHaveCount(0);
});

// ---------------------------------------------------------------------------
// 2. D-001 / D-002 / D-003 / D-004 / D-014: 四档响应式、composer 坐标、桌面壳体、
//    移动 56px 顶栏与抽屉、无障碍
// ---------------------------------------------------------------------------
test("D-001/D-002/D-003/D-004/D-014: 四档响应式、composer 位置、桌面左栏、移动 56px 顶栏与 axe", async ({
  page,
}) => {
  await login(page);

  // D-001 / D-011 / D-013: 四档视口定义。
  // mobile: <768, 桌面渲染无持久列, 56px 顶栏 + 抽屉
  // tablet: >=768, 232px 持久 rail + 中栏
  // laptop: >=1024, 232px rail + 中栏, 右检查器 overlay
  // desktop: >=1440, 248px rail + 中栏
  const viewports = [
    {
      name: "mobile",
      width: 375,
      height: 667,
      tier: "mobile",
      expectedRailWidth: null,
      composer: [16, 271, 343, 214],
      tolerance: 4,
    },
    {
      name: "tablet",
      width: 768,
      height: 900,
      tier: "tablet",
      expectedRailWidth: 232,
      composer: [248, 299, 528, 196],
      tolerance: 2,
    },
    {
      name: "laptop",
      width: 1024,
      height: 900,
      tier: "laptop",
      expectedRailWidth: 232,
      composer: [248, 316, 760, 196],
      tolerance: 2,
    },
    {
      name: "desktop",
      width: 1440,
      height: 900,
      tier: "desktop",
      expectedRailWidth: 248,
      composer: [420, 320, 848, 196],
      tolerance: 2,
    },
  ] as const;

  // D-001 golden 记录：各视口 composer 卡外框
  const composerBoxGolden: Array<{
    viewport: string;
    x: number;
    y: number;
    width: number;
    height: number;
  }> = [];

  for (const vp of viewports) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    // 等待布局稳定（viewportModel 的 resize effect 有 0ms delay）
    await page.waitForTimeout(200);

    // D-001: data-tier 必须反映当前视口
    await expect(page.locator(".creation-shell")).toHaveAttribute("data-tier", vp.tier);

    if (vp.tier !== "mobile") {
      // ---------- D-002 / D-003: 桌面端壳体 ----------
      // 桌面右上空缺：顶栏不应包含设置/用户/状态按钮
      const topbar = page.locator(".creation-topbar");
      await expect(topbar.getByRole("button", { name: /settings/i })).toHaveCount(0);
      await expect(topbar.getByRole("button", { name: /account/i })).toHaveCount(0);

      // Rail 持久可见（非移动档）
      const rail = page.locator(".creation-rail");
      await expect(rail).toBeVisible();
      await expect(rail).toHaveAttribute("aria-hidden", "false");

      // D-002: 左栏宽度符合 D-011 几何
      const railWidth = await rail.evaluate((el: HTMLElement) => el.getBoundingClientRect().width);
      expect(railWidth).toBe(vp.expectedRailWidth);

      // D-002: 左栏包含 AccountDock（连接状态 + 账户触发器）
      await expect(rail.getByRole("button", { name: "Account" })).toBeVisible();

      // D-003: 桌面端不应出现历史抽屉切换按钮（只有 mobile 有 hasRailToggle）
      await expect(page.getByRole("button", { name: /open session history/i })).toHaveCount(0);
    }

    if (vp.tier === "mobile") {
      // ---------- D-004: 移动端 ----------
      // D-004: 顶栏最小高度 56px
      const topbar = page.locator(".creation-topbar");
      const topbarHeight = await topbar.evaluate(
        (el: HTMLElement) => el.getBoundingClientRect().height,
      );
      expect(topbarHeight).toBe(56);

      // D-004: 移动端有历史抽屉切换按钮
      const drawerToggle = page.getByRole("button", { name: /open session history/i });
      await expect(drawerToggle).toBeVisible();

      // D-004: 抽屉打开前 rail 不可见
      const rail = page.locator(".creation-rail");
      await expect(rail).toHaveAttribute("aria-hidden", "true");

      // D-004: 点击打开 drawer
      await drawerToggle.click();
      await expect(rail).toBeVisible();
      await expect(rail).toHaveAttribute("aria-hidden", "false");

      // D-004: drawer 宽度 min(280px, calc(100vw - 32px))
      const drawerWidth = await rail.evaluate(
        (el: HTMLElement) => el.getBoundingClientRect().width,
      );
      expect(drawerWidth).toBe(Math.min(280, vp.width - 32));

      // D-004: Escape 关闭 drawer
      await page.keyboard.press("Escape");
      await expect(rail).toHaveAttribute("aria-hidden", "true");
      await expect(drawerToggle).toBeFocused();
    }

    // D-001: 记录生成卡外框（空态 .creation-empty-composer-card）
    const composerCard = page.locator(".creation-empty-composer-card");
    await expect(composerCard).toBeVisible();
    const box = await composerCard.boundingBox();
    expect(box).not.toBeNull();
    composerBoxGolden.push({
      viewport: vp.name,
      x: box!.x,
      y: box!.y,
      width: box!.width,
      height: box!.height,
    });
    for (const [index, actual] of [box!.x, box!.y, box!.width, box!.height].entries()) {
      expect(
        Math.abs(actual - (vp.composer[index] ?? Number.NaN)),
        `${vp.name} composer edge ${index}`,
      ).toBeLessThanOrEqual(vp.tolerance);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      vp.width,
    );

    // D-014: 各视口 axe serious/critical = 0
    await assertNoSeriousAxeViolations(page);

    // 截图基线（人工视觉审查用）
    await page.screenshot({ path: `${SCREENSHOT_DIR}/${vp.name}.png` });
  }

  // D-001：输出当次坐标，固定 golden 容差已在各视口断言。
  // eslint-disable-next-line no-console
  console.log("D-001 composer bounding boxes:", JSON.stringify(composerBoxGolden, null, 2));

  // D-004: reduced-motion 确认 transition 关闭
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 375, height: 667 });
  await page.waitForTimeout(100);
  const drawerToggle = page.getByRole("button", { name: /open session history/i });
  await drawerToggle.click();
  const railAfterReducedMotion = page.locator(".creation-rail");
  const transitionDuration = await railAfterReducedMotion.evaluate(
    (el: HTMLElement) => getComputedStyle(el).transitionDuration,
  );
  expect(transitionDuration).toBe("0s");
});

// ---------------------------------------------------------------------------
// 3. D-014: 三语言、浅深主题、项目作用域与长提示词
// ---------------------------------------------------------------------------
test("D-014: 三语言 document lang、浅深主题、项目作用域与长提示词", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await login(page);

  const locales = [
    { value: "en", lang: "en", prompt: "Prompt" },
    { value: "zh", lang: "zh-CN", prompt: "提示词" },
    { value: "ja", lang: "ja", prompt: "プロンプト" },
  ] as const;
  for (const locale of locales) {
    await page.goto("/login");
    await page.locator("select").selectOption(locale.value);
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("lang", locale.lang);
    await expect(page.getByRole("textbox", { name: locale.prompt })).toBeVisible();
  }

  // 浅色主题 + 项目作用域 + 长提示词
  await page.goto("/login");
  await page.locator("select").selectOption("zh");
  await page.evaluate(() => window.localStorage.setItem("mal_theme", "light"));
  await page.goto("/projects");
  await page.getByRole("main").getByRole("button", { name: "新建项目" }).click();
  await page.getByRole("textbox", { name: "项目名称" }).fill("T043 浏览器验收");
  await page.getByRole("textbox", { name: "项目介绍" }).fill("隔离 Data Root 验收项目");
  await page.getByRole("button", { name: "创建", exact: true }).click();
  await expect(page.getByRole("link", { name: /T043 浏览器验收/ })).toBeVisible();

  await page.goto("/");
  await page.getByRole("button", { name: "新建会话", exact: true }).click();
  const project = page.getByRole("button", { name: /T043 浏览器验收/ });
  await expect(project).toBeVisible();
  await project.click();
  await expect(project).toHaveAttribute("aria-pressed", "true");
  const prompt = page.getByRole("textbox", { name: "提示词" });
  await prompt.fill(
    "用于验证长提示词换行与玻璃输入卡布局：镜头从雪山顶端缓慢推进到湖面，晨雾、逆光、反射与远处飞鸟都要保持层次清晰。",
  );
  await page.getByRole("button", { name: "视频", exact: true }).click();
  await page.waitForTimeout(700);
  await expect(page.getByText("请先写一句提示词或添加引用。")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1024);
  await expect(page.locator("html")).toHaveClass(/light/);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/light-project-long-prompt.png` });
  await assertNoSeriousAxeViolations(page);

  // 再次点击同一张已选中的卡片仍然可用，并且卡片上始终有「进入项目」入口
  // （回归：第二次点击此前只重设了相同 scope，页面毫无反应且无法进入项目）。
  await project.click();
  await expect(project).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("link", { name: /进入项目.*T043 浏览器验收/ })).toBeVisible();

  // 深色主题
  await page.evaluate(() => window.localStorage.setItem("mal_theme", "dark"));
  await page.reload();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await project.click();
  await expect(project).toHaveAttribute("aria-pressed", "true");
  await prompt.fill(
    "用于验证长提示词换行与玻璃输入卡布局：镜头从雪山顶端缓慢推进到湖面，晨雾、逆光、反射与远处飞鸟都要保持层次清晰。",
  );
  await page.getByRole("button", { name: "视频", exact: true }).click();
  await page.waitForTimeout(700);
  await expect(page.getByText("请先写一句提示词或添加引用。")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1024);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${SCREENSHOT_DIR}/dark-project-long-prompt.png` });
  await assertNoSeriousAxeViolations(page);
});

// ---------------------------------------------------------------------------
// 4. 身份状态：匿名重定向与已登录用户视图
// ---------------------------------------------------------------------------
test("身份状态: 匿名访问重定向至 /login, 已登录用户展示 creation shell", async ({ page }) => {
  // ---- 4a: 匿名用户访问 / 应被重定向到 /login ----
  // 清理可能残留的 cookie（Playwright 新 context 默认无 cookie，但显式清除更安全）
  await page.context().clearCookies();
  await page.goto("/", { waitUntil: "networkidle" });
  // CreationHomeShell 的 useEffect 在 me query 返回 null user 时 push /login
  await page.waitForURL("**/login", { timeout: 15_000 });
  await expect(page.getByRole("heading", { name: "MarkArtLand" })).toBeVisible();

  // ---- 4b: 登录后展示 creation shell 与核心元素 ----
  await login(page);
  // 已登录：creation shell 可见
  await expect(page.locator(".creation-shell")).toBeVisible();
  await expect(page.locator(".creation-rail")).toBeVisible();
  // 左栏包含账户触发器
  await expect(
    page.locator(".creation-rail").getByRole("button", { name: "Account" }),
  ).toBeVisible();
  // 空态英雄区域可见
  await expect(page.locator(".creation-hero")).toBeVisible();
  await expect(page.locator(".creation-hero-title")).toBeVisible();
  await expect(page.locator(".creation-empty-composer-card")).toBeVisible();
  // 生成提示词输入框可见
  await expect(page.getByRole("textbox", { name: "Prompt" })).toBeVisible();
});

test("素材入口: 打开选择器并上传私有图片", async ({ page }) => {
  await login(page);
  await page.getByRole("button", { name: "Add reference" }).click();
  await expect(page.getByRole("region", { name: "Asset picker" })).toBeVisible();
  await page.getByRole("button", { name: "Upload", exact: true }).click();
  await page.getByRole("textbox", { name: "Prompt" }).waitFor();
  await page.getByLabel("Choose files to upload").setInputFiles({
    name: "one-pixel.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
      "base64",
    ),
  });
  await expect(page.getByText("Uploaded 1 file(s)")).toBeVisible();
});

test("身份矩阵: 管理员预览、失效会话与普通用户", async ({ page }) => {
  await login(page);
  await page.locator(".creation-rail").getByRole("button", { name: "Account" }).click();
  const reloaded = page.waitForEvent("load");
  await page.getByRole("button", { name: "Preview as user" }).click();
  await reloaded;
  await page.waitForLoadState("networkidle");
  const previewIdentity = await page.evaluate(async () => {
    const response = await fetch("/api/auth/me");
    return (await response.json()) as { user: { preview?: boolean } | null };
  });
  expect(previewIdentity.user?.preview).toBe(true);
  await expect(page.locator(".creation-shell")).toBeVisible();
  await expect(page.locator(".creation-rail").getByText("PREVIEW")).toBeVisible();
  await assertNoSeriousAxeViolations(page);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/admin-preview.png` });

  await page.context().addCookies([
    {
      name: "mal_uid",
      value: "invalid-session-token",
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    },
  ]);
  const expiredIdentity = await page.evaluate(async () => {
    const response = await fetch("/api/auth/me");
    return (await response.json()) as { user: unknown | null };
  });
  expect(expiredIdentity.user).toBeNull();
  await page.goto("/login");
  await page.screenshot({ path: `${SCREENSHOT_DIR}/expired-session.png` });

  const registration = await page.evaluate(async () => {
    const response = await fetch("/api/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Browser User", password: "BrowserUser123" }),
    });
    return { status: response.status, body: await response.text() };
  });
  expect(registration.status, registration.body).toBe(201);
  await page.goto("/");
  await expect(page.locator(".creation-shell")).toBeVisible();
  await expect(page.locator(".creation-rail").getByText("Browser User")).toBeVisible();
  await assertNoSeriousAxeViolations(page);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/regular-user.png` });
});
