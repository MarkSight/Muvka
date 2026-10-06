// @vitest-environment jsdom
/**
 * 分支图保存契约：PUT 必须带 `expectedVersion`（最近一次读取 / 保存返回的版本），
 * 新决策节点的默认名用独立词条而不是按钮文案。
 *
 * fixture：`api` 换成按 method 分派的假实现，react-query 用真实 QueryClient。
 */
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const en = DICTIONARIES.en;

const server = vi.hoisted(() => ({
  version: 3,
  content: "",
  puts: [] as Array<Record<string, unknown>>,
  conflictOnce: false,
}));

vi.mock("@/lib/i18n/provider", () => ({ useI18n: () => ({ t: en }) }));
vi.mock("@/lib/api", () => ({
  api: vi.fn(async (_path: string, init?: { method?: string; json?: Record<string, unknown> }) => {
    if (init?.method === "PUT") {
      server.puts.push(init.json ?? {});
      if (server.conflictOnce) {
        server.conflictOnce = false;
        throw new Error("version_conflict");
      }
      server.version += 1;
      server.content = String(init.json?.content ?? "");
      return { workspace: { version: server.version }, version: server.version, reused: false };
    }
    return {
      workspace: { content: server.content, version: server.version },
    };
  }),
}));

import { BranchGraphEditor } from "./BranchGraphEditor";

function renderEditor() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <BranchGraphEditor projectId="prj_1" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  server.version = 3;
  server.content = "";
  server.puts = [];
  server.conflictOnce = false;
});
afterEach(cleanup);

describe("BranchGraphEditor save", () => {
  it("sends expectedVersion and reuses the version returned by the previous save", async () => {
    renderEditor();
    fireEvent.click(await screen.findByRole("button", { name: en.branchAddDecision }));
    await waitFor(() => expect(server.puts).toHaveLength(1));
    expect(server.puts[0]?.expectedVersion).toBe(3);

    // 首次保存返回 version 4 后，页头按钮出现，第二次保存必须带 4。
    const header = await screen.findAllByRole("button", { name: en.branchAddDecision });
    await waitFor(() => expect(header.length).toBeGreaterThan(0));
    await screen.findAllByText(`${en.branchDecisionName} 1`);
    fireEvent.click(
      screen.getAllByRole("button", { name: en.branchAddDecision })[0] as HTMLElement,
    );
    await waitFor(() => expect(server.puts).toHaveLength(2));
    expect(server.puts[1]?.expectedVersion).toBe(4);
  });

  it("names new decision nodes without the button label prefix", async () => {
    renderEditor();
    fireEvent.click(await screen.findByRole("button", { name: en.branchAddDecision }));
    await waitFor(() => expect(server.puts).toHaveLength(1));
    const graph = JSON.parse(String(server.puts[0]?.content)) as {
      nodes: Array<{ label: string }>;
    };
    expect(graph.nodes[0]?.label).toBe(`${en.branchDecisionName} 1`);
    expect(graph.nodes[0]?.label).not.toContain(en.branchAddDecision);
  });

  it("reloads and shows a notice on version conflict instead of a raw code", async () => {
    server.conflictOnce = true;
    renderEditor();
    fireEvent.click(await screen.findByRole("button", { name: en.branchAddDecision }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(en.branchSaveConflict);
    expect(alert.textContent).not.toContain("version_conflict");
  });
});
