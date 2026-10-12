/**
 * 音色库 / 音效库 dom 测试的共用夹具：假 `fetch` 路由表、查询客户端包装、原生 dialog 的 jsdom 垫片与行数据工厂。
 *
 * 只给测试用；不进产物，也不被设计系统源码守卫扫描（`__fixtures__` 目录豁免）。
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type RenderResult, render } from "@testing-library/react";
import type { ReactElement } from "react";
import { vi } from "vitest";

export interface FetchCall {
  method: string;
  url: string;
  /** JSON 请求体；multipart 时为 null。 */
  json: unknown;
  /** multipart 请求体展开后的字段（文件字段是 `File`）。 */
  form: Record<string, FormDataEntryValue> | null;
}

export interface FetchRoute {
  method?: string;
  match: RegExp;
  respond: (call: FetchCall) => { status?: number; json: unknown };
}

/** 安装假 `fetch`：按顺序匹配第一个命中的路由，未命中直接抛错让测试暴露漏配。 */
export function stubFetch(routes: FetchRoute[]) {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      let json: unknown = null;
      let form: Record<string, FormDataEntryValue> | null = null;
      if (init?.body instanceof FormData) form = Object.fromEntries(init.body.entries());
      else if (typeof init?.body === "string") json = JSON.parse(init.body);
      const call: FetchCall = { method, url, json, form };
      calls.push(call);
      const route = routes.find(
        (candidate) =>
          (candidate.method ?? "GET").toUpperCase() === method && candidate.match.test(url),
      );
      if (!route) throw new Error(`unexpected fetch ${method} ${url}`);
      const result = route.respond(call);
      const status = result.status ?? 200;
      return new Response(JSON.stringify(result.json), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
  return { calls };
}

export function renderWithClient(ui: ReactElement): RenderResult {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

/** jsdom 不实现原生模态；只模拟 open / close 与 close 事件。 */
export function polyfillDialog() {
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
}

export function voiceProfile(overrides: Record<string, unknown> = {}) {
  return {
    id: "vp_1",
    projectId: "prj_1",
    name: "Lin Wan voice",
    sourceKind: "designed",
    state: "ready",
    anchorMediaVersionId: "mv_1",
    anchorTranscript: "",
    language: "Chinese",
    gender: "female",
    ageHint: "",
    styleHint: "",
    designInstructions: "warm",
    sourceTtsModel: null,
    sourceVoiceId: null,
    consent: { kind: "synthetic" },
    qa: null,
    createdAt: 1,
    updatedAt: 1,
    anchorPath: "storage/audio/anchor-1.wav",
    boundAssetId: null,
    locked: false,
    isNarrator: false,
    assetId: null,
    candidates: [],
    ...overrides,
  };
}

export function voiceCandidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "mc_1",
    kind: "anchor",
    filePath: "storage/audio/cand-1.wav",
    state: "succeeded",
    errorReason: null,
    language: "Chinese",
    qa: null,
    createdAt: 1,
    ...overrides,
  };
}

export function soundEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: "se_1",
    projectId: "prj_1",
    mediaVersionId: "mv_s1",
    layer: "ambient",
    category: "amb.room_tone",
    tags: [],
    title: "",
    titleKey: "soundRecipe.room_tone_basement",
    durationMs: 24000,
    loopable: true,
    loopStartMs: 0,
    loopEndMs: 24000,
    integratedLufs: -28,
    truePeakDb: -3,
    sampleRateHz: 48000,
    channels: 1,
    source: "procedural",
    recipeId: "room_tone_basement",
    recipeVersion: 1,
    modelInfo: null,
    license: { kind: "own", declaredByUserId: "u1", declaredAt: 1 },
    qaState: "passed",
    qaReport: null,
    listeningReview: "unreviewed",
    state: "active",
    createdAt: 1,
    mediaPath: "storage/library/s1.wav",
    ...overrides,
  };
}
