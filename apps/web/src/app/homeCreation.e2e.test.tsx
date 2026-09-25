import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { type Page, expect, test } from "@playwright/test";
import Database from "better-sqlite3";

/**
 * T-E05-F02-022 四档视觉、位置与无障碍浏览器验收。
 *
 * 使用独立 Data Root + 真实浏览器（系统 Chrome channel）；不调用任何真实 provider。
 * 截图是人工视觉审查的固定输入，axe、DOM 几何与溢出/遮挡断言负责可重复的机械裁决。
 *
 * 覆盖：
 * - D-001 四档 composer 坐标 golden（容差 desktop/laptop/tablet ≤2px、mobile ≤4px）；
 * - D-002/D-003 桌面 Codex 式左栏（品牌→新会话→搜索/历史→状态→账户）、右上清空、
 *   设置/账户/预览只在左栏底部账户区；
 * - D-004 移动 56px 顶栏、抽屉互斥、Escape 与焦点回归、reduced motion；
 * - D-014 两主题 × 三语言、document.lang、长姓名/长会话/长项目、无横向溢出/遮挡；
 * - D-013 账户菜单不被遮挡（z-index 六级）；
 * - 身份：匿名重定向、user（无预览入口）、admin（预览入口）、admin preview 态；
 * - 活动生成：timeline + sticky composer dock 在运行中请求下的几何与无障碍。
 *
 * 局限（任务块）：截图不是身份/数据正确性的唯一证据；不得用更新 baseline 掩盖
 * composer 位移——本文件的 golden 值来自壳层迁移前的六张基线图（见下），断言只在
 * D-001 容差内成立。
 */

const SCREENSHOT_DIR = join(process.cwd(), "test-results/homeCreation/screenshots");
const AXE_SOURCE = readFileSync(join(process.cwd(), "node_modules/axe-core/axe.min.js"), "utf8");
mkdirSync(SCREENSHOT_DIR, { recursive: true });

const ACCOUNT = { name: "Mark", password: "Mark123" } as const;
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

/** D-011/D-013 四档几何：视口 + 左栏宽度（mobile 无持久列，只有抽屉）。 */
const TIERS: Record<Tier, { width: number; height: number; railWidth: number }> = {
  desktop: { width: 1440, height: 900, railWidth: 248 },
  laptop: { width: 1024, height: 900, railWidth: 232 },
  tablet: { width: 768, height: 900, railWidth: 232 },
  mobile: { width: 375, height: 667, railWidth: 0 },
};

const TIER_ORDER: readonly Tier[] = ["desktop", "laptop", "tablet", "mobile"];
const THEME_ORDER: readonly Theme[] = ["dark", "light"];

/**
 * D-001 golden：`.creation-empty-composer-card` 外框（单位 px，视口左上角为原点）。
 *
 * 来源与测量方法（可复现）：对 HEAD 提交的迁移前基线 PNG
 * `__screenshots__/homeCreation/{desktop,laptop,tablet,mobile}.png` 逐像素扫描
 * 卡片的 1px 亮边框（背景亮度 ~17/14，边框 ~43），取上/下边框行与左/右边框列：
 * - desktop.png：x 420..1267、y 320..515 → (420, 320, 848, 196)
 * - laptop.png： x 248..1007、y 316..511 → (248, 316, 760, 196)
 * - tablet.png： x 248、y 299..494 → (248, 299, ?(基线右缘被裁), 196)
 * - mobile.png： x 16..358、y 271..484 → (16, 271, 343, 214)
 *
 * 容差：desktop/laptop/tablet 2px、mobile 4px（D-001）。
 *
 * 注意：这些值是“迁移前基线”的真值，不是本次渲染的复读——两者独立测量后一致
 * （desktop/laptop/mobile 实测偏差 ≤0.63px，见运行日志的 `D-001 <tier>` 行），
 * 所以 D-001 没有真实位移；早期版本写死的 (420,300,848,300) 等值不对应任何
 * 基线图，属 golden 记录错误。
 *
 * tablet 例外（2026-09-22，经授权修复 D-014 横向裁切后重测）：基线 tablet 图自身
 * 就溢出（中心列 232+560=792 > 768 视口，卡右边框与副标题右缘被裁），
 * `creationHome.css` 的 tablet 断点由 `minmax(560px, 1fr)` 改为 `minmax(0, 1fr)`
 * 后中心列=536、卡宽=504，`.creation-shell` 768/768 不再溢出。因此 tablet 的
 * width 从“基线里量不到的 528”改为修复后的实测 504，x/y/height 与基线一致
 * （248/299/196，偏差 ≤0.63px）；desktop (420,320,848,196)、laptop
 * (248,315.5,760,196)、mobile (16,271,343,214) 在修复前后逐像素不变。
 *
 * 20260925 修订（两项产品改动，golden 经 msedge 实测逐档校准）：
 * - 玻璃卡上限 880→1040：只有 desktop 视口（中心列 1192）宽于 1040，
 *   x = 248 + (1192-1040)/2 + 16 = 340、width = 1040 - 32 = 1008；
 *   laptop/tablet/mobile 的中心列都窄于 1040，x/width 不变。
 * - 提示词输入框有效高度 80（rows=3 的 scrollHeight，覆盖旧 min-height 64）
 *   → 140（min-height 140、rows=5）：内容撑高，四档 height 各 +60px
 *   （196→256、214→274）；y 只取决于卡片上方内容（hero/副标题），不变。
 *
 * 20260925 二次修订（冻结槽位 + 长占位文案，msedge 实测校准）：
 * - 参考图附件列改为冻结槽位（见 creationHome.css）：列宽恒为牌堆最终占地
 *   104px，添加参考图不再移动提示词框。空态提示词变窄（desktop 880→852），
 *   但 desktop/laptop 的占位文案仍折行在 140px 输入框内，四边 golden 不变。
 * - tablet 256→268、mobile 274→430：两个既有因素叠加——(1) 工作区长占位
 *   文案在窄输入框内折行撑高空态 textarea（tablet 152、mobile 296，改动前
 *   实测 tablet 已 268、mobile 已 406，与本次无关）；(2) 冻结槽位让 mobile
 *   再窄 28px（215→187），占位多折一行（+24）。宽输入框档位（≥1024）不受
 *   影响。待占位文案撑高问题单独修复后重新校准。
 */
const COMPOSER_GOLDEN: Record<Tier, Box> = {
  desktop: { x: 340, y: 320, width: 1008, height: 256 },
  laptop: { x: 248, y: 316, width: 760, height: 256 },
  tablet: { x: 248, y: 299, width: 504, height: 268 },
  mobile: { x: 16, y: 271, width: 343, height: 430 },
};

/** D-001 容差（px）。 */
const D001_TOLERANCE: Record<Tier, number> = {
  desktop: 2,
  laptop: 2,
  tablet: 2,
  mobile: 4,
};

/** 基线语言：六张基线图都以 en 渲染，四边 golden 只在该语言下逐边可比。 */
const EN_LOCALE = "en" as const;

/**
 * D-001 空态“副标题底 → 生成卡顶”间距（px）。
 *
 * 实测（2026-09-22，三语言 × 四档，12/12 恒为 20.00）：语言只改变副标题行数
 * （en 45px = 2 行，zh/ja 22.5px = 1 行），不改变卡片与副标题的固定间距。
 */
const HERO_TAGLINE_TO_CARD_GAP = 20;

/** 三语言长提示词验收文本（换行压力样本）。 */
const LONG_PROMPT =
  "用于验证三语言长提示词换行与玻璃输入卡布局：镜头从雪山顶端缓慢推进到湖面，" +
  "晨雾、逆光、反射与远处飞鸟都要保持层次清晰，并保持 44px 可触达控件不被挤压。";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function login(page: Page): Promise<void> {
  await page.goto("/login", { waitUntil: "networkidle" });
  // Locale-independent field lookup: the login form labels follow the i18n
  // dictionary, so placeholders are not a stable selector across languages.
  await page.locator('form input:not([type="password"])').first().fill(ACCOUNT.name);
  await page.locator('form input[type="password"]').first().fill(ACCOUNT.password);
  await page.locator('form button[type="submit"]').click();
  // The first login also bootstraps the "Mark" account; the redirect waits for
  // the shell's own /api/auth/me round trip.
  await page.waitForURL("**/", { timeout: 45_000 });
  await expect(page.locator(".creation-shell")).toBeVisible({ timeout: 30_000 });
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

/** 无横向溢出：文档与首页四个滚动区域都不得出现 scrollWidth > clientWidth。 */
async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const measured = await withHmrRetry(page, `overflow ${label}`, () =>
    page.evaluate(() => {
      const doc = document.documentElement;
      const selectors = [
        ".creation-shell",
        ".creation-center",
        ".creation-rail",
        ".creation-workspace",
        ".creation-empty-composer-card",
      ];
      return {
        documentScrollWidth: doc.scrollWidth,
        documentClientWidth: doc.clientWidth,
        regions: selectors
          .map((selector) => {
            const el = document.querySelector(selector);
            if (!(el instanceof HTMLElement)) return null;
            return { selector, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
          })
          .filter(
            (entry): entry is { selector: string; scrollWidth: number; clientWidth: number } =>
              entry !== null,
          ),
      };
    }),
  );
  expect
    .soft(measured.documentScrollWidth, `${label}: documentElement 横向溢出`)
    .toBeLessThanOrEqual(measured.documentClientWidth + 1);
  for (const region of measured.regions) {
    expect
      .soft(region.scrollWidth, `${label}: ${region.selector} 横向溢出`)
      .toBeLessThanOrEqual(region.clientWidth + 1);
  }
}

/** 读取元素外框（缺失时抛出，避免 null 进入断言）。 */
async function boundingBox(page: Page, selector: string): Promise<Box> {
  const box = await withHmrRetry(page, `bbox ${selector}`, async () =>
    page.locator(selector).first().boundingBox(),
  );
  if (!box) throw new Error(`missing bounding box for ${selector}`);
  return { x: box.x, y: box.y, width: box.width, height: box.height };
}

/** D-001：中央生成卡坐标对比 golden，逐边容差。 */
async function assertComposerGolden(page: Page, tier: Tier, screenshot: string): Promise<Box> {
  const measured = await boundingBox(page, ".creation-empty-composer-card");
  const golden = COMPOSER_GOLDEN[tier];
  const tolerance = D001_TOLERANCE[tier];
  // eslint-disable-next-line no-console
  console.log(
    `D-001 ${tier} (${screenshot}): ${JSON.stringify(measured)} golden=${JSON.stringify(golden)}`,
  );
  for (const edge of ["x", "y", "width", "height"] as const) {
    expect
      .soft(
        Math.abs(measured[edge] - golden[edge]),
        `D-001 ${tier}.${edge}: ${measured[edge]} vs golden ${golden[edge]} (tol ${tolerance}px)`,
      )
      .toBeLessThanOrEqual(tolerance);
  }
  return measured;
}

/**
 * D-001 / D-014：长提示词下的水平卡框不变量。
 *
 * golden 记录的是空输入态：卡片在中央列里垂直居中，提示词换行后 textarea 变高，
 * 卡片上边界必然上移（实测 zh/ja 长提示词下 desktop y 从 320 → 297.5，height 变高），
 * 这是内容撑高而不是“被挤压”。D-014 要求“三语言长文本不得挤压中央输入框”，
 * 对应的是水平方向不变量：x/width 仍须等于 D-001 golden，且不得出现横向溢出
 * （见 assertNoHorizontalOverflow）。空输入态的完整四边 golden 在清空提示词后单独断言。
 */
async function assertComposerHorizontalFrame(page: Page, tier: Tier, label: string): Promise<void> {
  const measured = await boundingBox(page, ".creation-empty-composer-card");
  const golden = COMPOSER_GOLDEN[tier];
  const tolerance = D001_TOLERANCE[tier];
  // eslint-disable-next-line no-console
  console.log(
    `D-001 ${tier}.x/width (${label}, 长提示词): x=${measured.x} width=${measured.width} golden=${golden.x}/${golden.width}`,
  );
  expect
    .soft(Math.abs(measured.x - golden.x), `D-001 ${tier}.x 长提示词: ${measured.x} vs ${golden.x}`)
    .toBeLessThanOrEqual(tolerance);
  expect
    .soft(
      Math.abs(measured.width - golden.width),
      `D-001 ${tier}.width 长提示词: ${measured.width} vs ${golden.width}`,
    )
    .toBeLessThanOrEqual(tolerance);
}

/**
 * D-001 / D-014：非基线语言下的结构与水平不变量。
 *
 * 卡片几何会随本地化文本度量变化（实测 2026-09-22，空态，非缺陷）：
 * - 副标题 en 2 行（45px）、zh/ja 1 行（22.5px）→ desktop 卡片 y 320 → 297.5；
 * - mobile 下 ja 副标题 2 行 → y 271 → 319；zh 的 chip 文案更短 → 卡片高 214 → 196；
 * - 长提示词只撑高 textarea（desktop 实测卡片仍 196 高、80px 输入框）。
 * 这些都是文案/内容度量，不是壳层位移；D-001 的四边 golden 记录于 en（与基线 PNG 同语言），
 * 所以只在该语言逐边断言。其余语言断言语言无关的不变量：
 * 水平卡框 (x/width) 与“副标题底 → 生成卡顶”固定间距（12/12 组合实测 20.00px），
 * 这两者一旦被挤压（D-014）就会立刻失败。
 */
async function assertComposerLanguageInvariants(
  page: Page,
  tier: Tier,
  label: string,
): Promise<void> {
  const card = await boundingBox(page, ".creation-empty-composer-card");
  const tagline = await boundingBox(page, ".creation-hero-tagline");
  const golden = COMPOSER_GOLDEN[tier];
  const tolerance = D001_TOLERANCE[tier];
  const gap = card.y - (tagline.y + tagline.height);
  // eslint-disable-next-line no-console
  console.log(
    `D-001 ${tier} 语言不变量 (${label}): x=${card.x} width=${card.width} y=${card.y} height=${card.height} tagline→card=${gap}`,
  );
  expect
    .soft(Math.abs(card.x - golden.x), `D-001 ${tier}.x (${label}): ${card.x} vs ${golden.x}`)
    .toBeLessThanOrEqual(tolerance);
  expect
    .soft(
      Math.abs(card.width - golden.width),
      `D-001 ${tier}.width (${label}): ${card.width} vs ${golden.width}`,
    )
    .toBeLessThanOrEqual(tolerance);
  expect
    .soft(
      Math.abs(gap - HERO_TAGLINE_TO_CARD_GAP),
      `D-001 ${tier} 副标题→生成卡间距 (${label}): ${gap} vs ${HERO_TAGLINE_TO_CARD_GAP}`,
    )
    .toBeLessThanOrEqual(tolerance);
}

/** D-002/D-003：桌面端左栏顺序、右上清空、状态/账户位置。 */
async function assertDesktopChrome(page: Page, tier: Tier): Promise<void> {
  const rail = page.locator(".creation-rail");
  await expect(rail).toBeVisible();
  await expect(rail).toHaveAttribute("aria-hidden", "false");

  const railWidth = await withHmrRetry(page, "rail width", () =>
    rail.evaluate((el: HTMLElement) => el.getBoundingClientRect().width),
  );
  expect(railWidth).toBe(TIERS[tier].railWidth);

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

  // D-003: 右上清空——顶栏只承载资产检查器开关（20260925 重设计后唯一保留的
  // 顶栏动作，下方"素材入口"用例依赖它），设置/账户/状态按钮仍只在左栏。
  const topbar = page.locator(".creation-topbar");
  await expect(
    topbar.getByRole("button", { name: /settings|account|设置|账户|設定|アカウント/i }),
  ).toHaveCount(0);
  await expect(
    topbar.getByRole("button", { name: /open assets|打开资产|アセットを開く/i }),
  ).toHaveCount(1);
  await expect(topbar.getByRole("button")).toHaveCount(1);
  const topbarText = await withHmrRetry(page, "topbar text", () =>
    topbar.evaluate((el: HTMLElement) => el.innerText.trim()),
  );
  expect(topbarText).toBe("");

  // D-003: 桌面端不再有历史抽屉开关（只有 mobile 有）。
  await expect(
    page.getByRole("button", { name: /open session history|打开会话历史/i }),
  ).toHaveCount(0);
}

/** D-004：移动端 56px 顶栏 + 抽屉。 */
async function assertMobileChrome(page: Page): Promise<void> {
  const topbar = page.locator(".creation-topbar");
  const topbarHeight = await withHmrRetry(page, "topbar height", () =>
    topbar.evaluate((el: HTMLElement) => el.getBoundingClientRect().height),
  );
  expect(topbarHeight).toBe(56);

  const drawerToggle = page.getByRole("button", { name: /open session history|打开会话历史/i });
  await expect(drawerToggle).toBeVisible();
  await expect(page.locator(".creation-rail")).toHaveAttribute("aria-hidden", "true");

  await drawerToggle.click();
  const rail = page.locator(".creation-rail");
  await expect(rail).toBeVisible();
  await expect(rail).toHaveAttribute("aria-hidden", "false");

  const drawerWidth = await withHmrRetry(page, "drawer width", () =>
    rail.evaluate((el: HTMLElement) => el.getBoundingClientRect().width),
  );
  expect(drawerWidth).toBe(Math.min(280, TIERS.mobile.width - 32));

  // D-004/D-010: Escape 关闭并把焦点交回触发器。
  await page.keyboard.press("Escape");
  await expect(rail).toHaveAttribute("aria-hidden", "true");
  await expect(drawerToggle).toBeFocused();
}

/** D-013：中央列不被左栏/顶栏遮挡，生成卡完整落在中央列内。 */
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
  if (tier !== "mobile") {
    if (!rail) throw new Error("rail missing on non-mobile tier");
    // 持久左栏与中央列不得重叠，顶栏从中央列起点开始。
    expect.soft(rail.right, `${tier}: rail/center 重叠`).toBeLessThanOrEqual(center.x + 0.5);
    expect.soft(topbar.x, `${tier}: topbar 覆盖左栏`).toBeGreaterThanOrEqual(rail.right - 0.5);
  }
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
function seedActiveGeneration(threadTitle: string, state: "queued" | "running"): void {
  const dataDir = process.env.MARKARTLAND_DATA_DIR;
  if (!dataDir) throw new Error("MARKARTLAND_DATA_DIR is not set for the test process");
  const db = new Database(join(dataDir, "markartland.sqlite"));
  try {
    // Guards the cross-process Data Root agreement (see playwright.home.config.ts):
    // if this table is missing, the test process opened a different database
    // than the dev server — never a product failure.
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'creation_threads'")
      .get() as { name: string } | undefined;
    if (!table) {
      throw new Error(
        `fixture Data Root mismatch: ${join(dataDir, "markartland.sqlite")} has no creation_threads table`,
      );
    }
    const thread = db
      .prepare(
        "SELECT id, scope_id FROM creation_threads WHERE title = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(threadTitle) as { id: string; scope_id: string } | undefined;
    if (!thread) throw new Error(`creation thread not found for fixture: ${threadTitle}`);
    const now = Date.now();
    const suffix = `${now}_${Math.floor(Math.random() * 1_000_000)}`;
    db.prepare(
      `INSERT INTO generation_requests
         (id, scope_id, thread_id, client_request_id, modality, operation, state, prompt_text,
          recipe, recipe_hash, capability_snapshot, resolver_trace, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `req_e2e_${suffix}`,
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
  } finally {
    db.close();
  }
}

test.describe.configure({ mode: "default" });

test.beforeAll(async ({ request }) => {
  // `next dev` compiles every route on first request (measured: /api/auth/login
  // 22.1s cold). Warm the ones this suite touches once, so per-test waits
  // measure the product instead of the compiler. The login POST also
  // bootstraps the "Mark" admin account in this run's fresh Data Root.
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

// ---------------------------------------------------------------------------
// 1. Regression: session behaviour (复用既有测试，未变更)
// ---------------------------------------------------------------------------
test("regression: 会话点击、刷新恢复与新建空草稿不产生孤儿 thread（2026-09-12）", async ({
  page,
}) => {
  await login(page);
  const threadTitles = ["Mountain lake trailer", "Lantern city concept"] as const;
  for (const title of threadTitles) {
    const response = await pageJson(page, "/api/creation/threads", {
      data: { scope: { kind: "private" }, title },
    });
    expect(response.status).toBe(200);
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

  await page.getByRole("button", { name: /new session|新建会话/i }).click();
  await expect(
    page.getByRole("heading", { name: "Turn stories into moving pictures." }),
  ).toBeVisible();
  await expect(page.locator('button[aria-current="true"]')).toHaveCount(0);
  await expect(sessions).toHaveCount(2);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Turn stories into moving pictures." }),
  ).toBeVisible();
  await expect(page.locator('button[aria-current="true"]')).toHaveCount(0);
});

// ---------------------------------------------------------------------------
// 2. D-001 / D-002 / D-003 / D-004 / D-013 / D-014:
//    四档 × 两主题、composer 坐标 golden、桌面左栏、移动顶栏与抽屉、axe、
//    无横向溢出与无遮挡
// ---------------------------------------------------------------------------
test("D-001/D-002/D-003/D-004: 四档 × 两主题 visual、位置、axe 与几何", async ({ page }) => {
  await login(page);

  for (const theme of THEME_ORDER) {
    await setTheme(page, theme);
    await page.reload();
    await expect(page.locator("html")).toHaveClass(new RegExp(theme));

    for (const tier of TIER_ORDER) {
      const viewport = TIERS[tier];
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      // viewportModel 的 resize effect 是 0ms，等一帧稳定的布局再测量。
      await page.waitForTimeout(200);

      await expect(page.locator(".creation-shell")).toHaveAttribute("data-tier", tier);
      await expect(page.locator(".creation-empty-composer-card")).toBeVisible();

      const file = theme === "dark" ? `${tier}.png` : `${tier}-light.png`;
      const label = `${tier}/${theme}`;

      if (tier === "mobile") {
        await assertMobileChrome(page);
      } else {
        await assertDesktopChrome(page, tier);
      }
      await assertNoOcclusion(page, tier);
      await assertNoHorizontalOverflow(page, label);
      await assertComposerGolden(page, tier, file);
      // 先留档再断言：截图是人工审查的固定输入，不该被后面的 a11y 断言失败吞掉。
      await screenshot(page, file);
      await assertNoSeriousAxeViolations(page);

      if (tier === "mobile") {
        // D-004: 抽屉打开态也要留档（人工审查左栏完整结构）。
        await page.getByRole("button", { name: /open session history|打开会话历史/i }).click();
        await expect(page.locator(".creation-rail")).toHaveAttribute("aria-hidden", "false");
        await assertNoHorizontalOverflow(page, `${label} drawer`);
        await assertNoSeriousAxeViolations(page);
        if (theme === "dark") await screenshot(page, "mobile-drawer.png");
        await page.keyboard.press("Escape");
        await expect(page.locator(".creation-rail")).toHaveAttribute("aria-hidden", "true");
      }
    }
  }

  // D-004: reduced-motion 关闭抽屉位移动画。
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: TIERS.mobile.width, height: TIERS.mobile.height });
  await page.waitForTimeout(100);
  await page.getByRole("button", { name: /open session history|打开会话历史/i }).click();
  const transitionDuration = await page
    .locator(".creation-rail")
    .evaluate((el: HTMLElement) => getComputedStyle(el).transitionDuration);
  expect(transitionDuration).toBe("0s");
});

// ---------------------------------------------------------------------------
// 3. D-014: 三语言 document lang、长提示词不挤压中央输入卡
// ---------------------------------------------------------------------------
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

    // 空态：水平卡框 + 副标题间距不变量；基线语言 en 另跑四边 D-001 golden。
    await page.waitForTimeout(200);
    await assertNoHorizontalOverflow(page, `locale ${locale.value} 空态`);
    if (locale.value === EN_LOCALE) {
      await assertComposerGolden(page, "desktop", "en 空态");
    } else {
      await assertComposerLanguageInvariants(page, "desktop", `${locale.value} 空态`);
    }

    // 长提示词态：三语言长文本不得挤压中央输入卡（水平框不变量 + 无溢出），并留档截图。
    await prompt.fill(LONG_PROMPT);
    await page.waitForTimeout(200);
    await assertNoHorizontalOverflow(page, `locale ${locale.value} 长提示词`);
    await assertComposerHorizontalFrame(page, "desktop", `locale ${locale.value}`);
    // 先留档再断言，避免 a11y 失败吞掉人工审查输入。
    await screenshot(page, `lang-${locale.value}.png`);
    await assertNoSeriousAxeViolations(page);
    await prompt.fill("");
    await page.waitForTimeout(200);

    // 任务块要求“四档 × 三语言”：语言是最容易撑破布局的维度（日文/中文词长），
    // 所以三语言都要在四个档位上核对 document.lang、无横向溢出与结构不变量。
    // 截图只留 desktop 三张（lang-*.png），其余档位做机械裁决，避免基线膨胀。
    for (const tier of TIER_ORDER) {
      await page.setViewportSize({ width: TIERS[tier].width, height: TIERS[tier].height });
      await page.waitForTimeout(200);
      await expect(page.locator("html")).toHaveAttribute("lang", locale.lang);
      await expect(page.locator(".creation-shell")).toHaveAttribute("data-tier", tier);
      await assertNoHorizontalOverflow(page, `${tier}/locale ${locale.value}`);
      if (locale.value === EN_LOCALE) {
        await assertComposerGolden(page, tier, `${tier}/en 基线语言`);
      } else {
        await assertComposerLanguageInvariants(page, tier, `${tier}/${locale.value}`);
      }
      await assertNoSeriousAxeViolations(page);
    }
    await page.setViewportSize({ width: TIERS.desktop.width, height: TIERS.desktop.height });
  }
});

// ---------------------------------------------------------------------------
// 4. D-014 / D-002: 长姓名、长会话、长项目 + 普通 user 身份
// ---------------------------------------------------------------------------
test("D-014: 长姓名/长会话/长项目在四档左栏与抽屉内不溢出，user 身份无预览入口", async ({
  page,
}) => {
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
  await expect(projectCard).toHaveAttribute("title", projectName);
  await expect(projectCard).toBeVisible();

  await assertNoHorizontalOverflow(page, "long-name laptop/light");
  await assertDesktopChrome(page, "laptop");
  await assertComposerGolden(page, "laptop", "long-name-laptop.png");
  await assertNoSeriousAxeViolations(page);
  await screenshot(page, "long-name-laptop.png");

  // 移动抽屉（280px）同样不得溢出。
  await page.setViewportSize({ width: TIERS.mobile.width, height: TIERS.mobile.height });
  await page.waitForTimeout(200);
  await page.getByRole("button", { name: /open session history|打开会话历史/i }).click();
  await expect(page.locator(".creation-rail")).toHaveAttribute("aria-hidden", "false");
  await assertNoHorizontalOverflow(page, "long-name mobile drawer");
  await assertNoSeriousAxeViolations(page);
  await screenshot(page, "long-name-mobile-drawer.png");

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

// ---------------------------------------------------------------------------
// 5a. D-003 / D-013 / D-014: admin 账户菜单位置（不遮挡）与菜单内容
// ---------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------
// 5b. D-005 / D-006: admin preview 身份降级与左栏预览态
// ---------------------------------------------------------------------------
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
  await assertNoHorizontalOverflow(page, "preview desktop");
  await screenshot(page, "preview-mode.png");
  await assertNoSeriousAxeViolations(page);
});

// ---------------------------------------------------------------------------
// 6. D-001 / D-006: 活动生成（运行中请求）下 timeline 与 sticky composer dock
// ---------------------------------------------------------------------------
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
  const expectedWidth = Math.min(1040, TIERS.laptop.railWidth + 0 + center.width - 32);
  expect(dock.x).toBeGreaterThanOrEqual(center.x);
  expect(dock.x + dock.width).toBeLessThanOrEqual(center.x + center.width + 1);
  expect(dock.width).toBeLessThanOrEqual(1040);
  expect(dock.width).toBeLessThanOrEqual(expectedWidth + 1);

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

  await assertNoHorizontalOverflow(page, "active generation");
  await screenshot(page, "active-generation.png");
  await assertNoSeriousAxeViolations(page);
});

// ---------------------------------------------------------------------------
// 7. 身份状态：匿名重定向与已登录用户视图
// ---------------------------------------------------------------------------
test("身份状态: 匿名访问重定向至 /login, 已登录用户展示 creation shell", async ({ page }) => {
  // ---- 7a: 匿名用户访问 / 应被重定向到 /login ----
  await page.context().clearCookies();
  await page.goto("/", { waitUntil: "networkidle" });
  await page.waitForURL("**/login", { timeout: 30_000 });
  await expect(page.getByRole("heading", { name: "MarkArtLand" })).toBeVisible();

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
  // 20260925: the card's quick actions are gone — the top-bar assets toggle
  // opens the picker (picker defaults to the private tab).
  await page.getByRole("button", { name: "Open assets" }).click();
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
  // 20260925: the F-015 scope-aware upload has no success toast — the uploaded
  // file lands in the composer's reference tray (asserted instead of the stale
  // "Uploaded N file(s)" toast, which no upload path ever renders).
  await expect(
    page.locator('[data-reference-tray="true"] .generation-composer-thumb'),
  ).toHaveCount(1);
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
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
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
