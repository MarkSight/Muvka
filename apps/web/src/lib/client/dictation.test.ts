/**
 * D-813 录音前端：可用性分支、状态机、光标插入，以及 `useDictation` 的录音生命周期
 * （上限自动停止并上传、过短丢弃、取消释放音轨）。录音接口与网络都是假的，不碰真实麦克风与识别服务。
 */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DICTATION_MAX_MS,
  DICTATION_MIN_MS,
  dictationAvailability,
  dictationReducer,
  insertTextAtCursor,
  pickRecorderMime,
  useDictation,
} from "./dictation";

const okEnv = {
  isSecureContext: true,
  hasMediaDevices: true,
  hasRecorder: true,
  transcriptionAvailable: true,
};

describe("dictationAvailability", () => {
  it("环境齐全 → 可用", () => {
    expect(dictationAvailability(okEnv)).toEqual({ ok: true });
  });

  it("非安全上下文 → insecure_context（先于缺接口，说清根因）", () => {
    expect(
      dictationAvailability({ ...okEnv, isSecureContext: false, hasMediaDevices: false }),
    ).toEqual({ ok: false, reason: "insecure_context" });
  });

  it("缺录音接口或无可用容器 → unsupported", () => {
    expect(dictationAvailability({ ...okEnv, hasRecorder: false })).toEqual({
      ok: false,
      reason: "unsupported",
    });
    expect(dictationAvailability({ ...okEnv, hasMediaDevices: false })).toEqual({
      ok: false,
      reason: "unsupported",
    });
  });

  it("没有识别模型 → no_model", () => {
    expect(dictationAvailability({ ...okEnv, transcriptionAvailable: false })).toEqual({
      ok: false,
      reason: "no_model",
    });
  });
});

describe("dictationReducer", () => {
  it("正常流程：idle → 申请权限 → 录音 → 识别 → idle", () => {
    let state = dictationReducer({ kind: "idle" }, { type: "request_permission" });
    expect(state.kind).toBe("requesting_permission");
    state = dictationReducer(state, { type: "recording_started", startedAt: 5 });
    expect(state).toEqual({ kind: "recording", startedAt: 5 });
    state = dictationReducer(state, { type: "stop" });
    expect(state.kind).toBe("transcribing");
    expect(dictationReducer(state, { type: "transcribed" }).kind).toBe("idle");
  });

  it("不可用状态不被取消 / 失败事件改写，可用性恢复后回到 idle", () => {
    const blocked = { kind: "unavailable", reason: "no_model" } as const;
    expect(dictationReducer(blocked, { type: "cancel" })).toBe(blocked);
    expect(dictationReducer(blocked, { type: "fail", code: "failed" })).toBe(blocked);
    expect(dictationReducer(blocked, { type: "availability", result: { ok: true } })).toEqual({
      kind: "idle",
    });
  });

  it("录音中不被可用性刷新打断", () => {
    const recording = { kind: "recording", startedAt: 1 } as const;
    expect(
      dictationReducer(recording, {
        type: "availability",
        result: { ok: false, reason: "no_model" },
      }),
    ).toBe(recording);
  });

  it("录音态之外的 stop 与未经申请的 recording_started 都被忽略", () => {
    expect(dictationReducer({ kind: "idle" }, { type: "stop" })).toEqual({ kind: "idle" });
    expect(dictationReducer({ kind: "idle" }, { type: "recording_started", startedAt: 1 })).toEqual(
      { kind: "idle" },
    );
  });

  it("错误态可以再次申请权限，dismiss 回到 idle", () => {
    const failed = { kind: "error", code: "mic_denied" } as const;
    expect(dictationReducer(failed, { type: "request_permission" }).kind).toBe(
      "requesting_permission",
    );
    expect(dictationReducer(failed, { type: "dismiss_error" })).toEqual({ kind: "idle" });
  });
});

describe("insertTextAtCursor", () => {
  it("光标处插入，光标落在插入文本之后", () => {
    expect(insertTextAtCursor("hello world", 5, 5, ",")).toEqual({
      value: "hello, world",
      caret: 6,
    });
  });

  it("有选区则替换选区（反向选区同样处理）", () => {
    expect(insertTextAtCursor("abcdef", 4, 1, "X")).toEqual({ value: "aXef", caret: 2 });
  });
});

/** 假的 MediaRecorder：start 后可手动触发 dataavailable / stop。 */
class FakeRecorder {
  static instances: FakeRecorder[] = [];
  static isTypeSupported = (mime: string) => mime === "audio/webm;codecs=opus";
  state: "inactive" | "recording" = "inactive";
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(
    public stream: MediaStream,
    options: { mimeType: string },
  ) {
    this.mimeType = options.mimeType;
    FakeRecorder.instances.push(this);
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["audio-bytes"]) });
    // 真实实现的 stop 事件是异步派发的。
    queueMicrotask(() => this.onstop?.());
  }
}

function fakeStream() {
  const track = { stop: vi.fn() };
  return { stream: { getTracks: () => [track] } as unknown as MediaStream, track };
}

function installBrowser(getUserMedia: () => Promise<MediaStream>) {
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  Object.defineProperty(navigator, "mediaDevices", {
    value: { getUserMedia },
    configurable: true,
  });
  vi.stubGlobal("MediaRecorder", FakeRecorder);
}

let fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
let uploadReply: { status: number; body: unknown } = {
  status: 200,
  body: { text: "你好", language: null },
};

beforeEach(() => {
  FakeRecorder.instances = [];
  fetchCalls = [];
  uploadReply = { status: 200, body: { text: "你好", language: null } };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      fetchCalls.push({ url, init });
      if (url === "/api/me/speech/status") {
        return new Response(JSON.stringify({ transcription: { available: true } }));
      }
      return new Response(JSON.stringify(uploadReply.body), { status: uploadReply.status });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("pickRecorderMime", () => {
  it("取第一个浏览器支持的容器；全不支持返回 null", () => {
    vi.stubGlobal("MediaRecorder", FakeRecorder);
    expect(pickRecorderMime()).toBe("audio/webm;codecs=opus");
    vi.stubGlobal("MediaRecorder", { isTypeSupported: () => false });
    expect(pickRecorderMime()).toBeNull();
    vi.stubGlobal("MediaRecorder", undefined);
    expect(pickRecorderMime()).toBeNull();
  });
});

describe("useDictation", () => {
  it("非安全上下文：状态为 unavailable / insecure_context，start 不申请麦克风", async () => {
    const getUserMedia = vi.fn();
    installBrowser(getUserMedia);
    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    const { result } = renderHook(() => useDictation({ onText: () => {} }));
    await waitFor(() =>
      expect(result.current.state).toEqual({ kind: "unavailable", reason: "insecure_context" }),
    );
    await act(() => result.current.start());
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("没有识别模型：状态为 unavailable / no_model", async () => {
    installBrowser(vi.fn());
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ transcription: { available: false } }))),
    );
    const { result } = renderHook(() => useDictation({ onText: () => {} }));
    await waitFor(() =>
      expect(result.current.state).toEqual({ kind: "unavailable", reason: "no_model" }),
    );
  });

  it("录音 → 停止 → 上传 → 文本交给 onText，音轨已释放", async () => {
    const { stream, track } = fakeStream();
    installBrowser(async () => stream);
    const onText = vi.fn();
    const { result } = renderHook(() =>
      useDictation({ projectId: "prj_1", language: "zh", onText }),
    );
    await waitFor(() => expect(fetchCalls.length).toBeGreaterThan(0));

    vi.spyOn(Date, "now").mockReturnValue(1_000);
    await act(() => result.current.start());
    expect(result.current.state.kind).toBe("recording");
    vi.spyOn(Date, "now").mockReturnValue(1_000 + DICTATION_MIN_MS + 100);
    act(() => result.current.stop());
    await waitFor(() => expect(onText).toHaveBeenCalledWith("你好"));
    expect(track.stop).toHaveBeenCalled();
    expect(result.current.state.kind).toBe("idle");

    const upload = fetchCalls.find((call) => call.url === "/api/me/speech/dictations");
    const form = upload?.init?.body as FormData;
    expect(form.get("audio")).toBeInstanceOf(Blob);
    expect(form.get("projectId")).toBe("prj_1");
    expect(form.get("language")).toBe("zh");
  });

  it("短于下限：丢弃、不上传，报 too_short", async () => {
    const { stream, track } = fakeStream();
    installBrowser(async () => stream);
    const { result } = renderHook(() => useDictation({ onText: () => {} }));
    await waitFor(() => expect(fetchCalls.length).toBeGreaterThan(0));

    vi.spyOn(Date, "now").mockReturnValue(5_000);
    await act(() => result.current.start());
    vi.spyOn(Date, "now").mockReturnValue(5_000 + DICTATION_MIN_MS - 100);
    act(() => result.current.stop());
    await waitFor(() => expect(result.current.state).toEqual({ kind: "error", code: "too_short" }));
    expect(track.stop).toHaveBeenCalled();
    expect(fetchCalls.some((call) => call.url === "/api/me/speech/dictations")).toBe(false);
  });

  it("到上限自动停止并上传", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { stream } = fakeStream();
    installBrowser(async () => stream);
    const onText = vi.fn();
    const { result } = renderHook(() => useDictation({ onText }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(() => result.current.start());
    expect(result.current.state.kind).toBe("recording");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DICTATION_MAX_MS + 10);
    });
    expect(onText).toHaveBeenCalledWith("你好");
    expect(FakeRecorder.instances[0]?.state).toBe("inactive");
  });

  it("取消：释放音轨、丢弃录音、不上传", async () => {
    const { stream, track } = fakeStream();
    installBrowser(async () => stream);
    const { result } = renderHook(() => useDictation({ onText: () => {} }));
    await waitFor(() => expect(fetchCalls.length).toBeGreaterThan(0));
    await act(() => result.current.start());
    act(() => result.current.cancel());
    await act(async () => {
      await Promise.resolve();
    });
    expect(track.stop).toHaveBeenCalled();
    expect(result.current.state.kind).toBe("idle");
    expect(fetchCalls.some((call) => call.url === "/api/me/speech/dictations")).toBe(false);
  });

  it("卸载即取消并释放音轨", async () => {
    const { stream, track } = fakeStream();
    installBrowser(async () => stream);
    const { result, unmount } = renderHook(() => useDictation({ onText: () => {} }));
    await waitFor(() => expect(fetchCalls.length).toBeGreaterThan(0));
    await act(() => result.current.start());
    unmount();
    expect(track.stop).toHaveBeenCalled();
  });

  it.each([
    ["NotAllowedError", { kind: "error", code: "mic_denied" }],
    ["NotFoundError", { kind: "error", code: "mic_not_found" }],
    ["NotReadableError", { kind: "error", code: "mic_busy" }],
    ["SecurityError", { kind: "unavailable", reason: "policy_blocked" }],
  ])("麦克风异常 %s 映射为对应状态", async (name, expected) => {
    installBrowser(async () => {
      throw Object.assign(new Error("x"), { name });
    });
    const { result } = renderHook(() => useDictation({ onText: () => {} }));
    await waitFor(() => expect(fetchCalls.length).toBeGreaterThan(0));
    await act(() => result.current.start());
    expect(result.current.state).toEqual(expected);
  });

  it("服务端返回空文本 → empty；返回 409 无模型 → unavailable / no_model", async () => {
    const { stream } = fakeStream();
    installBrowser(async () => stream);
    const onText = vi.fn();
    const { result } = renderHook(() => useDictation({ onText }));
    await waitFor(() => expect(fetchCalls.length).toBeGreaterThan(0));

    uploadReply = { status: 200, body: { text: "   ", language: null } };
    vi.spyOn(Date, "now").mockReturnValue(10_000);
    await act(() => result.current.start());
    vi.spyOn(Date, "now").mockReturnValue(10_000 + DICTATION_MIN_MS + 100);
    act(() => result.current.stop());
    await waitFor(() => expect(result.current.state).toEqual({ kind: "error", code: "empty" }));
    expect(onText).not.toHaveBeenCalled();

    uploadReply = { status: 409, body: { error: "transcription_provider_missing" } };
    vi.spyOn(Date, "now").mockReturnValue(20_000);
    await act(() => result.current.start());
    vi.spyOn(Date, "now").mockReturnValue(20_000 + DICTATION_MIN_MS + 100);
    act(() => result.current.stop());
    await waitFor(() =>
      expect(result.current.state).toEqual({ kind: "unavailable", reason: "no_model" }),
    );
  });
});
