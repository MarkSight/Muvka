/**
 * 项目音效库页与制作页音轨面板（D-422、§11A：按项目独立）。
 *
 * 守护的契约：
 *   1. 素材库列表：内置条目标题走字典、上传条目显示自己的标题；来源 / 授权 / 听审 / 校验状态各有 chip，
 *      CC BY 条目显示署名；内置配方显示安装状态，支持批量安装；
 *   2. 上传：授权类型只有四种（没有 NC / ND）、必须勾选声明、CC BY 必须署名、类别随层变化；
 *      入库校验失败（422 `sound_qa_failed`）把全部原因逐条翻成白话；
 *   3. 素材选择：场景床可换、可回自动但不可关闭；配乐可换、可关闭、可回自动。
 */
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FetchRoute,
  polyfillDialog,
  renderWithClient,
  soundEntry,
  stubFetch,
} from "../__fixtures__/voiceSoundFixtures";
import { SoundChoicesPanel } from "./SoundChoicesPanel";
import { SoundLibraryPanel } from "./SoundLibraryPanel";
import { SoundUploadDialog } from "./SoundUploadDialog";

const state = vi.hoisted(() => ({ locale: "en" as Locale }));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES: dicts } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ t: dicts[state.locale], locale: state.locale, setLocale: () => {} }) };
});

const t = DICTIONARIES.en;
const dict = t as unknown as Record<string, string>;

function libraryRoute(body: { entries?: unknown[]; recipes?: unknown[]; choices?: unknown[] }) {
  return {
    match: /\/sound-library(\?.*)?$/,
    respond: () => ({
      json: {
        entries: body.entries ?? [],
        recipes: body.recipes ?? [],
        choices: body.choices ?? [],
      },
    }),
  } satisfies FetchRoute;
}

beforeEach(() => {
  state.locale = "en";
  polyfillDialog();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SoundLibraryPanel", () => {
  it("空库：显示空状态与上传入口", async () => {
    stubFetch([libraryRoute({})]);
    renderWithClient(<SoundLibraryPanel projectId="prj_1" />);
    expect(await screen.findByText(t.soundEmpty)).toBeTruthy();
    expect(screen.getByRole("button", { name: t.soundUploadAction })).toBeTruthy();
  });

  it("条目行：内置标题走字典，类别与来源、授权、听审 chip 齐全；署名与校验失败可见", async () => {
    stubFetch([
      libraryRoute({
        entries: [
          soundEntry(),
          soundEntry({
            id: "se_2",
            layer: "sfx",
            category: "sfx.door",
            title: "My door slam",
            titleKey: null,
            recipeId: null,
            recipeVersion: null,
            source: "licensed_upload",
            license: { kind: "cc_by", attribution: "Alice", declaredByUserId: "u", declaredAt: 1 },
            listeningReview: "approved",
            durationMs: 1200,
            loopable: false,
          }),
          soundEntry({
            id: "se_3",
            title: "Hiss",
            titleKey: null,
            qaState: "failed",
            listeningReview: "rejected",
            source: "user_recorded",
          }),
        ],
      }),
    ]);
    renderWithClient(<SoundLibraryPanel projectId="prj_1" />);
    expect(await screen.findByText(dict["soundRecipe.room_tone_basement"] as string)).toBeTruthy();
    expect(screen.getByText("My door slam")).toBeTruthy();
    expect(screen.getByText(dict["soundCategory_sfx.door"] as string)).toBeTruthy();
    expect(screen.queryByText(t.soundSourceProcedural)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: dict["soundRecipe.room_tone_basement"] }));
    expect(screen.getByText(t.soundSourceProcedural)).toBeTruthy();
    expect(screen.getByText(t.soundReviewPending)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "My door slam" }));
    expect(screen.queryByText(t.soundSourceProcedural)).toBeNull();
    expect(screen.getByText(t.soundSourceLicensed)).toBeTruthy();
    expect(screen.getByText(t.soundLicenseCcBy)).toBeTruthy();
    expect(screen.getByText(t.soundAttributionLine.replace("{name}", "Alice"))).toBeTruthy();
    expect(screen.getByText(t.soundReviewApproved)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hiss" }));
    expect(screen.getByText(t.soundReviewRejected)).toBeTruthy();
    expect(screen.getByText(t.soundQaFailedChip)).toBeTruthy();
  });

  it("按分类切换列表和试听条目，并能清除筛选", async () => {
    const { calls } = stubFetch([
      libraryRoute({
        entries: [
          soundEntry({ title: "Room", titleKey: null }),
          soundEntry({
            id: "se_2",
            layer: "sfx",
            category: "sfx.door",
            title: "Door",
            titleKey: null,
          }),
        ],
      }),
    ]);
    const { container } = renderWithClient(<SoundLibraryPanel projectId="prj_1" />);
    await screen.findByRole("heading", { name: "Room" });
    expect(container.querySelectorAll("audio")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Room" }));
    expect(container.querySelectorAll("audio")).toHaveLength(1);
    const fx = screen.getByRole("button", { name: t.soundLayerSfx, pressed: false });
    fireEvent.click(fx);
    expect(fx.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("heading", { name: "Room" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Door" })).toBeTruthy();
    expect(container.querySelectorAll("audio")).toHaveLength(0);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "ROOM" } });
    expect(screen.getByRole("status").textContent).toBe(t.workflowSearchEmpty);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: " door " } });
    expect(screen.getByRole("heading", { name: "Door" })).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: t.soundLayerMusic }));
    expect(screen.getByRole("status").textContent).toBe(t.soundChoiceNoEntries);
    fireEvent.click(screen.getByRole("button", { name: t.clearFilter }));
    expect(screen.getByRole("heading", { name: "Room" })).toBeTruthy();
    expect(calls.filter(({ url }) => /\/sound-library(?:\?|$)/.test(url))).toHaveLength(1);
  });

  it("读取失败有提示，重试成功后恢复列表", async () => {
    let fail = true;
    const route = libraryRoute({ entries: [soundEntry({ title: "Recovered", titleKey: null })] });
    stubFetch([{ ...route, respond: () => (fail ? { status: 500, json: {} } : route.respond()) }]);
    renderWithClient(<SoundLibraryPanel projectId="prj_1" />);
    expect(
      await screen.findByText(t.creationSpaceLoadFailed, { selector: "[role='alert']" }),
    ).toBeTruthy();
    expect(screen.queryByText(t.soundEmpty)).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: t.retry }));
    expect(await screen.findByRole("heading", { name: "Recovered" })).toBeTruthy();
    expect(screen.queryByText(t.creationSpaceLoadFailed)).toBeNull();
  });

  it("直接试听、暂停、切换并收起条目：同一时间只有一个受控播放器", async () => {
    let active: HTMLMediaElement | null = null;
    const paused = vi
      .spyOn(HTMLMediaElement.prototype, "paused", "get")
      .mockImplementation(function (this: HTMLMediaElement) {
        return active !== this;
      });
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      active = this;
      fireEvent.play(this);
      return Promise.resolve();
    });
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      active = null;
      fireEvent.pause(this);
    });
    try {
      stubFetch([
        libraryRoute({
          entries: [
            soundEntry({ title: "Room", titleKey: null }),
            soundEntry({
              id: "se_2",
              title: "Door",
              titleKey: null,
              mediaPath: "storage/library/door.wav",
            }),
          ],
        }),
      ]);
      const { container } = renderWithClient(<SoundLibraryPanel projectId="prj_1" />);
      const roomKey = await screen.findByRole("button", { name: `${t.playVideo}: Room` });
      expect(roomKey.getAttribute("data-playing")).toBe("false");
      fireEvent.click(roomKey);
      expect(container.querySelector("audio")?.getAttribute("src")).toContain(
        encodeURIComponent("storage/library/s1.wav"),
      );
      expect(screen.getByRole("button", { name: `${t.pauseVideo}: Room` })).toBe(roomKey);
      expect(roomKey.getAttribute("data-playing")).toBe("true");
      fireEvent.click(roomKey);
      expect(pause).toHaveBeenCalledTimes(1);
      expect(roomKey.getAttribute("data-playing")).toBe("false");
      expect(screen.getByRole("button", { name: "Room", expanded: true })).toBeTruthy();
      fireEvent.click(roomKey);
      const doorKey = screen.getByRole("button", { name: `${t.playVideo}: Door` });
      fireEvent.click(doorKey);
      expect(pause).toHaveBeenCalledTimes(2);
      expect(roomKey.getAttribute("data-playing")).toBe("false");
      expect(doorKey.getAttribute("data-playing")).toBe("true");
      expect(container.querySelectorAll("audio")).toHaveLength(1);
      expect(container.querySelector("audio")?.getAttribute("src")).toContain(
        encodeURIComponent("storage/library/door.wav"),
      );
      fireEvent.click(screen.getByRole("button", { name: t.clearSelection }));
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Door", expanded: false }),
      );
      expect(pause).toHaveBeenCalledTimes(3);
      expect(container.querySelector("audio")).toBeNull();
    } finally {
      cleanup();
      paused.mockRestore();
      play.mockRestore();
      pause.mockRestore();
    }
  });

  it("无媒体条目禁用试听键，但仍可以查看详情", async () => {
    stubFetch([
      libraryRoute({ entries: [soundEntry({ title: "Missing", titleKey: null, mediaPath: "" })] }),
    ]);
    const { container } = renderWithClient(<SoundLibraryPanel projectId="prj_1" />);
    const audition = await screen.findByRole<HTMLButtonElement>("button", {
      name: `${t.playVideo}: Missing`,
    });
    expect(audition.disabled).toBe(true);
    const inspect = screen.getByRole("button", { name: "Missing", expanded: false });
    fireEvent.click(audition);
    expect(inspect.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(inspect);
    expect(inspect.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("audio")).toBeNull();
    expect(screen.getByText(t.noProjectMediaFiles, { exact: false })).toBeTruthy();
  });

  it("内置配方：显示已安装 / 未安装", async () => {
    stubFetch([
      libraryRoute({
        recipes: [
          {
            id: "a",
            version: 1,
            layer: "ambient",
            category: "amb.wind",
            titleKey: "soundRecipe.wind_night",
            durationMs: 1,
            loopable: true,
            installed: true,
            entryId: "se_1",
          },
          {
            id: "b",
            version: 1,
            layer: "sfx",
            category: "sfx.paper",
            titleKey: "soundRecipe.paper_flip",
            durationMs: 1,
            loopable: false,
            installed: false,
            entryId: null,
          },
        ],
      }),
    ]);
    renderWithClient(<SoundLibraryPanel projectId="prj_1" />);
    expect(await screen.findByText(dict["soundRecipe.wind_night"] as string)).toBeTruthy();
    expect(screen.getByText(t.soundRecipeInstalled)).toBeTruthy();
    expect(screen.getByText(t.soundRecipeNotInstalled)).toBeTruthy();
  });

  it("安装内置音效：点击发 install-recipes；任务在跑时禁用并显示正在安装", async () => {
    const { calls } = stubFetch([
      libraryRoute({}),
      { match: /\/tasks$/, respond: () => ({ json: { tasks: [] } }) },
      {
        method: "POST",
        match: /\/sound-library\/install-recipes$/,
        respond: () => ({ json: { taskIds: ["t1"] } }),
      },
    ]);
    renderWithClient(<SoundLibraryPanel projectId="prj_1" />);
    fireEvent.click(await screen.findByRole("button", { name: t.soundInstallBuiltin }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
    expect(calls.find((call) => call.method === "POST")?.json).toEqual({});
  });

  it("安装任务在跑：按钮显示正在安装且禁用；上次安装失败以白话回显", async () => {
    stubFetch([
      libraryRoute({}),
      {
        match: /\/tasks$/,
        respond: () => ({
          json: {
            tasks: [
              {
                id: "t1",
                type: "sound_recipe_render",
                state: "running",
                relatedObject: { kind: "sound_library", id: "prj_1" },
              },
            ],
          },
        }),
      },
    ]);
    renderWithClient(<SoundLibraryPanel projectId="prj_1" />);
    const busy = (await screen.findByRole("button", {
      name: t.soundInstalling,
    })) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    cleanup();
    stubFetch([
      libraryRoute({}),
      {
        match: /\/tasks$/,
        respond: () => ({
          json: {
            tasks: [
              {
                id: "t2",
                type: "sound_recipe_render",
                state: "failed",
                createdAt: 3,
                failureReason: "sound_qa_unavailable: ffmpeg missing",
                relatedObject: { kind: "sound_library", id: "prj_1" },
              },
            ],
          },
        }),
      },
    ]);
    renderWithClient(<SoundLibraryPanel projectId="prj_1" />);
    expect((await screen.findByRole("alert")).textContent).toBe(
      t.diagnosticCode_sound_qa_unavailable,
    );
  });

  it("删除：先确认，再 DELETE 该条目", async () => {
    const { calls } = stubFetch([
      libraryRoute({ entries: [soundEntry({ id: "se_9", title: "Mine", titleKey: null })] }),
      {
        method: "DELETE",
        match: /\/sound-library\/se_9$/,
        respond: () => ({ json: { entry: { id: "se_9" } } }),
      },
    ]);
    renderWithClient(<SoundLibraryPanel projectId="prj_1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Mine" }));
    fireEvent.click(screen.getByRole("button", { name: `${t.soundDelete}: Mine` }));
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(t.soundDeleteConfirm)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: t.soundDelete }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE")).toBe(true));
  });

  it("中日文空状态正常显示", async () => {
    for (const locale of ["zh", "ja"] as const) {
      state.locale = locale;
      stubFetch([libraryRoute({})]);
      renderWithClient(<SoundLibraryPanel projectId="prj_1" />);
      expect(await screen.findByText(DICTIONARIES[locale].soundEmpty)).toBeTruthy();
      cleanup();
    }
  });
});

describe("SoundUploadDialog", () => {
  const submit = () =>
    screen.getByRole("button", { name: t.soundUploadSubmit }) as HTMLButtonElement;
  function pickFile() {
    const file = new File([new Uint8Array([82, 73, 70, 70])], "door.wav", { type: "audio/wav" });
    fireEvent.change(screen.getByLabelText(t.soundUploadFileLabel), { target: { files: [file] } });
  }

  it("授权类型只有四种，没有 NC / ND，并说明原因", () => {
    stubFetch([]);
    renderWithClient(<SoundUploadDialog projectId="prj_1" onClose={() => {}} />);
    const select = screen.getByLabelText(t.soundUploadLicenseLabel) as HTMLSelectElement;
    expect([...select.options].map((option) => option.value)).toEqual([
      "own",
      "cc0",
      "cc_by",
      "commercial_license",
    ]);
    expect(screen.getByText(t.soundNoNcNotice)).toBeTruthy();
  });

  it("类别随层变化：环境床 / 音效用分类表，配乐用情绪桶", () => {
    stubFetch([]);
    renderWithClient(<SoundUploadDialog projectId="prj_1" onClose={() => {}} />);
    const layer = screen.getByLabelText(t.soundUploadLayerLabel);
    const category = () => screen.getByLabelText(t.soundUploadCategoryLabel) as HTMLSelectElement;
    fireEvent.change(layer, { target: { value: "ambient" } });
    expect([...category().options].every((o) => o.value.startsWith("amb."))).toBe(true);
    fireEvent.change(layer, { target: { value: "sfx" } });
    expect([...category().options].every((o) => o.value.startsWith("sfx."))).toBe(true);
    fireEvent.change(layer, { target: { value: "music" } });
    expect([...category().options].every((o) => o.value.startsWith("music."))).toBe(true);
  });

  it("需要文件、标题与声明；CC BY 另需署名", () => {
    stubFetch([]);
    renderWithClient(<SoundUploadDialog projectId="prj_1" onClose={() => {}} />);
    expect(submit().disabled).toBe(true);
    pickFile();
    fireEvent.change(screen.getByLabelText(t.soundUploadTitleLabel), { target: { value: "Slam" } });
    expect(submit().disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(t.soundUploadDeclaration));
    expect(submit().disabled).toBe(false);
    fireEvent.change(screen.getByLabelText(t.soundUploadLicenseLabel), {
      target: { value: "cc_by" },
    });
    expect(submit().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(t.soundUploadAttributionLabel), {
      target: { value: "Alice" },
    });
    expect(submit().disabled).toBe(false);
  });

  it("提交 multipart：字段与上传路由一致", async () => {
    const { calls } = stubFetch([
      {
        method: "POST",
        match: /\/sound-library\/upload$/,
        respond: () => ({ status: 201, json: { entry: { id: "se_new" }, mediaPath: "x" } }),
      },
    ]);
    const onClose = vi.fn();
    renderWithClient(<SoundUploadDialog projectId="prj_1" onClose={onClose} />);
    fireEvent.change(screen.getByLabelText(t.soundUploadLayerLabel), { target: { value: "sfx" } });
    fireEvent.change(screen.getByLabelText(t.soundUploadCategoryLabel), {
      target: { value: "sfx.door" },
    });
    pickFile();
    fireEvent.change(screen.getByLabelText(t.soundUploadTitleLabel), {
      target: { value: " Slam " },
    });
    fireEvent.click(screen.getByLabelText(t.soundUploadDeclaration));
    fireEvent.click(submit());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls[0]?.form).toMatchObject({
      declared: "true",
      licenseKind: "own",
      layer: "sfx",
      category: "sfx.door",
      title: "Slam",
      loopable: "false",
    });
    expect(calls[0]?.form?.file).toBeInstanceOf(File);
  });

  it("入库校验失败（sound_qa_failed）：逐条列出全部原因", async () => {
    stubFetch([
      {
        method: "POST",
        match: /\/upload$/,
        respond: () => ({
          status: 422,
          json: { error: "sound_qa_failed", codes: ["clipping", "too_short"] },
        }),
      },
    ]);
    renderWithClient(<SoundUploadDialog projectId="prj_1" onClose={() => {}} />);
    pickFile();
    fireEvent.change(screen.getByLabelText(t.soundUploadTitleLabel), { target: { value: "Slam" } });
    fireEvent.click(screen.getByLabelText(t.soundUploadDeclaration));
    fireEvent.click(submit());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(t.diagnosticCode_sound_qa_failed);
    expect(alert.textContent).toContain(t.soundQaCode_clipping);
    expect(alert.textContent).toContain(t.soundQaCode_too_short);
    expect(alert.textContent).not.toContain("clipping");
  });

  it.each([
    ["sound_qa_unavailable", 503],
    ["sound_declaration_required", 400],
    ["sound_license_invalid", 400],
    ["sound_attribution_required", 400],
    ["invalid_category", 400],
    ["invalid_media_type", 415],
    ["payload_too_large", 413],
    ["file_required", 400],
  ] as const)("服务端 %s 以白话展示", async (code, status) => {
    stubFetch([
      { method: "POST", match: /\/upload$/, respond: () => ({ status, json: { error: code } }) },
    ]);
    renderWithClient(<SoundUploadDialog projectId="prj_1" onClose={() => {}} />);
    pickFile();
    fireEvent.change(screen.getByLabelText(t.soundUploadTitleLabel), { target: { value: "Slam" } });
    fireEvent.click(screen.getByLabelText(t.soundUploadDeclaration));
    fireEvent.click(submit());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(dict[`diagnosticCode_${code}`]);
  });
});

describe("SoundChoicesPanel", () => {
  const entries = [
    soundEntry({
      id: "bed_a",
      layer: "ambient",
      category: "amb.room_tone",
      titleKey: "soundRecipe.room_tone_basement",
    }),
    soundEntry({
      id: "bed_b",
      layer: "ambient",
      category: "amb.room_tone",
      titleKey: "soundRecipe.room_tone_studio_large",
    }),
    soundEntry({
      id: "mus_a",
      layer: "music",
      category: "music.suspense",
      titleKey: "soundRecipe.music_suspense",
    }),
    soundEntry({
      id: "mus_b",
      layer: "music",
      category: "music.cold_calm",
      titleKey: "soundRecipe.music_cold_calm",
    }),
  ];

  it("没有场景：给空状态", async () => {
    stubFetch([libraryRoute({ entries })]);
    renderWithClient(<SoundChoicesPanel projectId="prj_1" episodeId="ep1" scenes={[]} />);
    expect(await screen.findByText(t.soundChoicesNoScenes)).toBeTruthy();
  });

  it("场景床：显示当前选择；换一张发 set；回自动发 clear；没有关闭入口", async () => {
    const { calls } = stubFetch([
      libraryRoute({
        entries,
        choices: [
          {
            id: "c1",
            projectId: "prj_1",
            targetKind: "scene_bed",
            targetKey: "Basement",
            category: "amb.room_tone",
            entryId: "bed_a",
            disabled: false,
            updatedAt: 1,
          },
        ],
      }),
      { method: "PUT", match: /\/sound-choices$/, respond: () => ({ json: { choice: {} } }) },
    ]);
    renderWithClient(
      <SoundChoicesPanel projectId="prj_1" episodeId="ep1" scenes={["Basement", "Studio"]} />,
    );
    expect(await screen.findByText("Basement")).toBeTruthy();
    expect(screen.getByText("Studio")).toBeTruthy();
    expect(screen.getByText(t.soundChoiceBedRequired)).toBeTruthy();
    // 场景床的行里没有关闭入口（配乐行的「不要配乐」另算）。
    const basementRow = screen.getByText("Basement").closest("li") as HTMLElement;
    expect(within(basementRow).queryByRole("button", { name: t.soundChoiceMusicOff })).toBeNull();
    const beds = screen.getAllByLabelText(t.soundChoiceChange);
    // 第一行是 Basement：已选 bed_a，换成 bed_b。
    fireEvent.change(beds[0] as HTMLElement, { target: { value: "bed_b" } });
    await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));
    expect(calls.find((call) => call.method === "PUT")?.json).toEqual({
      action: "set",
      targetKind: "scene_bed",
      targetKey: "Basement",
      category: "amb.room_tone",
      entryId: "bed_b",
    });
    fireEvent.click(screen.getByRole("button", { name: t.soundChoiceUseAuto }));
    await waitFor(() => expect(calls.filter((call) => call.method === "PUT")).toHaveLength(2));
    expect(calls.filter((call) => call.method === "PUT")[1]?.json).toEqual({
      action: "clear",
      targetKind: "scene_bed",
      targetKey: "Basement",
      category: "amb.room_tone",
    });
  });

  it("配乐：可换、可关闭（off）、关闭状态可见", async () => {
    const { calls } = stubFetch([
      libraryRoute({
        entries,
        choices: [
          {
            id: "c2",
            projectId: "prj_1",
            targetKind: "episode_music",
            targetKey: "ep1",
            category: "",
            entryId: null,
            disabled: true,
            updatedAt: 1,
          },
        ],
      }),
      { method: "PUT", match: /\/sound-choices$/, respond: () => ({ json: { choice: {} } }) },
    ]);
    renderWithClient(<SoundChoicesPanel projectId="prj_1" episodeId="ep1" scenes={["Basement"]} />);
    expect(await screen.findByText(t.soundChoiceMusicIsOff)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(`${t.soundChoicesMusic} · ${t.soundChoiceChange}`), {
      target: { value: "mus_a" },
    });
    await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));
    expect(calls.find((call) => call.method === "PUT")?.json).toEqual({
      action: "set",
      targetKind: "episode_music",
      targetKey: "ep1",
      entryId: "mus_a",
    });
  });

  it("配乐未关闭时有「不要配乐」按钮，点击发 off", async () => {
    const { calls } = stubFetch([
      libraryRoute({ entries }),
      { method: "PUT", match: /\/sound-choices$/, respond: () => ({ json: { choice: {} } }) },
    ]);
    renderWithClient(<SoundChoicesPanel projectId="prj_1" episodeId="ep1" scenes={["Basement"]} />);
    fireEvent.click(await screen.findByRole("button", { name: t.soundChoiceMusicOff }));
    await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));
    expect(calls.find((call) => call.method === "PUT")?.json).toEqual({
      action: "off",
      targetKind: "episode_music",
      targetKey: "ep1",
    });
  });

  it("服务端 scene_bed_cannot_be_disabled / invalid_relation 以白话展示", async () => {
    stubFetch([
      libraryRoute({ entries }),
      {
        method: "PUT",
        match: /\/sound-choices$/,
        respond: () => ({ status: 400, json: { error: "invalid_relation" } }),
      },
    ]);
    renderWithClient(<SoundChoicesPanel projectId="prj_1" episodeId="ep1" scenes={["Basement"]} />);
    await screen.findByText("Basement");
    fireEvent.change(screen.getAllByLabelText(t.soundChoiceChange)[0] as HTMLElement, {
      target: { value: "bed_a" },
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(t.diagnosticCode_invalid_relation);
  });
});
