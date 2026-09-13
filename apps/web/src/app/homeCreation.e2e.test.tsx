import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Page, expect, test } from "@playwright/test";

/**
 * T-E07-F04-043 真实浏览器 Harness。
 *
 * 使用独立 Data Root + 系统 Chrome；不调用任何真实 provider。截图是人工视觉审查
 * 的固定输入，axe 与 DOM 几何负责可重复的机械裁决。
 */

const SCREENSHOT_DIR = join(process.cwd(), "src/app/__screenshots__/homeCreation");
const AXE_SOURCE = readFileSync(join(process.cwd(), "node_modules/axe-core/axe.min.js"), "utf8");
mkdirSync(SCREENSHOT_DIR, { recursive: true });

async function login(page: Page): Promise<void> {
  await page.goto("/login");
  await page.getByPlaceholder("Username").fill("Mark");
  await page.getByPlaceholder("Password").fill("Mark123");
  await page.locator('form button[type="submit"]').click();
  await expect(page.locator(".creation-shell")).toBeVisible();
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
    results.violations.filter(
      (violation) => violation.impact === "critical" || violation.impact === "serious",
    ),
  ).toEqual([]);
}

test.describe.configure({ mode: "serial" });

test("regression: 会话点击、刷新恢复与新建空草稿不产生孤儿 thread（2026-09-12）", async ({
  page,
}) => {
  await login(page);
  const threadTitles = ["Mountain lake trailer", "Lantern city concept"] as const;
  for (const title of threadTitles) {
    const response = await page.request.post("/api/creation/threads", {
      data: { scope: { kind: "private" }, title },
    });
    expect(response.ok()).toBe(true);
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

test("四档响应式、移动抽屉、reduced-motion 与 axe", async ({ page }) => {
  await login(page);
  const cases = [
    { name: "desktop", width: 1512, height: 900, rail: 248, tier: "desktop" },
    { name: "laptop", width: 1200, height: 900, rail: 232, tier: "laptop" },
    { name: "tablet", width: 900, height: 900, rail: 232, tier: "tablet" },
  ] as const;

  for (const item of cases) {
    await page.setViewportSize({ width: item.width, height: item.height });
    await expect(page.locator(".creation-shell")).toHaveAttribute("data-tier", item.tier);
    await expect(page.locator(".creation-rail")).toHaveAttribute("aria-hidden", "false");
    await expect(page.getByRole("button", { name: "Open session history" })).toHaveCount(0);
    expect(
      await page
        .locator(".creation-rail")
        .evaluate((element) => element.getBoundingClientRect().width),
    ).toBe(item.rail);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(item.width);
    await assertNoSeriousAxeViolations(page);
    await page.screenshot({ path: `${SCREENSHOT_DIR}/${item.name}.png` });
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator(".creation-shell")).toHaveAttribute("data-tier", "mobile");
  await page.getByRole("button", { name: "Open session history" }).click();
  await expect(page.locator(".creation-rail")).toHaveAttribute("aria-hidden", "false");
  expect(
    await page
      .locator(".creation-rail")
      .evaluate((element) => element.getBoundingClientRect().width),
  ).toBe(280);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await assertNoSeriousAxeViolations(page);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/mobile-drawer.png` });
  await page.keyboard.press("Escape");
  await expect(page.locator(".creation-rail")).toHaveAttribute("aria-hidden", "true");
  await expect(page.getByRole("button", { name: "Open session history" })).toBeFocused();

  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(
    await page
      .locator(".creation-rail")
      .evaluate((element) => getComputedStyle(element).transitionDuration),
  ).toBe("0s");
  await assertNoSeriousAxeViolations(page);
});

test("三语言 document lang、浅深主题、项目作用域与长提示词", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 900 });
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

  await page.goto("/login");
  await page.locator("select").selectOption("zh");
  await page.evaluate(() => window.localStorage.setItem("mal_theme", "light"));
  await page.goto("/projects");
  await page.getByRole("button", { name: "新建项目" }).click();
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
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1200);
  await expect(page.locator("html")).toHaveClass(/light/);
  await page.screenshot({ path: `${SCREENSHOT_DIR}/light-project-long-prompt.png` });
  await assertNoSeriousAxeViolations(page);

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
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1200);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${SCREENSHOT_DIR}/dark-project-long-prompt.png` });
  await assertNoSeriousAxeViolations(page);
});
