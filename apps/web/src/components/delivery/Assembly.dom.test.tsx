/**
 * 交付页成片装配（D-513）：矩阵每格的装配状态与动作、顶部「全部装配」与草稿开关、全片合集面板。
 *
 * fixture：假 `fetch` 路由表顶替真请求（`__fixtures__/voiceSoundFixtures`），文案用字典常量断言。
 * 守护的契约：
 *   1. 格子六态（阻断 / 未装配 / 装配中 / 已装配 / 过期 / 失败）各自只给合法动作；阻断逐轨列原因，原因可跳制作页镜头；
 *   2. 装配请求带 `expectedSelections`；服务端 `assembly_blocked` / `stale_selection` 以白话展示；
 *   3. 已装配的格子给播放、字幕下载、出厂检查结果与草稿标记；
 *   4. 草稿装配的说明写明「永不进合集与导出」；
 *   5. 合集面板：成员顺序、缺集提示、重排 / 移除 / 启动 / 取消 / 重试 / 删除，`series_blocked` 点名缺的集，过渡说明可见。
 */
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type FetchRoute,
  polyfillDialog,
  renderWithClient,
  stubFetch,
} from "../__fixtures__/voiceSoundFixtures";
import { AssembleAllBar } from "./AssembleAllBar";
import { AssemblyCell } from "./AssemblyCell";
import { SeriesCompilationPanel } from "./SeriesCompilationPanel";

const state = vi.hoisted(() => ({ locale: "en" as Locale }));
vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES: dicts } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ t: dicts[state.locale], locale: state.locale, setLocale: () => {} }) };
});

const t = DICTIONARIES.en;
const dict = t as unknown as Record<string, string>;

function track(overrides: Record<string, unknown> = {}) {
  return {
    trackId: "trk_1",
    order: 0,
    sourceCandidateId: "cand_1",
    blockers: [],
    draftOnly: [],
    gateBasis: "gate_pass",
    sourceShortEdgePx: 1080,
    dialogue: "present",
    ...overrides,
  };
}

function readiness(overrides: Record<string, unknown> = {}) {
  return {
    ready: true,
    draftOnly: false,
    draft: false,
    episodeBlockers: [],
    tracks: [track()],
    sourceHash: "h",
    timelineKey: "ep:e1:9:16:en:final:abc",
    timeline: null,
    ...overrides,
  };
}

const readinessRoute = (body: unknown) =>
  ({
    match: /\/delivery\/episodes\/e1\/readiness\?/,
    respond: () => ({ json: body }),
  }) satisfies FetchRoute;

const tasksRoute = (tasks: unknown[] = []) =>
  ({ match: /\/tasks$/, respond: () => ({ json: { tasks } }) }) satisfies FetchRoute;

function renderCell(props: Partial<React.ComponentProps<typeof AssemblyCell>> = {}) {
  return renderWithClient(
    <AssemblyCell
      projectId="prj_1"
      episodeId="e1"
      episodeName="Episode One"
      aspect="9:16"
      locale="en"
      draft={false}
      gates={[]}
      {...props}
    />,
  );
}

beforeEach(() => {
  state.locale = "en";
  polyfillDialog();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AssemblyCell 状态", () => {
  it("未装配：给「装配」按钮，请求带 expectedSelections", async () => {
    const { calls } = stubFetch([
      readinessRoute(readiness()),
      tasksRoute(),
      {
        method: "POST",
        match: /\/delivery\/episodes\/e1\/assemble$/,
        respond: () => ({ status: 202, json: { taskIds: ["t1"] } }),
      },
    ]);
    renderCell();
    expect(await screen.findByText(t.assemblyStatus_unassembled)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t.assemblyAction }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
    expect(calls.find((call) => call.method === "POST")?.json).toEqual({
      aspect: "9:16",
      locale: "en",
      draft: false,
      expectedSelections: { trk_1: "cand_1" },
    });
  });

  it("阻断：逐轨列白话原因，原因可跳转制作页对应镜头；没有装配按钮", async () => {
    stubFetch([
      readinessRoute(
        readiness({
          ready: false,
          tracks: [
            track({ trackId: "trk_a", order: 0, blockers: ["source_stale", "aspect_mismatch"] }),
            track({
              trackId: "trk_b",
              order: 1,
              blockers: ["no_selected_video"],
              sourceCandidateId: null,
            }),
          ],
          episodeBlockers: [],
        }),
      ),
      tasksRoute(),
    ]);
    renderCell();
    expect(await screen.findByText(t.assemblyStatus_blocked)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t.assemblyReasonsShow }));
    expect(screen.getByText(t.diagnosticCode_source_stale)).toBeTruthy();
    expect(screen.getByText(t.diagnosticCode_aspect_mismatch)).toBeTruthy();
    expect(screen.getByText(t.diagnosticCode_no_selected_video)).toBeTruthy();
    const links = screen.getAllByRole("link", { name: t.assemblyGoToShot });
    expect(links[0]?.getAttribute("href")).toBe(
      "/p/prj_1/production?scriptEpisodeId=e1&focus=videoTrack%3Atrk_a",
    );
    expect(links).toHaveLength(2);
    expect(screen.queryByRole("button", { name: t.assemblyAction })).toBeNull();
    expect(document.body.textContent).not.toContain("source_stale");
  });

  it("集层面的阻断（没有轨）写「整集」", async () => {
    stubFetch([
      readinessRoute(readiness({ ready: false, episodeBlockers: ["no_tracks"], tracks: [] })),
      tasksRoute(),
    ]);
    renderCell();
    fireEvent.click(await screen.findByRole("button", { name: t.assemblyReasonsShow }));
    expect(screen.getByText(t.assemblyEpisodeLevel)).toBeTruthy();
    expect(screen.getByText(t.diagnosticCode_no_tracks)).toBeTruthy();
  });

  it("只有草稿条件：正式模式仍阻断并提示开草稿；草稿模式降级为可装配", async () => {
    const body = readiness({
      ready: false,
      draftOnly: true,
      tracks: [track({ draftOnly: ["source_below_720p"] })],
    });
    stubFetch([readinessRoute(body), tasksRoute()]);
    renderCell();
    expect(await screen.findByText(t.assemblyStatus_blocked)).toBeTruthy();
    expect(screen.getByText(t.assemblyDraftOnlyHint)).toBeTruthy();
    cleanup();
    stubFetch([readinessRoute({ ...body, draft: true }), tasksRoute()]);
    renderCell({ draft: true });
    expect(await screen.findByText(t.assemblyStatus_unassembled)).toBeTruthy();
    expect(screen.getByRole("button", { name: t.assemblyAction })).toBeTruthy();
  });

  it("装配中：显示任务名与转圈，没有装配按钮", async () => {
    stubFetch([
      readinessRoute(
        readiness({
          timeline: {
            id: "tl",
            status: "running",
            effectiveStatus: "running",
            stale: false,
            outputCandidateId: null,
          },
        }),
      ),
      tasksRoute([
        {
          id: "t1",
          type: "delivery_assembly",
          state: "running",
          relatedObject: { kind: "script_episode", id: "e1" },
        },
      ]),
    ]);
    renderCell();
    expect(await screen.findByText(t.assemblyStatus_processing)).toBeTruthy();
    expect(screen.getByText(t.taskType_delivery_assembly)).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.assemblyAction })).toBeNull();
  });

  it("已装配：播放器、下载字幕、出厂检查结果、草稿标记", async () => {
    stubFetch([
      readinessRoute(
        readiness({
          draft: true,
          timeline: {
            id: "tl",
            status: "succeeded",
            effectiveStatus: "succeeded",
            stale: false,
            outputCandidateId: "out_1",
            outputPath: "storage/final/p/episodes/1-e1/tl.mp4",
          },
        }),
      ),
      tasksRoute(),
    ]);
    const { container } = renderCell({
      draft: true,
      gates: [{ id: "g1", candidateId: "out_1", status: "pass" }],
    });
    expect(await screen.findByText(t.assemblyStatus_succeeded)).toBeTruthy();
    expect(screen.getByText(t.assemblyDraftChip)).toBeTruthy();
    expect(screen.getByText(t.assemblyReleasePass)).toBeTruthy();
    expect(screen.getByRole("link", { name: t.deliveryGateTitle }).getAttribute("href")).toBe(
      "#delivery-quality",
    );
    expect(container.querySelector("video")).toBeTruthy();
    const srt = screen.getByRole("link", { name: t.assemblyDownloadSrt });
    expect(srt.getAttribute("href")).toContain(
      encodeURIComponent("storage/final/p/episodes/1-e1/tl.srt"),
    );
    expect(screen.queryByRole("button", { name: t.assemblyAction })).toBeNull();
  });

  it("出厂检查未通过 / 未检查各有标记", async () => {
    const ok = {
      timeline: {
        id: "tl",
        status: "succeeded",
        effectiveStatus: "succeeded",
        stale: false,
        outputCandidateId: "out_1",
      },
    };
    stubFetch([readinessRoute(readiness(ok)), tasksRoute()]);
    renderCell({ gates: [{ id: "g", candidateId: "out_1", status: "fail" }] });
    expect(await screen.findByText(t.assemblyReleaseFail)).toBeTruthy();
    cleanup();
    stubFetch([readinessRoute(readiness(ok)), tasksRoute()]);
    renderCell({ gates: [] });
    expect(await screen.findByText(t.assemblyReleaseUnchecked)).toBeTruthy();
  });

  it("将已失效的通过证据标为未通过", async () => {
    stubFetch([
      readinessRoute(
        readiness({
          timeline: {
            id: "tl",
            status: "succeeded",
            effectiveStatus: "succeeded",
            stale: false,
            outputCandidateId: "out_1",
          },
        }),
      ),
      tasksRoute(),
    ]);
    renderCell({
      gates: [{ id: "g", candidateId: "out_1", status: "pass", applicability: "stale" }],
    });
    expect(await screen.findByText(t.assemblyReleaseFail)).toBeTruthy();
    expect(screen.queryByText(t.assemblyReleasePass)).toBeNull();
  });

  it("过期：给「重新装配」", async () => {
    stubFetch([
      readinessRoute(
        readiness({
          timeline: {
            id: "tl",
            status: "succeeded",
            effectiveStatus: "stale",
            stale: true,
            outputCandidateId: "out_1",
          },
        }),
      ),
      tasksRoute(),
    ]);
    renderCell();
    expect(await screen.findByText(t.assemblyStatus_stale)).toBeTruthy();
    expect(screen.getByRole("button", { name: t.assemblyReassemble })).toBeTruthy();
  });

  it("失败：回显最近一次装配任务的失败原因（白话），可重新装配", async () => {
    stubFetch([
      readinessRoute(
        readiness({
          timeline: {
            id: "tl",
            status: "failed",
            effectiveStatus: "failed",
            stale: false,
            outputCandidateId: null,
          },
        }),
      ),
      tasksRoute([
        {
          id: "t1",
          type: "delivery_assembly",
          state: "failed",
          createdAt: 4,
          failureReason: "track_master_failed",
          relatedObject: { kind: "script_episode", id: "e1" },
        },
      ]),
    ]);
    renderCell();
    expect(await screen.findByText(t.assemblyStatus_failed)).toBeTruthy();
    expect((await screen.findByRole("alert")).textContent).toContain(
      t.diagnosticCode_track_master_failed,
    );
    expect(screen.getByRole("button", { name: t.assemblyReassemble })).toBeTruthy();
  });
});

describe("AssemblyCell 错误", () => {
  it.each([
    ["assembly_blocked", 409],
    ["stale_selection", 400],
  ] as const)("装配请求返回 %s 以白话展示", async (code, status) => {
    stubFetch([
      readinessRoute(readiness()),
      tasksRoute(),
      {
        method: "POST",
        match: /\/assemble$/,
        respond: () => ({ status, json: { error: code } }),
      },
    ]);
    renderCell();
    fireEvent.click(await screen.findByRole("button", { name: t.assemblyAction }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(dict[`diagnosticCode_${code}`]);
  });

  it.each(["zh", "ja"] as const)("%s 界面文案本地化", async (locale) => {
    state.locale = locale;
    stubFetch([readinessRoute(readiness()), tasksRoute()]);
    renderCell();
    expect(await screen.findByText(DICTIONARIES[locale].assemblyStatus_unassembled)).toBeTruthy();
    expect(screen.getByRole("button", { name: DICTIONARIES[locale].assemblyAction })).toBeTruthy();
  });
});

describe("AssembleAllBar", () => {
  it("两个画幅各发一次 assemble-all，并汇总入队 / 阻断 / 已最新", async () => {
    const { calls } = stubFetch([
      {
        method: "POST",
        match: /\/delivery\/assemble-all$/,
        respond: (call) => ({
          status: 202,
          json:
            (call.json as { aspect: string }).aspect === "9:16"
              ? {
                  submitted: [{ episodeId: "e1", taskId: "t", reused: false }],
                  blocked: [],
                  upToDate: ["e2"],
                }
              : {
                  submitted: [],
                  blocked: [{ episodeId: "e1", draftOnly: false, episodeBlockers: [], tracks: [] }],
                  upToDate: [],
                },
        }),
      },
    ]);
    renderWithClient(
      <AssembleAllBar projectId="prj_1" locale="en" draft={false} onDraftChange={() => {}} />,
    );
    fireEvent.click(screen.getByRole("button", { name: t.assemblyAllAction }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls.map((call) => (call.json as { aspect: string }).aspect).sort()).toEqual([
      "16:9",
      "9:16",
    ]);
    expect(calls[0]?.json).toMatchObject({ locale: "en", draft: false });
    expect(
      await screen.findByText(
        t.assemblyAllSummary
          .replace("{submitted}", "1")
          .replace("{blocked}", "1")
          .replace("{upToDate}", "1"),
      ),
    ).toBeTruthy();
  });

  it("草稿开关与说明：草稿永不进合集与导出", () => {
    stubFetch([]);
    const onDraftChange = vi.fn();
    renderWithClient(
      <AssembleAllBar projectId="prj_1" locale="en" draft={false} onDraftChange={onDraftChange} />,
    );
    expect(screen.getByText(t.assemblyDraftNote)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(t.assemblyDraftToggle));
    expect(onDraftChange).toHaveBeenCalledWith(true);
  });

  it("服务端错误以白话展示：invalid_input 已登记，出专文而不是通用兜底（2026-10-12 登记）", async () => {
    stubFetch([
      {
        method: "POST",
        match: /\/assemble-all$/,
        respond: () => ({ status: 400, json: { error: "invalid_input" } }),
      },
    ]);
    renderWithClient(
      <AssembleAllBar projectId="prj_1" locale="en" draft={false} onDraftChange={() => {}} />,
    );
    fireEvent.click(screen.getByRole("button", { name: t.assemblyAllAction }));
    expect((await screen.findByRole("alert")).textContent).toBe(t.errInvalidInput);
  });
});

describe("SeriesCompilationPanel", () => {
  const episodes = [
    { id: "e1", name: "Episode One", episode: 1 },
    { id: "e2", name: "Episode Two", episode: 2 },
    { id: "e3", name: "Episode Three", episode: 3 },
  ];
  const row = {
    id: "cmp1",
    compilationKey: "series:9:16:en",
    aspectRatio: "9:16",
    locale: "en",
    status: "preview",
    updatedAt: 1,
  };
  const snapshot = (overrides: Record<string, unknown> = {}, members = [0, 1]) => ({
    compilation: { ...row, taskId: null, outputCandidateId: null, errorCode: null, ...overrides },
    members: members.map((index) => ({
      id: `m${index}`,
      ord: index,
      scriptEpisodeId: episodes[index]?.id,
      timelineId: `tl${index}`,
      outputCandidateId: `out${index}`,
    })),
    effectiveStatus: (overrides.status as string) ?? "preview",
    stale: false,
    staleReason: null,
  });
  const listRoute = (rows: unknown[]) =>
    ({
      match: /\/delivery\/compilations$/,
      respond: () => ({ json: { compilations: rows } }),
    }) satisfies FetchRoute;
  const snapRoute = (body: unknown) =>
    ({
      match: /\/delivery\/compilations\/cmp1$/,
      respond: () => ({ json: body }),
    }) satisfies FetchRoute;
  const ready = (episodeId: string) =>
    ({
      match: new RegExp(`/episodes/${episodeId}/readiness\\?`),
      respond: () => ({
        json: readiness({
          timeline: {
            id: `tl-${episodeId}`,
            status: "succeeded",
            effectiveStatus: "succeeded",
            stale: false,
            outputCandidateId: "o",
          },
        }),
      }),
    }) satisfies FetchRoute;

  function renderPanel() {
    return renderWithClient(
      <SeriesCompilationPanel projectId="prj_1" locale="en" episodes={episodes} />,
    );
  }

  it("没有合集：说明过渡与草稿规则，并给创建按钮（按画幅）", async () => {
    const { calls } = stubFetch([
      listRoute([]),
      {
        method: "POST",
        match: /\/delivery\/compilations$/,
        respond: () => ({ status: 201, json: snapshot() }),
      },
    ]);
    renderPanel();
    expect(await screen.findByText(t.seriesTransitionNote)).toBeTruthy();
    expect(screen.getByText(t.seriesIntro)).toBeTruthy();
    fireEvent.click(
      (await screen.findAllByRole("button", { name: t.seriesCreate }))[0] as HTMLElement,
    );
    await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
    expect(calls.find((call) => call.method === "POST")?.json).toEqual({
      aspect: "9:16",
      locale: "en",
    });
  });

  it("成员按顺序列出，缺的集单独提示；启动发 start", async () => {
    const { calls } = stubFetch([
      listRoute([row]),
      snapRoute(snapshot()),
      ready("e3"),
      {
        method: "POST",
        match: /\/cmp1\/start$/,
        respond: () => ({ status: 202, json: { taskIds: ["t"] } }),
      },
    ]);
    renderPanel();
    const members = await screen.findByTestId("series-members-9:16");
    const names = within(members)
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(names[0]).toContain("Episode One");
    expect(names[1]).toContain("Episode Two");
    expect(screen.getByText(t.seriesMissingTitle)).toBeTruthy();
    expect(
      within(screen.getByTestId("series-missing-9:16")).getByText(/Episode Three/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: t.seriesStart }));
    await waitFor(() => expect(calls.some((call) => call.url.endsWith("/cmp1/start"))).toBe(true));
  });

  it("series_blocked 点名缺的集；compilation_stale 给白话", async () => {
    stubFetch([
      listRoute([row]),
      snapRoute(snapshot()),
      ready("e3"),
      {
        method: "POST",
        match: /\/start$/,
        respond: () => ({
          status: 409,
          json: { error: "series_blocked", missingEpisodeIds: ["e3"] },
        }),
      },
    ]);
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: t.seriesStart }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(t.diagnosticCode_series_blocked);
    expect(alert.textContent).toContain("Episode Three");
    cleanup();
    stubFetch([
      listRoute([row]),
      snapRoute(snapshot()),
      ready("e3"),
      {
        method: "POST",
        match: /\/start$/,
        respond: () => ({ status: 409, json: { error: "compilation_stale" } }),
      },
    ]);
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: t.seriesStart }));
    expect((await screen.findByRole("alert")).textContent).toBe(t.diagnosticCode_compilation_stale);
  });

  it("重排发 PUT members；移除发 DELETE", async () => {
    const { calls } = stubFetch([
      listRoute([row]),
      snapRoute(snapshot()),
      ready("e3"),
      { method: "PUT", match: /\/members$/, respond: () => ({ json: snapshot() }) },
      { method: "DELETE", match: /\/members\/e1$/, respond: () => ({ json: snapshot() }) },
    ]);
    renderPanel();
    await screen.findByTestId("series-members-9:16");
    fireEvent.click(screen.getAllByRole("button", { name: t.seriesMemberDown })[0] as HTMLElement);
    await waitFor(() => expect(calls.some((call) => call.method === "PUT")).toBe(true));
    expect(calls.find((call) => call.method === "PUT")?.json).toEqual({ episodeIds: ["e2", "e1"] });
    fireEvent.click(
      screen.getAllByRole("button", { name: t.seriesMemberRemove })[0] as HTMLElement,
    );
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE")).toBe(true));
  });

  it("追加缺的集：用该集当前成功成片的时间线", async () => {
    const { calls } = stubFetch([
      listRoute([row]),
      snapRoute(snapshot()),
      ready("e3"),
      { method: "POST", match: /\/members$/, respond: () => ({ json: snapshot({}, [0, 1, 2]) }) },
    ]);
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: t.seriesAddEpisode }));
    await waitFor(() => expect(calls.some((call) => call.method === "POST")).toBe(true));
    expect(calls.find((call) => call.method === "POST")?.json).toEqual({
      scriptEpisodeId: "e3",
      timelineId: "tl-e3",
    });
  });

  it("运行中可取消且不能改成员；失败可重试；删除先于重建", async () => {
    stubFetch([
      listRoute([{ ...row, status: "running" }]),
      snapRoute(snapshot({ status: "running" })),
      ready("e3"),
    ]);
    renderPanel();
    expect(await screen.findByRole("button", { name: t.seriesCancel })).toBeTruthy();
    expect(screen.queryByRole("button", { name: t.seriesStart })).toBeNull();
    expect(screen.queryByRole("button", { name: t.seriesMemberRemove })).toBeNull();
    cleanup();
    const { calls } = stubFetch([
      listRoute([{ ...row, status: "failed" }]),
      snapRoute(snapshot({ status: "failed", errorCode: "track_master_failed" })),
      ready("e3"),
      {
        method: "POST",
        match: /\/retry$/,
        respond: () => ({ status: 202, json: { taskIds: ["t"] } }),
      },
    ]);
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: t.seriesRetry }));
    await waitFor(() => expect(calls.some((call) => call.url.endsWith("/retry"))).toBe(true));
  });

  it("成功的合集显示状态；过期的合集提示删除后重建", async () => {
    stubFetch([
      listRoute([{ ...row, status: "succeeded" }]),
      snapRoute({
        ...snapshot({ status: "succeeded" }),
        effectiveStatus: "stale",
        stale: true,
        staleReason: "member_changed",
      }),
      ready("e3"),
    ]);
    renderPanel();
    expect(await screen.findByText(t.seriesStaleHint)).toBeTruthy();
    expect(screen.getByRole("button", { name: t.seriesDelete })).toBeTruthy();
  });
});
