import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CreationScopeShelf, type CreationScopeShelfProps } from "./CreationScopeShelf";

// `react-dom/server` 静态渲染没有 Next.js app router 上下文，照抄 shell 测试里的 `<a>` 存根；
// 所有 props 原样透传，className/aria-label 断言看到的才是真实 Link 的输出。
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) =>
    React.createElement("a", { href, ...rest }, children),
}));

/* D-003/D-004/D-013：已有项目卡片区（仅项目卡 + 空状态）、88px、禁用原因、次操作已移除、只读锁定 chip。 */

// fixture 的最近活动时间固定为 2026-09-12（`Date.UTC`），卡片日期与倒序断言因此稳定。
const RECENT = Date.UTC(2026, 8, 12);

// fixture 的 `sceneLabel` 直接放场景 id、不做本地化，断言才能按字面量匹配渲染结果；
// 三张卡覆盖两种场景（`game_promo` → script，`comic_drama` → novel）与可访问/不可访问两种状态。
function projects() {
  return [
    {
      id: "prj_alpha",
      name: "Alpha Project",
      projectType: "game_promo",
      sceneLabel: "game_promo",
      latestActivityAt: RECENT,
      accessible: true,
    },
    {
      id: "prj_beta",
      name: "Beta Project",
      projectType: "comic_drama",
      sceneLabel: "comic_drama",
      latestActivityAt: RECENT - 1000,
      accessible: true,
    },
    {
      id: "prj_locked",
      name: "Locked Project",
      projectType: "game_promo",
      sceneLabel: "game_promo",
      latestActivityAt: RECENT - 2000,
      accessible: false,
    },
  ];
}

function shelfProps(overrides: Partial<CreationScopeShelfProps> = {}): CreationScopeShelfProps {
  return {
    committed: false,
    selectedScope: { kind: "private" },
    projects: projects(),
    onScopeChange: vi.fn(),
    ...overrides,
  };
}

describe("CreationScopeShelf uncommitted state (D-003 已有项目)", () => {
  it("renders the recent project cards under the 'Existing projects' heading", () => {
    const html = renderToStaticMarkup(<CreationScopeShelf {...shelfProps()} />);
    expect(html).toContain("Existing projects");
    expect(html).toContain("Alpha Project");
    expect(html).toContain("Beta Project");
    expect(html).toContain("Locked Project");
  });

  it("renders only project cards — no private card and no secondary actions", () => {
    const html = renderToStaticMarkup(<CreationScopeShelf {...shelfProps()} />);
    // 私人卡、搜索/全部项目/新建项目与草稿保留提示都已移除，
    // 这一区域只剩已有项目选择器。
    expect(html).not.toContain('data-scope-card="private"');
    expect(html).not.toContain("Private creation");
    expect(html).not.toContain('href="/projects?search=1"');
    expect(html).not.toContain("Search projects");
    expect(html).not.toContain("All projects");
    expect(html).not.toContain("New project");
    expect(html).not.toContain("creation-scope-secondary");
    expect(html).not.toContain("creation-scope-notice");
  });

  it("marks the selected project card with aria-pressed", () => {
    const projectSelected = renderToStaticMarkup(
      <CreationScopeShelf
        {...shelfProps({ selectedScope: { kind: "project", projectId: "prj_beta" } })}
      />,
    );
    expect(projectSelected).toContain("Beta Project");
    // 只有 Beta（被选中的项目卡）能报告 `aria-pressed="true"`。
    expect((projectSelected.match(/aria-pressed="true"/g) ?? []).length).toBe(1);
    expect(projectSelected).toContain("prj_beta");
  });

  /* 「第二次点击没法进入项目」回归：卡片必须始终暴露一个进入项目的入口，
     且该入口与「选作用域」是两个独立动作（不得嵌套在同一个 button 里）。 */
  it("gives every accessible project card an entry link to its project route", () => {
    const html = renderToStaticMarkup(<CreationScopeShelf {...shelfProps()} />);
    expect(html).toContain("Open project");
    // 入口阶段来自场景 registry（单一 owner）：game_promo → script，comic_drama → novel。
    expect(html).toContain('href="/p/prj_alpha/script"');
    expect(html).toContain('href="/p/prj_beta/novel"');
    expect(html).toContain('aria-label="Open project Alpha Project"');
  });

  it("never renders an entry link for an inaccessible project", () => {
    const html = renderToStaticMarkup(<CreationScopeShelf {...shelfProps()} />);
    expect(html).not.toContain("prj_locked/");
    // 只有两张可访问的项目卡带入口链接。
    expect((html.match(/class="creation-scope-card-open"/g) ?? []).length).toBe(2);
  });

  it("keeps the entry link reachable once the card is already selected", () => {
    // 已报缺陷：再点一次已选中的卡只会重设同一个作用域，界面看起来没反应。
    // 入口链接必须在选中态下继续可用，不能藏起来。
    const html = renderToStaticMarkup(
      <CreationScopeShelf
        {...shelfProps({ selectedScope: { kind: "project", projectId: "prj_alpha" } })}
      />,
    );
    expect(html).toContain('href="/p/prj_alpha/script"');
    expect(html).toContain("Open project");
  });

  it("keeps selection and entry as two separate controls in one card", () => {
    const html = renderToStaticMarkup(<CreationScopeShelf {...shelfProps()} />);
    // `<button>` 里不能再嵌 `<a>`：卡片是同时容纳两者的容器。
    // 逐按钮块检查——整篇贪婪正则会跨到相邻卡片，误报。
    for (const block of html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? []) {
      expect(block).not.toContain('href="/p/');
    }
    expect(html).toContain("creation-scope-card-select");
    expect(html).toContain("creation-scope-card-open");
  });

  it("disables inaccessible cards with an aria-disabled state and a reason", () => {
    const html = renderToStaticMarkup(<CreationScopeShelf {...shelfProps()} />);
    expect(html).toContain('data-accessible="false"');
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain("No access");
    // 2026-09-25 按需求去掉「可选/已选」状态标签：可访问的卡片不再带状态文案，
    // 选中态只由卡片高亮和 aria-pressed 表达。
    expect(html).not.toContain("Selectable");
  });

  it("truncates the card list to four recent projects", () => {
    const many = [1, 2, 3, 4, 5].map((index) => ({
      id: `prj_${index}`,
      name: `Project ${index}`,
      projectType: "game_promo",
      sceneLabel: "game_promo",
      latestActivityAt: RECENT - index * 1000,
      accessible: true,
    }));
    const html = renderToStaticMarkup(<CreationScopeShelf {...shelfProps({ projects: many })} />);
    expect((html.match(/data-scope-card="project"/g) ?? []).length).toBe(4);
    expect(html).not.toContain("Project 5");
  });

  it("keeps the card at the D-003 height with scene, date and title fallbacks", () => {
    const html = renderToStaticMarkup(<CreationScopeShelf {...shelfProps()} />);
    expect(html).toContain("h-[88px]");
    expect(html).toContain("game_promo");
    expect(html).toContain("2026-09-12");
    expect(html).toContain('title="Alpha Project"');
    expect(html).toContain("truncate");
  });

  it("renders an empty hint when no recent projects exist", () => {
    const html = renderToStaticMarkup(<CreationScopeShelf {...shelfProps({ projects: [] })} />);
    expect(html).toContain("No recent projects yet.");
    expect(html).toContain("Existing projects");
    expect((html.match(/data-scope-card="project"/g) ?? []).length).toBe(0);
  });
});

describe("CreationScopeShelf committed state (D-004 只读锁定 chip)", () => {
  it("collapses to a read-only lock chip for a project scope", () => {
    const html = renderToStaticMarkup(
      <CreationScopeShelf
        {...shelfProps({
          committed: true,
          selectedScope: { kind: "project", projectId: "prj_alpha" },
        })}
      />,
    );
    expect(html).toContain('data-scope-chip="project"');
    expect(html).toContain("Alpha Project");
    expect(html).toContain("aria-hidden");
    // 已提交会话不得再出现作用域切换入口。
    expect(html).not.toContain('href="/projects"');
    expect(html).not.toContain("aria-pressed");
    expect(html).not.toContain("data-scope-card");
  });

  it("shows the private label and falls back to the raw projectId", () => {
    const privateChip = renderToStaticMarkup(
      <CreationScopeShelf
        {...shelfProps({ committed: true, selectedScope: { kind: "private" } })}
      />,
    );
    expect(privateChip).toContain('data-scope-chip="private"');
    expect(privateChip).toContain("Private creation");

    const ghostChip = renderToStaticMarkup(
      <CreationScopeShelf
        {...shelfProps({
          committed: true,
          selectedScope: { kind: "project", projectId: "prj_ghost" },
        })}
      />,
    );
    expect(ghostChip).toContain("prj_ghost");
  });
});
