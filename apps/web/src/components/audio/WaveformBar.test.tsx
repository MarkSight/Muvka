import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { WaveformBar } from "./WaveformBar";

describe("WaveformBar", () => {
  it("renders SVG waveform bars when peaks are provided", () => {
    const peaks = [-40, 50, -30, 80, -20, 40, -60, 70];
    const { container } = render(
      <WaveformBar peaks={peaks} durationMs={4000} currentTimeMs={1000} />,
    );

    const svg = container.querySelector("svg");
    expect(svg).toBeTruthy();
    expect(svg?.getAttribute("data-waveform")).toBe("true");
    const rects = container.querySelectorAll("rect");
    expect(rects.length).toBeGreaterThan(0);
  });

  it("handles keyboard arrows for step adjustments (10ms and 100ms with Shift)", () => {
    const onClipChange = vi.fn();
    render(
      <WaveformBar
        peaks={[-50, 50, -50, 50]}
        durationMs={3000}
        clipStartMs={200}
        clipEndMs={2000}
        onClipChange={onClipChange}
      />,
    );

    const startHandle = screen.getByRole("slider", { name: /start|left/i });
    startHandle.focus();

    // ArrowRight steps by +10ms
    fireEvent.keyDown(startHandle, { key: "ArrowRight" });
    expect(onClipChange).toHaveBeenCalledWith(210, 2000);

    // Shift + ArrowRight steps by +100ms
    fireEvent.keyDown(startHandle, { key: "ArrowRight", shiftKey: true });
    expect(onClipChange).toHaveBeenCalledWith(300, 2000);

    // ArrowLeft steps by -10ms
    fireEvent.keyDown(startHandle, { key: "ArrowLeft" });
    expect(onClipChange).toHaveBeenCalledWith(190, 2000);
  });

  it("falls back to native audio element and disables dragging when peaks fail", () => {
    const onClipChange = vi.fn();
    const { container } = render(
      <WaveformBar
        peaks={null}
        peaksFailed={true}
        audioSrc="/media/audio.wav"
        durationMs={3000}
        clipStartMs={0}
        clipEndMs={3000}
        onClipChange={onClipChange}
      />,
    );

    // When peaks failed, renders native audio element
    const audio = container.querySelector("audio");
    expect(audio).toBeTruthy();
    expect(audio?.getAttribute("controls")).toBeDefined();

    // Sliders / drag handles should not be rendered
    expect(container.querySelector('[role="slider"]')).toBeNull();
  });
});
