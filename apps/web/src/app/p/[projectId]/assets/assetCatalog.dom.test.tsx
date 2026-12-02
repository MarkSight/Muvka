import AssetsPage from "./page";
import {
  polyfillDialog,
  renderWithClient,
  stubFetch,
} from "@/components/__fixtures__/voiceSoundFixtures";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const navigation = vi.hoisted(() => ({ search: "" }));
vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "prj_1" }),
  useSearchParams: () => new URLSearchParams(navigation.search),
  usePathname: () => "/p/prj_1/assets",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ t: DICTIONARIES.en, locale: "en" }) };
});

const t = DICTIONARIES.en;
function asset(id: string, name: string, type = "character") {
  return {
    id,
    name,
    type,
    generationState: "draft",
    tags: [],
    visualPrompt: "",
    description: "",
    projectDefaultVisible: true,
  };
}

function renderCatalog() {
  let assets = [asset("a", "Alice"), asset("b", "Bruno"), asset("c", "City", "scene")];
  const { calls } = stubFetch([
    {
      match: /\/projects\/prj_1$/,
      respond: () => ({ json: { project: { projectType: "comic_drama", aspectRatio: "16:9" } } }),
    },
    { match: /\/episodes$/, respond: () => ({ json: { episodes: [] } }) },
    { match: /\/tasks$/, respond: () => ({ json: { tasks: [] } }) },
    {
      match: /\/assets$/,
      respond: () => ({
        json: {
          assets,
          derivedAssets: [
            {
              id: "view_c",
              baseAssetId: "c",
              name: "Street view",
              type: "view",
              generationState: "draft",
            },
          ],
          mediaCandidates: [],
          links: [],
        },
      }),
    },
    {
      method: "DELETE",
      match: /\/assets\/b$/,
      respond: () => {
        assets = assets.filter((entry) => entry.id !== "b");
        return { json: { ok: true, count: 1 } };
      },
    },
    {
      match: /\/projects\/prj_1\//,
      respond: () => ({ json: { found: false, entries: [], choices: [], profiles: [] } }),
    },
  ]);
  const { container } = renderWithClient(<AssetsPage />);
  const detail = () => container.querySelector<HTMLElement>(".asset-library-detail");
  return { calls, detail };
}

beforeEach(() => {
  navigation.search = "";
  polyfillDialog();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("asset catalog", () => {
  it("默认展示首条详情；查看、返回、批选、搜索和删除互不串位", async () => {
    const { detail, calls } = renderCatalog();
    const alice = await screen.findByRole("button", { name: "Alice" });
    const bruno = screen.getByRole("button", { name: "Bruno" });
    expect(alice.getAttribute("aria-current")).toBe("true");
    expect(within(detail()!).getByRole("heading", { name: "Alice" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: t.delete })).toHaveLength(1);

    fireEvent.click(bruno);
    const brunoHeading = within(detail()!).getByRole("heading", { name: "Bruno" });
    expect(document.activeElement).toBe(brunoHeading);
    const selected = screen.getByRole<HTMLInputElement>("checkbox", {
      name: `${t.generateSelected}: Bruno`,
    });
    expect(selected.checked).toBe(false);
    fireEvent.click(within(detail()!).getByRole("button", { name: t.assetList }));
    expect(document.activeElement).toBe(bruno);
    fireEvent.click(selected);
    expect(selected.checked).toBe(true);

    const search = screen.getByPlaceholderText(t.searchAssets);
    fireEvent.change(search, { target: { value: "Alice" } });
    expect(screen.queryByRole("button", { name: "Bruno" })).toBeNull();
    expect(within(detail()!).getByRole("heading", { name: "Alice" })).toBeTruthy();
    fireEvent.change(search, { target: { value: "" } });
    expect(alice.getAttribute("aria-current")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Bruno" }));
    fireEvent.click(within(detail()!).getByRole("button", { name: t.delete }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: t.delete }),
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "Bruno" })).toBeNull());
    expect(within(detail()!).getByRole("heading", { name: "Alice" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.clearSelection })).toBeNull();
    expect(calls.filter(({ method }) => method === "DELETE").map(({ url }) => url)).toEqual([
      "/api/projects/prj_1/assets/b",
    ]);
  });

  it("删除筛选后唯一可见的资产会退出详情并聚焦目录", async () => {
    const { detail } = renderCatalog();
    await screen.findByRole("button", { name: "Bruno" });
    fireEvent.change(screen.getByPlaceholderText(t.searchAssets), { target: { value: "Bruno" } });
    fireEvent.click(screen.getByRole("button", { name: "Bruno" }));
    fireEvent.click(within(detail()!).getByRole("button", { name: t.delete }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: t.delete }),
    );
    await waitFor(() => expect(detail()).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: `${t.assetList} 0` }));
  });

  it("派生资产深链接切到父资产的类别并打开详情", async () => {
    navigation.search = "objectKind=derived_asset&objectId=view_c";
    const { detail } = renderCatalog();
    expect(await screen.findByRole("heading", { name: "City" })).toBeTruthy();
    expect(within(detail()!).getByRole("heading", { name: "City" })).toBe(document.activeElement);
    expect(screen.queryByRole("button", { name: "Alice" })).toBeNull();
  });
});
