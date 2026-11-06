/**
 * D-813 `DictationButton`：图标按钮有本地化 aria-label 与 Tip；录音态显示已用时与 aria-pressed；
 * 禁用时 Tip 写明原因；识别结果交给 `onText`（调用方插入光标处，按钮自身不提交任何表单）。
 * `useDictation` 在此被替换成可控桩，状态机与录音细节由 `dictation.test.ts` 覆盖。
 */
import "@testing-library/jest-dom/vitest";
import type { DictationState } from "@/lib/client/dictation";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  state: { kind: "idle" } as DictationState,
  start: vi.fn(async () => {}),
  stop: vi.fn(),
  cancel: vi.fn(),
  dismissError: vi.fn(),
  captured: null as null | { onText: (text: string) => void; language?: string },
}));

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: "en", t: DICTIONARIES.en }) };
});
vi.mock("@/lib/client/dictation", () => ({
  useDictation: (input: { onText: (text: string) => void; language?: string }) => {
    harness.captured = input;
    return {
      state: harness.state,
      start: harness.start,
      stop: harness.stop,
      cancel: harness.cancel,
      dismissError: harness.dismissError,
    };
  },
}));

import { DictationButton } from "./DictationButton";

const t = DICTIONARIES.en;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  harness.state = { kind: "idle" };
  vi.clearAllMocks();
});

describe("DictationButton", () => {
  it("空闲：有本地化 aria-label 与 Tip（title），点击开始录音，aria-pressed=false", () => {
    render(<DictationButton onText={() => {}} />);
    const button = screen.getByRole("button", { name: t.dictationStart });
    expect(button).toHaveAttribute("title", t.dictationStart);
    expect(button).toHaveAttribute("aria-pressed", "false");
    expect(button).toBeEnabled();
    expect(button).toHaveClass("select-none");
    fireEvent.click(button);
    expect(harness.start).toHaveBeenCalledTimes(1);
  });

  it("录音中：显示已用时、aria-pressed=true、播报「正在录音」，点击停止并识别", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    harness.state = { kind: "recording", startedAt: 100_000 - 12_000 };
    render(<DictationButton onText={() => {}} />);
    const button = screen.getByRole("button", { name: t.dictationStop });
    expect(button).toHaveAttribute("aria-pressed", "true");
    expect(button).toHaveAttribute("title", t.dictationStop);
    expect(screen.getByText("0:12")).toBeInTheDocument();
    expect(screen.getByText(t.dictationRecording)).toBeInTheDocument();
    fireEvent.click(button);
    expect(harness.stop).toHaveBeenCalledTimes(1);
    expect(harness.start).not.toHaveBeenCalled();
  });

  it("录音中 Esc 取消并丢弃；非录音态 Esc 不触发取消", () => {
    harness.state = { kind: "recording", startedAt: Date.now() };
    const view = render(<DictationButton onText={() => {}} />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(harness.cancel).toHaveBeenCalledTimes(1);
    view.unmount();
    harness.state = { kind: "idle" };
    render(<DictationButton onText={() => {}} />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(harness.cancel).toHaveBeenCalledTimes(1);
  });

  it("识别中：按钮禁用并显示「识别中…」", () => {
    harness.state = { kind: "transcribing" };
    render(<DictationButton onText={() => {}} />);
    const button = screen.getByRole("button", { name: t.dictationTranscribing });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
  });

  it.each([
    ["insecure_context", t.dictationInsecureContext],
    ["unsupported", t.dictationUnsupported],
    ["no_model", t.dictationNoModel],
    ["policy_blocked", t.dictationPolicyBlocked],
  ] as const)("不可用 %s：禁用，aria-label 与 Tip 写明原因", (reason, text) => {
    harness.state = { kind: "unavailable", reason };
    render(<DictationButton onText={() => {}} />);
    const button = screen.getByRole("button", { name: text });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", text);
    fireEvent.click(button);
    expect(harness.start).not.toHaveBeenCalled();
  });

  it("出错：内联 alert 显示可行动文案，5 秒后自动收起", () => {
    vi.useFakeTimers();
    harness.state = { kind: "error", code: "mic_denied" };
    render(<DictationButton onText={() => {}} />);
    expect(screen.getByRole("alert")).toHaveTextContent(t.dictationMicDenied);
    expect(screen.getByRole("alert")).toHaveClass("text-12");
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(harness.dismissError).toHaveBeenCalledTimes(1);
  });

  it("识别结果原样交给 onText；按钮是 type=button，不会提交所在表单", () => {
    const onText = vi.fn();
    const onSubmit = vi.fn((event: { preventDefault(): void }) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <DictationButton onText={onText} projectId="prj_1" />
      </form>,
    );
    harness.captured?.onText("口述内容");
    expect(onText).toHaveBeenCalledWith("口述内容");
    fireEvent.click(screen.getByRole("button", { name: t.dictationStart }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(harness.captured?.language).toBe("en");
  });
});
