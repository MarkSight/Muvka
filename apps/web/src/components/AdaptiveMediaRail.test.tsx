import { fireEvent, render } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { describe, expect, it } from "vitest";
import { AdaptiveMediaRail } from "./AdaptiveMediaRail";

describe("adaptive asset media rail", () => {
  it("uses actual image pixels after load and keeps the full portrait in a bounded rail", () => {
    const { container } = render(
      <AdaptiveMediaRail projectId="p" src="portrait.png" kind="image" ratio="16:9" />,
    );
    const rail = container.querySelector(".asset-preview-rail") as HTMLElement;
    const image = container.querySelector("img") as HTMLImageElement;
    expect(rail.style.width).toBe("min(42%, 32rem)");
    Object.defineProperties(image, {
      naturalWidth: { value: 900 },
      naturalHeight: { value: 1600 },
    });
    fireEvent.load(image);
    expect(rail.style.width).toBe("min(42%, 10.125rem)");
    expect(rail.querySelector("img")?.className).toContain("object-contain");
  });

  it("labels the badge with a caller-provided text instead of the measured pixel ratio (F-076)", () => {
    const { container } = render(
      <AdaptiveMediaRail
        projectId="p"
        src="sheet.png"
        kind="image"
        ratio="16:9"
        state="succeeded"
        ratioLabel="Design sheet 16:9"
      />,
    );
    const image = container.querySelector("img") as HTMLImageElement;
    Object.defineProperties(image, {
      naturalWidth: { value: 1280 },
      naturalHeight: { value: 720 },
    });
    fireEvent.load(image);
    const badge = container.querySelector('[data-overlay="top-left"]') as HTMLElement;
    expect(badge).toHaveTextContent("Design sheet 16:9");
    expect(badge).not.toHaveTextContent("1280:720");
  });

  it("shows a skeleton until the image has loaded instead of a bare black frame (F-075)", () => {
    const { container } = render(
      <AdaptiveMediaRail
        projectId="p"
        src="sheet.png"
        kind="image"
        ratio="16:9"
        state="succeeded"
      />,
    );
    expect(container.querySelector('[data-testid="media-skeleton"]')).not.toBeNull();
    fireEvent.load(container.querySelector("img") as HTMLImageElement);
    expect(container.querySelector('[data-testid="media-skeleton"]')).toBeNull();
  });
});
