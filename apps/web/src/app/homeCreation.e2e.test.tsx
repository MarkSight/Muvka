import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { type Page, expect, test } from "@playwright/test";
import Database from "better-sqlite3";

/** 首页的真实浏览器验收使用独立数据目录，涵盖响应式布局、主题、身份、生成会话与键盘操作。 */

const SCREENSHOT_DIR = join(process.cwd(), "test-results/homeCreation/screenshots");
const AXE_SOURCE = readFileSync(join(process.cwd(), "node_modules/axe-core/axe.min.js"), "utf8");
mkdirSync(SCREENSHOT_DIR, { recursive: true });

const ACCOUNT = { name: "Mark", password: "HomeUiTest123" } as const;
/** 第二个账号：长姓名 + 普通 user 角色（D-014 长文本 / D-002 身份分支）。 */
const LONG_NAME = "亚历山大·冯·霍恩海姆与超长账号名-ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789";
const LONG_NAME_PASSWORD = "LongName123";

type Tier = "desktop" | "laptop" | "tablet" | "mobile";
type Theme = "dark" | "light";

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 侧栏在手机上收为抽屉。 */
const TIERS: Record<Tier, { width: number; height: number; railWidth: number }> = {
  desktop: { width: 1440, height: 900, railWidth: 248 },
  laptop: { width: 1024, height: 900, railWidth: 232 },
  tablet: { width: 768, height: 900, railWidth: 200 },
  mobile: { width: 375, height: 900, railWidth: 0 },
};

const TIER_ORDER: readonly Tier[] = ["desktop", "laptop", "tablet", "mobile"];
const THEME_ORDER: readonly Theme[] = ["dark", "light"];

/** 三语言长提示词验收文本（换行压力样本）。 */
const LONG_PROMPT =
  "用于验证三语言长提示词换行与玻璃输入卡布局：镜头从雪山顶端缓慢推进到湖面，" +
  "晨雾、逆光、反射与远处飞鸟都要保持层次清晰，并保持 44px 可触达控件不被挤压。";

// ── 辅助函数 ───────────────────────────────────────────────────────────────────

async function login(page: Page): Promise<void> {
  await page.goto("/login", { waitUntil: "networkidle" });
  // 用与语言无关的选择器定位：登录表单的标签走 i18n 字典，placeholder 不是跨语言的稳定选择器。
  await page.locator('form input:not([type="password"])').first().fill(ACCOUNT.name);
  await page.locator('form input[type="password"]').first().fill(ACCOUNT.password);
  await page.locator('form button[type="submit"]').click();
  // 首次登录会顺带建出 Mark 账号；跳转要等壳层自己那趟 /api/auth/me 回来。
  await page.waitForURL("**/", { timeout: 45_000 });
  await expect(page.locator(".creation-shell")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator(".creation-center-inner")).toHaveAttribute("aria-busy", "false");
}

async function setTheme(page: Page, theme: Theme): Promise<void> {
  await page.evaluate((value) => window.localStorage.setItem("mal_theme", value), theme);
}

async function setLocale(page: Page, locale: "en" | "zh" | "ja"): Promise<void> {
  await page.evaluate((value) => window.localStorage.setItem("mal_locale", value), locale);
}

/**
 * 在真实页面上下文里发 JSON 请求。
 *
 * `page.request`/`context.request` 不会带上浏览器上下文里的 httpOnly 会话
 * cookie（本仓库实测：`mal_uid` 存在于 context.cookies()，但 APIRequestContext
 * 发出的请求 `cookie` 头为空，`POST /api/creation/threads` 因此 401）。验收要
 * 的是真实浏览器会话，所以统一走页面内 `fetch`，与用户点按路径共享同一会话。
 */
async function pageJson<T = unknown>(
  page: Page,
  url: string,
  init?: { method?: string; data?: unknown },
): Promise<{ status: number; ok: boolean; body: T }> {
  const payload = { url, method: init?.method ?? "POST", data: init?.data };
  const result = await page.evaluate(async (arg) => {
    const res = await fetch(arg.url, {
      method: arg.method,
      headers: { "content-type": "application/json" },
      body: arg.data === undefined ? undefined : JSON.stringify(arg.data),
    });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, ok: res.ok, body };
  }, payload);
  return result as { status: number; ok: boolean; body: T };
}

/**
 * 等账户区离开 loading 骨架再跑 axe。
 *
 * 骨架 `<div aria-label="Loading account">`（AccountDock.tsx:63）没有 role，
 * axe 判 `aria-prohibited-attr` serious——这是壳层 owner 的实现缺陷（已单独报告），
 * 只在页面加载后约 0.4–1s 内可见。验收口径是“稳定态无 serious/critical 违规”，
 * 所以这里等骨架消失再测量，不隐藏该缺陷本身。
 */
async function waitForAccountSettled(page: Page): Promise<void> {
  await expect(page.locator('[data-testid="sidebar-account"] .animate-pulse')).toHaveCount(0, {
    timeout: 30_000,
  });
}

/**
 * dev 环境加固：`next dev` 在源文件变化时会做 Fast Refresh full reload
 * （本 worktree 并发改动其他 owner 文件时实测，日志里的
 * "[WebServer] ⚠ Fast Refresh had to perform a full reload"），正在执行的
 * `page.evaluate` 会以 `Execution context was destroyed` 中断。
 *
 * 只在“页面被重新加载”这一类错误上重试，且重试前重新确认外壳与档位仍在位
 * （真实导航/回归——比如被踢回 /login——仍会失败），并打印重试原因，不静默吞错。
 */
async function withHmrRetry<T>(page: Page, label: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const reloading = /Execution context was destroyed|Target closed|frame was detached/i.test(
        message,
      );
      if (!reloading || attempt >= 3) throw error;
      // eslint-disable-next-line no-console
      console.log(`[hmr-retry] ${label} attempt ${attempt}: ${message.split("\n")[0]}`);
      await page.locator(".creation-shell").waitFor({ state: "visible", timeout: 30_000 });
      await expect(page.locator(".creation-shell")).toHaveAttribute(
        "data-tier",
        /^(desktop|laptop|tablet|mobile)$/,
      );
      await page.waitForTimeout(300);
    }
  }
}

async function assertNoSeriousAxeViolations(page: Page): Promise<void> {
  await waitForAccountSettled(page);
  await page.addScriptTag({ content: AXE_SOURCE });
  const results = await withHmrRetry(page, "axe", () =>
    page.evaluate(async () => {
      const axe = (
        globalThis as unknown as {
          axe: {
            run: (
              context: Element,
              options: unknown,
            ) => Promise<{
              violations: { impact: string | null; id: string; nodes: unknown[] }[];
            }>;
          };
        }
      ).axe;
      const shell = document.querySelector(".creation-shell");
      if (!shell) throw new Error("creation shell missing");
      return axe.run(shell, {
        runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      });
    }),
  );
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

async function assertResponsiveCanvas(page: Page, label: string): Promise<void> {
  const measured = await withHmrRetry(page, label, () =>
    page.evaluate(() => {
      const center = document.querySelector<HTMLElement>(".creation-center")!;
      const card = document.querySelector(
        ".creation-empty-composer-card, .creation-composer-dock-card",
      )!;
      const bounds = center.getBoundingClientRect();
      const composer = card.getBoundingClientRect();
      return {
        viewport: document.documentElement.clientWidth,
        documentWidth: document.documentElement.scrollWidth,
        shell: document.querySelector(".creation-shell")!.getBoundingClientRect().width,
        centerLeft: bounds.left,
        centerRight: bounds.right,
        centerOverflow: center.scrollWidth - center.clientWidth,
        cardLeft: composer.left,
        cardRight: composer.right,
      };
    }),
  );
  const railWidth = TIER_ORDER.find((tier) => measured.viewport >= TIERS[tier].width);
  expect(measured.centerLeft, label).toBe(railWidth ? TIERS[railWidth].railWidth : 0);
  expect(measured.shell, label).toBe(measured.viewport);
  expect(measured.documentWidth, label).toBeLessThanOrEqual(measured.viewport + 1);
  expect(measured.centerOverflow, label).toBeLessThanOrEqual(1);
  expect(measured.cardLeft, label).toBeGreaterThanOrEqual(measured.centerLeft);
  expect(measured.cardRight, label).toBeLessThanOrEqual(measured.centerRight);
}

/** 读取元素外框（缺失时抛出，避免 null 进入断言）。 */
async function boundingBox(page: Page, selector: string): Promise<Box> {
  const box = await withHmrRetry(page, `bbox ${selector}`, async () =>
    page.locator(selector).first().boundingBox(),
  );
  if (!box) throw new Error(`missing bounding box for ${selector}`);
  return { x: box.x, y: box.y, width: box.width, height: box.height };
}

/** 标题与生成卡共享左右边缘，文字可以随语言和视口自然换行。 */
async function assertComposerLayout(page: Page, tier: Tier, label: string): Promise<void> {
  const hero = await boundingBox(page, ".creation-hero");
  const card = await boundingBox(page, ".creation-empty-composer-card");
  const submit = await boundingBox(page, ".generation-composer-submit");
  expect(card.x, label).toBeCloseTo(hero.x, 0);
  expect(card.width, label).toBeCloseTo(hero.width, 0);
  expect(card.y - hero.y - hero.height, label).toBeCloseTo(tier === "mobile" ? 14 : 20, 0);
  expect(Math.min(submit.width, submit.height), label).toBeGreaterThanOrEqual(44);
  expect(submit.x + submit.width, label).toBeLessThanOrEqual(card.x + card.width);
}

/** D-002/D-003：桌面端左栏顺序、右上清空、状态/账户位置。 */
async function assertNavigationChrome(page: Page, tier: Tier): Promise<void> {
  const rail = page.locator(".creation-rail");
  const mobile = tier === "mobile";
  const history = page.locator(".creation-topbar > button");
  if (mobile) {
    await expect(rail).toBeHidden();
    await history.click();
  }
  await expect(rail).toBeVisible();
  await expect(rail).toHaveAttribute("aria-hidden", "false");

  const railWidth = await withHmrRetry(page, "rail width", () =>
    rail.evaluate((el: HTMLElement) => el.getBoundingClientRect().width),
  );
  expect(railWidth).toBeCloseTo(mobile ? 280 : TIERS[tier].railWidth, 0);

  // D-002: 左栏顺序 brand → primary action → search → navigation → status → account。
  const slotOrder = await withHmrRetry(page, "rail slot order", () =>
    rail.evaluate((el: HTMLElement) =>
      Array.from(el.querySelectorAll('[data-testid^="sidebar-"]')).map((node) =>
        node.getAttribute("data-testid"),
      ),
    ),
  );
  expect(slotOrder).toEqual([
    "sidebar-brand",
    "sidebar-primary-action",
    "sidebar-search",
    "sidebar-navigation",
    "sidebar-status",
    "sidebar-account",
  ]);

  // D-002/D-003: 新会话主操作 + 搜索在左栏，账户触发器在左栏底部。
  await expect(
    rail.getByRole("button", { name: /new session|新建会话|新規セッション/i }),
  ).toHaveCount(1);
  const accountTrigger = rail.locator('[data-testid="sidebar-account"] [aria-haspopup="menu"]');
  await expect(accountTrigger).toHaveCount(1);
  await expect(accountTrigger).toBeVisible();

  // D-014: 连接状态必须是文本 + 颜色，不得只有颜色。
  const statusText = await rail
    .locator('[data-testid="sidebar-status"]')
    .evaluate((el: HTMLElement) => el.innerText.trim());
  expect(statusText.length).toBeGreaterThan(0);

  if (mobile) {
    await rail.getByRole("button", { name: "Close session history" }).click();
    await expect(rail).toBeHidden();
    await expect(history).toBeFocused();
  }

  // 顶栏承载工作区/空间两 tab 与资产检查器开关；设置/账户/状态入口仍只在左栏。
  const topbar = page.locator(".creation-topbar");
  await expect(
    topbar.getByRole("button", { name: /settings|account|设置|账户|設定|アカウント/i }),
  ).toHaveCount(0);
  await expect(
    topbar.getByRole("button", { name: /open assets|打开资产|アセットを開く/i }),
  ).toHaveCount(1);
  await expect(topbar.locator(".studio-film-control")).toBeVisible();
  await expect(topbar.getByRole("button")).toHaveCount(mobile ? 3 : 2);
  await expect(topbar.getByRole("tab")).toHaveCount(2);
  await expect(topbar.getByRole("tab", { name: "Create", exact: true })).toBeVisible();
  await expect(topbar.getByRole("tab", { name: "My space", exact: true })).toBeVisible();

  await expect(history).toHaveCount(mobile ? 1 : 0);
}

/** D-013：主视图中央列不被左栏/顶栏遮挡，生成卡完整落在中央列内。 */
async function assertNoOcclusion(page: Page, tier: Tier): Promise<void> {
  const boxes = await withHmrRetry(page, `occlusion ${tier}`, () =>
    page.evaluate(() => {
      const rect = (selector: string) => {
        const el = document.querySelector(selector);
        if (!(el instanceof HTMLElement)) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, right: r.right, bottom: r.bottom };
      };
      return {
        rail: rect(".creation-rail"),
        center: rect(".creation-center"),
        topbar: rect(".creation-topbar"),
        card: rect(".creation-empty-composer-card"),
      };
    }),
  );
  const { rail, center, topbar, card } = boxes;
  if (!center || !topbar) throw new Error("central region missing");
  if (!rail) throw new Error("navigation rail missing");
  // 固定完整侧栏与中央列不得重叠，顶栏从中央列起点开始。
  expect.soft(rail.right, `${tier}: rail/center 重叠`).toBeLessThanOrEqual(center.x + 0.5);
  expect.soft(topbar.x, `${tier}: topbar 覆盖左栏`).toBeGreaterThanOrEqual(rail.right - 0.5);
  if (card) {
    expect.soft(card.x, `${tier}: 生成卡左侧越出中央列`).toBeGreaterThanOrEqual(center.x - 0.5);
    expect
      .soft(card.right, `${tier}: 生成卡右侧越出中央列`)
      .toBeLessThanOrEqual(center.right + 0.5);
  }
}

async function screenshot(page: Page, file: string): Promise<void> {
  await page.screenshot({ path: join(SCREENSHOT_DIR, file) });
}

/**
 * 活动生成 fixture：本部署没有 provider 连接，`POST /api/generations` 会在落库前
 * 以 capability_conflict 拒绝，所以运行中的请求只能由 fixture 造出——直接向本次
 * 运行独占的 Data Root 写入一行 queued request，再由真实页面渲染 timeline。
 */
function seedActiveGeneration(threadTitle: string, state: "queued" | "running"): string {
  const dataDir = process.env.MUVKA_DATA_DIR;
  if (!dataDir) throw new Error("MUVKA_DATA_DIR is not set for the test process");
  const db = new Database(join(dataDir, "muvka.sqlite"));
  try {
    // 守住两个进程对同一 Data Root 的约定（见 playwright.home.config.ts）：这张表不在，
    // 说明测试进程打开的库与 dev server 不是同一个，绝不是产品故障。
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'creation_threads'")
      .get() as { name: string } | undefined;
    if (!table) {
      throw new Error(
        `fixture Data Root mismatch: ${join(dataDir, "muvka.sqlite")} has no creation_threads table`,
      );
    }
    const thread = db
      .prepare(
        "SELECT id, scope_id FROM creation_threads WHERE title = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(threadTitle) as { id: string; scope_id: string } | undefined;
    if (!thread) throw new Error(`creation thread not found for fixture: ${threadTitle}`);
    const now = Date.now();
    // 侧栏只列已提交会话；请求 fixture 必须同步补齐提交时间，才能经真实会话入口打开。
    db.prepare("UPDATE creation_threads SET last_submitted_at = ? WHERE id = ?").run(
      now,
      thread.id,
    );
    const suffix = `${now}_${Math.floor(Math.random() * 1_000_000)}`;
    const requestId = `req_e2e_${suffix}`;
    db.prepare(
      `INSERT INTO generation_requests
         (id, scope_id, thread_id, client_request_id, modality, operation, state, prompt_text,
          recipe, recipe_hash, capability_snapshot, resolver_trace, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      requestId,
      thread.scope_id,
      thread.id,
      `cli_e2e_${suffix}`,
      "video",
      "generate",
      state,
      "浏览器验收 fixture：镜头从雪山顶端缓慢推进到湖面，晨雾与逆光保持层次。",
      "{}",
      `e2e-fixture-${suffix}`,
      "{}",
      "{}",
      now,
      now,
    );
    return requestId;
  } finally {
    db.close();
  }
}

test.describe.configure({ mode: "default" });

test("轨道背景铺满窗口，可暂停、记住选择并响应系统减少动态效果", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await login(page);
  const frame = page.locator(".studio-atmosphere > .studio-film-frame");
  const film = frame.locator("video");
  const control = page.locator(".creation-topbar .studio-film-control");
  for (const size of [
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(size);
    await expect.poll(() => frame.boundingBox()).toEqual({ x: 0, y: 0, ...size });
  }
  await expect(
    page.locator(".creation-shell .studio-film-frame, .creation-hero video"),
  ).toHaveCount(0);
  await expect(frame).toHaveCSS("pointer-events", "none");
  const opacity = await frame.evaluate((el) => Number(getComputedStyle(el).opacity));
  expect(opacity).toBeGreaterThan(0);
  expect(opacity).toBeLessThanOrEqual(0.2);
  await page.locator('[data-view-option="space"]').click();
  await expect(page.locator(".creation-space")).toBeVisible();
  await expect(film).toHaveCount(1);
  await page.locator('[data-view-option="workspace"]').click();
  await expect
    .poll(() => film.evaluate((node: HTMLVideoElement) => node.currentTime))
    .toBeGreaterThan(0);
  await control.click();
  await expect.poll(() => film.evaluate((node: HTMLVideoElement) => node.paused)).toBe(true);
  await page.reload();
  await expect(control).toBeVisible();
  await expect(film).not.toHaveAttribute("src", /.+/);
  await control.click();
  await expect
    .poll(() => film.evaluate((node: HTMLVideoElement) => node.currentTime))
    .toBeGreaterThan(0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(control).toHaveCount(0);
  await expect(film).not.toHaveAttribute("src", /.+/);
  const posterLoaded = await film.evaluate(async (node: HTMLVideoElement) => {
    const still = new Image();
    still.src = node.poster;
    await still.decode();
    return still.naturalWidth;
  });
  expect(posterLoaded).toBeGreaterThanOrEqual(1024);
  await page.route("**/studio/orbital-station.mp4", (route) => route.abort());
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(film).toHaveCount(0);
  await expect(control).toHaveCount(0);
  await expect(page.locator(".studio-atmosphere")).toHaveAttribute("data-motion", "off");
  await expect(page.locator(".studio-film-frame")).toHaveCSS(
    "background-image",
    /amber-film\.webp/,
  );
  await expect(page.locator(".generation-composer-prompt-input")).toBeEditable();
});

/** UI 改版验收复用真实壳层；媒体查询只在读取边界造样本，不调用模型或改用户数据。 */
test("D-UI: 主界面双主题层次、键盘焦点与既有操作", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await login(page);
  const threadTitle = "Visual workspace acceptance";
  const created = await pageJson<{ thread: { id: string } }>(page, "/api/creation/threads", {
    data: { scope: { kind: "private" }, title: threadTitle },
  });
  expect(created.status).toBe(200);
  const threadId = created.body.thread.id;
  seedActiveGeneration(threadTitle, "queued");
  await page.route(`**/api/creation/threads/${threadId}?*`, async (route) => {
    await route.fulfill({
      json: {
        thread: { id: threadId },
        requests: {
          nextCursor: null,
          items: [
            {
              id: "visual-request",
              state: "succeeded",
              createdAt: 3,
              modality: "image",
              promptText: "A quiet mountain lake at dusk, soft light and cinematic framing.",
              aspect: "16:9",
              outputs: [0, 1].map((ordinal) => ({
                id: `visual-output-${ordinal}`,
                requestId: "visual-request",
                ordinal,
                state: "ready",
                mediaVersionId: `visual-media-${ordinal}`,
                mediaKind: "image",
                width: 640,
                height: 360,
              })),
            },
            {
              id: "visual-cancelled",
              state: "cancelled",
              createdAt: 2,
              modality: "video",
              promptText: "Slow camera movement across the lake.",
              outputs: [
                { id: "visual-failed", ordinal: 0, state: "failed", errorReason: "cancelled" },
              ],
            },
            {
              id: "visual-error",
              state: "failed",
              createdAt: 1,
              modality: "video",
              promptText: "A tracking shot with soft reflections on the water.",
              outputs: [
                {
                  id: "visual-error-output",
                  ordinal: 0,
                  state: "failed",
                  errorReason: "fetch failed",
                },
              ],
            },
          ],
        },
      },
    });
  });
  await page.route("**/api/media-versions/visual-media-*", async (route) => {
    await route.fulfill({ contentType: "image/png", body: solidPng(640, 360, [94, 130, 142]) });
  });

  for (const theme of THEME_ORDER) {
    await setTheme(page, theme);
    await page.reload();
    await page.locator(`button[title="${threadTitle}"]`).click();
    await expect(page.locator('.creation-workspace[data-workspace-view="timeline"]')).toBeVisible();
    await page.getByRole("button", { name: /new session|新建会话/i }).click();
    await expect(page.locator(".creation-empty-composer-card")).toBeVisible();
    await screenshot(page, `ui-polish-${theme}-empty.png`);

    const trigger = page.locator('.generation-composer-trigger[data-chip="modality"]');
    await expect(trigger).toBeVisible();
    const before = await trigger.boundingBox();
    await page.keyboard.press("Tab");
    await trigger.focus();
    await expect.soft(trigger).toHaveCSS("outline-style", "solid");
    await expect.soft(trigger).toHaveCSS("outline-width", "2px");
    const focusBounds = await trigger.boundingBox();
    const stripBounds = await page.locator(".generation-composer-chips").boundingBox();
    expect(focusBounds).not.toBeNull();
    expect(stripBounds).not.toBeNull();
    expect(focusBounds!.y - stripBounds!.y).toBeGreaterThanOrEqual(4);
    expect(
      stripBounds!.y + stripBounds!.height - focusBounds!.y - focusBounds!.height,
    ).toBeGreaterThanOrEqual(4);
    await trigger.hover();
    await expect(trigger).toHaveCSS(
      "background-color",
      theme === "dark" ? "rgb(42, 42, 42)" : "rgb(244, 244, 241)",
    );
    expect(await trigger.boundingBox()).toEqual(before);
    await trigger.click();
    await expect(page.locator('[data-composer-menu="modality"]')).toBeVisible();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();

    await page.locator(`button[title="${threadTitle}"]`).click();
    const requests = page.locator(".creation-timeline-request");
    await expect(requests).toHaveCount(3);
    await expect.soft(requests.first()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect.soft(requests.first()).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
    await expect
      .soft(page.locator(".generation-composer-spec"))
      .toHaveCSS("border-top-width", "1px");
    const selectedColor = await page.evaluate(() => {
      const sample = document.createElement("span");
      sample.style.backgroundColor = "var(--studio-wash)";
      document.body.append(sample);
      const color = getComputedStyle(sample).backgroundColor;
      sample.remove();
      return color;
    });
    await expect(page.locator('.rail-session[data-active="true"]')).toHaveCSS(
      "background-color",
      selectedColor,
    );
    for (const frame of await page.locator('[data-candidate-kind="image"]').all()) {
      expect((await frame.boundingBox())?.width).toBeLessThanOrEqual(176);
    }
    const deleteButtons = page.locator('[data-candidate-delete="open"]');
    await expect(deleteButtons).toHaveCount(4);
    await expect(deleteButtons.first()).toHaveText("");
    await expect(deleteButtons.first()).toHaveCSS("width", "28px");
    await expect(deleteButtons.first()).toHaveCSS("height", "28px");
    for (const card of await page
      .locator('.creation-candidate-card[data-candidate-state="ready"]')
      .all()) {
      const frame = (await card.locator(".creation-candidate-frame").boundingBox())!;
      const button = (await card.locator('[data-candidate-delete="open"]').boundingBox())!;
      const cardBounds = (await card.boundingBox())!;
      expect(button.x).toBeGreaterThanOrEqual(frame.x);
      expect(button.y).toBeGreaterThanOrEqual(frame.y);
      expect(button.x + button.width).toBeLessThanOrEqual(frame.x + frame.width);
      expect(button.y + button.height).toBeLessThanOrEqual(frame.y + frame.height);
      expect(cardBounds.height).toBe(frame.height);
    }
    const cancelled = page.locator('[data-candidate-terminal="cancelled"]');
    await expect(cancelled.locator(".creation-candidate-frame")).toHaveCount(0);
    expect((await cancelled.boundingBox())!.height).toBeLessThanOrEqual(80);
    await expect(page.locator(".creation-center")).toHaveCSS(
      "background-color",
      "rgba(0, 0, 0, 0)",
    );
    await expect(page.locator(".studio-atmosphere")).toHaveCSS("pointer-events", "none");
    await screenshot(page, `ui-polish-${theme}-timeline.png`);
    await assertNoSeriousAxeViolations(page);
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(
      await page
        .locator(".studio-atmosphere")
        .evaluate((el) => getComputedStyle(el, "::before").animationName),
    ).toBe("none");
    await page.emulateMedia({ reducedMotion: "no-preference" });
  }
});

// 事故：docs/fixlog/2026-10-08-删除候选残留.md。DELETE 与时间线读取都走真实接口。
test("regression: 确认删除候选后仍残留，刷新又出现（2026-10-08）", async ({ page }) => {
  await login(page);
  const title = "Candidate deletion acceptance";
  const created = await pageJson<{ thread: { id: string } }>(page, "/api/creation/threads", {
    data: { scope: { kind: "private" }, title },
  });
  const threadId = created.body.thread.id;
  const requestId = seedActiveGeneration(title, "queued");
  const db = new Database(join(process.env.MUVKA_DATA_DIR!, "muvka.sqlite"));
  const versionId = `${requestId}-media`;
  const readyId = `${requestId}-ready`;
  const failedId = `${requestId}-failed`;
  try {
    const owner = db
      .prepare(
        "SELECT owner_user_id FROM creation_scopes WHERE id = (SELECT scope_id FROM creation_threads WHERE id = ?)",
      )
      .get(threadId) as { owner_user_id: string };
    const now = Date.now();
    db.prepare("UPDATE generation_requests SET state = 'partially_succeeded' WHERE id = ?").run(
      requestId,
    );
    db.prepare(
      "INSERT INTO generation_attempts (id, request_id, ordinal, state, provider_id, profile_id, profile_version, wire_summary, created_at, completed_at, updated_at) VALUES (?, ?, 0, 'succeeded', 'fixture', 'fixture', 1, '{}', ?, ?, ?)",
    ).run(`${requestId}-attempt`, requestId, now, now, now);
    db.prepare(
      "INSERT INTO media_asset_versions (id, owner_user_id, data_ref, sha256, byte_length, media_kind, media_type, width, height, created_at) VALUES (?, ?, 'images/fixture.png', ?, 1, 'image', 'image/png', 640, 360, ?)",
    ).run(versionId, owner.owner_user_id, versionId, now);
    const insert = db.prepare(
      "INSERT INTO generation_request_outputs (id, request_id, attempt_id, ordinal, state, media_version_id, media_kind, error_reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'image', ?, ?, ?)",
    );
    insert.run(readyId, requestId, `${requestId}-attempt`, 0, "ready", versionId, null, now, now);
    insert.run(
      failedId,
      requestId,
      `${requestId}-attempt`,
      1,
      "failed",
      null,
      "Generation cancelled",
      now,
      now,
    );
    insert.run(
      `${requestId}-old-deleted`,
      requestId,
      `${requestId}-attempt`,
      2,
      "deleted",
      null,
      "Generation cancelled",
      now,
      now,
    );
  } finally {
    db.close();
  }
  await page.route(`**/api/media-versions/${versionId}`, (route) =>
    route.fulfill({
      contentType: "image/png",
      body: solidPng(640, 360, [94, 130, 142]),
    }),
  );
  await page.reload();
  await page.locator(`button[title="${title}"]`).click();
  const ready = page.locator(`[data-candidate-id="${readyId}"]`);
  const failed = page.locator(`[data-candidate-id="${failedId}"]`);
  await expect(page.locator("[data-candidate-id]")).toHaveCount(2);
  await ready.getByRole("button", { name: "Delete candidate" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Cancel", exact: true })
    .last()
    .click();
  await expect(ready).toBeVisible();

  await ready.getByRole("button", { name: "Delete candidate" }).click();
  const response = page.waitForResponse(
    (res) => res.url().endsWith(`/outputs/${readyId}`) && res.request().method() === "DELETE",
  );
  await page.getByRole("dialog").getByRole("button", { name: "Delete candidate" }).click();
  expect((await response).status()).toBe(200);
  await expect(ready).toHaveCount(0);
  await expect(failed).toBeVisible();
  await page.reload();
  await expect(ready).toHaveCount(0);
  await expect(failed).toBeVisible();

  const rejectDelete = `**/api/generations/outputs/${failedId}`;
  await page.route(rejectDelete, (route) =>
    route.fulfill({ status: 409, json: { error: "not_deletable" } }),
  );
  await failed.getByRole("button", { name: "Delete candidate" }).click();
  const rejected = page.waitForResponse(
    (res) => res.url().endsWith(`/outputs/${failedId}`) && res.request().method() === "DELETE",
  );
  await page.getByRole("dialog").getByRole("button", { name: "Delete candidate" }).click();
  expect((await rejected).status()).toBe(409);
  await expect(failed).toBeVisible();
  await page.unroute(rejectDelete);
  await failed.getByRole("button", { name: "Delete candidate" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete candidate" }).click();
  await expect(failed).toHaveCount(0);
  await expect(page.locator(`[data-request-id="${requestId}"]`)).toHaveCount(0);
  await page.reload();
  await expect(page.locator("[data-candidate-id]")).toHaveCount(0);
  for (const theme of THEME_ORDER) {
    await setTheme(page, theme);
    await page.reload();
    await expect(page.locator(".creation-composer-dock-card")).toBeVisible();
    await expect(page.locator(`[data-request-id="${requestId}"]`)).toHaveCount(0);
    await expect(page.locator("[data-timeline-empty]")).toHaveCount(0);
    await page.getByRole("button", { name: /new session|新建会话/i }).click();
    await page.locator(`button[title="${title}"]`).click();
    await expect(page.locator(".creation-composer-dock-card")).toBeVisible();
    await expect(page.locator(`[data-request-id="${requestId}"]`)).toHaveCount(0);
    await screenshot(page, `ui-empty-result-${theme}.png`);
  }
  const stored = new Database(join(process.env.MUVKA_DATA_DIR!, "muvka.sqlite"));
  try {
    expect(
      stored
        .prepare("SELECT state FROM generation_request_outputs WHERE request_id = ?")
        .all(requestId),
    ).toEqual([{ state: "deleted" }, { state: "deleted" }, { state: "deleted" }]);
  } finally {
    stored.close();
  }
});

test.beforeAll(async ({ request }) => {
  // `next dev` 首次请求某个路由时才编译（实测 /api/auth/login 冷启动 22.1s）。
  // 先把本套用例会用到的路由各预热一次，后面每个用例的等待才是在量产品而不是量编译器。
  // 配置在独占临时 Data Root 显式引导 Mark 管理员，这里预热登录接口。
  const warmRoutes = [
    "/login",
    "/",
    "/projects",
    "/api/auth/me",
    "/api/projects",
    "/api/creation/threads",
    "/api/status/connections",
  ] as const;
  for (const route of warmRoutes) {
    await request.get(route, { timeout: 180_000 }).catch(() => undefined);
  }
  const login = await request.post("/api/auth/login", {
    data: ACCOUNT,
    timeout: 180_000,
  });
  expect(login.ok()).toBe(true);
});

// ── 1. 回归：会话行为（复用既有测试，未变更） ─────────────────────────────────────────────────
test("regression: 会话点击、刷新恢复与新建空草稿不产生孤儿 thread（2026-09-12）", async ({
  page,
}) => {
  await login(page);
  const existing = await pageJson<{ items: unknown[] }>(page, "/api/creation/threads", {
    method: "GET",
  });
  expect(existing.ok).toBe(true);
  const threadTitles = ["Mountain lake trailer", "Lantern city concept"] as const;
  const expectedSessions = existing.body.items.length + threadTitles.length;
  for (const title of threadTitles) {
    const response = await pageJson(page, "/api/creation/threads", {
      data: { scope: { kind: "private" }, title },
    });
    expect(response.status).toBe(200);
    seedActiveGeneration(title, "queued");
  }
  await page.reload();
  const sessions = page.locator(".creation-session-item");
  await expect(sessions).toHaveCount(expectedSessions);
  const firstSession = page.locator(`button[title="${threadTitles[1]}"]`);
  await firstSession.click();
  await expect(page.getByRole("region", { name: "Requests" })).toBeVisible();
  await expect(firstSession).toHaveAttribute("aria-current", "true");
  await expect(page.locator(".creation-timeline-request").first()).toBeVisible();

  await page.reload();
  await waitForAccountSettled(page);
  await expect(page.getByRole("region", { name: "Requests" })).toBeVisible();
  await expect(page.locator('button[aria-current="true"]')).toHaveCount(1);

  await page.getByRole("button", { name: /new session|新建会话/i }).click();
  await expect(
    page.getByRole("heading", { name: "Turn stories into moving pictures." }),
  ).toBeVisible();
  await expect(page.locator('button[aria-current="true"]')).toHaveCount(0);
  await expect(sessions).toHaveCount(expectedSessions);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Turn stories into moving pictures." }),
  ).toBeVisible();
  await expect(page.locator('button[aria-current="true"]')).toHaveCount(0);
});

// ── 2. 多种窗口宽度 × 两主题的视觉、位置、axe 与几何 ────────────────────────────────────
// 覆盖 D-001 / D-002 / D-003 / D-013 / D-014：标题与生成卡对齐、响应式侧栏、axe 与无遮挡。
test("D-001/D-002/D-003: 两种主题下的四档响应式布局与导航", async ({ page }) => {
  await login(page);

  for (const theme of THEME_ORDER) {
    await setTheme(page, theme);
    await page.reload();
    await expect(page.locator("html")).toHaveClass(new RegExp(theme));

    for (const tier of TIER_ORDER) {
      const viewport = TIERS[tier];
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      // 让视口尺寸与 CSS 布局更新后再测量。
      await page.waitForTimeout(200);

      await expect(page.locator(".creation-shell")).toHaveAttribute("data-tier", tier);
      await expect(page.locator(".creation-empty-composer-card")).toBeVisible();

      const file = theme === "dark" ? `${tier}.png` : `${tier}-light.png`;
      const label = `${tier}/${theme}`;

      await assertNavigationChrome(page, tier);
      await assertNoOcclusion(page, tier);
      await assertResponsiveCanvas(page, label);
      await assertComposerLayout(page, tier, file);
      // 先留档再断言：截图是人工审查的固定输入，不该被后面的 a11y 断言失败吞掉。
      await screenshot(page, file);
      await assertNoSeriousAxeViolations(page);
    }
  }
});

// ── 3. 三语言 document lang 与长提示词布局 ───────────────────────────────────────────
// D-014：三语言 document lang 正确，长提示词不挤压中央输入卡。
test("D-014: 三语言 document lang、长提示词与中央列无溢出", async ({ page }) => {
  await page.setViewportSize({ width: TIERS.desktop.width, height: TIERS.desktop.height });
  await login(page);

  const locales = [
    { value: "en", lang: "en", prompt: "Prompt" },
    { value: "zh", lang: "zh-CN", prompt: "提示词" },
    { value: "ja", lang: "ja", prompt: "プロンプト" },
  ] as const;

  for (const locale of locales) {
    // 通过登录页语言选择器切换（真实用户路径），再回到首页核对。
    await page.goto("/login");
    await page.locator("select").selectOption(locale.value);
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("lang", locale.lang);
    await page.setViewportSize({ width: TIERS.desktop.width, height: TIERS.desktop.height });
    const prompt = page.getByRole("textbox", { name: locale.prompt });
    await expect(prompt).toBeVisible();

    // 空态核对标题与生成卡的对齐和间距。
    await page.waitForTimeout(200);
    await assertResponsiveCanvas(page, `locale ${locale.value} 空态`);
    await assertComposerLayout(page, "desktop", `${locale.value} 空态`);

    // 长提示词态：三语言长文本不得挤压中央输入卡（水平框不变量 + 无溢出），并留档截图。
    await prompt.fill(LONG_PROMPT);
    await page.waitForTimeout(200);
    await assertResponsiveCanvas(page, `locale ${locale.value} 长提示词`);
    await assertComposerLayout(page, "desktop", `locale ${locale.value}`);
    // 先留档再断言，避免 a11y 失败吞掉人工审查输入。
    await screenshot(page, `lang-${locale.value}.png`);
    await assertNoSeriousAxeViolations(page);
    await prompt.fill("");
    await page.waitForTimeout(200);

    // 三语言都在四种浏览器窗口宽度下核对 document.lang、自适应布局与滚动范围。
    // 截图只留宽屏桌面三张（lang-*.png），较窄窗口只做机械裁决。
    for (const tier of TIER_ORDER) {
      await page.setViewportSize({ width: TIERS[tier].width, height: TIERS[tier].height });
      await page.waitForTimeout(200);
      await expect(page.locator("html")).toHaveAttribute("lang", locale.lang);
      await expect(page.locator(".creation-shell")).toHaveAttribute("data-tier", tier);
      await assertResponsiveCanvas(page, `${tier}/locale ${locale.value}`);
      await assertComposerLayout(page, tier, `${tier}/${locale.value}`);
      await assertNoSeriousAxeViolations(page);
    }
    await page.setViewportSize({ width: TIERS.desktop.width, height: TIERS.desktop.height });
  }
});

// ── 4. 长姓名、长会话、长项目与普通 user 身份 ──────────────────────────────────────────────
// D-014 / D-002：固定侧栏内长文本不破版，且普通 user 看不到 admin 专属入口。
test("D-014: 长文本在不同窗口宽度下不破坏固定侧栏，user 身份无预览入口", async ({ page }) => {
  await page.setViewportSize({ width: TIERS.laptop.width, height: TIERS.laptop.height });
  await login(page);

  // 注册第二个账号（role=user，最长 128 字姓名）。注册会 setSession，
  // 所以之后页面/请求都已经是这个普通 user（D-002 身份分支）。
  const register = await pageJson(page, "/api/auth/register", {
    data: { name: LONG_NAME, password: LONG_NAME_PASSWORD },
  });
  expect(register.status).toBe(201);

  const projectName =
    "超长项目名称·雪山湖泊晨雾逆光分层与飞鸟反射的电影感预告片制作计划-ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const project = await pageJson<{ project: { id: string } }>(page, "/api/projects", {
    data: { name: projectName, intro: "长文本布局验收项目" },
  });
  expect(project.status).toBe(200);
  const projectId = project.body?.project?.id;
  expect(projectId).toBeTruthy();

  const longTitles = [
    "超长会话标题·从雪山顶端缓慢推进到湖面的晨雾逆光反射层次与远处飞鸟的电影感预演",
    "A very long session title that must truncate inside the 232px session rail without pushing the layout",
  ];
  for (const title of longTitles) {
    const created = await pageJson(page, "/api/creation/threads", {
      data: { scope: { kind: "private" }, title },
    });
    expect(created.status).toBe(200);
  }

  await setTheme(page, "light");
  await page.goto("/");
  await expect(page.locator("html")).toHaveClass(/light/);

  // 长姓名出现在左栏账户区且被截断（不撑破 232px）。
  const rail = page.locator(".creation-rail");
  await expect(rail.getByText(LONG_NAME.slice(0, 12))).toBeVisible();
  await expect(page.locator(`button[title="${longTitles[1]}"]`)).toBeVisible();
  const accountText = await rail
    .locator('[data-testid="sidebar-account"] [aria-haspopup="menu"]')
    .evaluate((el: HTMLElement) => el.innerText);
  expect(accountText).toContain(LONG_NAME.slice(0, 4));

  // 长项目名进入 scope shelf。
  const projectCard = page.locator('[data-scope-card="project"]').first();
  await expect(projectCard.locator(".creation-scope-card-select")).toHaveAttribute(
    "title",
    projectName,
  );
  await expect(projectCard).toBeVisible();

  await assertResponsiveCanvas(page, "long-name laptop/light");
  await assertNavigationChrome(page, "laptop");
  await assertComposerLayout(page, "laptop", "long-name-laptop.png");
  await assertNoSeriousAxeViolations(page);
  await screenshot(page, "long-name-laptop.png");

  // 窄屏先验证工作区宽度，再打开历史抽屉检查长姓名和账户菜单。
  await page.setViewportSize({ width: TIERS.mobile.width, height: TIERS.mobile.height });
  await page.waitForTimeout(200);
  await expect(rail).toBeHidden();
  await assertResponsiveCanvas(page, "long-name narrow viewport");
  await page.locator(".creation-topbar > button").click();
  await expect(rail.getByText(LONG_NAME.slice(0, 12))).toBeVisible();
  await assertNoSeriousAxeViolations(page);
  await screenshot(page, "long-name-narrow-viewport.png");

  // user 身份：账户面板存在，但没有管理员预览入口（面板级断言，避免因
  // 预览项不在 `[role=menu]` 内而“空断言恒真”）。
  await page
    .locator('.creation-rail [data-testid="sidebar-account"] [aria-haspopup="menu"]')
    .click();
  const popover = page.locator('[data-testid="account-popover"]');
  await expect(popover).toBeVisible();
  await expect(page.locator('[role="menu"]')).toBeVisible();
  await expect(popover.getByText(/preview as user|普通用户预览|一般ユーザー表示/i)).toHaveCount(0);
  await expect(popover.getByText(/member|成员|メンバー/i)).toBeVisible();
});

// ── 5a. admin 账户菜单位置与菜单内容 ──────────────────────────────────────────────────
// D-003 / D-013 / D-014：菜单不被遮挡，内容与焦点行为正确。
test("D-003/D-013: admin 账户菜单在左栏底部且不被遮挡", async ({ page }) => {
  await page.setViewportSize({ width: TIERS.desktop.width, height: TIERS.desktop.height });
  await login(page);

  const accountTrigger = page.locator(
    '.creation-rail [data-testid="sidebar-account"] [aria-haspopup="menu"]',
  );
  await expect(accountTrigger).toHaveAttribute("aria-expanded", "false");
  await accountTrigger.click();

  // 面板（popover）承载用户信息 + 预览开关 + `[role=menu]` 动作菜单（D-003/D-014）：
  // 面板整体必须完整可见且未被遮挡，动作菜单里的项必须是合规 menuitem。
  const popover = page.locator('[data-testid="account-popover"]');
  const menu = page.locator('[role="menu"]');
  await expect(popover).toBeVisible();
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveCount(2);
  await expect(accountTrigger).toHaveAttribute("aria-expanded", "true");

  // D-013: 面板必须完整可见（z-index 六级，不被 scrim/composer 遮挡）。
  const popoverBox = await boundingBox(page, '[data-testid="account-popover"]');
  expect(popoverBox.x).toBeGreaterThanOrEqual(0);
  expect(popoverBox.width).toBeGreaterThan(0);
  const popoverOnTop = await withHmrRetry(page, "popover on top", () =>
    page.evaluate(() => {
      const panel = document.querySelector('[data-testid="account-popover"]');
      if (!(panel instanceof HTMLElement)) return null;
      const r = panel.getBoundingClientRect();
      const probe = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
      return probe ? panel.contains(probe) : null;
    }),
  );
  expect(popoverOnTop).toBe(true);

  // admin 身份有预览入口，并且面板含设置/退出。
  await expect(popover.getByText(/preview as user|普通用户预览|一般ユーザー表示/i)).toBeVisible();
  await expect(menu.getByText(/settings|设置|設定/i)).toBeVisible();
  await expect(menu.getByText(/sign out|退出登录|ログアウト/i)).toBeVisible();
  // 先留档再断言，避免 a11y 失败吞掉人工审查输入。
  await screenshot(page, "desktop-account-menu.png");
  await assertNoSeriousAxeViolations(page);

  // Escape 关闭并把焦点交回触发器（D-014）。
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(accountTrigger).toBeFocused();
});

// ── 5b. admin preview 身份降级与预览态 ─────────────────────────────────────────────
// D-005 / D-006：进入 preview 后按普通用户视图渲染，账户区显示预览态。
test("D-005/D-006: admin preview 身份降级并在账户区展示预览态", async ({ page }) => {
  await page.setViewportSize({ width: TIERS.desktop.width, height: TIERS.desktop.height });
  await login(page);

  // admin preview：身份降级为普通用户视图并在账户区显示预览态。
  const preview = await pageJson(page, "/api/auth/preview", { data: { enabled: true } });
  expect(preview.status).toBe(200);
  await page.goto("/");
  await expect(page.locator(".creation-shell")).toBeVisible();
  const me = await pageJson<{ user: { role: string; preview: boolean; canPreview: boolean } }>(
    page,
    "/api/auth/me",
    { method: "GET" },
  );
  const meBody = me.body;
  expect(meBody.user.preview).toBe(true);
  expect(meBody.user.role).toBe("user");
  expect(meBody.user.canPreview).toBe(true);
  const dock = page.locator('.creation-rail [data-testid="sidebar-account"]');
  await expect(dock.getByText(/preview|预览|プレビュー/i).first()).toBeVisible();
  await assertResponsiveCanvas(page, "preview desktop");
  await screenshot(page, "preview-mode.png");
  await assertNoSeriousAxeViolations(page);
});

// ── 6. 活动生成下的 timeline 与 sticky composer dock ──────────────────────────────
// D-001 / D-006：有运行中请求时，timeline 与吸底输入卡的几何与无障碍。
test("D-001/D-006: 活动生成下 timeline 与 sticky composer dock 位置与 axe", async ({ page }) => {
  await page.setViewportSize({ width: TIERS.laptop.width, height: TIERS.laptop.height });
  await login(page);

  const threadTitle = "Active generation acceptance fixture";
  const created = await pageJson(page, "/api/creation/threads", {
    data: { scope: { kind: "private" }, title: threadTitle },
  });
  expect(created.status).toBe(200);
  seedActiveGeneration(threadTitle, "running");

  await page.reload();
  await page.locator(`button[title="${threadTitle}"]`).click();

  const request = page.locator('.creation-timeline-request[data-request-state="running"]');
  await expect(request).toBeVisible();
  await expect(request).toContainText("浏览器验收 fixture");

  // 中央列几何不因 timeline 出现而位移：dock 卡仍在同一中心列内居中。
  const dock = await boundingBox(page, ".creation-composer-dock-card");
  const center = await boundingBox(page, ".creation-center");
  const expectedWidth = Math.min(920, center.width) - 32;
  expect(dock.x).toBeGreaterThanOrEqual(center.x);
  expect(dock.x + dock.width).toBeLessThanOrEqual(center.x + center.width + 1);
  expect(dock.width).toBeCloseTo(expectedWidth, 0);

  // sticky dock 停在滚动容器内容盒底部：卡片底 + dock 内边距（4px）+ 工作区内边距（24px）
  // = 中央列底（D-011 的 `bottom: 0` + `padding: 24px 0 4px`），三档固定常量而非经验值。
  const paddings = await withHmrRetry(page, "dock paddings", () =>
    page.evaluate(() => {
      const pad = (selector: string) => {
        const el = document.querySelector(selector);
        return el instanceof HTMLElement
          ? Number.parseFloat(getComputedStyle(el).paddingBottom)
          : 0;
      };
      return { dock: pad(".creation-composer-dock"), workspace: pad(".creation-workspace") };
    }),
  );
  const dockBottomGap = center.y + center.height - (dock.y + dock.height);
  // eslint-disable-next-line no-console
  console.log(
    `D-011 dock 底部间距=${dockBottomGap.toFixed(1)}px (dock pad ${paddings.dock} + workspace pad ${paddings.workspace})`,
  );
  expect(Math.abs(dockBottomGap - (paddings.dock + paddings.workspace))).toBeLessThanOrEqual(8);

  await assertResponsiveCanvas(page, "active generation");
  await screenshot(page, "active-generation.png");
  await assertNoSeriousAxeViolations(page);
});

// ── 7. 身份状态：匿名重定向与已登录用户视图 ──────────────────────────────────────────────────
test("身份状态: 匿名访问重定向至 /login, 已登录用户展示 creation shell", async ({ page }) => {
  // ---- 7a: 匿名用户访问 / 应被重定向到 /login ----
  await page.context().clearCookies();
  await page.goto("/", { waitUntil: "networkidle" });
  await page.waitForURL("**/login", { timeout: 30_000 });
  await expect(page.getByRole("heading", { name: "Muvka" })).toBeVisible();

  // ---- 7b: 登录后展示 creation shell 与核心元素 ----
  await login(page);
  await expect(page.locator(".creation-shell")).toBeVisible();
  await expect(page.locator(".creation-rail")).toBeVisible();
  await expect(
    page.locator('.creation-rail [data-testid="sidebar-account"] [aria-haspopup="menu"]'),
  ).toBeVisible();
  await expect(page.locator(".creation-hero")).toBeVisible();
  await expect(page.locator(".creation-hero-title")).toBeVisible();
  await expect(page.locator(".creation-empty-composer-card")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Prompt" })).toBeVisible();
});

test("素材入口: 打开选择器并上传私有图片", async ({ page }) => {
  await login(page);
  // 20260925：卡片上的快捷动作已移除，改由顶栏的资产开关打开选择器
  // （选择器默认停在私有 tab）。
  await page.getByRole("button", { name: "Open assets" }).click();
  await expect(page.getByRole("region", { name: "Asset picker" })).toBeVisible();
  await page.locator(".studio-inspector-head button").click();
  await expect(page.locator(".creation-inspector")).toBeHidden();
  const chooser = page.waitForEvent("filechooser");
  await page.locator(".generation-composer-upload-box").click();
  await (await chooser).setFiles({
    name: "one-pixel.png",
    mimeType: "image/png",
    buffer: solidPng(24, 18, [100, 175, 215]),
  });
  // 20260925：F-015 的带 scope 上传不再弹成功提示——文件直接落进 composer 的参考图
  // 托盘；所以这里断言托盘，而不是那句早已无人渲染的「Uploaded N file(s)」老提示。
  await expect(page.locator('[data-reference-tray="true"] .generation-composer-thumb')).toHaveCount(
    1,
  );
});

/**
 * 最小纯色 PNG（node 内置实现，无 fixture 依赖）。逐张内容必须不同：上传按
 * sha256 物化版本，客户端再按 `versionId:role` 去重——同一内容的第二次上传
 * 不会新增参考图。
 */
function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  let table: Int32Array;
  const crc32 = (buf: Buffer): number => {
    if (!table) {
      table = new Int32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c;
      }
    }
    let c = -1;
    for (let i = 0; i < buf.length; i++) {
      const byte = buf[i] ?? 0;
      c = (table[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
    }
    return (c ^ -1) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // IHDR 位深字段：8 位/通道
  ihdr[9] = 2; // IHDR 颜色类型：2 表示真彩色 RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = rgb[0];
    row[2 + x * 3] = rgb[1];
    row[3 + x * 3] = rgb[2];
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// 8. 20260925 反馈: 添加参考图不得移动对话框（D-001 稳态扩展）
// ---------------------------------------------------------------------------
test("参考图牌堆: 逐张添加参考图不移动提示词框与生成卡（冻结槽位）", async ({ page }) => {
  await page.setViewportSize({ width: TIERS.desktop.width, height: TIERS.desktop.height });
  await login(page);

  // 机械裁决：空态基线 → 逐张上传 → 每张之后复测。生成卡（D-001 空态 golden
  // 的同一元素）与提示词框的外框必须逐像素冻结；附件列宽度即冻结槽位常量，
  // 也不得随参考数量变化（牌堆只在槽内生长，见 creationHome.css）。
  const frame = () =>
    page.evaluate(() => {
      const box = (selector: string) => {
        const el = document.querySelector(selector);
        if (!(el instanceof HTMLElement)) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      };
      return {
        card: box(".creation-empty-composer-card"),
        prompt: box(".generation-composer-prompt-input"),
        attachments: box(".generation-composer-attachments"),
      };
    });

  const before = await frame();
  expect(before.card).toBeTruthy();
  expect(before.prompt).toBeTruthy();
  expect(before.attachments).toBeTruthy();

  const input = page.locator('.generation-composer input[type="file"]');
  for (let k = 1; k <= 6; k++) {
    await input.setInputFiles({
      name: `reference-deck-${k}.png`,
      mimeType: "image/png",
      // 每张内容唯一，绕开 sha256 版本复用 + 客户端 versionId:role 去重。
      buffer: solidPng(24, 18, [(k * 37) % 256, 120, 210 - k * 9]),
    });
    await expect(page.locator('[data-reference-thumb="true"]')).toHaveCount(k);
    const after = await frame();
    for (const key of ["card", "prompt"] as const) {
      for (const edge of ["x", "y", "width", "height"] as const) {
        expect(
          Math.abs(after[key]![edge] - before[key]![edge]),
          `添加第 ${k} 张参考图后 ${key}.${edge} 发生移动`,
        ).toBeLessThanOrEqual(0.5);
      }
    }
    expect(
      Math.abs(after.attachments!.width - before.attachments!.width),
      `添加第 ${k} 张参考图后附件槽位宽度变化`,
    ).toBeLessThanOrEqual(0.5);
  }
  await screenshot(page, "reference-deck-frozen-gutter.png");
});

test("身份矩阵: 管理员预览、失效会话与普通用户", async ({ page }) => {
  await login(page);
  await page.locator(".creation-rail").getByRole("button", { name: "Account" }).click();
  const updated = page.waitForResponse(
    (res) => res.url().endsWith("/api/auth/preview") && res.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Preview as user" }).click();
  expect((await updated).ok()).toBe(true);
  const previewIdentity = await page.evaluate(async () => {
    const response = await fetch("/api/auth/me");
    return (await response.json()) as { user: { preview?: boolean } | null };
  });
  expect(previewIdentity.user?.preview).toBe(true);
  await expect(page.locator(".creation-shell")).toBeVisible();
  await expect(
    page.locator(".creation-rail").getByText("Preview", { exact: true }).first(),
  ).toBeVisible();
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
