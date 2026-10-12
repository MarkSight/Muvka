/**
 * 角色音色卡（D-410）：绑定状态、试听候选、设计 / 上传 / 选用入口、确认锚点、锁定 / 解锁 / 解绑与错误展示。
 *
 * fixture：假 `fetch` 路由表顶替真请求（`__fixtures__/voiceSoundFixtures`），文案用字典常量断言而不是硬编码；
 * 原生 dialog 在 jsdom 里只模拟 open / close。
 * 守护的契约：
 *   1. 未绑定 / 已绑定 / 已锁定 / 生成中 / 失败五种状态各自只给合法动作（锁定后不能换绑）；
 *   2. 候选「用这个音色」调用 confirm-anchor，并把同批其他草稿作为 `retireSiblingIds` 交回；质检不合格的候选不给选用；
 *   3. 服务端错误码一律以白话展示（不露原码），音色用尽（`voice_no_unique_voice`）时引导「设计」或「上传」。
 */
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FetchRoute,
  polyfillDialog,
  renderWithClient,
  stubFetch,
  voiceCandidate,
  voiceProfile,
} from "../__fixtures__/voiceSoundFixtures";
import { CharacterVoiceCard } from "./CharacterVoiceCard";

const state = vi.hoisted(() => ({ locale: "en" as Locale }));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES: dicts } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ t: dicts[state.locale], locale: state.locale, setLocale: () => {} }) };
});

const ASSET = { id: "ast_lin", name: "Lin Wan" };

function profilesRoute(profiles: unknown[], narratorVoiceProfileId: string | null = null) {
  return {
    match: /\/voice-profiles$/,
    respond: () => ({ json: { profiles, narratorVoiceProfileId } }),
  } satisfies FetchRoute;
}

function tasksRoute(tasks: unknown[]) {
  return { match: /\/tasks$/, respond: () => ({ json: { tasks } }) } satisfies FetchRoute;
}

function renderCard() {
  return renderWithClient(<CharacterVoiceCard projectId="prj_1" asset={ASSET} />);
}

beforeEach(() => {
  state.locale = "en";
  polyfillDialog();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CharacterVoiceCard 状态", () => {
  it("未绑定：给设计 / 上传 / 从音色库选三个入口，没有锁定与解绑", async () => {
    const t = DICTIONARIES.en;
    stubFetch([profilesRoute([]), tasksRoute([])]);
    renderCard();
    expect(await screen.findByText(t.voiceStatusUnbound)).toBeTruthy();
    expect(screen.getByRole("button", { name: t.voiceDesignAction })).toBeTruthy();
    expect(screen.getByRole("button", { name: t.voiceUploadAction })).toBeTruthy();
    expect(screen.getByRole("button", { name: t.voicePickAction })).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.voiceLock })).toBeNull();
    expect(screen.queryByRole("button", { name: t.voiceUnbind })).toBeNull();
  });

  it("已绑定未锁定：显示音色名、来源与试听播放器，锁定会发 lock", async () => {
    const t = DICTIONARIES.en;
    const { calls } = stubFetch([
      profilesRoute([voiceProfile({ boundAssetId: ASSET.id, sourceKind: "designed" })]),
      tasksRoute([]),
      {
        method: "PUT",
        match: /\/assets\/ast_lin\/voice$/,
        respond: () => ({ json: { asset: { id: ASSET.id, locked: true } } }),
      },
    ]);
    const { container } = renderCard();
    expect(await screen.findByText("Lin Wan voice")).toBeTruthy();
    expect(screen.getByText(t.voiceSourceDesigned)).toBeTruthy();
    expect(screen.getByText(t.voiceStatusBound)).toBeTruthy();
    const audio = container.querySelector("audio");
    expect(audio?.getAttribute("src")).toContain(encodeURIComponent("storage/audio/anchor-1.wav"));
    fireEvent.click(screen.getByRole("button", { name: t.voiceLock }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "PUT")?.json).toEqual({ action: "lock" }),
    );
  });

  it("已锁定：只剩解锁；解锁先确认影响，确认后才发 unlock；换绑入口不可用", async () => {
    const t = DICTIONARIES.en;
    const { calls } = stubFetch([
      profilesRoute([voiceProfile({ boundAssetId: ASSET.id, locked: true })]),
      tasksRoute([]),
      {
        method: "PUT",
        match: /\/assets\/ast_lin\/voice$/,
        respond: () => ({ json: { asset: { id: ASSET.id, locked: false } } }),
      },
    ]);
    renderCard();
    expect(await screen.findByText(t.voiceStatusLocked)).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.voiceLock })).toBeNull();
    expect(screen.queryByRole("button", { name: t.voiceUnbind })).toBeNull();
    expect(
      (screen.getByRole("button", { name: t.voiceDesignAction }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: t.voiceUnlock }));
    expect(await screen.findByText(t.voiceChangeWarning)).toBeTruthy();
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: t.voiceUnlock }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === "PUT")?.json).toEqual({ action: "unlock" }),
    );
  });

  it("解绑同样先确认影响，再发 unbind", async () => {
    const t = DICTIONARIES.en;
    const { calls } = stubFetch([
      profilesRoute([voiceProfile({ boundAssetId: ASSET.id })]),
      tasksRoute([]),
      { method: "PUT", match: /\/voice$/, respond: () => ({ json: { asset: { id: ASSET.id } } }) },
    ]);
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: t.voiceUnbind }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: t.voiceUnbind }),
    );
    await waitFor(() =>
      expect(calls.find((call) => call.method === "PUT")?.json).toEqual({ action: "unbind" }),
    );
  });

  it("生成中：显示正在生成，设计 / 上传入口禁用", async () => {
    const t = DICTIONARIES.en;
    stubFetch([
      profilesRoute([]),
      tasksRoute([
        {
          id: "t1",
          type: "voice_design",
          state: "running",
          relatedObject: { kind: "asset", id: ASSET.id },
        },
      ]),
    ]);
    renderCard();
    expect(await screen.findByText(t.voiceStatusGenerating)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: t.voiceDesignAction }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: t.voiceUploadAction }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("音色用尽（voice_no_unique_voice）：显示白话引导，设计与上传保持可用", async () => {
    const t = DICTIONARIES.en;
    stubFetch([
      profilesRoute([]),
      tasksRoute([
        {
          id: "t2",
          type: "voice_binding",
          state: "failed",
          createdAt: 5,
          failureReason: "voice_no_unique_voice: every female voice is taken",
          relatedObject: { kind: "asset", id: ASSET.id },
        },
      ]),
    ]);
    renderCard();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(t.diagnosticCode_voice_no_unique_voice);
    expect(alert.textContent).not.toContain("voice_no_unique_voice");
    expect(
      (screen.getByRole("button", { name: t.voiceDesignAction }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(
      (screen.getByRole("button", { name: t.voiceUploadAction }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("较新的成功任务清掉旧失败", async () => {
    const t = DICTIONARIES.en;
    stubFetch([
      profilesRoute([]),
      tasksRoute([
        {
          id: "t2",
          type: "voice_binding",
          state: "failed",
          createdAt: 5,
          failureReason: "voice_gender_unknown",
          relatedObject: { kind: "asset", id: ASSET.id },
        },
        {
          id: "t3",
          type: "voice_design",
          state: "succeeded",
          createdAt: 9,
          relatedObject: { kind: "asset", id: ASSET.id },
        },
      ]),
    ]);
    renderCard();
    await screen.findByText(t.voiceStatusUnbound);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("CharacterVoiceCard 候选", () => {
  const drafts = [
    voiceProfile({
      id: "vp_a",
      name: "Lin Wan · design 1",
      assetId: ASSET.id,
      state: "draft",
      candidates: [voiceCandidate({ id: "mc_a" })],
    }),
    voiceProfile({
      id: "vp_b",
      name: "Lin Wan · design 2",
      assetId: ASSET.id,
      state: "draft",
      candidates: [
        voiceCandidate({
          id: "mc_b",
          state: "failed",
          filePath: "storage/audio/cand-b.wav",
          errorReason: "voice_anchor_clipped: the candidate failed its checks",
        }),
      ],
    }),
    // 别的角色的草稿不能混进来，也不能被当成同批候选停用。
    voiceProfile({
      id: "vp_c",
      name: "Zhou Lan · design 1",
      assetId: "ast_zhou",
      state: "draft",
      candidates: [voiceCandidate({ id: "mc_c" })],
    }),
  ];

  it("只列本角色的草稿候选；失败候选给白话原因且不能选用", async () => {
    const t = DICTIONARIES.en;
    stubFetch([profilesRoute(drafts), tasksRoute([])]);
    const { container } = renderCard();
    expect(await screen.findByText(t.voiceCandidatesTitle)).toBeTruthy();
    expect(screen.getByText("Lin Wan · design 1")).toBeTruthy();
    expect(screen.getByText("Lin Wan · design 2")).toBeTruthy();
    expect(screen.queryByText("Zhou Lan · design 1")).toBeNull();
    expect(container.textContent).toContain(t.diagnosticCode_voice_anchor_clipped);
    expect(screen.getAllByRole("button", { name: t.voiceUseThis })).toHaveLength(1);
  });

  it("用这个音色：confirm-anchor 带角色 id 与同批其他草稿", async () => {
    const t = DICTIONARIES.en;
    const { calls } = stubFetch([
      profilesRoute(drafts),
      tasksRoute([]),
      {
        method: "POST",
        match: /\/voice-profiles\/vp_a\/confirm-anchor$/,
        respond: () => ({ json: { profile: { id: "vp_a" } } }),
      },
    ]);
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: t.voiceUseThis }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
    expect(calls.find((call) => call.method === "POST")?.json).toEqual({
      assetId: ASSET.id,
      retireSiblingIds: ["vp_b"],
    });
  });

  it("confirm-anchor 失败时以白话展示错误（音色已被占用）", async () => {
    const t = DICTIONARIES.en;
    stubFetch([
      profilesRoute(drafts),
      tasksRoute([]),
      {
        method: "POST",
        match: /confirm-anchor$/,
        respond: () => ({ status: 409, json: { error: "voice_profile_in_use" } }),
      },
    ]);
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: t.voiceUseThis }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(t.diagnosticCode_voice_profile_in_use);
  });
});

describe("CharacterVoiceCard 错误展示", () => {
  it.each(["voice_locked", "voice_profile_not_ready", "voice_not_bound"])(
    "绑定类错误 %s 以白话展示",
    async (code) => {
      const t = DICTIONARIES.en;
      stubFetch([
        profilesRoute([voiceProfile({ boundAssetId: ASSET.id })]),
        tasksRoute([]),
        {
          method: "PUT",
          match: /\/voice$/,
          respond: () => ({ status: 409, json: { error: code } }),
        },
      ]);
      renderCard();
      fireEvent.click(await screen.findByRole("button", { name: t.voiceLock }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(
        (t as unknown as Record<string, string>)[`diagnosticCode_${code}`],
      );
    },
  );

  it.each(["zh", "ja"] as const)("%s 界面：状态与动作全部走本地化文案", async (locale) => {
    state.locale = locale;
    const t = DICTIONARIES[locale];
    stubFetch([profilesRoute([]), tasksRoute([])]);
    renderCard();
    expect(await screen.findByText(t.voiceStatusUnbound)).toBeTruthy();
    expect(screen.getByRole("button", { name: t.voiceDesignAction })).toBeTruthy();
    expect(screen.getByRole("button", { name: t.voiceUploadAction })).toBeTruthy();
  });
});
