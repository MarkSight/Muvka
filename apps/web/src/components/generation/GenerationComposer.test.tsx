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
import type {
  ComposerModelOption,
  ComposerReferenceOption,
  UiCapabilityProjection,
} from "./creationComposerModel";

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
  it("renders the prompt editor and the 图片/视频 dropdown trigger", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(html).toContain('data-composer="true"');
    expect(html).toContain('data-modality="image"');
    expect(html).toContain('aria-label="Prompt"');
    expect(html).toContain("a red umbrella");
    // 20260925 工具栏重设计: the modality segment became one dropdown trigger
    // showing the current 图片生成/视频生成 choice (参考图2).
    expect(html).toContain('data-composer-trigger="modality"');
    expect(html).toContain("Image generation");
    expect(html).not.toContain("data-modality-tab");
  });

it("keeps the recipe values visible in the spec trigger and its popover", () => {
    const { container } = render(<GenerationComposer {...composerProps()} />);
    const trigger = container.querySelector<HTMLButtonElement>('[data-composer-trigger="spec"]');
    expect(trigger?.textContent).toContain("1:1");
    expect(trigger?.textContent).toContain("1024x1024");
    expect(trigger?.textContent).toContain("×2");
    fireEvent.click(trigger!);
    const menu = document.querySelector('[data-composer-menu="spec"]');
    expect(menu).not.toBeNull();
    expect(menu?.textContent).toContain("Select aspect");
    expect(menu?.textContent).toContain("Select resolution");
    expect(menu?.textContent).toContain("Select count");
    expect(document.querySelectorAll('[data-spec-choice="2"]').length).toBeGreaterThan(0);
    cleanup();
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
// 20260925 工具栏重设计: the dropdowns are real buttons + popovers; the
    // mode (and, when optional, sound) stay native selects.
    expect((html.match(/<select /g) ?? []).length).toBeGreaterThanOrEqual(1);
    expect(html).toContain("<textarea");
    expect((html.match(/<button/g) ?? []).length).toBeGreaterThanOrEqual(4);
    expect((html.match(/<input /g) ?? []).length).toBeGreaterThanOrEqual(1);
  });
});

describe("GenerationComposer reference thumbnails (D-002 #2 / D-014)", () => {
  const recipe = makeVideoRecipe((recipe) => ({
    ...recipe,
    mode: "reference",
    inputs: [
      { ...ref("reference_image", "mv_a", 0), label: "sunset.png" },
      { ...ref("reference_image", "mv_b", 1), label: "harbor.png" },
    ],
  }));

  it("renders the file-name thumbnail strip with remove affordances", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ recipe, capability: VIDEO_PROJECTION })} />,
    );
expect(html).toContain('data-reference-tray="true"');
    expect((html.match(/data-reference-thumb="true"/g) ?? []).length).toBe(2);
    expect(html).toContain('src="/api/media-versions/mv_a"');
    expect(html).toContain("sunset.png");
    expect((html.match(/aria-label="Remove reference"/g) ?? []).length).toBe(2);
    // The 20260925 redesign drops the row reorder buttons.
    expect(html).not.toContain("Move reference up");
  });

  it("renders forbidden-role references with no diagnostics panel (20260925 反馈)", () => {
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
    // 20260925 反馈（红框内容不能出现）: the thumbnails render, but the former
    // conflict box and the pending-removal panel are gone for good — forbidden
    // references are removed through each thumbnail's own X button.
    expect((html.match(/data-reference-thumb="true"/g) ?? []).length).toBe(2);
    expect(html).not.toContain('data-composer-conflicts="true"');
    expect(html).not.toContain('data-capability-conflict="input_role_unsupported"');
    expect(html).not.toContain('data-pending-removals="true"');
    expect(html).not.toContain("References that will be removed");
    expect(html).not.toContain('data-confirm-removal="true"');
  });
});

describe("GenerationComposer conflict signalling (D-009; 20260925 红框不渲染)", () => {
  it("keeps conflicts off the canvas — chip outline and gated submit only", () => {
    const broken = makeVideoRecipe((recipe) => ({
      ...recipe,
      output: { video: { ...recipe.output.video, aspect: "9:16" } },
    }));
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ recipe: broken, capability: VIDEO_PROJECTION })} />,
    );
    // 20260925 反馈: no inline conflict box, no current/allowed copy, no fix
    // action — the outlined spec chip and the gated submit carry the signal.
    expect(html).not.toContain('data-composer-conflicts="true"');
    expect(html).not.toContain('data-capability-conflict="aspect_unsupported"');
    expect(html).not.toContain("Current: 9:16");
    expect(html).not.toContain('data-suggested-fix="true"');
    expect(html).toContain('data-composer-trigger="spec" data-chip="spec" data-conflict="true"');
    expect(html).toContain('data-unavailable="true"');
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

    // A non-pristine structural problem stays invisible too (20260925 反馈):
    // no diagnostics box may reappear for it.
    const staleMode = makeImageRecipe((recipe) => ({
      ...recipe,
      prompt: { text: "" },
      mode: "first" as never,
      inputs: [ref("reference_image", "mv_a", 0)],
    }));
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ recipe: staleMode })} />,
    );
    expect(html).not.toContain('data-composer-conflicts="true"');
    expect(html).not.toContain('data-draft-issue="generation_first_frame_required"');
  });

  it("outlines the spec trigger a conflict invalidates (20260925 工具栏重设计)", () => {
    const broken = makeVideoRecipe((recipe) => ({
      ...recipe,
      output: { video: { ...recipe.output.video, aspect: "9:16" } },
    }));
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ recipe: broken, capability: VIDEO_PROJECTION })} />,
    );
    // The aspect/resolution/duration/count fields collapsed into one popover —
    // its trigger carries the outline, mapped to the first conflicting field.
    expect(html).toContain('data-composer-trigger="spec" data-chip="spec" data-conflict="true"');
    // Unrelated triggers stay unhighlighted.
    expect(html).not.toContain('data-composer-trigger="model" data-conflict="true"');
    expect(html).not.toContain('data-chip="mode" data-conflict="true"');
  });

  it("gates the submit on remote validate-API conflicts without rendering them", () => {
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
    expect(html).not.toContain('data-capability-conflict="mode_unsupported"');
    expect(html).not.toContain('data-composer-conflicts="true"');
    // The conflict still makes the submit unavailable (focusable, explainable).
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('data-unavailable="true"');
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
expect(html).toContain('value="first"');
    expect(html).toContain('value="text"');
    // A structurally invalid draft no longer renders the diagnostics box
    // (20260925 反馈) — the gated submit is the only signal.
    expect(html).not.toContain('data-draft-issue="generation_first_frame_required"');
    expect(html).toContain('data-unavailable="true"');
  });

  it("renders with no capability without crashing and shows 暂无模型", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ capability: null })} />,
    );
    expect(html).toContain('data-composer="true"');
expect(html).toContain('data-composer="true"');
    // 20260925 工具栏重设计: no catalog + auto policy → the model trigger reads
    // 暂无模型 (nothing is fabricated), and the submit affordance stays wired.
    expect(html).toContain("No models yet");
    expect(html).toContain('data-generation-submit="true"');
    // No model picker without a wired catalog.
    expect(html).not.toContain('data-chip="model"');
  });

  it("renders the ratio popover choices for image modality", () => {
    const { container } = render(<GenerationComposer {...composerProps()} />);
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-composer-trigger="spec"]')!);
    const menu = document.querySelector('[data-composer-menu="spec"]');
    expect(menu).not.toBeNull();
    expect(menu?.textContent).toContain("Select aspect");
    expect(menu?.textContent).toContain("Select resolution");
    expect(menu?.textContent).toContain("Select count");
    // 1:1 is the draft's aspect — pressed; 16:9 comes from the projection.
    expect(document.querySelector('[data-spec-choice="1:1"]')?.getAttribute("aria-pressed")).toBe(
      "true",
    );
expect(document.querySelector('[data-spec-choice="16:9"]')?.getAttribute("aria-pressed")).toBe(
      "false",
    );
    cleanup();
  });
});

describe("GenerationComposer scope-aware upload entry (F-015)", () => {
  it("hides the upload affordance when the parent provides no transport", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(html).not.toContain("data-composer-upload");
    expect(html).not.toContain('aria-label="Upload asset"');
  });

it("renders the tilted multi-file upload box left of the prompt once wired", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ onUpload: vi.fn() })} />,
    );
    expect(html).toContain('data-composer-upload="true"');
    expect(html).toContain('aria-label="Upload asset"');
    expect(html).toContain('title="Upload asset"');
    expect(html).toContain('type="file"');
    expect(html).toContain("multiple");
    expect(html).toContain('accept="image/*,video/*,audio/*"');
    // 20260925 输入卡重设计: the upload box lives in the attachments column
    // left of the prompt, ahead of the spec chip row / advanced / submit.
    const uploadIndex = html.indexOf('data-composer-upload="true"');
    const promptIndex = html.indexOf('aria-label="Prompt"');
    const chipsIndex = html.indexOf('data-composer-chips="true"');
    const advancedIndex = html.indexOf('data-advanced="true"');
    const submitIndex = html.indexOf('data-generation-submit="true"');
    expect(uploadIndex).toBeGreaterThanOrEqual(0);
    expect(uploadIndex).toBeLessThan(promptIndex);
    expect(uploadIndex).toBeLessThan(chipsIndex);
    expect(uploadIndex).toBeLessThan(advancedIndex);
    expect(uploadIndex).toBeLessThan(submitIndex);
  });

  it("leads with the thumbnails and trails them with the compact + chip (20260925 图2)", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({
          recipe: makeVideoRecipe((recipe) => ({
            ...recipe,
            mode: "reference",
            inputs: [{ ...ref("reference_image", "mv_a", 0), label: "sunset.png" }],
          })),
          capability: VIDEO_PROJECTION,
          onUpload: vi.fn(),
        })}
      />,
    );
    // 图2: the reference tray is the body's first element, the upload affordance
    // follows it, and the prompt sits right of the attachments column.
    const trayIndex = html.indexOf('data-reference-tray="true"');
    const uploadIndex = html.indexOf('data-composer-upload="true"');
    const promptIndex = html.indexOf('aria-label="Prompt"');
    expect(trayIndex).toBeGreaterThanOrEqual(0);
    expect(trayIndex).toBeLessThan(uploadIndex);
    expect(uploadIndex).toBeLessThan(promptIndex);
    // With references present the big tilted box collapses to the compact chip
    // (no caption); the accessible upload name stays.
    expect(html).toContain("generation-composer-upload-chip");
    expect(html).not.toContain("generation-composer-upload-box");
    expect(html).not.toContain("generation-composer-upload-caption");
    expect(html).toContain('aria-label="Upload asset"');
  });

  it("shows the caption only in video modality (参考内容 per the screenshot)", () => {
    const image = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ onUpload: vi.fn() })} />,
    );
    expect(image).not.toContain("generation-composer-upload-caption");

    const video = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({
          recipe: makeVideoRecipe(),
          capability: VIDEO_PROJECTION,
          onUpload: vi.fn(),
        })}
      />,
    );
    expect(video).toContain("generation-composer-upload-caption");
  });

  it("disables the picker while an upload is in flight", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ onUpload: vi.fn(), uploadPending: true })} />,
    );
    expect(html).toContain('data-composer-upload="true"');
    expect(html).toContain("disabled");
  });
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

describe("GenerationComposer toolbar dropdowns (20260925 工具栏重设计)", () => {
  const CATALOG: ComposerModelOption[] = [
    {
      providerId: "comfyui",
      providerName: "ComfyUI",
      modelName: "comfyui-image",
      name: "Local image workflow",
      kind: "image",
      tier: "user",
    },
    {
      providerId: "seedance",
      providerName: "Seedance",
      modelName: "doubao-seedance-2-5",
      name: "Seedance 2.5",
      kind: "video",
      tier: "system",
    },
  ];

  const ASSETS: ComposerReferenceOption[] = [
    {
      id: "mv_lib_1",
      mediaKind: "image",
      mediaType: "image/png",
      byteLength: 2048,
      width: 64,
      height: 64,
      durationMs: null,
      fps: null,
      hasAudioTrack: false,
      createdAt: Date.UTC(2026, 8, 25),
      sourceKind: "upload",
      displayName: "合影.png",
    },
  ];

  it("switches modality from the 图片生成/视频生成 menu (参考图2)", () => {
    const onRecipeChange = vi.fn();
    const { container } = render(<GenerationComposer {...composerProps({ onRecipeChange })} />);
    fireEvent.click(
      container.querySelector<HTMLButtonElement>('[data-composer-trigger="modality"]')!,
    );
    const options = document.querySelectorAll<HTMLButtonElement>(
      '[data-composer-menu="modality"] [data-composer-option="true"]',
    );
    expect(options.length).toBe(2);
    // The active row carries the checkmark; picking the other retargets.
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(options[1]!);
    expect(onRecipeChange).toHaveBeenCalledTimes(1);
    const updated = onRecipeChange.mock.calls[0]?.[0] as GenerationRecipe;
    expect(updated.modality).toBe("video");
    cleanup();
  });

  it("lists configured models grouped by provider and pins the pick (#3)", () => {
    const onRecipeChange = vi.fn();
    const { container } = render(
      <GenerationComposer {...composerProps({ onRecipeChange, modelOptions: CATALOG })} />,
    );
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-composer-trigger="model"]')!);
    const menu = document.querySelector('[data-composer-menu="model"]');
    expect(menu?.textContent).toContain("Auto");
    expect(menu?.textContent).toContain("ComfyUI");
    expect(menu?.textContent).toContain("Local image workflow");
    // The video-only preset is filtered out of the image draft's menu.
    expect(menu?.textContent).not.toContain("Seedance 2.5");

    const modelOptions = document.querySelectorAll<HTMLButtonElement>(
      '[data-composer-menu="model"] [data-composer-option="true"]',
    );
    // Option 0 is Auto; option 1 is the first configured model (ComfyUI group).
    fireEvent.click(modelOptions[1]!);
    expect(onRecipeChange).toHaveBeenCalledTimes(1);
    const updated = onRecipeChange.mock.calls[0]?.[0] as GenerationRecipe;
    expect(updated.selection).toEqual({
      policy: "pinned",
      providerId: "comfyui",
      modelName: "comfyui-image",
    });
    cleanup();
  });

  it("shows the official-preset tag on system-tier rows", () => {
    const onRecipeChange = vi.fn();
    const { container } = render(
      <GenerationComposer
        {...composerProps({
          recipe: makeVideoRecipe(),
          capability: VIDEO_PROJECTION,
          onRecipeChange,
          modelOptions: CATALOG,
        })}
      />,
    );
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-composer-trigger="model"]')!);
    expect(document.querySelector('[data-model-preset="true"]')?.textContent).toBe(
      "Official preset",
    );
    cleanup();
  });

  it("renders 暂无模型 in the trigger and the menu when nothing is configured (#3)", () => {
    const { container } = render(<GenerationComposer {...composerProps()} />);
    expect(container.querySelector('[data-composer-trigger="model"]')?.textContent).toContain(
      "No models yet",
    );
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-composer-trigger="model"]')!);
    const menu = document.querySelector('[data-composer-menu="model"]');
    expect(menu?.textContent).toContain("No models yet");
    cleanup();
  });

  it("opens the @ menu listing library assets and reports the pick (#5)", () => {
    const onAddReference = vi.fn();
    const { container } = render(
      <GenerationComposer {...composerProps({ referenceOptions: ASSETS, onAddReference })} />,
    );
    expect(container.querySelector('[data-composer-trigger="mention"]')).not.toBeNull();
    fireEvent.click(
      container.querySelector<HTMLButtonElement>('[data-composer-trigger="mention"]')!,
    );
    const menu = document.querySelector('[data-composer-menu="mention"]');
    // 20260925 反馈: rows show the file name + thumbnail, not the bare mime type.
    expect(menu?.textContent).toContain("合影.png");
    expect(menu?.querySelector(".generation-composer-asset-thumb")).not.toBeNull();
    expect(menu?.querySelector(".generation-composer-asset-thumb")?.getAttribute("src")).toBe(
      "/api/media-versions/mv_lib_1",
    );
    fireEvent.click(
      document.querySelector<HTMLButtonElement>(
        '[data-composer-menu="mention"] [data-composer-option="true"]',
      )!,
    );
    expect(onAddReference).toHaveBeenCalledTimes(1);
    expect(onAddReference.mock.calls[0]?.[0]).toMatchObject({ id: "mv_lib_1" });
    cleanup();
  });

  it("renders the shared empty hint in the @ menu without library assets", () => {
    const { container } = render(<GenerationComposer {...composerProps()} />);
    fireEvent.click(
      container.querySelector<HTMLButtonElement>('[data-composer-trigger="mention"]')!,
    );
    expect(document.querySelector('[data-composer-menu="mention"]')?.textContent).toContain(
      "No assets to reference yet",
    );
    cleanup();
  });

  it("closes a menu on outside pointerdown and reopens cleanly", () => {
    const { container } = render(<GenerationComposer {...composerProps()} />);
    const trigger = container.querySelector<HTMLButtonElement>('[data-composer-trigger="spec"]')!;
    fireEvent.click(trigger);
    expect(document.querySelector('[data-composer-menu="spec"]')).not.toBeNull();
    fireEvent.pointerDown(document.body);
    expect(document.querySelector('[data-composer-menu="spec"]')).toBeNull();
    fireEvent.click(trigger);
    expect(document.querySelector('[data-composer-menu="spec"]')).not.toBeNull();
    cleanup();
  });
});

describe("GenerationComposer @ mention (20260925 输入卡重设计)", () => {
  function recipeWithInputs(): GenerationRecipe {
    return makeVideoRecipe((recipe) => ({
      ...recipe,
      // Empty prompt: the mention trigger/caret indices refer to the DOM
      // value the user just typed, and the controlled recipe must match.
      prompt: { text: "" },
      mode: "reference",
      inputs: [
        { ...ref("reference_image", "mv_a", 0), label: "sunset.png" },
        { ...ref("reference_video", "mv_b", 1), label: "wave.mp4" },
      ],
    }));
  }

  function renderComposer(overrides: Partial<GenerationComposerProps> = {}) {
    return render(
      <GenerationComposer {...composerProps({ capability: VIDEO_PROJECTION, ...overrides })} />,
    );
  }

  function type(textarea: HTMLTextAreaElement, value: string) {
    fireEvent.change(textarea, { target: { value } });
  }

  it("uses the per-modality placeholder copy from the reference screenshots", () => {
    const image = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(image).toContain("Upload reference images, type text, or @ a subject");
    const video = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({ recipe: makeVideoRecipe(), capability: VIDEO_PROJECTION })}
      />,
    );
    expect(video).toContain("Upload up to 50 reference materials");
  });

  it("opens the mention menu listing the draft's uploaded assets", () => {
    const { container } = renderComposer({ recipe: recipeWithInputs() });
    const textarea = container.querySelector("textarea");
    if (!textarea) throw new Error("textarea missing");
    type(textarea, "波光 ");
    expect(container.querySelector('[data-mention-menu="true"]')).toBeNull();

    type(textarea, "波光 @");
    const menu = container.querySelector('[data-mention-menu="true"]');
    expect(menu).not.toBeNull();
    expect(menu?.getAttribute("aria-label")).toBe("Reference assets");
    expect(container.querySelectorAll('[data-mention-option="true"]').length).toBe(2);
    cleanup();
  });

  it("rewrites the triggering @ into the file-name token on click", () => {
    const onRecipeChange = vi.fn();
    const { container } = renderComposer({ recipe: recipeWithInputs(), onRecipeChange });
    const textarea = container.querySelector("textarea");
    if (!textarea) throw new Error("textarea missing");
    type(textarea, "@");
    const options = container.querySelectorAll<HTMLButtonElement>('[data-mention-option="true"]');
    fireEvent.click(options[0]!);
    // Call #1 is the keystroke itself (controlled editor); #2 rewrites the @.
    expect(onRecipeChange).toHaveBeenCalledTimes(2);
    const updated = onRecipeChange.mock.calls[1]?.[0] as GenerationRecipe;
    expect(updated.prompt.text).toBe("@sunset.png ");
    cleanup();
  });

  it("selects the active option with Enter and closes the menu with Escape", () => {
    const onRecipeChange = vi.fn();
    const { container } = renderComposer({ recipe: recipeWithInputs(), onRecipeChange });
    const textarea = container.querySelector("textarea");
    if (!textarea) throw new Error("textarea missing");
    type(textarea, "@");
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "Enter" });
    // Call #1 is the keystroke itself (controlled editor); #2 rewrites the @.
    expect(onRecipeChange).toHaveBeenCalledTimes(2);
    const updated = onRecipeChange.mock.calls[1]?.[0] as GenerationRecipe;
    expect(updated.prompt.text).toBe("@wave.mp4 ");

    // Reopen, then Escape closes without selecting (and stops at the menu —
    // it must not bubble to the shell's drawer handling).
    type(textarea, "@");
    expect(container.querySelector('[data-mention-menu="true"]')).not.toBeNull();
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(container.querySelector('[data-mention-menu="true"]')).toBeNull();
    // Two keystrokes + one selection; Escape itself rewrites nothing.
    expect(onRecipeChange).toHaveBeenCalledTimes(3);
    cleanup();
  });

  it("lists an empty hint when there are no assets to reference", () => {
    const { container } = renderComposer();
    const textarea = container.querySelector("textarea");
    if (!textarea) throw new Error("textarea missing");
    type(textarea, "sunset @");
    expect(container.querySelector('[data-mention-menu="true"]')).not.toBeNull();
    expect(container.textContent).toContain("No assets to reference yet");
    cleanup();
  });

  it("keeps the menu closed while typing normal text", () => {
    const { container } = renderComposer({ recipe: recipeWithInputs() });
    const textarea = container.querySelector("textarea");
    if (!textarea) throw new Error("textarea missing");
    type(textarea, "no mention here");
    expect(container.querySelector('[data-mention-menu="true"]')).toBeNull();
    cleanup();
  });
});
