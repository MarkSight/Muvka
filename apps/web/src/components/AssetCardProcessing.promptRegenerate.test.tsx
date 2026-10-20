import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

const harness = vi.hoisted(() => ({
  locale: "zh" as "en" | "zh" | "ja",
  stream: null as null | { text: string; status: "done"; items: unknown[] },
}));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: harness.locale, t: DICTIONARIES[harness.locale] }) };
});
vi.mock("@/lib/client/generationStream", () => ({
  useGenerationStream: () => harness.stream,
}));

import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { AssetCardProcessing } from "./AssetCardProcessing";

const original = "已有提示词";
const manual = "手改草稿";
const candidate = "新生成的中国女性角色提示词";
const calls: Array<{ path: string; method: string; body: unknown }> = [];
let taskState = "succeeded";
let postStatus = 200;
let taskStatus = 200;
const t = () => DICTIONARIES[harness.locale];
const writes = () => calls.filter((call) => call.method !== "GET");

function mount(prompt = original, initialActive = false) {
  let active = initialActive;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const ui = () => (
    <QueryClientProvider client={client}>
      <AssetCardProcessing
        projectId="p1"
        asset={{ id: "a1", prompt }}
        active={active}
        model="image-provider::image-model"
        headerLeading="林晚"
        headerMeta={null}
      />
    </QueryClientProvider>
  );
  const view = render(ui());
  fireEvent.click(screen.getByTitle(t().editPrompt));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: manual } });
  return {
    client,
    refresh: () => view.rerender(ui()),
    setActive: (next: boolean) => {
      active = next;
      view.rerender(ui());
    },
  };
}

function start(prompt = original) {
  fireEvent.click(
    screen.getByRole("button", {
      name: prompt ? t().regeneratePrompt : t().generatePrompt,
    }),
  );
}

async function waitForTask() {
  await waitFor(() => expect(calls.some((call) => call.path.endsWith("/tasks/t1"))).toBe(true));
}

function deliver(refresh: () => void, text = candidate) {
  harness.stream = { text, status: "done", items: [] };
  refresh();
}

describe("资产卡独立重新生成提示词", () => {
  beforeEach(() => {
    harness.locale = "zh";
    harness.stream = null;
    taskState = "succeeded";
    postStatus = 200;
    taskStatus = 200;
    calls.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? "GET";
        calls.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (path.endsWith("/tasks/t1")) {
          return new Response(JSON.stringify({ task: { id: "t1", state: taskState } }), {
            status: taskStatus,
          });
        }
        if (path.endsWith("/prompts/generate")) {
          return new Response(
            JSON.stringify(
              postStatus === 200 ? { taskId: "t1" } : { error: "network_unreachable" },
            ),
            { status: postStatus },
          );
        }
        return new Response(JSON.stringify({ assets: [], failures: [] }));
      }),
    );
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each(["en", "zh", "ja"] as const)("%s：编辑框有独立重写入口", (locale) => {
    harness.locale = locale;
    mount();
    expect(screen.getByRole("button", { name: t().regeneratePrompt })).toBeVisible();
  });

  it("只提交候选任务，采用后回填草稿，再出图才保存并使用候选", async () => {
    const { refresh } = mount();
    start();
    await waitForTask();
    expect(writes()).toEqual([
      {
        path: "/api/projects/p1/prompts/generate",
        method: "POST",
        body: {
          target: { kind: "asset", id: "a1" },
          mode: "regenerate",
          reviewMode: true,
        },
      },
    ]);
    expect(screen.getByRole("textbox")).toHaveValue(manual);
    deliver(refresh);
    fireEvent.click(await screen.findByRole("button", { name: t().reviewAcceptAll }));
    expect(screen.getByRole("textbox")).toHaveValue(candidate);
    expect(writes()).toHaveLength(1);
    fireEvent.click(screen.getByTitle(t().generateImage));
    await waitFor(() => expect(writes()).toHaveLength(3));
    expect(writes()[1]?.body).toEqual({ prompt: candidate });
    expect(writes()[2]?.body).toEqual({
      assetIds: ["a1"],
      promptMode: "reuse",
      model: "image-provider::image-model",
    });
  });

  it("保留原文不改草稿或保存提示词", async () => {
    const { refresh } = mount();
    start();
    await waitForTask();
    deliver(refresh);
    fireEvent.click(await screen.findByRole("button", { name: t().reviewKeepAll }));
    expect(screen.getByRole("textbox")).toHaveValue(manual);
    expect(writes()).toHaveLength(1);
    expect(screen.getByRole("button", { name: t().regeneratePrompt })).toBeEnabled();
  });

  it("旧提示词为空时使用 generate，手改草稿仍不直接保存", async () => {
    mount("");
    start("");
    await waitForTask();
    expect(writes()[0]?.body).toEqual({
      target: { kind: "asset", id: "a1" },
      mode: "generate",
      reviewMode: true,
    });
    expect(screen.getByRole("textbox")).toHaveValue(manual);
  });

  it("提交失败显示本地化错误并保留草稿，可直接重试", async () => {
    postStatus = 500;
    mount();
    start();
    expect(await screen.findByRole("alert")).toHaveTextContent(t().errNetwork);
    expect(screen.getByRole("textbox")).toHaveValue(manual);
    expect(screen.getByRole("button", { name: t().regeneratePrompt })).toBeEnabled();
    postStatus = 200;
    start();
    await waitForTask();
    expect(writes()).toHaveLength(2);
  });

  it.each(["failed", "cancelled"])("任务 %s 不覆盖草稿并解除互斥", async (state) => {
    taskState = state;
    const { refresh } = mount();
    start();
    await waitForTask();
    deliver(refresh);
    expect(await screen.findByRole("alert")).toHaveTextContent(t().operationFailed);
    expect(screen.queryByRole("button", { name: t().reviewAcceptAll })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue(manual);
    expect(screen.getByTitle(t().generateImage)).toBeEnabled();
  });

  it("任务查询失败退出等待并保留草稿", async () => {
    taskStatus = 500;
    mount();
    start();
    expect(await screen.findByRole("alert")).toHaveTextContent(t().operationFailed);
    expect(screen.getByRole("textbox")).toHaveValue(manual);
    expect(screen.getByRole("button", { name: t().regeneratePrompt })).toBeEnabled();
  });

  it("旧流与空白候选不能被采用，新流到达后可查看", async () => {
    harness.stream = { text: "上轮残留", status: "done", items: [] };
    const { refresh } = mount();
    start();
    await waitForTask();
    expect(screen.queryByRole("button", { name: t().reviewAcceptAll })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue(manual);
    deliver(refresh, "   ");
    expect(screen.queryByRole("button", { name: t().reviewAcceptAll })).not.toBeInTheDocument();
    deliver(refresh);
    expect(await screen.findByRole("button", { name: t().reviewAcceptAll })).toBeVisible();
  });

  it("任务运行和候选待采用期间禁止出图、重复重写与关闭编辑器", async () => {
    taskState = "running";
    const { client, refresh } = mount();
    start();
    await waitForTask();
    await waitFor(() => expect(screen.getByTitle(t().editPrompt)).toBeDisabled());
    expect(
      screen
        .getAllByRole("button", { name: t().generating })
        .every((button) => (button as HTMLButtonElement).disabled),
    ).toBe(true);
    expect(screen.getByRole("button", { name: t().cancel })).toBeDisabled();
    const count = writes().length;
    fireEvent.click(screen.getAllByRole("button", { name: t().generating }).at(-1) as HTMLElement);
    expect(writes()).toHaveLength(count);
    taskState = "succeeded";
    deliver(refresh);
    await client.invalidateQueries();
    expect(await screen.findByRole("button", { name: t().reviewAcceptAll })).toBeVisible();
    expect(
      screen
        .getAllByRole("button", { name: t().generating })
        .every((button) => (button as HTMLButtonElement).disabled),
    ).toBe(true);
  });

  it("外部图片任务启动后不能采用已返回的候选", async () => {
    const { refresh, setActive } = mount();
    start();
    await waitForTask();
    deliver(refresh);
    const accept = await screen.findByRole("button", { name: t().reviewAcceptAll });
    setActive(true);
    expect(accept).toBeDisabled();
    fireEvent.click(accept);
    expect(screen.getByRole("textbox")).toHaveValue(manual);
  });
  it("图片任务运行时禁止另起提示词生成", () => {
    mount(original, true);
    expect(screen.getByRole("button", { name: t().regeneratePrompt })).toBeDisabled();
  });
});
