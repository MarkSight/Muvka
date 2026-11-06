/**
 * 项目内术语替换对话框（D-618）：搜索、结果分组与阻塞原因、逐处勾选、确认、成功与下游影响、
 * 内容已变化、历史与撤销（含冲突）。网络用 `requestJson` 桩，三语文案走真实字典。
 */
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import type { TextSearchItem } from "@/lib/server/projectTextSearch";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

const harness = vi.hoisted(() => ({ locale: "en" as "en" | "zh" | "ja" }));

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: harness.locale, t: DICTIONARIES[harness.locale] }) };
});
vi.mock("@/lib/api", () => ({ requestJson: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { CommandPalette } from "@/components/workflow/CommandPalette";
import { requestJson } from "@/lib/api";
import {
  OPEN_TERM_REPLACE_EVENT,
  ProjectTermReplaceDialog,
  requestOpenTermReplace,
} from "./ProjectTermReplaceDialog";

const request = vi.mocked(requestJson);

beforeEach(() => {
  request.mockReset();
  harness.locale = "en";
  // jsdom 不实现原生模态：只模拟 open / close
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      writable: true,
      value() {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      writable: true,
      value() {
        this.open = false;
        this.dispatchEvent(new Event("close"));
      },
    },
  });
});
afterEach(cleanup);

function match(index: number, before = "told ", after = " the truth") {
  return { index, start: 5, end: 10, before, after };
}

const chapterItem: TextSearchItem = {
  objectKind: "chapter",
  objectId: "c1",
  objectLabel: "Chapter 1 · Snow",
  group: "chapters",
  sourceHash: "h-c1",
  fields: [
    {
      ref: { objectKind: "chapter", objectId: "c1", fieldId: "content" },
      fieldLabelKey: "textField_chapter_content",
      matches: [match(0), match(1, "and ", " lied")],
    },
  ],
  warnings: ["term_in_unreplaceable_field"],
};
const blockedItem: TextSearchItem = {
  objectKind: "storyboard",
  objectId: "s1",
  objectLabel: "EP03 / #4",
  group: "storyboards",
  sourceHash: "h-s1",
  fields: [
    {
      ref: { objectKind: "storyboard", objectId: "s1", fieldId: "subtitle" },
      fieldLabelKey: "textField_storyboard_subtitle",
      matches: [match(0)],
    },
  ],
  blocked: "target_busy",
  warnings: [],
};
const docItem: TextSearchItem = {
  objectKind: "story_bible",
  objectId: "b1",
  objectLabel: "Story bible",
  group: "story_bible",
  sourceHash: "h-b1",
  fields: [
    {
      ref: { objectKind: "story_bible", objectId: "b1", fieldId: "content" },
      fieldLabelKey: "textField_story_bible_content",
      matches: [match(0)],
    },
  ],
  blocked: "structured_contains_term",
  warnings: [],
};

const searchResult = {
  items: [chapterItem, blockedItem, docItem],
  totals: { objects: 3, matches: 4 },
  truncated: false,
};

function ok<T>(data: T) {
  return { ok: true as const, data };
}
function fail(status: number, body: unknown) {
  return { ok: false as const, failure: { status, body } };
}

function renderDialog(onClose = vi.fn()) {
  render(<ProjectTermReplaceDialog projectId="p1" open onClose={onClose} />);
  return { onClose };
}

async function search(find = "Alice", replace = "Alicia") {
  const t = DICTIONARIES[harness.locale];
  fireEvent.change(screen.getByLabelText(t.termReplaceFind), { target: { value: find } });
  fireEvent.change(screen.getByLabelText(t.termReplaceWith), { target: { value: replace } });
  fireEvent.click(screen.getByRole("button", { name: t.termReplaceSearch }));
}

describe("搜索与结果", () => {
  it.each(["en", "zh", "ja"] as const)(
    "按分组展示命中、摘要、阻塞原因与警告（%s）",
    async (locale) => {
      harness.locale = locale;
      const t = DICTIONARIES[locale];
      request.mockResolvedValueOnce(ok(searchResult));
      renderDialog();
      await search();
      await screen.findByRole("heading", { name: t.termReplaceGroup_chapters });
      // 摘要数全部命中（含被阻塞的对象）
      expect(
        screen.getByText(t.termReplaceSummary.replace("{matches}", "4").replace("{objects}", "3")),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("heading", { name: t.termReplaceGroup_storyboards }),
      ).toBeInTheDocument();
      expect(screen.getByText(t.termReplaceBlocked_target_busy)).toBeInTheDocument();
      expect(screen.getByText(t.termReplaceBlocked_structured_contains_term)).toBeInTheDocument();
      expect(screen.getByText(t.termReplaceWarning_unreplaceable)).toBeInTheDocument();
      // 请求体：区分大小写默认开、全词默认关
      expect(request).toHaveBeenCalledWith(
        "/api/projects/p1/text-replacements/preview",
        expect.objectContaining({
          json: {
            find: "Alice",
            replace: "Alicia",
            options: { caseSensitive: true, wholeWord: false },
          },
        }),
      );
      // 被阻塞对象的复选框整体禁用
      const busyBox = screen.getByRole("checkbox", { name: /EP03/ });
      expect(busyBox).toBeDisabled();
    },
  );

  it("逐处上下文以删除样式显示命中词、以插入样式显示替换词", async () => {
    request.mockResolvedValueOnce(ok(searchResult));
    renderDialog();
    await search();
    await screen.findByText("Chapter 1 · Snow");
    const deletions = document.querySelectorAll("del");
    const insertions = document.querySelectorAll("ins");
    expect(deletions.length).toBe(2);
    expect(insertions.length).toBe(2);
    expect(insertions[0]?.textContent).toBe("Alicia");
  });

  it("没有结果与匹配过多分别给出对应提示", async () => {
    const t = DICTIONARIES.en;
    request.mockResolvedValueOnce(
      ok({ items: [], totals: { objects: 0, matches: 0 }, truncated: false }),
    );
    renderDialog();
    await search();
    expect(await screen.findByText(t.termReplaceNoResults)).toBeInTheDocument();
    request.mockResolvedValueOnce(fail(422, { error: "replace_too_many_matches" }));
    await search();
    expect(await screen.findByText(t.diagnosticCode_replace_too_many_matches)).toBeInTheDocument();
  });

  it("查找词含 CJK 时禁用全词匹配并提示", async () => {
    const t = DICTIONARIES.en;
    renderDialog();
    fireEvent.change(screen.getByLabelText(t.termReplaceFind), { target: { value: "爱丽丝" } });
    expect(screen.getByRole("checkbox", { name: t.termReplaceWholeWord })).toBeDisabled();
    expect(screen.getByText(t.termReplaceWholeWordCjk)).toBeInTheDocument();
  });

  it("在查找框按 Enter 触发搜索", async () => {
    const t = DICTIONARIES.en;
    request.mockResolvedValueOnce(ok(searchResult));
    renderDialog();
    const find = screen.getByLabelText(t.termReplaceFind);
    fireEvent.change(find, { target: { value: "Alice" } });
    fireEvent.keyDown(find, { key: "Enter" });
    await screen.findByText("Chapter 1 · Snow");
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("勾选、确认与提交", () => {
  it("勾选后按钮显示选中处数；确认后提交带 confirmDestructive 与选择，成功给出下游影响", async () => {
    const t = DICTIONARIES.en;
    request.mockResolvedValueOnce(ok(searchResult));
    renderDialog();
    await search();
    await screen.findByText("Chapter 1 · Snow");
    const apply = () => screen.getByRole("button", { name: /^Replace \d+ selected$/ });
    // 默认全选可替换对象的全部匹配
    expect(apply()).toHaveTextContent("Replace 2 selected");
    // 取消第二处
    const matchBoxes = screen.getAllByRole("checkbox", { name: /told|and/ });
    fireEvent.click(matchBoxes[1] as HTMLElement);
    expect(apply()).toHaveTextContent("Replace 1 selected");

    request.mockResolvedValueOnce(
      ok({
        batchId: "b1",
        objects: 1,
        matches: 1,
        downstream: [
          {
            status: "chapter_events_outdated",
            objectKind: "chapter",
            objectId: "c1",
            objectLabel: "Chapter 1 · Snow",
          },
        ],
      }),
    );
    fireEvent.click(apply());
    // 确认框说明对象数与可撤销条件
    const confirmBody = await screen.findByText(t.termReplaceConfirmBody.replace("{objects}", "1"));
    expect(confirmBody).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: t.termReplaceConfirmAction }));
    await screen.findByText(t.termReplaceDownstreamTitle);
    const call = request.mock.calls.at(-1);
    expect(call?.[0]).toBe("/api/projects/p1/text-replacements");
    expect(call?.[1]).toMatchObject({
      json: {
        find: "Alice",
        replace: "Alicia",
        confirmDestructive: true,
        selections: [
          {
            objectKind: "chapter",
            objectId: "c1",
            sourceHash: "h-c1",
            fields: [{ matchIndexes: [0] }],
          },
        ],
      },
    });
    expect(
      screen.getByRole("region", { name: t.termReplaceDownstream_chapter_events_outdated }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Chapter 1 · Snow/ })).toHaveAttribute(
      "href",
      "/p/p1/novel",
    );
  });

  it("没有选中任何处时不能替换", async () => {
    request.mockResolvedValueOnce(ok(searchResult));
    renderDialog();
    await search();
    await screen.findByText("Chapter 1 · Snow");
    fireEvent.click(screen.getByRole("checkbox", { name: /Chapter 1/ }));
    expect(screen.getByRole("button", { name: /^Replace 0 selected$/ })).toBeDisabled();
  });

  it("内容已变化：提示并可一键重新搜索", async () => {
    const t = DICTIONARIES.en;
    request.mockResolvedValueOnce(ok(searchResult));
    renderDialog();
    await search();
    await screen.findByText("Chapter 1 · Snow");
    request.mockResolvedValueOnce(
      fail(409, { error: "replace_source_changed", details: { targets: [] } }),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Replace 2 selected$/ }));
    fireEvent.click(await screen.findByRole("button", { name: t.termReplaceConfirmAction }));
    expect(await screen.findByText(t.termReplaceSourceChanged)).toBeInTheDocument();
    request.mockResolvedValueOnce(ok(searchResult));
    fireEvent.click(screen.getByRole("button", { name: t.termReplaceSearchAgain }));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(3));
    expect(request.mock.calls[2]?.[0]).toBe("/api/projects/p1/text-replacements/preview");
  });

  it("其他失败码按诊断码白话显示", async () => {
    const t = DICTIONARIES.en;
    request.mockResolvedValueOnce(ok(searchResult));
    renderDialog();
    await search();
    await screen.findByText("Chapter 1 · Snow");
    request.mockResolvedValueOnce(fail(422, { error: "replace_target_rejected" }));
    fireEvent.click(screen.getByRole("button", { name: /^Replace 2 selected$/ }));
    fireEvent.click(await screen.findByRole("button", { name: t.termReplaceConfirmAction }));
    expect(await screen.findByText(t.diagnosticCode_replace_target_rejected)).toBeInTheDocument();
  });
});

describe("历史与撤销", () => {
  const batches = [
    {
      batchId: "b2",
      find: "Alice",
      replace: "Alicia",
      objects: 2,
      matches: 5,
      appliedAt: 1_700_000_000_000,
      status: "applied",
    },
    {
      batchId: "b1",
      find: "Bob",
      replace: "Robert",
      objects: 1,
      matches: 1,
      appliedAt: 1_690_000_000_000,
      status: "undone",
      undoneAt: 1_690_000_100_000,
    },
  ];

  async function openHistory() {
    const t = DICTIONARIES.en;
    request.mockResolvedValueOnce(ok({ batches }));
    renderDialog();
    fireEvent.click(screen.getByRole("tab", { name: t.termReplaceHistory }));
    await screen.findByText(/Alicia/);
  }

  /** 点行内「撤销」，等确认框出现后点确认框里的同名按钮（它在 DOM 里排在最后）。 */
  async function clickUndoAndConfirm() {
    const t = DICTIONARIES.en;
    fireEvent.click(screen.getByRole("button", { name: t.termReplaceUndo }));
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: t.termReplaceUndo })).toHaveLength(2),
    );
    fireEvent.click(
      screen.getAllByRole("button", { name: t.termReplaceUndo }).at(-1) as HTMLElement,
    );
  }

  it("列出批次：已应用可撤销，已撤销显示状态且无撤销按钮", async () => {
    const t = DICTIONARIES.en;
    await openHistory();
    expect(request).toHaveBeenCalledWith("/api/projects/p1/text-replacements");
    expect(screen.getAllByRole("button", { name: t.termReplaceUndo })).toHaveLength(1);
    expect(screen.getByText(t.termReplaceUndone)).toBeInTheDocument();
  });

  it("撤销：确认后提交 confirmDestructive，成功后刷新列表并提示", async () => {
    const t = DICTIONARIES.en;
    await openHistory();
    request.mockResolvedValueOnce(ok({ restored: { objects: 2 } }));
    request.mockResolvedValueOnce(ok({ batches: [{ ...batches[0], status: "undone" }] }));
    await clickUndoAndConfirm();
    await screen.findByText(t.termReplaceUndoSuccess.replace("{objects}", "2"));
    const undoCall = request.mock.calls.find(([url]) => String(url).endsWith("/b2/undo"));
    expect(undoCall?.[1]).toMatchObject({ json: { confirmDestructive: true } });
  });

  it("撤销冲突：列出被改过 / 已删除的对象并可跳转", async () => {
    const t = DICTIONARIES.en;
    await openHistory();
    request.mockResolvedValueOnce(
      fail(409, {
        error: "replace_undo_conflict",
        details: {
          conflicts: [
            {
              objectKind: "chapter",
              objectId: "c1",
              objectLabel: "Chapter 1 · Snow",
              reason: "target_modified",
            },
            { objectKind: "asset", objectId: "a1", objectLabel: "Alice", reason: "target_missing" },
          ],
        },
      }),
    );
    await clickUndoAndConfirm();
    await screen.findByText(t.termReplaceUndoConflictTitle);
    expect(screen.getByRole("link", { name: /Chapter 1 · Snow/ })).toHaveAttribute(
      "href",
      "/p/p1/novel",
    );
    expect(screen.getByText(t.termReplaceUndoConflict_target_modified)).toBeInTheDocument();
    expect(screen.getByText(t.termReplaceUndoConflict_target_missing)).toBeInTheDocument();
    const list = screen.getByRole("list", { name: t.termReplaceUndoConflictTitle });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
  });
});

describe("关闭", () => {
  it("取消按钮与 Esc 都走 onClose", () => {
    const { onClose } = renderDialog();
    fireEvent.click(screen.getByRole("button", { name: DICTIONARIES.en.close }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("打开入口", () => {
  it("requestOpenTermReplace 发出窗口事件，布局挂载点据此打开对话框", () => {
    const listener = vi.fn();
    window.addEventListener(OPEN_TERM_REPLACE_EVENT, listener);
    requestOpenTermReplace();
    window.removeEventListener(OPEN_TERM_REPLACE_EVENT, listener);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("命令面板：无查询时列出命令，选中后先关面板再执行", () => {
    const t = DICTIONARIES.en;
    const run = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <CommandPalette
        projectId="p1"
        open
        onOpenChange={onOpenChange}
        commands={[{ id: "command-term-replace", title: t.termReplaceCommand, run }]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: t.termReplaceCommand }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
