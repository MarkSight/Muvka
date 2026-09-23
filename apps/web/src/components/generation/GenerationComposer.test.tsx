import type {
  GenerationCapabilityConflict,
  GenerationInputRole,
  GenerationRecipe,
  GenerationRecipeInput,
} from "@markartland/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { GenerationComposer, type GenerationComposerProps } from "./GenerationComposer";
import type { UiCapabilityProjection } from "./creationComposerModel";

/* D-009/D-016/D-017：capability 驱动渲染、音频三态、冲突与确认移除、防双击、真实控件。 */

type VideoRecipe = Extract<GenerationRecipe, { modality: "video" }>;
type ImageRecipe = Extract<GenerationRecipe, { modality: "image" }>;

const IMAGE_PROJECTION: UiCapabilityProjection = {
  profileRef: "prov_img:ModelI:1",
  providerId: "prov_img",
  modelName: "ModelI",
  modality: "image",
  modes: [
    {
      mode: "text",
      inputRoles: [],
      maxMixedInputs: 0,
      aspect: { kind: "fixed", values: ["1:1", "16:9"] },
      resolutionDurations: [{ resolution: "1024x1024", durationsSec: [1] }],
      audioOutput: "none",
      frameRatePolicies: ["provider_native"],
      economyMode: false,
    },
  ],
};

const VIDEO_PROJECTION: UiCapabilityProjection = {
  profileRef: "prov_video:ModelV:1",
  providerId: "prov_video",
  modelName: "ModelV",
  modality: "video",
  modes: [
    {
      mode: "text",
      inputRoles: [],
      maxMixedInputs: 0,
      aspect: { kind: "fixed", values: ["16:9"] },
      resolutionDurations: [{ resolution: "768p", durationsSec: [4, 6, 8] }],
      audioOutput: "always",
      frameRatePolicies: ["provider_native"],
      economyMode: false,
    },
    {
      mode: "reference",
      inputRoles: [
        { role: "reference_image", min: 0, max: 2 },
        { role: "reference_video", min: 0, max: 1 },
      ],
      maxMixedInputs: 3,
      aspect: { kind: "adaptive_or_fixed", values: ["16:9"] },
      resolutionDurations: [{ resolution: "768p", durationsSec: [4, 8] }],
      audioOutput: "optional",
      frameRatePolicies: ["provider_native", "24fps"],
      economyMode: true,
    },
  ],
};

function makeImageRecipe(mutate?: (recipe: ImageRecipe) => GenerationRecipe): GenerationRecipe {
  const base: ImageRecipe = {
    modality: "image",
    mode: "text",
    prompt: { text: "a red umbrella" },
    inputs: [],
    controls: { promptEnhancement: false },
    selection: { policy: "auto" },
    output: { image: { count: 2, aspect: "1:1", resolution: "1024x1024", format: "png" } },
  };
  return mutate ? mutate(base) : base;
}

function makeVideoRecipe(mutate?: (recipe: VideoRecipe) => GenerationRecipe): GenerationRecipe {
  const base: VideoRecipe = {
    modality: "video",
    mode: "text",
    prompt: { text: "sunset over the harbor" },
    inputs: [],
    controls: { promptEnhancement: false },
    selection: { policy: "auto" },
    output: {
      video: {
        durationSec: 6,
        aspect: "16:9",
        resolution: "768p",
        frameRatePolicy: "provider_native",
        audioIntent: "native",
        format: "mp4",
      },
    },
  };
  return mutate ? mutate(base) : base;
}

function ref(
  role: GenerationInputRole,
  mediaVersionId: string,
  ordinal: number,
): GenerationRecipeInput {
  return { mediaVersionId, role, ordinal, frozenHash: `hash_${mediaVersionId}` };
}

function composerProps(overrides: Partial<GenerationComposerProps> = {}): GenerationComposerProps {
  return {
    recipe: makeImageRecipe(),
    onRecipeChange: vi.fn(),
    capability: IMAGE_PROJECTION,
    remoteConflicts: [],
    submitPending: false,
    submitError: null,
    onValidateRequest: vi.fn(),
    onSubmit: vi.fn(),
    ...overrides,
  };
}

describe("GenerationComposer core editor (D-002 #2/#3)", () => {
  it("renders the prompt editor and modality tabs with pressed state", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(html).toContain('data-composer="true"');
    expect(html).toContain('data-modality="image"');
    expect(html).toContain('aria-label="Prompt"');
    expect(html).toContain("a red umbrella");
    // React renders aria-* before data-*; assert the pressed tab in that order.
    expect(html).toContain('aria-pressed="true" data-modality-tab="image"');
    expect(html).toContain('aria-pressed="false" data-modality-tab="video"');
  });

  it("keeps the recipe value visible in the image count control", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(html).toContain('type="number"');
    expect(html).toContain('value="2"');
    expect(html).toContain('aria-label="Image count"');
  });

  it("renders the expected-result summary line", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(html).toContain('data-generation-summary="true"');
    expect(html).toContain("2 × 1:1 · 1024x1024");
    expect(html).toContain("Auto");
  });

  it("uses only real form controls for the whole flow", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({
          recipe: makeVideoRecipe(),
          capability: VIDEO_PROJECTION,
        })}
      />,
    );
    expect((html.match(/<select /g) ?? []).length).toBeGreaterThanOrEqual(3);
    expect(html).toContain("<textarea");
    expect(html).toContain("<button");
    expect((html.match(/<input /g) ?? []).length).toBeGreaterThanOrEqual(1);
  });
});

describe("GenerationComposer reference tray (D-002 #2 / D-014)", () => {
  const recipe = makeVideoRecipe((recipe) => ({
    ...recipe,
    mode: "reference",
    inputs: [ref("reference_image", "mv_a", 0), ref("reference_image", "mv_b", 1)],
  }));

  it("lists references with role, ordinal, reorder and remove affordances", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ recipe, capability: VIDEO_PROJECTION })} />,
    );
    expect(html).toContain("Reference image");
    expect(html).toContain("#1");
    expect(html).toContain("#2");
    expect((html.match(/aria-label="Move reference up"/g) ?? []).length).toBe(2);
    expect((html.match(/aria-label="Move reference down"/g) ?? []).length).toBe(2);
    expect((html.match(/aria-label="Remove reference"/g) ?? []).length).toBe(2);
    // The first card cannot move up, the last cannot move down.
    expect(html).toContain("disabled");
  });

  it("shows the confirmed-removal panel for roles the mode forbids", () => {
    const withAudio = makeVideoRecipe((recipe) => ({
      ...recipe,
      mode: "reference",
      inputs: [ref("reference_image", "mv_a", 0), ref("reference_audio", "mv_d", 1)],
    }));
    const html = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({ recipe: withAudio, capability: VIDEO_PROJECTION })}
      />,
    );
    expect(html).toContain('data-capability-conflict="input_role_unsupported"');
    expect(html).toContain('data-pending-removals="true"');
    expect(html).toContain("References that will be removed");
    expect(html).toContain("Reference audio");
    expect(html).toContain('data-confirm-removal="true"');
  });
});

describe("GenerationComposer conflicts and suggested fix (D-009)", () => {
  it("renders field-level conflicts with current/allowed values and a fix action", () => {
    const broken = makeVideoRecipe((recipe) => ({
      ...recipe,
      output: { video: { ...recipe.output.video, aspect: "9:16" } },
    }));
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ recipe: broken, capability: VIDEO_PROJECTION })} />,
    );
    expect(html).toContain('data-composer-conflicts="true"');
    expect(html).toContain('data-capability-conflict="aspect_unsupported"');
    expect(html).toContain("This aspect is not available here.");
    expect(html).toContain("Current: 9:16");
    expect(html).toContain("Allowed: 16:9");
    expect(html).toContain('data-suggested-fix="true"');
  });

  it("renders structural draft problems from the recipe schema", () => {
    // 20260912: the pristine empty draft is the card's resting state — its
    // implied "prompt required" complaint renders no error at all (空草稿无报错).
    const empty = makeImageRecipe((recipe) => ({ ...recipe, prompt: { text: "" } }));
    const pristine = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ recipe: empty })} />,
    );
    expect(pristine).not.toContain('data-composer-conflicts="true"');
    expect(pristine).not.toContain('data-draft-issue="generation_prompt_or_input_required"');

    // A non-pristine draft keeps every structural problem visible.
    const staleMode = makeImageRecipe((recipe) => ({
      ...recipe,
      prompt: { text: "" },
      mode: "first" as never,
      inputs: [ref("reference_image", "mv_a", 0)],
    }));
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ recipe: staleMode })} />,
    );
    expect(html).toContain('data-composer-conflicts="true"');
    expect(html).toContain('data-draft-issue="generation_first_frame_required"');
  });

  it("outlines the spec chip a conflict invalidates (20260912 chip highlight)", () => {
    const broken = makeVideoRecipe((recipe) => ({
      ...recipe,
      output: { video: { ...recipe.output.video, aspect: "9:16" } },
    }));
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ recipe: broken, capability: VIDEO_PROJECTION })} />,
    );
    expect(html).toContain('data-chip="aspect" data-conflict="true"');
    // Unrelated chips stay unhighlighted.
    expect(html).not.toContain('data-chip="mode" data-conflict="true"');
    expect(html).not.toContain('data-chip="model" data-conflict="true"');
    expect(html).not.toContain('data-chip="duration" data-conflict="true"');
  });

  it("surfaces remote validate-API conflicts alongside local ones", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({
          remoteConflicts: [
            {
              code: "mode_unsupported",
              path: ["mode"],
              messageKey: "generation.capability.mode_unsupported",
            },
          ],
        })}
      />,
    );
    expect(html).toContain('data-capability-conflict="mode_unsupported"');
  });

  it("never renders the validate API's recipe_incomplete complaint, in any draft state", () => {
    // 20260912 fix: the empty draft's validate answer (recipe_incomplete) is
    // implied by the placeholder and is never user-actionable, so it renders no
    // error at all. The parent keeps the last validate answer until a new one
    // lands, so this complaint is still in the props when the user types the
    // first character — it must not pop up mid-typing either (打字时不弹任何文字).
    // Wire-only code: emitted by the validate API for the empty draft, not a
    // shared capability code — cast to the conflict type for the props.
    const remote = {
      code: "recipe_incomplete",
      path: [],
      messageKey: "generation.capability.recipe_incomplete",
    } as unknown as GenerationCapabilityConflict;
    const empty = makeImageRecipe((recipe) => ({ ...recipe, prompt: { text: "" } }));
    const pristine = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ recipe: empty, remoteConflicts: [remote] })} />,
    );
    expect(pristine).not.toContain('data-composer-conflicts="true"');
    expect(pristine).not.toContain("generation.capability.recipe_incomplete");

    // Typing must not reveal the stale empty-draft complaint (regression).
    const typed = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({ recipe: makeImageRecipe(), remoteConflicts: [remote] })}
      />,
    );
    expect(typed).not.toContain('data-composer-conflicts="true"');
    expect(typed).not.toContain("Write a prompt or add a reference.");
  });
});

describe("GenerationComposer audio semantics (D-009 L-006 / D-018)", () => {
  it("always-audio locks native with the unmissable note", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({ recipe: makeVideoRecipe(), capability: VIDEO_PROJECTION })}
      />,
    );
    expect(html).toContain('data-audio-note="always"');
    expect(html).toContain("always outputs native sound and picture");
    expect(html).toContain(
      'aria-label="Native audio. This model always outputs native sound and picture; it cannot be turned off."',
    );
    expect(html).not.toContain('aria-label="Sound"');
  });

  it("optional audio renders the silent/native choice", () => {
    const recipe = makeVideoRecipe((recipe) => ({ ...recipe, mode: "reference" }));
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ recipe, capability: VIDEO_PROJECTION })} />,
    );
    expect(html).toContain('aria-label="Sound"');
    expect(html).toContain('value="silent"');
    expect(html).toContain('value="native"');
  });

  it("hides the sound control entirely when output audio is none", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(html).not.toContain('aria-label="Sound"');
    expect(html).not.toContain("always outputs native sound");
  });
});

describe("GenerationComposer advanced layer (D-009 能力门控)", () => {
  it("gates economy mode and frame rate on the capability projection", () => {
    const videoText = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({ recipe: makeVideoRecipe(), capability: VIDEO_PROJECTION })}
      />,
    );
    expect(videoText).toContain("Advanced options");
    expect(videoText).not.toContain('aria-label="Economy mode"');
    expect(videoText).not.toContain('aria-label="Frame rate"');

    const videoReference = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({
          recipe: makeVideoRecipe((recipe) => ({ ...recipe, mode: "reference" })),
          capability: VIDEO_PROJECTION,
        })}
      />,
    );
    expect(videoReference).toContain('aria-label="Economy mode"');
    expect(videoReference).toContain('aria-label="Frame rate"');
    expect(videoReference).toContain("provider_native");
    expect(videoReference).toContain("24fps");
  });

  it("keeps seed and enhancement controls available", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({
          recipe: makeImageRecipe((recipe) => ({
            ...recipe,
            controls: { promptEnhancement: true, seed: 42 },
          })),
        })}
      />,
    );
    expect(html).toContain('aria-label="Seed"');
    expect(html).toContain('value="42"');
    expect(html).toContain("checked");
    expect(html).toContain("Prompt enhancement");
  });

  it("groups the compact chips separately from the pinned submit action", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(html).toContain('data-composer-chips="true"');
    expect(html.indexOf('data-composer-chips="true"')).toBeLessThan(
      html.indexOf('data-generation-submit="true"'),
    );
  });
});

describe("GenerationComposer submit flow (request_id / 防双击 / 错误)", () => {
  it("marks the submit unavailable with aria-disabled and pending copy while submitting", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ submitPending: true })} />,
    );
    expect(html).toContain('data-generation-submit="true"');
    // 20260912: aria-disabled (focusable + explainable) instead of disabled.
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain("Generating…");
    expect(html).not.toContain(">Generate</button>");
  });

  it("keeps the round icon submit explainable on an invalid draft", () => {
    const broken = makeVideoRecipe((recipe) => ({
      ...recipe,
      output: { video: { ...recipe.output.video, aspect: "9:16" } },
    }));
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ recipe: broken, capability: VIDEO_PROJECTION })} />,
    );
    // Invalid draft → unavailable state without losing focusability.
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('data-unavailable="true"');
    // Never a hard disabled attribute (aria-disabled carries the semantics).
    expect(html).not.toContain('disabled=""');
  });

  it("renders parent-owned submit errors as alerts", () => {
    const failed = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ submitError: "failed" })} />,
    );
    expect(failed).toContain('data-submit-error="failed"');
    expect(failed).toContain("Submission failed");

    const idempotent = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ submitError: "idempotency" })} />,
    );
    expect(idempotent).toContain('data-submit-error="idempotency"');
    expect(idempotent).toContain("already submitted");
  });

  it("keeps an unsupported current mode visible in the mode select", () => {
    const stale = makeImageRecipe((recipe) => ({ ...recipe, mode: "first" as never }));
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps({ recipe: stale })} />);
    expect(html).toContain('value="first"');
    expect(html).toContain('value="text"');
    // A structurally invalid draft reports through the structural panel —
    // the shared capability validator only runs on parseable recipes.
    expect(html).toContain('data-draft-issue="generation_first_frame_required"');
  });

  it("renders with no capability without crashing and without pinned option", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ capability: null })} />,
    );
    expect(html).toContain('data-composer="true"');
    expect(html).toContain("disabled");
    expect(html).toContain('data-generation-submit="true"');
  });

  it("renders aspect and resolution chip selects for image modality", () => {
    const imageRecipe = makeImageRecipe();
    const html = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({ recipe: imageRecipe, capability: IMAGE_PROJECTION })}
      />,
    );
    expect(html).toContain('aria-label="Aspect"');
    expect(html).toContain('aria-label="Resolution"');
    expect(html).toContain('aria-label="Image count"');
  });

  it("clamps seed input with max bounds 4294967295", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ recipe: makeVideoRecipe() })} />,
    );
    expect(html).toContain('max="4294967295"');
    expect(html).toContain('min="0"');
  });
});

describe("GenerationComposer scope-aware upload entry (F-015)", () => {
  it("hides the upload affordance when the parent provides no transport", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(html).not.toContain("data-composer-upload");
    expect(html).not.toContain('aria-label="Upload asset"');
  });

  it("renders a labelled multi-file picker inside the spec chip row once wired", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ onUpload: vi.fn() })} />,
    );
    expect(html).toContain('data-composer-upload="true"');
    expect(html).toContain('aria-label="Upload asset"');
    expect(html).toContain('title="Upload asset"');
    expect(html).toContain('type="file"');
    expect(html).toContain("multiple");
    expect(html).toContain('accept="image/*,video/*,audio/*"');
    // The entry lives in the spec chip row (after every spec field, so the
    // D-014 field order is untouched), still inside the scroll container and
    // before the advanced disclosure that is its sibling.
    const chipIndex = html.indexOf('data-composer-chips="true"');
    const uploadIndex = html.indexOf('data-composer-upload="true"');
    const advancedIndex = html.indexOf('data-advanced="true"');
    const submitIndex = html.indexOf('data-generation-submit="true"');
    expect(chipIndex).toBeGreaterThanOrEqual(0);
    expect(uploadIndex).toBeGreaterThan(chipIndex);
    expect(uploadIndex).toBeGreaterThan(html.indexOf('data-chip="count"'));
    expect(uploadIndex).toBeLessThan(advancedIndex);
    expect(uploadIndex).toBeLessThan(submitIndex);
  });

  it("disables the picker while an upload is in flight", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ onUpload: vi.fn(), uploadPending: true })} />,
    );
    expect(html).toMatch(/data-composer-upload="true"[^>]*disabled/);
  });

  it("opens the file dialog and reports the picked files to the transport", () => {
    const onUpload = vi.fn();
    const openSpy = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    const { container } = render(<GenerationComposer {...composerProps({ onUpload })} />);

    fireEvent.click(screen.getByRole("button", { name: "Upload asset" }));
    expect(openSpy).toHaveBeenCalledTimes(1);
    openSpy.mockRestore();

    const input = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("file input missing");
    const file = new File([new Uint8Array([1])], "a.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [file] } });

    expect(onUpload).toHaveBeenCalledTimes(1);
    const reported = onUpload.mock.calls[0]?.[0] as FileList;
    expect(reported).toHaveLength(1);
    expect(reported[0]?.name).toBe("a.png");
    // Cleared so re-picking the same file still fires a change event.
    expect(input.value).toBe("");
    cleanup();
  });
});
