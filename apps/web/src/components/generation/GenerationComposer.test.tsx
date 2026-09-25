import { localCatalogFixture } from "@/lib/creationModelCatalog.fixture";
import type {
  GenerationCapabilityConflict,
  GenerationInputRole,
  GenerationRecipe,
  GenerationRecipeInput,
} from "@markartland/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GenerationComposer, type GenerationComposerProps } from "./GenerationComposer";
import { capabilityForRecipe, recommendedRecipe } from "./creationCatalogModel";
import type { UiCapabilityProjection } from "./creationComposerModel";

/* D-009/D-016/D-017：capability 驱动渲染、音频三态、冲突与确认移除、防双击、真实控件。 */

afterEach(() => cleanup());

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

  it("keeps the recipe value visible in the image count stepper", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(html).toContain('aria-label="Image count"');
    expect(html).toContain("×2");
    expect(html).toContain('aria-label="Image count −"');
    expect(html).toContain('aria-label="Image count +"');
  });

  it("renders the expected-result summary line", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(html).toContain('data-generation-summary="true"');
    expect(html).toContain("Text to image");
    expect(html).toContain("2 images · 1:1 · 1024x1024");
  });

  it("uses only real buttons, radios and a textarea for the whole flow", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({
          recipe: makeVideoRecipe(),
          capability: VIDEO_PROJECTION,
        })}
      />,
    );
    expect(html).toContain("<textarea");
    expect(html).toContain('role="radiogroup"');
    expect((html.match(/role="radio"/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect((html.match(/aria-haspopup="dialog"/g) ?? []).length).toBeGreaterThanOrEqual(1);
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
    expect((html.match(/data-reference-role="reference_image"/g) ?? []).length).toBe(2);
    expect(html).toContain('aria-label="Remove reference · Reference image #1"');
    expect(html).toContain('aria-label="Remove reference · Reference image #2"');
    expect((html.match(/aria-label="Move reference up"/g) ?? []).length).toBe(2);
    expect((html.match(/aria-label="Move reference down"/g) ?? []).length).toBe(2);
    // Without an upload transport the pool shows no fake "add" picker.
    expect(html).not.toContain('aria-label="Add reference"');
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
    expect(html).toContain('aria-pressed="true" aria-label="Sound"');
    expect(html).toContain("Native audio");
  });

  it("hides the sound control entirely when output audio is none", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(html).not.toContain('aria-label="Sound"');
    expect(html).not.toContain("always outputs native sound");
  });
});

describe("GenerationComposer advanced layer (D-009 能力门控)", () => {
  it("keeps technical knobs off the card (seed, frame rate, negative prompt, enhancement)", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({
          recipe: makeVideoRecipe((recipe) => ({ ...recipe, mode: "reference" })),
          capability: VIDEO_PROJECTION,
        })}
      />,
    );
    for (const label of ["Seed", "Frame rate", "Negative prompt", "Prompt enhancement"]) {
      expect(html).not.toContain(`aria-label="${label}"`);
    }
    expect(html).not.toContain('data-chip="advanced"');
  });

  it("offers off-peak generation only when the route supports it", () => {
    const onRecipeChange = vi.fn();
    render(
      <GenerationComposer
        {...composerProps({
          recipe: makeVideoRecipe((recipe) => ({ ...recipe, mode: "reference" })),
          capability: VIDEO_PROJECTION,
          onRecipeChange,
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Economy mode" }));
    const next = onRecipeChange.mock.calls.at(-1)?.[0] as GenerationRecipe;
    expect(next.controls.economyMode).toBe(true);
    cleanup();
    const text = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({ recipe: makeVideoRecipe(), capability: VIDEO_PROJECTION })}
      />,
    );
    expect(text).not.toContain('data-chip="economy"');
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

  it("keeps an unsupported current route visible in the route strip", () => {
    const stale = makeImageRecipe((recipe) => ({ ...recipe, mode: "first" as never }));
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps({ recipe: stale })} />);
    expect(html).toContain('aria-checked="true" class="gc-route" data-mode-route="first"');
    expect(html).toContain('data-mode-route="text"');
    // A structurally invalid draft reports through the structural panel —
    // the shared capability validator only runs on parseable recipes.
    expect(html).toContain('data-draft-issue="generation_first_frame_required"');
  });

  it("renders with no capability without crashing and without pinned option", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ capability: null })} />,
    );
    expect(html).toContain('data-composer="true"');
    expect(html).toContain('data-generation-submit="true"');
    // No model picker without a wired catalog.
    expect(html).not.toContain('data-chip="model"');
  });

  it("renders aspect and resolution chip selects for image modality", () => {
    const imageRecipe = makeImageRecipe();
    const html = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({ recipe: imageRecipe, capability: IMAGE_PROJECTION })}
      />,
    );
    expect(html).toContain('aria-label="Aspect: 1:1"');
    // A single legal tier renders as a static pill, not a fake picker.
    expect(html).toContain('aria-label="Resolution: 1024x1024"');
    expect(html).toContain('aria-label="Image count"');
  });
});

/* §7.2 / §7.10：比例值前必须有比例示意框，且选项顺序按 §7.1 目录。 */
describe("GenerationComposer aspect glyph and §7.1 ordering (D-013)", () => {
  const glyphCount = (html: string) =>
    (html.match(/aria-hidden="true"[^>]*data-aspect-glyph/g) ?? []).length;

  it("shows an AspectGlyph before the ratio value on the aspect chip (§7.10 「[AspectGlyph] 值」)", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({ recipe: makeVideoRecipe(), capability: VIDEO_PROJECTION })}
      />,
    );
    // The static single-value chip still carries the glyph beside "16:9".
    expect(html).toContain('data-chip="aspect"');
    expect(html).toContain('data-aspect-glyph="16:9"');
    // The glyph itself is decorative; the ratio text stays the accessible name.
    expect(html).toContain('aria-label="Aspect: 16:9"');
  });

  it("puts an AspectGlyph on every aspect menu tile inside the popover", () => {
    render(
      <GenerationComposer
        {...composerProps({
          recipe: makeVideoRecipe((recipe) => ({ ...recipe, mode: "reference" })),
          capability: VIDEO_PROJECTION,
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Aspect/ }));
    const panel = document.querySelector(".gc-aspect-panel");
    expect(panel).not.toBeNull();
    const glyphs = panel?.querySelectorAll("[data-aspect-glyph]") ?? [];
    // adaptive + the fixed 16:9 tile both carry a glyph.
    expect(glyphs.length).toBe(2);
    cleanup();
  });

  it("orders the aspect tiles by §7.1 with adaptive first, not by a local priority list", () => {
    const multi: UiCapabilityProjection = {
      ...VIDEO_PROJECTION,
      modes: [
        {
          ...(VIDEO_PROJECTION.modes[0] as UiCapabilityProjection["modes"][number]),
          aspect: { kind: "adaptive_or_fixed", values: ["4:3", "21:9", "1:1", "16:9", "9:16"] },
        },
      ],
    };
    render(
      <GenerationComposer {...composerProps({ recipe: makeVideoRecipe(), capability: multi })} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Aspect/ }));
    const panel = document.querySelector(".gc-aspect-panel");
    const values = [...(panel?.querySelectorAll("[data-aspect-glyph]") ?? [])].map((node) =>
      node.getAttribute("data-aspect-glyph"),
    );
    expect(values).toEqual(["adaptive", "9:16", "16:9", "1:1", "4:3", "21:9"]);
    cleanup();
  });
});

describe("GenerationComposer scope-aware upload entry (F-015)", () => {
  it("hides the upload affordance when the parent provides no transport", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(html).not.toContain("data-composer-upload");
    expect(html).not.toContain('aria-label="Upload asset"');
  });

  const videoUpload = (overrides: Partial<GenerationComposerProps> = {}) =>
    composerProps({ recipe: makeVideoRecipe(), capability: VIDEO_PROJECTION, ...overrides });
  const firstRoute = composerProps({
    recipe: makeVideoRecipe((recipe) => ({ ...recipe, mode: "first" })),
    capability: {
      ...VIDEO_PROJECTION,
      modes: [
        ...VIDEO_PROJECTION.modes,
        {
          ...(VIDEO_PROJECTION.modes[0] as UiCapabilityProjection["modes"][number]),
          mode: "first",
          inputRoles: [{ role: "first_frame", min: 1, max: 1 }],
          maxMixedInputs: 1,
        },
      ],
    },
  });

  it("the text route offers no reference entry at all", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer {...videoUpload({ onUpload: vi.fn() })} />,
    );
    expect(html).not.toContain('data-reference-tray="true"');
    expect(html).not.toContain("Upload First frame");
  });

  it("disables the frame slot while an upload is in flight", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer {...firstRoute} onUpload={vi.fn()} uploadPending />,
    );
    expect(html).toMatch(/aria-label="Upload First frame"[^>]*disabled/);
  });

  it("a frame slot opens the dialog and reports its role to the transport", async () => {
    const onUpload = vi.fn();
    const openSpy = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    const { container } = render(<GenerationComposer {...firstRoute} onUpload={onUpload} />);

    fireEvent.click(screen.getByRole("button", { name: "Upload First frame" }));
    await waitFor(() => expect(openSpy).toHaveBeenCalledTimes(1));
    openSpy.mockRestore();

    const input = container.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("file input missing");
    expect(input.getAttribute("accept")).toBe("image/*");
    const file = new File([new Uint8Array([1])], "a.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [file] } });

    expect(onUpload).toHaveBeenCalledTimes(1);
    expect((onUpload.mock.calls[0]?.[0] as FileList)[0]?.name).toBe("a.png");
    expect(onUpload.mock.calls[0]?.[1]).toBe("first_frame");
    // Cleared so re-picking the same file still fires a change event.
    expect(input.value).toBe("");
  });
});

describe("GenerationComposer AI 润色 symbol", () => {
  it("is a bare glyph beside the prompt, only when the parent wires polish", () => {
    expect(renderToStaticMarkup(<GenerationComposer {...composerProps()} />)).not.toContain(
      'aria-label="AI polish"',
    );
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ onPolish: vi.fn() })} />,
    );
    expect(html).toContain('class="gc-polish"');
    expect(html).toContain('aria-label="AI polish"');
  });

  it("bursts, polishes with the family id and offers a one-tap undo", async () => {
    const onRecipeChange = vi.fn();
    const onPolish = vi.fn().mockResolvedValue("画面：雨夜霓虹街头……");
    const { container, rerender } = render(
      <GenerationComposer {...composerProps({ onPolish, onRecipeChange })} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "AI polish" }));
    expect(container.querySelectorAll(".gc-spark").length).toBeGreaterThan(0);
    await waitFor(() => expect(onRecipeChange).toHaveBeenCalled());
    expect(onPolish.mock.calls[0]?.[0].prompt.text).toBe("a red umbrella");
    const polished = onRecipeChange.mock.calls.at(-1)?.[0] as GenerationRecipe;
    expect(polished.prompt.text).toBe("画面：雨夜霓虹街头……");

    rerender(
      <GenerationComposer {...composerProps({ onPolish, onRecipeChange, recipe: polished })} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Undo polish" }));
    expect((onRecipeChange.mock.calls.at(-1)?.[0] as GenerationRecipe).prompt.text).toBe(
      "a red umbrella",
    );
  });

  it("asks for a few words instead of polishing an empty prompt", () => {
    const onPolish = vi.fn();
    render(
      <GenerationComposer
        {...composerProps({
          onPolish,
          recipe: makeImageRecipe((recipe) => ({ ...recipe, prompt: { text: "" } })),
        })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "AI polish" }));
    expect(onPolish).not.toHaveBeenCalled();
    expect(screen.getByText("Write a few words first, then polish.")).toBeTruthy();
  });
});

/* 2026-09-24: the catalog-driven card against the REAL local registry. */
describe("GenerationComposer with the model catalog", () => {
  const catalog = localCatalogFixture();
  const booted = recommendedRecipe(catalog, "video");

  function catalogProps(
    recipe: GenerationRecipe,
    overrides: Partial<GenerationComposerProps> = {},
  ): GenerationComposerProps {
    return composerProps({
      recipe,
      catalog,
      capability: capabilityForRecipe(catalog, recipe),
      ...overrides,
    });
  }

  it("shows the local MiniMax H3 family with its routes and legal defaults", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...catalogProps(booted)} />);
    expect(html).toContain('aria-label="Model: MiniMax H3"');
    expect(html).toContain('data-deployment="local"');
    for (const mode of ["text", "first", "reference"]) {
      expect(html).toContain(`data-mode-route="${mode}"`);
    }
    // Recommended comic-drama defaults, and nothing to repair.
    expect(html).toContain('aria-label="Aspect: 9:16"');
    expect(html).toContain('aria-label="Resolution: 768P"');
    expect(html).toContain('aria-label="Duration (seconds): 5s"');
    expect(html).not.toContain('data-composer-conflicts="true"');
  });

  it("switching to the multi-reference route pins the Ref2VA workflow", () => {
    const onRecipeChange = vi.fn();
    render(<GenerationComposer {...catalogProps(booted, { onRecipeChange })} />);
    fireEvent.click(screen.getByRole("radio", { name: "Multi-reference" }));
    const next = onRecipeChange.mock.calls.at(-1)?.[0] as GenerationRecipe;
    expect(next.mode).toBe("reference");
    expect(next.selection.policy).toBe("pinned");
    expect(next.selection.policy === "pinned" ? next.selection.modelName : "").toMatch(/ref2va/);
    cleanup();
  });

  it("the duration popover slides over exactly the legal seconds", () => {
    const onRecipeChange = vi.fn();
    render(<GenerationComposer {...catalogProps(booted, { onRecipeChange })} />);
    fireEvent.click(screen.getByRole("button", { name: "Duration (seconds): 5s" }));
    const slider = screen.getByRole("slider", { name: "Duration (seconds)" }) as HTMLInputElement;
    expect(slider.min).toBe("0");
    expect(slider.max).toBe("11"); // 4..15 s
    fireEvent.change(slider, { target: { value: "11" } });
    const next = onRecipeChange.mock.calls.at(-1)?.[0] as GenerationRecipe;
    expect(next.modality === "video" ? next.output.video.durationSec : 0).toBe(15);
    cleanup();
  });

  it("a first-frame route renders a named frame slot", () => {
    const first = { ...booted, mode: "first" } as GenerationRecipe;
    const html = renderToStaticMarkup(
      <GenerationComposer {...catalogProps(first, { onUpload: vi.fn() })} />,
    );
    expect(html).toContain('data-slot="first_frame"');
    expect(html).toContain('aria-label="Upload First frame"');
  });

  it("image mode is honestly text-only on the local image workflow", () => {
    const image = recommendedRecipe(catalog, "image");
    const html = renderToStaticMarkup(
      <GenerationComposer {...catalogProps(image, { onUpload: vi.fn() })} />,
    );
    expect(html).toContain('data-mode-route="text"');
    expect(html).not.toContain('data-mode-route="first"');
    expect(html).toContain("This image model generates from text only");
    expect(html).toContain('aria-label="Model: MiniMax H3 Image"');
  });

  it("points at Settings when the family is not connected", () => {
    const offline = localCatalogFixture("unavailable");
    const html = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({
          recipe: booted,
          catalog: offline,
          capability: capabilityForRecipe(offline, booted),
        })}
      />,
    );
    expect(html).toContain("Enable the connection in Settings → Model connections");
  });
});
