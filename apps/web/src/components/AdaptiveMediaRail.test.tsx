import { fireEvent, render } from "@testing-library/react";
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
});
