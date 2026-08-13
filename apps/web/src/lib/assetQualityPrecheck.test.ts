import { AssetReferencePanel } from "@/components/assets/AssetReferencePanel";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PRECHECK_BACKGROUND_COMPLEXITY_THRESHOLD,
  PRECHECK_MIN_EDGE_PX,
  analyzeBackgroundComplexity,
  analyzeClarity,
  precheckAssetImage,
  precheckWarningKeys,
} from "./client/assetQualityPrecheck";

const en = DICTIONARIES.en;

/** vitest runs in the node environment, so ImageData is not a global. The
 * heuristics only read `data`/`width`/`height`, so a plain object suffices. */
function imageData(width: number, height: number, fill: (i: number) => number): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = fill(i);
    data[i + 1] = fill(i);
    data[i + 2] = fill(i);
    data[i + 3] = 255;
  }
  return { data, width, height } as unknown as ImageData;
}

const solid = (w: number, h: number, luminance: number) => imageData(w, h, () => luminance);
/** Full-contrast checkerboard: the highest-variance pattern possible. */
const checkerboard = (w: number, h: number) =>
  imageData(w, h, (i) => ((i / 4) % 2 === 0 ? 255 : 0));

describe("assetQualityPrecheck (D-022)", () => {
  it("null (decode failure) → overall undetected, never a false 'bad image'", () => {
    const result = precheckAssetImage(null);
    expect(result.overall).toBe("undetected");
    expect(result.backgroundComplexity.level).toBe("undetected");
    expect(result.clarity.level).toBe("undetected");
    expect(result.occlusion.level).toBe("undetected");
  });

  it("flat background → background complexity passes", () => {
    const result = analyzeBackgroundComplexity(solid(512, 512, 128));
    expect(result.estimatedComplexity).toBeLessThan(PRECHECK_BACKGROUND_COMPLEXITY_THRESHOLD);
    expect(result.level).toBe("pass");
  });

  it("full-contrast pattern → background complexity warns", () => {
    const result = analyzeBackgroundComplexity(checkerboard(512, 512));
    // max possible normalized variance is 0.25; the 0.15 threshold must catch it
    expect(result.estimatedComplexity).toBeGreaterThan(PRECHECK_BACKGROUND_COMPLEXITY_THRESHOLD);
    expect(result.level).toBe("warn");
  });

  it("large image → clarity passes", () => {
    const result = analyzeClarity(1024, 768);
    expect(result.shortestEdgePx).toBe(768);
    expect(result.level).toBe("pass");
  });

  it("small image → clarity warns below the min edge", () => {
    const result = analyzeClarity(64, 64);
    expect(result.shortestEdgePx).toBeLessThan(PRECHECK_MIN_EDGE_PX);
    expect(result.level).toBe("warn");
  });

  it("occlusion is always undetected (no reliable client capability)", () => {
    expect(precheckAssetImage(solid(512, 512, 128)).occlusion.level).toBe("undetected");
    expect(precheckAssetImage(null).occlusion.level).toBe("undetected");
  });

  it("overall warn when background complexity warns", () => {
    const result = precheckAssetImage(checkerboard(512, 512));
    expect(result.overall).toBe("warn");
  });

  it("overall pass when bg+clarity both pass", () => {
    const result = precheckAssetImage(solid(1024, 768, 128));
    expect(result.overall).toBe("pass");
  });
});

describe("precheckWarningKeys UI decider (D-023)", () => {
  it("pass → no warning lines", () => {
    expect(precheckWarningKeys(precheckAssetImage(solid(1024, 768, 128)))).toEqual([]);
  });

  it("undetected → only the not-detected line", () => {
    expect(precheckWarningKeys(precheckAssetImage(null))).toEqual(["precheckUndetected"]);
  });

  it("background warn → busy-background line + not-detected", () => {
    const result = precheckAssetImage(checkerboard(1024, 1024));
    expect(precheckWarningKeys(result)).toEqual([
      "precheckBackgroundComplexity",
      "precheckUndetected",
    ]);
  });

  it("clarity warn → low-resolution line + not-detected", () => {
    const result = precheckAssetImage(solid(64, 64, 128));
    expect(precheckWarningKeys(result)).toEqual(["precheckLowResolution", "precheckUndetected"]);
  });

  it("both warn → both lines + not-detected", () => {
    const result = precheckAssetImage(checkerboard(64, 64));
    expect(precheckWarningKeys(result)).toEqual([
      "precheckBackgroundComplexity",
      "precheckLowResolution",
      "precheckUndetected",
    ]);
  });
});

const mocks = vi.hoisted(() => ({
  useQuery: vi.fn(),
  useMutation: vi.fn(),
  push: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: mocks.useQuery,
  useMutation: mocks.useMutation,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/lib/i18n/provider", () => ({ useI18n: () => ({ t: en }) }));

function renderRescuePanel() {
  return renderToStaticMarkup(
    createElement(AssetReferencePanel, {
      projectId: "prj_1",
      assetId: "A1",
      assetKind: "asset",
      onClose: () => {},
    }),
  );
}

describe("rescue entry (D-024)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.useQuery.mockReturnValue({ isLoading: true, isError: false, data: undefined });
    mocks.useMutation.mockReturnValue({ isPending: false, isError: false, mutate: vi.fn() });
  });

  it("renders the rescue section with regenerate + three not-provided layers", () => {
    const html = renderRescuePanel();
    expect(html).toContain(en.rescueTitle);
    expect(html).toContain(en.rescueRegenerateWithReference);
    expect(html).toContain(en.rescueInpaint);
    expect(html).toContain(en.rescueFaceSwap);
    expect(html).toContain(en.rescueUpscale);
    expect(html).toContain(en.rescueNotProvided);
  });

  it("while regenerating shows the in-progress label", () => {
    mocks.useMutation.mockReturnValue({ isPending: true, isError: false, mutate: vi.fn() });
    const html = renderRescuePanel();
    expect(html).toContain(en.generating);
    expect(html).not.toContain(en.rescueRegenerateWithReference);
  });
});
