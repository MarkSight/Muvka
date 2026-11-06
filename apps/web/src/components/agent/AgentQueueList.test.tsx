/**
 * 排队 / 引导交互契约（D-1006）：纯判定函数、排队列表组件，以及流式期间输入区的提交按钮状态。
 *
 * 对话主体经 mock 的 `useChat` 与查询层渲染：只验证输入区与排队列表的接线，不跑真实流。
 */
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  status: "streaming" as string,
  phase: "running" as "running" | "compressing",
  queueItems: [] as { id: string; text: string; steer: boolean; createdAt: number }[],
  apiCalls: [] as { path: string; init?: { method?: string; json?: unknown } }[],
  apiImpl: undefined as undefined | ((path: string, init?: unknown) => Promise<unknown>),
  remoteActive: true,
  messages: [] as unknown[],
  sendMessage: undefined as unknown as { mock: { calls: unknown[][] } } & ((
    ...a: unknown[]
  ) => unknown),
}));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ t: DICTIONARIES.en, locale: "en" }) };
});
vi.mock("@/lib/api", () => ({
  api: (path: string, init?: { method?: string; json?: unknown }) => {
    harness.apiCalls.push({ path, init });
    return harness.apiImpl ? harness.apiImpl(path, init) : Promise.resolve({});
  },
}));
vi.mock("@ai-sdk/react", () => ({
  useChat: () => ({
    messages: harness.messages,
    error: null,
    status: harness.status,
    sendMessage: (...args: unknown[]) => harness.sendMessage(...args),
    stop: vi.fn(),
    setMessages: vi.fn(),
    resumeStream: vi.fn(),
  }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn(), getQueryData: vi.fn() }),
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  useQuery: (options: { queryKey: unknown[] }) => {
    const key = options.queryKey[0];
    if (key === "agent-history") {
      return {
        data: {
          sessionId: "ses_1",
          activeTurn: harness.remoteActive
            ? { sessionId: "ses_1", startedAt: 100, phase: harness.phase }
            : null,
          messages: [],
          turn: null,
          revision: 1,
          pendingQuestion: null,
        },
        isLoading: false,
        isError: false,
        refetch: vi.fn(),
      };
    }
    if (key === "agent-queue") {
      return {
        data: {
          items: harness.queueItems,
          turn: {
            active: harness.remoteActive,
            phase: harness.remoteActive ? harness.phase : null,
          },
        },
        isLoading: false,
      };
    }
    if (key === "assets") {
      return {
        data: { assets: [{ id: "ast_1", type: "character", name: "少女" }] },
        isLoading: false,
      };
    }
    return { data: undefined, isLoading: false, isPending: true };
  },
}));
vi.mock("../settings/ModelPicker", () => ({ ModelPicker: () => null }));
import { AgentConversation } from "./AgentConversation";
import { AgentQueueList } from "./AgentQueueList";
import { agentQueueSubmitMode, mergeRetrievedText } from "./useAgentQueue";

(globalThis as typeof globalThis & { React: typeof React }).React = React;
const t = DICTIONARIES.en;

beforeEach(() => {
  // jsdom 没有 Element.scrollTo，会话滚动到底部会调用它。
  Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo;
  harness.status = "streaming";
  harness.phase = "running";
  harness.queueItems = [];
  harness.apiCalls = [];
  harness.apiImpl = undefined;
  harness.messages = [];
  harness.remoteActive = true;
  harness.sendMessage = vi.fn(() => Promise.resolve()) as never;
  localStorage.clear();
});
afterEach(cleanup);

describe("agentQueueSubmitMode", () => {
  const base = { streaming: true, phase: "running" as const, hasFiles: false, text: "hello" };
  it("非流式直接发送", () => {
    expect(agentQueueSubmitMode({ ...base, streaming: false })).toBe("send");
  });
  it("流式且纯文字入队", () => {
    expect(agentQueueSubmitMode(base)).toBe("queue");
  });
  it("有附件或 @ 提及时禁用并提示只收纯文字", () => {
    expect(agentQueueSubmitMode({ ...base, hasFiles: true })).toBe("text_only");
    expect(agentQueueSubmitMode({ ...base, text: "see @[asset:少女]" })).toBe("text_only");
  });
  it("压缩阶段禁用排队", () => {
    expect(agentQueueSubmitMode({ ...base, phase: "compressing" })).toBe("compacting");
  });
  it("空文本不能入队", () => {
    expect(agentQueueSubmitMode({ ...base, text: "  " })).toBe("empty");
  });
});

describe("mergeRetrievedText", () => {
  it("输入框为空直接填，否则以空行追加", () => {
    expect(mergeRetrievedText("", "原文")).toBe("原文");
    expect(mergeRetrievedText("已有", "原文")).toBe("已有\n\n原文");
  });
});

describe("AgentQueueList", () => {
  const items = [
    { id: "aqi_1", text: "第一条", steer: false, createdAt: 1 },
    { id: "aqi_2", text: "第二条", steer: true, createdAt: 2 },
  ];
  const noop = () => {};

  it("未标引导且有活动轮次时显示「引导」，已标引导的不再显示", () => {
    render(
      <AgentQueueList
        items={items}
        turnActive
        onSteer={noop}
        onEdit={noop}
        onRemove={noop}
        onSendNow={noop}
      />,
    );
    expect(screen.getAllByRole("button", { name: t.agentQueueSteer })).toHaveLength(1);
    expect(screen.getByText("第一条")).toBeTruthy();
    expect(screen.getByText(t.agentQueueTitle)).toBeTruthy();
  });

  it("动作回调带条目 id", () => {
    const onSteer = vi.fn();
    const onEdit = vi.fn();
    const onRemove = vi.fn();
    render(
      <AgentQueueList
        items={items}
        turnActive
        onSteer={onSteer}
        onEdit={onEdit}
        onRemove={onRemove}
        onSendNow={noop}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: t.agentQueueSteer }));
    fireEvent.click(screen.getAllByRole("button", { name: t.agentQueueEdit })[1] as HTMLElement);
    fireEvent.click(screen.getAllByRole("button", { name: t.agentQueueRemove })[0] as HTMLElement);
    expect(onSteer).toHaveBeenCalledWith("aqi_1");
    expect(onEdit).toHaveBeenCalledWith("aqi_2");
    expect(onRemove).toHaveBeenCalledWith("aqi_1");
  });

  it("空闲且有排队时显示未发送说明与「立即发送」，且不再有引导按钮", () => {
    const onSendNow = vi.fn();
    render(
      <AgentQueueList
        items={items}
        turnActive={false}
        onSteer={noop}
        onEdit={noop}
        onRemove={noop}
        onSendNow={onSendNow}
      />,
    );
    expect(screen.getByText(t.agentQueueWaitingIdle)).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.agentQueueSteer })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t.agentQueueSendNow }));
    expect(onSendNow).toHaveBeenCalled();
  });

  it("没有条目时不渲染", () => {
    const { container } = render(
      <AgentQueueList
        items={[]}
        turnActive
        onSteer={noop}
        onEdit={noop}
        onRemove={noop}
        onSendNow={noop}
      />,
    );
    expect(container.firstChild).toBeNull();
  });
});

describe("对话输入区的排队态", () => {
  it("流式时有文字：提交按钮变为「加入排队」，点击走入队接口", async () => {
    render(<AgentConversation projectId="prj_1" sessionId="ses_1" />);
    const box = screen.getByPlaceholderText(t.askAgent);
    fireEvent.change(box, { target: { value: "补充一句" } });
    const button = screen.getByRole("button", { name: t.agentQueueSubmit });
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    await vi.waitFor(() => {
      const call = harness.apiCalls.find((c) => c.path.endsWith("/agent/queue"));
      expect(call?.init?.method).toBe("POST");
      expect((call?.init?.json as { text: string; sessionId: string }).text).toBe("补充一句");
    });
  });

  it("流式时输入含 @ 提及：按钮禁用并带提示", () => {
    render(<AgentConversation projectId="prj_1" sessionId="ses_1" />);
    fireEvent.change(screen.getByPlaceholderText(t.askAgent), {
      target: { value: "看 @[asset:少女]" },
    });
    const button = screen.getByRole("button", { name: t.agentQueueSubmit }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe(t.agentQueueTextOnly);
  });

  it("压缩阶段：按钮禁用并显示压缩提示", () => {
    harness.phase = "compressing";
    render(<AgentConversation projectId="prj_1" sessionId="ses_1" />);
    fireEvent.change(screen.getByPlaceholderText(t.askAgent), { target: { value: "补充" } });
    expect(
      (screen.getByRole("button", { name: t.agentQueueSubmit }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText(t.agentQueueCompacting)).toBeTruthy();
  });

  it("取回编辑把原文放回输入框", async () => {
    harness.queueItems = [{ id: "aqi_1", text: "排队原文", steer: false, createdAt: 1 }];
    harness.apiImpl = async () => ({ item: { id: "aqi_1", text: "排队原文", steer: false } });
    render(<AgentConversation projectId="prj_1" sessionId="ses_1" />);
    fireEvent.click(screen.getByRole("button", { name: t.agentQueueEdit }));
    await vi.waitFor(() => {
      expect((screen.getByPlaceholderText(t.askAgent) as HTMLTextAreaElement).value).toBe(
        "排队原文",
      );
    });
    const call = harness.apiCalls.find((c) => c.init?.method === "DELETE");
    expect(call?.path).toContain("/agent/queue/aqi_1?sessionId=ses_1");
  });
});

function textMessage(
  id: string,
  role: "user" | "assistant",
  text: string,
  metadata?: Record<string, unknown>,
) {
  return { id, role, parts: [{ type: "text", text }], ...(metadata ? { metadata } : {}) };
}

describe("引导 / 未发送 / 编辑重发 / 分支", () => {
  beforeEach(() => {
    harness.status = "ready";
    harness.remoteActive = false;
  });

  it("origin 为 steer 的用户消息带「引导」标记，data-agent_steer 数据块渲染成同样气泡", () => {
    harness.messages = [
      textMessage("turn-1-user", "user", "转向一下", { origin: "steer" }),
      {
        id: "turn-1-assistant",
        role: "assistant",
        parts: [{ type: "data-agent_steer", data: { items: [{ id: "aqi_9", text: "流中引导" }] } }],
      },
    ];
    render(<AgentConversation projectId="prj_1" sessionId="ses_1" />);
    expect(screen.getByText("转向一下")).toBeTruthy();
    expect(screen.getByText("流中引导")).toBeTruthy();
    expect(screen.getAllByText(t.agentSteerTag)).toHaveLength(2);
  });

  it("origin 为 not_sent：带「未发送」标记，「编辑后发送」把正文放回输入框", () => {
    harness.messages = [textMessage("turn-2-user-1", "user", "没发出去", { origin: "not_sent" })];
    render(<AgentConversation projectId="prj_1" sessionId="ses_1" />);
    expect(screen.getByText(t.agentNotSentTag)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t.agentNotSentResend }));
    expect((screen.getByPlaceholderText(t.askAgent) as HTMLTextAreaElement).value).toBe("没发出去");
  });

  it("编辑重发：保存时带 editOf 发送", () => {
    harness.messages = [
      textMessage("turn-1-user", "user", "原话", { actions: { edit: true } }),
      textMessage("turn-1-assistant", "assistant", "回复", { actions: { branch: true } }),
    ];
    render(<AgentConversation projectId="prj_1" sessionId="ses_1" />);
    fireEvent.click(screen.getByRole("button", { name: t.agentEditMessage }));
    fireEvent.change(screen.getByDisplayValue("原话"), { target: { value: "改后的话" } });
    fireEvent.click(screen.getByRole("button", { name: t.save }));
    const call = harness.sendMessage.mock.calls[0] as [
      { text: string },
      { body: Record<string, unknown> },
    ];
    expect(call[0].text).toBe("改后的话");
    expect(call[1].body.editOf).toEqual({ messageId: "turn-1-user" });
    expect(call[1].body.sessionId).toBe("ses_1");
  });

  it("编辑点之后还有轮次时先确认，确认前不发送", () => {
    harness.messages = [
      textMessage("turn-1-user", "user", "第一问", { actions: { edit: true } }),
      textMessage("turn-1-assistant", "assistant", "答一"),
      textMessage("turn-2-user", "user", "第二问", { actions: { edit: true } }),
    ];
    render(<AgentConversation projectId="prj_1" sessionId="ses_1" />);
    fireEvent.click(screen.getAllByRole("button", { name: t.agentEditMessage })[0] as HTMLElement);
    fireEvent.click(screen.getByRole("button", { name: t.save }));
    expect(screen.getByText(t.agentEditConfirmTitle)).toBeTruthy();
    expect(harness.sendMessage.mock.calls).toHaveLength(0);
  });

  it("编辑不可用时按钮禁用并在提示里写原因", () => {
    harness.messages = [
      textMessage("history-1", "user", "旧消息", { actions: { edit: "compacted" } }),
    ];
    render(<AgentConversation projectId="prj_1" sessionId="ses_1" />);
    const button = screen.getByRole("button", { name: t.agentEditMessage }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe(t.agentActionCompacted);
  });

  it("流式期间隐藏编辑动作", () => {
    harness.status = "streaming";
    harness.messages = [textMessage("turn-1-user", "user", "原话", { actions: { edit: true } })];
    render(<AgentConversation projectId="prj_1" sessionId="ses_1" />);
    expect(screen.queryByRole("button", { name: t.agentEditMessage })).toBeNull();
  });

  it("分支：调用分支路由并把新会话交给宿主", async () => {
    harness.messages = [
      textMessage("turn-1-user", "user", "问"),
      textMessage("turn-1-assistant", "assistant", "答", { actions: { branch: true } }),
    ];
    harness.apiImpl = async () => ({ sessionId: "ses_new" });
    const onBranched = vi.fn();
    render(
      <AgentConversation projectId="prj_1" sessionId="ses_1" onSessionBranched={onBranched} />,
    );
    fireEvent.click(screen.getByRole("button", { name: t.agentBranchFromHere }));
    await vi.waitFor(() => expect(onBranched).toHaveBeenCalledWith("ses_new"));
    const call = harness.apiCalls.find((c) => c.path.endsWith("/conversations/ses_1/branch"));
    expect(call?.init?.method).toBe("POST");
    expect((call?.init?.json as { throughMessageId: string }).throughMessageId).toBe(
      "turn-1-assistant",
    );
  });

  it("分支不可用时禁用并提示原因", () => {
    harness.messages = [
      textMessage("turn-1-assistant", "assistant", "答", { actions: { branch: "active_turn" } }),
    ];
    render(<AgentConversation projectId="prj_1" sessionId="ses_1" />);
    const button = screen.getByRole("button", { name: t.agentBranchFromHere }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe(t.agentActionActiveTurn);
  });

  it("直接发送得到 409 agent_turn_busy：文本放回输入框并提示入队", async () => {
    harness.sendMessage = vi.fn(() =>
      Promise.reject(new Error('{"error":"agent_turn_busy"}')),
    ) as never;
    render(<AgentConversation projectId="prj_1" sessionId="ses_1" />);
    fireEvent.change(screen.getByPlaceholderText(t.askAgent), { target: { value: "抢先发送" } });
    fireEvent.click(screen.getByRole("button", { name: t.send }));
    await vi.waitFor(() => expect(screen.getByText(t.agentTurnBusyQueueHint)).toBeTruthy());
    expect((screen.getByPlaceholderText(t.askAgent) as HTMLTextAreaElement).value).toBe("抢先发送");
  });
});
