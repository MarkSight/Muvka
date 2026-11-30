import { join } from "node:path";
import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";

// docs/fixlog/2026-11-28-批量删除失败任务.md
for (const [surface, interrupt] of [
  ["任务页", false],
  ["工作助手", false],
  ["任务页", true],
  ["工作助手", true],
] as const) {
  const scenario = interrupt ? "中断后可以继续删除剩余勾选项" : "可以删除";
  test(`regression: ${surface}勾选 94 条失败任务后${scenario}（2026-11-28）`, async ({ page }) => {
    const root = process.env.MUVKA_HOME_E2E_DATA_DIR;
    if (!root || root !== process.env.MUVKA_DATA_DIR)
      throw new Error("Isolated data root required");
    await page.goto("/login");
    const project = await page.evaluate(async (name) => {
      async function post(path: string, data: object) {
        const response = await fetch(path, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        });
        if (!response.ok) throw new Error(`${path}: ${response.status}`);
        return response.json();
      }
      await post("/api/auth/login", { name: "demo", password: "demo-password-123" });
      localStorage.setItem("mal_locale", "zh");
      return (await post("/api/projects", { name })).project;
    }, surface);
    const db = new Database(join(root, "muvka.sqlite"));
    try {
      const insert = db.prepare(
        "INSERT INTO tasks (id, project_id, type, state, description, created_at) VALUES (?, ?, 'export', ?, ?, ?)",
      );
      db.transaction(() => {
        for (let i = 0; i < 94; i++) {
          insert.run(`${project.id}-${i}`, project.id, "failed", "待删除", i);
        }
        insert.run(`${project.id}-keep`, project.id, "failed", "保留这条", 100);
        insert.run(`${project.id}-done`, project.id, "succeeded", "已完成", 101);
      })();
      const taskPath = `/api/projects/${project.id}/tasks`;
      const remaining = () =>
        (
          db
            .prepare("SELECT description FROM tasks WHERE project_id = ? ORDER BY created_at")
            .all(project.id) as { description: string }[]
        ).map((row) => row.description);
      const requests: number[] = [];
      page.on("request", (req) => {
        if (
          new URL(req.url()).pathname === taskPath &&
          req.method() === "POST" &&
          req.postDataJSON()?.action === "delete_batch"
        ) {
          requests.push(req.postDataJSON().taskIds.length);
        }
      });
      if (interrupt) {
        let attempts = 0;
        await page.route(`**${taskPath}`, (route) => {
          const req = route.request();
          if (req.method() === "POST" && req.postDataJSON()?.action === "delete_batch") {
            attempts += 1;
            if (attempts === 2) return route.abort("connectionreset");
          }
          return route.continue();
        });
      }
      await page.goto(`/p/${project.id}/tasks`);
      if (surface === "任务页") {
        await page.getByRole("checkbox", { name: "选择全部失败项（95）" }).check();
      } else {
        await page.getByRole("button", { name: "工作助手", exact: true }).click();
        await page.getByRole("tab", { name: "失败 (95)" }).click();
      }
      const queue =
        surface === "工作助手"
          ? page.getByRole("region", { name: "任务队列" })
          : page.getByRole("table");
      await queue.getByRole("checkbox", { name: "重试: 保留这条", exact: true }).uncheck();
      const actions = surface === "工作助手" ? queue : page;
      const remove = actions.getByRole("button", { name: "删除所选", exact: true });
      await remove.click();
      const dialog = page.getByRole("dialog", { name: "删除所选" });
      await expect(dialog).toContainText("确定从任务队列中删除 94 条失败任务吗");
      await dialog.getByRole("button", { name: "取消", exact: true }).last().click();
      expect(requests).toEqual([]);
      expect(remaining()).toHaveLength(96);
      await remove.click();
      const response = page.waitForResponse(
        (res) => new URL(res.url()).pathname === taskPath && res.request().method() === "POST",
      );
      await dialog.getByRole("button", { name: "删除所选", exact: true }).click();
      const first = await response;
      expect(first.status(), `提交 ${requests[0]} 条，后台返回 ${first.status()}`).toBe(200);
      if (interrupt) {
        await expect(
          actions.getByText("删除中断，请核对剩余任务后重试。", { exact: true }),
        ).toBeVisible();
        await expect(
          surface === "任务页"
            ? page.getByRole("checkbox", { name: "选择全部失败项（45）" })
            : queue.getByRole("tab", { name: "失败 (45)" }),
        ).toBeVisible();
        expect(remaining()).toHaveLength(46);
        await expect(
          queue.getByRole("checkbox", { name: "重试: 保留这条", exact: true }),
        ).not.toBeChecked();
        await remove.click();
        await expect(dialog).toContainText("确定从任务队列中删除 44 条失败任务吗");
        await dialog.getByRole("button", { name: "删除所选", exact: true }).click();
      }
      await expect.poll(remaining).toEqual(["保留这条", "已完成"]);
      expect(requests).toEqual(interrupt ? [50, 44, 44] : [50, 44]);
      if (surface === "工作助手") {
        await expect(queue.getByText(`已删除 ${interrupt ? 44 : 94} 条，跳过 0 条`)).toBeVisible();
      }
      await page.reload();
      await expect(page.getByRole("checkbox", { name: "选择全部失败项（1）" })).toBeVisible();
    } finally {
      db.close();
    }
  });
}
