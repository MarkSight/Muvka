import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { MAX_AGENT_ATTACHMENTS, MAX_AGENT_ATTACHMENT_BYTES } from "@muvka/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  sendMessage: undefined as unknown as ((...args: unknown[]) => Promise<void>) & {
    mock: { calls: unknown[][] };
  },
}));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ t: DICTIONARIES.en, locale: "en" }) };
});
vi.mock("@ai-sdk/react", () => ({
  useChat: () => ({
    messages: [],
    error: null,
    status: "ready",
    sendMessage: (...args: unknown[]) => harness.sendMessage(...args),
    stop: vi.fn(),
    setMessages: vi.fn(),
    resumeStream: vi.fn(),
  }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  useQuery: (options: { queryKey: unknown[] }) => {
    const key = options.queryKey[0];
    if (key === "agent-history") {
      return {
        data: { messages: [], turn: null, revision: 1 },
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      };
    }
    if (key === "assets") {
      return {
        data: {
          assets: [
            { id: "ast_1", type: "character", name: "少女" },
            { id: "ast_3", type: "character", name: "同名" },
            { id: "ast_4", type: "character", name: "同名" },
          ],
        },
        isLoading: false,
      };
    }
    // 其余查询保持加载中：模型解析未落定时发送按钮不会因「缺模型」被禁用。
    return { data: undefined, isLoading: false, isPending: true };
  },
}));
vi.mock("../settings/ModelPicker", () => ({ ModelPicker: () => null }));
import { AgentConversation, toUIMessages } from "./AgentConversation";

(globalThis as typeof globalThis & { React: typeof React }).React = React;
const t = DICTIONARIES.en;

function fileOfSize(name: string, size: number): File {
  const file = new File(["x"], name);
  Object.defineProperty(file, "size", { value: size });
  return file;
}

function chooseFiles(files: File[]) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files } });
  return input;
}

beforeEach(() => {
  harness.sendMessage = vi.fn(() => Promise.resolve()) as unknown as typeof harness.sendMessage;
  // jsdom 没有 Element.scrollTo，会话滚动到底部会调用它。
  Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo;
});
afterEach(() => cleanup());

describe("D-607 Agent 附件前端", () => {
  it("文件选择器接受 .docx / .epub / .markdown，保留图片音视频与既有文本类型", () => {
    render(<AgentConversation projectId="fixture" />);
    const accept = (document.querySelector('input[type="file"]') as HTMLInputElement).accept;
    for (const token of [".docx", ".epub", ".markdown", ".md", ".txt", ".pdf", ".json"]) {
      expect(accept.split(",")).toContain(token);
    }
    expect(accept).toContain("image/*");
  });

  it("接受 .docx / .epub：显示在附件条里，不报错", () => {
    render(<AgentConversation projectId="fixture" />);
    chooseFiles([fileOfSize("book.docx", 1024), fileOfSize("novel.epub", 2048)]);
    expect(screen.getByText(/book\.docx/)).toBeTruthy();
    expect(screen.getByText(/novel\.epub/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("单个文件超过 20 MB：即时提示、不进入附件条、发送时不带文件", () => {
    render(<AgentConversation projectId="fixture" />);
    chooseFiles([fileOfSize("huge.docx", MAX_AGENT_ATTACHMENT_BYTES + 1)]);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("huge.docx");
    expect(alert.textContent).toContain(String(MAX_AGENT_ATTACHMENT_BYTES / 1024 / 1024));
    expect(screen.queryByText(/📎/)).toBeNull();
    const box = document.querySelector("textarea") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "hi", selectionStart: 2 } });
    fireEvent.submit(box.closest("form") as HTMLFormElement);
    const sent = harness.sendMessage.mock.calls[0]?.[0] as { files?: unknown };
    expect(sent.files).toBeUndefined();
  });

  it("恰好 20 MB 放行；超过附件数量上限即时提示", () => {
    render(<AgentConversation projectId="fixture" />);
    chooseFiles([fileOfSize("edge.txt", MAX_AGENT_ATTACHMENT_BYTES)]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/edge\.txt/)).toBeTruthy();
    cleanup();
    render(<AgentConversation projectId="fixture" />);
    chooseFiles(
      Array.from({ length: MAX_AGENT_ATTACHMENTS + 1 }, (_, i) => fileOfSize(`f${i}.txt`, 10)),
    );
    expect(screen.getByRole("alert").textContent).toContain(String(MAX_AGENT_ATTACHMENTS));
  });
});

describe("D-609 Agent 输入框引用", () => {
  function typeAt(text: string) {
    const box = document.querySelector("textarea") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: text, selectionStart: text.length } });
    return box;
  }

  it("资产候选插入名称，提交时规范化为 id", () => {
    render(<AgentConversation projectId="fixture" />);
    const box = typeAt("看 @少");
    fireEvent.click(screen.getByText("少女", { selector: "span.truncate" }));
    expect(box.value).toBe("看 @[asset:少女] ");
    fireEvent.submit(box.closest("form") as HTMLFormElement);
    const sent = harness.sendMessage.mock.calls[0]?.[0] as { text: string };
    expect(sent.text).toBe("看 @[asset:ast_1] ");
  });

  it("两个同名资产：提交的是用户点选的那个 id", () => {
    render(<AgentConversation projectId="fixture" />);
    const box = typeAt("@同");
    const items = screen.getAllByText("同名", { selector: "span.truncate" });
    expect(items).toHaveLength(2);
    fireEvent.click(items[1] as HTMLElement);
    fireEvent.submit(box.closest("form") as HTMLFormElement);
    const sent = harness.sendMessage.mock.calls[0]?.[0] as { text: string };
    expect(sent.text).toBe("@[asset:ast_4] ");
  });

  it("章节与工作区提及保持原样", () => {
    render(<AgentConversation projectId="fixture" />);
    const box = typeAt("@skel");
    fireEvent.click(screen.getByText("skeleton", { selector: "span.truncate" }));
    fireEvent.submit(box.closest("form") as HTMLFormElement);
    const sent = harness.sendMessage.mock.calls[0]?.[0] as { text: string };
    expect(sent.text).toBe("@[workspace:skeleton] ");
  });
});

describe("D-607 文案", () => {
  it("附件提示与 chip 文案三语齐备", () => {
    for (const locale of ["en", "zh", "ja"] as const) {
      const dict = DICTIONARIES[locale];
      expect(dict.agentAttachmentTooLarge).toContain("{name}");
      expect(dict.agentAttachmentTooLarge).toContain("{limitMb}");
      expect(dict.agentAttachmentTooMany).toContain("{max}");
      expect(dict.agentAttachmentChars).toContain("{count}");
      expect(dict.agentAttachmentTruncated.length).toBeGreaterThan(0);
    }
    expect(t.agentAttachmentTooLarge).toBeTruthy();
  });
});

describe("D-607 转写附件抽取 chip", () => {
  it("有 extractedChars 的附件带出字数与截断标记，旧转写不带", () => {
    const [withChars, legacy] = toUIMessages([
      {
        id: "m1",
        role: "user",
        content: "",
        experimental_attachments: [
          { name: "a.docx", url: "data:x", extractedChars: 1234, truncated: true },
        ],
      },
      {
        id: "m2",
        role: "user",
        content: "",
        experimental_attachments: [{ name: "b.txt", url: "data:y" }],
      },
    ]);
    const filePart = (m: typeof withChars) =>
      m?.parts.find((part) => part.type === "file") as
        | { providerMetadata?: { muvka?: { extractedChars: number; truncated: boolean } } }
        | undefined;
    expect(filePart(withChars)?.providerMetadata?.muvka).toEqual({
      extractedChars: 1234,
      truncated: true,
    });
    expect(filePart(legacy)?.providerMetadata).toBeUndefined();
  });
});
