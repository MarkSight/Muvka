import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

const harness = vi.hoisted(() => ({ locale: "zh" as "en" | "zh" | "ja" }));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: harness.locale, t: DICTIONARIES[harness.locale] }) };
});

import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { AssetCardProcessing } from "./AssetCardProcessing";

const calls: Array<{ path: string; method: string; body: unknown }> = [];
let replies: Array<{ status: number; body: unknown }> = [];
const asset = { id: "a1", prompt: "旧提示词", description: "人物介绍" };
const draft = "中国女性，黑色针织衫，保持人物身份";
const failure = (code: string) => ({ code, targetId: "a1", details: { episodeId: null } });
const requests = () => calls.filter((call) => call.method !== "GET");
const t = () => DICTIONARIES[harness.locale];

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const view = render(
    <QueryClientProvider client={client}>
      <AssetCardProcessing
        projectId="p1"
        asset={asset}
        active={false}
        model="comfy::model"
        headerLeading="林晚"
        headerMeta={null}
      />
    </QueryClientProvider>,
  );
  return { ...view, invalidate };
}

async function edit() {
  fireEvent.click(screen.getByTitle(t().editPrompt));
  const input = await screen.findByRole("textbox");
  fireEvent.change(input, { target: { value: draft } });
  return input;
}

const submit = () =>
  fireEvent.click(screen.getAllByRole("button", { name: t().regenerate }).at(-1) as HTMLElement);

// 复盘：docs/fixlog/2026-10-20-人物主卡提示词提交失败无反馈.md。
describe("regression: 人物主卡修改提示词后生成无反应（2026-10-20）", () => {
  beforeEach(() => {
    harness.locale = "zh";
    calls.length = 0;
    replies = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? "GET";
        calls.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (method === "GET") return new Response(JSON.stringify({ assets: [] }));
        const reply = replies.shift() ?? {
          status: 200,
          body: { asset: { ...asset, prompt: draft }, taskIds: ["t1"], failures: [] },
        };
        return new Response(JSON.stringify(reply.body), { status: reply.status });
      }),
    );
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each(["en", "zh", "ja"] as const)(
    "%s：保存失败显示错误并保留输入，不派发图片任务",
    async (locale) => {
      harness.locale = locale;
      replies = [{ status: 500, body: { error: "network_unreachable" } }];
      mount();
      await edit();
      submit();
      expect(await screen.findByRole("alert")).toHaveTextContent(t().errNetwork);
      expect(screen.getByRole("textbox")).toHaveValue(draft);
      expect(requests()).toHaveLength(1);
    },
  );

  it("保存成功但派发失败时保留错误与草稿，重试成功才清除", async () => {
    replies = [
      { status: 200, body: { asset: { ...asset, prompt: draft } } },
      { status: 500, body: { error: "network_unreachable" } },
    ];
    const { invalidate } = mount();
    await edit();
    submit();
    expect(await screen.findByRole("alert")).toHaveTextContent(t().errNetwork);
    expect(screen.getByRole("textbox")).toHaveValue(draft);
    submit();
    await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(requests().map((call) => call.method)).toEqual(["PATCH", "POST", "PATCH", "POST"]);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["assets", "p1"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["episode-assets", "p1"] });
  });

  it.each([200, 409])("HTTP %s 返回准入失败时保留编辑态与失败原因", async (status) => {
    replies = [
      { status: 200, body: { asset } },
      { status, body: { failures: [failure("continuity_blocked")] } },
    ];
    mount();
    await edit();
    submit();
    expect(await screen.findByRole("alert")).not.toBeEmptyDOMElement();
    expect(screen.getByRole("textbox")).toHaveValue(draft);
  });

  it("取消连贯性确认不关闭编辑器，也不重提", async () => {
    replies = [
      { status: 200, body: { asset } },
      { status: 409, body: { failures: [failure("continuity_confirmation_required")] } },
    ];
    mount();
    await edit();
    submit();
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getAllByRole("button", { name: t().cancel }).at(-1) as HTMLElement,
    );
    expect(await screen.findByRole("alert")).not.toBeEmptyDOMElement();
    expect(screen.getByRole("textbox")).toHaveValue(draft);
    expect(requests()).toHaveLength(2);
  });

  it.each([true, false])("确认后重提成功=%s，原文与所选模型不变", async (success) => {
    replies = [
      { status: 200, body: { asset } },
      { status: 409, body: { failures: [failure("continuity_confirmation_required")] } },
      { status: 200, body: { asset } },
      {
        status: success ? 200 : 500,
        body: success ? { taskIds: ["t1"] } : { error: "network_unreachable" },
      },
    ];
    mount();
    await edit();
    submit();
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: t().continuityConfirmGenerate,
      }),
    );
    await waitFor(() => expect(requests()).toHaveLength(4));
    expect(requests()[3]?.body).toEqual({
      assetIds: ["a1"],
      promptMode: "reuse",
      model: "comfy::model",
      confirmed: true,
    });
    if (success) await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
    else {
      expect(await screen.findByRole("alert")).toHaveTextContent(t().errNetwork);
      expect(screen.getByRole("textbox")).toHaveValue(draft);
    }
  });

  it.each(["regenerate", "generateImage"] as const)(
    "编辑时卡头 %s 也先保存草稿，不自动改写",
    async (key) => {
      mount();
      await edit();
      fireEvent.click(screen.getByTitle(t()[key]));
      await waitFor(() => expect(requests()).toHaveLength(2));
      expect(requests()[0]).toEqual({
        path: "/api/projects/p1/assets/a1",
        method: "PATCH",
        body: { prompt: draft },
      });
      expect(requests()[1]?.body).toEqual({
        assetIds: ["a1"],
        promptMode: "reuse",
        model: "comfy::model",
      });
    },
  );

  it.each([
    ["regenerate", "regenerate"],
    ["generateImage", "reuse"],
  ] as const)("非编辑态 %s 保持 %s", async (key, mode) => {
    mount();
    fireEvent.click(screen.getByTitle(t()[key]));
    await waitFor(() => expect(requests()).toHaveLength(1));
    expect(requests()[0]?.body).toEqual({
      assetIds: ["a1"],
      promptMode: mode,
      model: "comfy::model",
    });
  });

  it("提交中禁止关闭编辑器和重复提交", async () => {
    let resolve!: (value: Response) => void;
    mount();
    await edit();
    vi.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((done) => {
          resolve = done;
        }),
    );
    submit();
    await waitFor(() => expect(screen.getByRole("button", { name: t().cancel })).toBeDisabled());
    expect(screen.getByTitle(t().editPrompt)).toBeDisabled();
    expect(
      screen
        .getAllByRole("button", { name: t().generating })
        .every((button) => (button as HTMLButtonElement).disabled),
    ).toBe(true);
    resolve(new Response(JSON.stringify({ asset })));
    await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
  });
});
