/**
 * 项目首页全局设置入口与场景模板预览的 tripwire。
 *
 * 为什么读源码而不是渲染：这几条是「设置入口归谁、锁定态怎么算」的接线事实，
 * 页面里有项目查询与工作流数据，渲染成本高。
 * 守护的契约：`/projects` 页不含 `<SettingsModal`，设置统一从共享 `AccountDock` 打开；
 * 未发布的对象化模板只在不可创建场景里显示为锁定预览；`SettingsModal` 允许不带
 * 项目上下文渲染；PREF-001 的入口索引与权威条文不得退回历史快捷项约定。
 * 偏好控件的真实 DOM 行为由 `AccountDock.test.tsx` 验证，本文件只防文档与接线回潮。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("project home global settings access", () => {
  it("exposes global settings through the shared AccountDock owner", () => {
    const projectSource = read("src/app/projects/page.tsx");
    const accountSource = read("src/components/shell/AccountDock.tsx");

    expect(projectSource).toContain('import { AccountDock } from "@/components/shell/AccountDock"');
    expect(projectSource).toContain("account={<AccountDock />}");
    expect(projectSource).not.toContain("<SettingsModal");
    expect(accountSource).toContain(
      'import { SettingsModal } from "@/components/settings/SettingsModal"',
    );
    expect(accountSource).toContain("setSettingsOpen(true)");
    expect(accountSource).toContain("<SettingsModal");
  });

  it("PREF-001：权威规范固定通用设置为唯一偏好入口", () => {
    const rules = read("../../docs/design-rules/DESIGN.md");
    const section = rules.split("### 11.3")[1]?.split("### 11.4")[0];
    expect(section).toContain("PREF-001");
    expect(section).toContain("主题与界面语言的唯一调整入口是「设置 → 通用」（GeneralSection）");
    expect(section).toContain("不得添加主题或语言的快捷按钮、选择器、分段控件或子菜单");
    expect(section).toContain("只有用户明确要求改变此裁决");
    expect(rules).not.toContain("主题 / 语言切换在下拉菜单内");
    expect(rules).not.toContain("主题切换保持在下拉中");
  });

  // 入口索引与历史设计文档只存在于完整开发检出里；公开导出树没有它们，整条跳过。
  it.skipIf(!existsSync(join(root, "../../AGENTS.md")))(
    "PREF-001：agent 入口指向当前裁决，历史设计标明旧要求失效",
    () => {
      const entry = read("../../AGENTS.md");
      expect(entry).toContain("账户菜单偏好入口");
      expect(entry).toContain("docs/design-rules/DESIGN.md §11.3（PREF-001）");
      for (const path of [
        "../../docs/designs/2026-09-13-首页规范与owner回归.md",
        "../../docs/designs/2026-09-25-视觉规范.md",
      ]) {
        const history = read(path);
        expect(history).toContain("PREF-001");
        expect(history).toContain("不得据此恢复账户菜单快捷项");
      }
    },
  );

  it("shows unpublished objectized templates as locked previews outside creatable scenarios", () => {
    const source = read("src/app/projects/page.tsx");

    expect(source).toContain("const publishedScenarios");
    expect(source).toMatch(/const selectable = (useMemo\(\s*\(\) => )?publishedScenarios\.filter/);
    expect(source).toContain("const templateScenarios");
    expect(source).toContain("!s.published && s.available");
    expect(source).toContain("scenarioTemplateLocked");
    expect(source).toContain("scenario.objectGraph.objects.length");
    expect(source).toContain("scenario.stageGraph.nodes.length");
  });

  it("allows SettingsModal to render without project-bound sections", () => {
    const source = read("src/components/settings/SettingsModal.tsx");

    expect(source).toContain("projectId?: string");
    // D-003 把连接类 tab 合并了：没有项目上下文时弹层开在单一的 API 连接入口上。
    expect(source).toContain('projectId ? "project" : "connections"');
    expect(source).toContain('id: "project" as const');
    expect(source).toContain('id: "usage" as const');
    expect(source).toContain('activeSection === "project" && projectId');
    expect(source).toContain('activeSection === "usage" && projectId');
  });
});
