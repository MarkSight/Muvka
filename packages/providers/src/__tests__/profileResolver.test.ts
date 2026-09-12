import type { GenerationCapabilityProfile, GenerationRecipe } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { resolveGenerationProfile } from "../profileResolver.js";

type VideoRecipe = Extract<GenerationRecipe, { modality: "video" }>;

const mode = {
  mode: "text" as const,
  endpoint: "/video",
  inputs: [],
  maxMixedInputs: 0,
  aspect: { kind: "fixed" as const, values: ["16:9"] },
  resolutionDurations: [{ resolution: "768p", durationsSec: [8] }],
  audioOutput: "always" as const,
  frameRatePolicies: ["24fps" as const],
  economyMode: false,
};

function profile(providerId: string, modelName: string): GenerationCapabilityProfile {
  return {
    providerId,
    modelName,
    profileVersion: "v1",
    modality: "video",
    channel: "cloud",
    modes: [structuredClone(mode)],
    responseContract: "video-v1",
  };
}

function recipe(selection: VideoRecipe["selection"] = { policy: "auto" }): VideoRecipe {
  return {
    modality: "video",
    mode: "text",
    prompt: { text: "A slow camera move" },
    inputs: [],
    output: {
      video: {
        durationSec: 8,
        aspect: "16:9",
        resolution: "768p",
        frameRatePolicy: "24fps",
        audioIntent: "native",
        format: "mp4",
      },
    },
    controls: { promptEnhancement: true },
    selection,
  };
}

const connected = (providerId: string, qualityScore = 0, costScore = 0, speedScore = 0) => ({
  providerId,
  state: "connected" as const,
  qualityScore,
  costScore,
  speedScore,
});

describe("resolveGenerationProfile", () => {
  it("prefers a capable connected MiniMax H3 for auto video", () => {
    const result = resolveGenerationProfile({
      recipe: recipe(),
      profiles: [profile("vidu", "viduq3-pro"), profile("minimax", "MiniMax-H3")],
      availability: [connected("vidu", 100), connected("minimax", 1)],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.chosen.profile.modelName).toBe("MiniMax-H3");
    expect(result.trace.at(-1)?.reasons).toContain("minimax_h3_video_preference");
  });

  it("never lets the MiniMax preference bypass hard capability filtering", () => {
    const incompatible = profile("minimax", "MiniMax-H3");
    incompatible.modes[0]!.resolutionDurations = [{ resolution: "2k", durationsSec: [4] }];
    const result = resolveGenerationProfile({
      recipe: recipe(),
      profiles: [incompatible, profile("vidu", "viduq3-pro")],
      availability: [connected("minimax"), connected("vidu")],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.chosen.profile.providerId).toBe("vidu");
    expect(result.trace).toContainEqual(
      expect.objectContaining({
        profileRef: "minimax:MiniMax-H3:v1",
        stage: "capability",
        outcome: "rejected",
      }),
    );
  });

  it("honours a legal user pin and rejects all non-pinned candidates", () => {
    const result = resolveGenerationProfile({
      recipe: recipe({ policy: "pinned", providerId: "vidu", modelName: "viduq3-pro" }),
      profiles: [profile("minimax", "MiniMax-H3"), profile("vidu", "viduq3-pro")],
      availability: [connected("minimax"), connected("vidu")],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.chosen.profile.providerId).toBe("vidu");
    expect(result.trace).toContainEqual(
      expect.objectContaining({
        profileRef: "minimax:MiniMax-H3:v1",
        stage: "pin",
        outcome: "rejected",
      }),
    );
  });

  it("returns no choice when a pin is unavailable instead of silently falling back", () => {
    const result = resolveGenerationProfile({
      recipe: recipe({ policy: "pinned", providerId: "vidu", modelName: "viduq3-pro" }),
      profiles: [profile("minimax", "MiniMax-H3"), profile("vidu", "viduq3-pro")],
      availability: [
        connected("minimax"),
        { providerId: "vidu", state: "unavailable", qualityScore: 0, costScore: 0, speedScore: 0 },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.trace).toContainEqual(
      expect.objectContaining({
        profileRef: "vidu:viduq3-pro:v1",
        stage: "availability",
        outcome: "rejected",
      }),
    );
  });

  it("ranks non-H3 candidates by health, quality, cost, speed and stable id", () => {
    const profiles = [profile("a", "video"), profile("b", "video"), profile("c", "video")];
    const result = resolveGenerationProfile({
      recipe: recipe(),
      profiles,
      availability: [
        connected("a", 10, 9, 10),
        connected("b", 10, 2, 1),
        { ...connected("c", 100, 0, 100), state: "degraded" as const },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.chosen.profile.providerId).toBe("b");
    expect(result.alternatives.map((entry) => entry.profile.providerId)).toEqual(["a", "c"]);
  });

  it("is deterministic and explains missing connections and capability conflicts", () => {
    const input = {
      recipe: recipe(),
      profiles: [profile("missing", "video"), profile("bad", "video")],
      availability: [connected("bad")],
    };
    input.profiles[1]!.modes[0]!.audioOutput = "none";
    const first = resolveGenerationProfile(input);
    const second = resolveGenerationProfile(input);
    expect(first).toEqual(second);
    expect(first.ok).toBe(false);
    expect(first.trace).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          profileRef: "missing:video:v1",
          reasons: ["provider_connection_missing"],
        }),
        expect.objectContaining({
          profileRef: "bad:video:v1",
          reasons: ["audio_output_unsupported"],
        }),
      ]),
    );
  });
});
