import type { CreationModelCatalogEntry } from "@/lib/creationModelCatalog";
import { localCatalogFixture } from "@/lib/creationModelCatalog.fixture";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { I18nProvider } from "@/lib/i18n/provider";
import {
  COMFYUI_STUDIO_IMAGE_T2I_GENERATION_PROFILE,
  COMFYUI_STUDIO_VIDEO_T2V_GENERATION_PROFILE,
} from "@muvka/providers";
import type {
  GenerationCapabilityConflict,
  GenerationInputRole,
  GenerationRecipe,
  GenerationRecipeInput,
} from "@muvka/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GenerationComposer, type GenerationComposerProps } from "./GenerationComposer";
import type {
  ComposerModelOption,
  ComposerReferenceOption,
  UiCapabilityProjection,
} from "./creationComposerModel";

/* D-009/D-016/D-017：capability 驱动渲染、音频三态、冲突与确认移除、防双击、真实控件。
   fixture 是两张最小能力投影与配套 recipe：投影里的画幅/分辨率/时长/张数由本文件构造，不代表任何
   provider 的真实能力；断言只针对渲染结果与回调参数。 */

afterEach(() => cleanup());

describe("continuous output settings", () => {
  it.each(["en", "zh", "ja"] as const)(
    "regression: 视频规格只能显示480P/720P/1080P（2026-10-07） %s",
    (locale) => {
      // 对应 docs/fixlog/2026-10-07-video-resolution-fixed.md；真实目录复现用户截图的原生三档。
      localStorage.setItem("mal_locale", locale);
      const catalog = localCatalogFixture();
      const entry = catalog.find((item) => item.capability.modality === "video")!;
      const mode = entry.capability.modes[0]!;
      const onSubmit = vi.fn();
      function Controlled() {
        const [recipe, setRecipe] = useState<GenerationRecipe>(
          makeVideoRecipe((base) => ({
            ...base,
            mode: mode.mode,
            selection: {
              policy: "pinned",
              providerId: entry.capability.providerId,
              modelName: entry.capability.modelName,
            },
            output: {
              video: {
                ...base.output.video,
                aspect: entry.recommended.aspect,
                resolution: entry.recommended.resolution,
                durationSec: entry.recommended.durationSec!,
              },
            },
          })),
        );
        return (
          <GenerationComposer
            {...composerProps({
              recipe,
              onRecipeChange: setRecipe,
              capability: entry.capability,
              catalogFamilies: catalog,
              onSubmit,
            })}
          />
        );
      }
      try {
        const { container } = render(
          <I18nProvider>
            <Controlled />
          </I18nProvider>,
        );
        const trigger = container.querySelector('[data-composer-trigger="spec"]')!;
        expect(trigger.textContent).toContain("720P");
        fireEvent.click(trigger);
        const buttons = Array.from(
          document.querySelectorAll<HTMLButtonElement>(
            ".generation-composer-resolution-row button",
          ),
        );
        expect(buttons.map((button) => button.textContent)).toEqual(["480P", "720P", "1080P"]);
        expect(buttons[1]?.getAttribute("aria-pressed")).toBe("true");
        fireEvent.click(buttons[2]!);
        expect(container.querySelector('[data-composer-trigger="spec"]')?.textContent).toContain(
          "1080P",
        );
        fireEvent.click(screen.getByRole("button", { name: DICTIONARIES[locale].close }));
        fireEvent.click(
          screen.getByRole("button", { name: DICTIONARIES[locale].generationComposerSubmit }),
        );
        expect(onSubmit.mock.calls[0]?.[0].output.video.resolution).toBe("2K");
      } finally {
        localStorage.removeItem("mal_locale");
      }
    },
  );

  it("keeps successive edits in the draft and closes explicitly with focus restored", () => {
    const onSubmit = vi.fn();
    function ControlledComposer() {
      const [recipe, setRecipe] = useState(makeImageRecipe());
      return (
        <GenerationComposer {...composerProps({ recipe, onRecipeChange: setRecipe, onSubmit })} />
      );
    }
    const { container } = render(<ControlledComposer />);
    const trigger = container.querySelector<HTMLButtonElement>('[data-composer-trigger="spec"]')!;
    fireEvent.click(trigger);
    fireEvent.click(document.querySelector('[data-spec-choice="16:9"]')!);
    expect(screen.getByRole("dialog", { name: "Output settings" })).toBeTruthy();
    fireEvent.click(document.querySelector('[data-spec-choice="4"]')!);
    expect(document.querySelector('[data-spec-choice="16:9"]')?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(document.querySelector('[data-spec-choice="4"]')?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Generate" }));
    expect(onSubmit.mock.calls[0]?.[0].output.image).toMatchObject({ aspect: "16:9", count: 4 });
    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("falls back to the 1K/2K/4K image ladder without a capability projection", () => {
    // 20261007 图片分辨率 K 档兜底：无投影（模型菜单为空 / 首轮 validate 未回）时图片面板不再复用视频梯。
    const { container } = render(
      <GenerationComposer
        {...composerProps({
          capability: null,
          recipe: makeImageRecipe((recipe) => ({
            ...recipe,
            output: { image: { ...recipe.output.image, resolution: "2K" } },
          })),
        })}
      />,
    );
    fireEvent.click(container.querySelector('[data-composer-trigger="spec"]')!);
    expect(document.querySelector('[data-spec-choice="1K"]')).toBeTruthy();
    expect(document.querySelector('[data-spec-choice="4K"]')).toBeTruthy();
    expect(document.querySelector('[data-spec-choice="2K"]')?.getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(document.querySelector('[data-spec-choice="480p"]')).toBeNull();
  });

  it("regression: 未知视频档不追加且不支持的固定档禁用（2026-10-07）", () => {
    const onRecipeChange = vi.fn();
    const capability = {
      ...VIDEO_PROJECTION,
      modes: [
        {
          ...VIDEO_PROJECTION.modes[0]!,
          resolutionDurations: [{ resolution: "4K", durationsSec: [6] }],
        },
      ],
    };
    const { container, rerender } = render(
      <GenerationComposer
        {...composerProps({
          capability,
          onRecipeChange,
          recipe: makeVideoRecipe((recipe) => ({
            ...recipe,
            output: { video: { ...recipe.output.video, resolution: "4K" } },
          })),
        })}
      />,
    );
    fireEvent.click(container.querySelector('[data-composer-trigger="spec"]')!);
    const buttons = () =>
      Array.from(
        document.querySelectorAll<HTMLButtonElement>(".generation-composer-resolution-row button"),
      );
    expect(buttons().map((button) => button.textContent)).toEqual(["480P", "720P", "1080P"]);
    expect(buttons().every((button) => button.disabled)).toBe(true);
    fireEvent.click(buttons()[1]!);
    expect(onRecipeChange).not.toHaveBeenCalled();
    rerender(
      <GenerationComposer
        {...composerProps({ capability: null, onRecipeChange, recipe: makeVideoRecipe() })}
      />,
    );
    expect(buttons().map((button) => button.textContent)).toEqual(["480P", "720P", "1080P"]);
    expect(buttons().every((button) => !button.disabled)).toBe(true);
    fireEvent.click(buttons()[1]!);
    expect(onRecipeChange.mock.calls[0]?.[0].output.video.resolution).toBe("720p");
  });

  it("keeps count selected while duration stays at the recipe default", () => {
    const onSubmit = vi.fn();
    function ControlledComposer() {
      const [recipe, setRecipe] = useState(makeVideoRecipe());
      return (
        <GenerationComposer
          {...composerProps({
            recipe,
            onRecipeChange: setRecipe,
            capability: VIDEO_PROJECTION,
            onSubmit,
          })}
        />
      );
    }
    const { container } = render(<ControlledComposer />);
    fireEvent.click(container.querySelector('[data-composer-trigger="spec"]')!);
    // 20261004 高级选项下线：时长不再有选择入口，规格弹层只改数量；时长保持草稿默认值。
    fireEvent.click(document.querySelector('[data-spec-count="3"]')!);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Generate" }));
    expect(onSubmit.mock.calls[0]?.[0].output.video).toMatchObject({ durationSec: 6, count: 3 });
  });

  it("shows the submitting label and keeps duplicate submission blocked", () => {
    const props = composerProps({ submitPending: true });
    render(<GenerationComposer {...props} />);
    // 20261007 提交按钮收成圆形箭头（无文字）：提交中图标转 spinner，可朗读名仍由 aria-label 提供。
    const submit = screen.getByRole("button", { name: "Generating…" });
    expect(submit.querySelector(".gc-spin")).not.toBeNull();
    fireEvent.click(submit);
    expect(props.onSubmit).not.toHaveBeenCalled();
  });
});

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
    // 20260925 工具栏重设计：模态分段改成一个下拉触发器，显示当前的图片生成/视频生成选择（参考图2）。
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

  it("renders the output spec reading on the spec toolbar trigger", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    // 20260925/26 输入卡重设计：独立摘要行删除，读数并入规格触发器（比例 · 像素 · 张数），
    // 参考数由 @ 提及触发器与附件区承担。
    expect(html).toContain('data-composer-trigger="spec"');
    expect(html).toContain("1:1 · 1024x1024 · ×2");
  });

  it("uses real buttons, inputs and a textarea for the whole flow", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({
          recipe: makeVideoRecipe(),
          capability: VIDEO_PROJECTION,
        })}
      />,
    );
    // 20260925 工具栏重设计：下拉都是真实 button + 弹层；20261004 高级选项下线后整卡不再
    // 渲染 <input>（上传框要 onUpload 才出现）。模式 chip 按 D7.1 重新提供（模式菜单），
    // 20260926 的「删除模式 chip」红线已被取代。
    expect(html).toContain("<textarea");
    expect((html.match(/<button/g) ?? []).length).toBeGreaterThanOrEqual(4);
    expect((html.match(/<input /g) ?? []).length).toBe(3);
  });

  it("keeps the sound choice a native select where the route allows it", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({
          recipe: makeVideoRecipe((recipe) => ({ ...recipe, mode: "reference" as never })),
          capability: VIDEO_PROJECTION,
        })}
      />,
    );
    // `reference` offers optional audio → the silent/native select is rendered.
    expect((html.match(/<select /g) ?? []).length).toBeGreaterThanOrEqual(1);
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
    // 20260925 重设计去掉了行内的上移/下移按钮。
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
    // 20260925 反馈（红框内容不能出现）：缩略图照常渲染，但原先的冲突框与待移除面板永久下线——
    // 不可用角色的参考由各自缩略图上的 X 按钮移除。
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
    // 20260925 反馈：没有行内冲突框、没有「当前值/允许值」文案、也没有修复按钮——信号只有描边的规格
    // chip 与被挡住的提交。
    expect(html).not.toContain('data-composer-conflicts="true"');
    expect(html).not.toContain('data-capability-conflict="aspect_unsupported"');
    expect(html).not.toContain("Current: 9:16");
    expect(html).not.toContain('data-suggested-fix="true"');
    expect(html).toContain('data-composer-trigger="spec" data-chip="spec" data-conflict="true"');
    expect(html).toContain('data-unavailable="true"');
  });

  it("renders structural draft problems from the recipe schema", () => {
    // 20260912：原始空草稿是卡片的静止态——它隐含的「需要提示词」抱怨不渲染任何错误（空草稿无报错）。
    const empty = makeImageRecipe((recipe) => ({ ...recipe, prompt: { text: "" } }));
    const pristine = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ recipe: empty })} />,
    );
    expect(pristine).not.toContain('data-composer-conflicts="true"');
    expect(pristine).not.toContain('data-draft-issue="generation_prompt_or_input_required"');

    // 非 pristine 的结构问题同样不显示（20260925 反馈）：不能有任何诊断框重新出现。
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
    // 画幅/分辨率/时长/张数收进了同一个弹层——描边落在它的触发器上，映射到第一个冲突字段。
    expect(html).toContain('data-composer-trigger="spec" data-chip="spec" data-conflict="true"');
    // 无关的触发器保持不描边。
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
    // 冲突仍然让提交不可用（可聚焦、可解释）。
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('data-unavailable="true"');
  });

  it("never renders the validate API's recipe_incomplete complaint, in any draft state", () => {
    // 20260912 修复：空草稿的校验答复（`recipe_incomplete`）由 placeholder 隐含、用户也无从处理，所以不
    // 渲染任何错误。父级会保留上一次答复直到新结果到达，用户敲下第一个字符时这条抱怨仍在 props 里——
    // 打字过程中同样不许弹出来（打字时不弹任何文字）。
    // 只在 wire 上存在的 code：validate API 针对空草稿发出，不属于共享的能力 code 联合——这里为传
    // props 转换类型。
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

    // 打字不能暴露出过期的空草稿抱怨（回归）。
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
    const { container } = render(
      <GenerationComposer {...composerProps({ recipe, capability: VIDEO_PROJECTION })} />,
    );
    // 20260925 输入卡重设计：声音从分段按钮改成原生 select（裸 chip）——两个选项都在，
    // 草稿的 native 是当前选中项。
    const sound = container.querySelector<HTMLSelectElement>('select[aria-label="Sound"]');
    expect(sound).not.toBeNull();
    expect(Array.from(sound?.options ?? []).map((option) => option.textContent)).toEqual([
      "Silent",
      "Native audio",
    ]);
    expect(sound?.value).toBe("native");
    cleanup();
  });

  it("hides the sound control entirely when output audio is none", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(html).not.toContain('aria-label="Sound"');
    expect(html).not.toContain("always outputs native sound");
  });
});

describe("GenerationComposer 高级选项恢复（20261004）", () => {
  it("恢复原控件并遵守模式能力门控", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer
        {...composerProps({
          recipe: makeVideoRecipe((recipe) => ({ ...recipe, mode: "reference" })),
          capability: VIDEO_PROJECTION,
        })}
      />,
    );
    // 本轮用户明确确认恢复高级选项，保留负向提示词的原不渲染行为。
    expect(html).toContain('data-advanced="true"');
    for (const label of ["Seed", "Frame rate", "Prompt enhancement", "Economy mode"]) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    expect(html).not.toContain('aria-label="Negative prompt"');
    expect(html).not.toContain('data-chip="advanced"');
  });

  it("groups the compact chips separately from the pinned submit action", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(html).toContain('data-composer-chips="true"');
    expect(html.indexOf('data-composer-chips="true"')).toBeLessThan(
      html.indexOf('data-generation-submit="true"'),
    );
  });
});

describe("GenerationComposer 工具条参数与目录说明（20261004）", () => {
  function catalogEntry(
    overrides: Partial<CreationModelCatalogEntry> = {},
  ): CreationModelCatalogEntry {
    return {
      capability: VIDEO_PROJECTION,
      familyId: "fixture-video",
      familyLabel: "Fixture Video",
      familyProviderName: "Fixture Provider",
      deployment: "cloud",
      availability: "connected",
      rank: 0,
      recommended: { aspect: "16:9", resolution: "768p", durationSec: 6 },
      tierNotes: { "768p": "native" },
      parameters: {},
      ...overrides,
    };
  }

  it("视频时长位于规格后且与高级选项双向同步，提交使用更新后的 recipe", () => {
    const onSubmit = vi.fn();
    function Controlled() {
      const [recipe, setRecipe] = useState(makeVideoRecipe());
      return (
        <GenerationComposer
          {...composerProps({
            recipe,
            capability: VIDEO_PROJECTION,
            onRecipeChange: setRecipe,
            onSubmit,
          })}
        />
      );
    }
    const { container } = render(<Controlled />);
    const chip = container.querySelector<HTMLSelectElement>('[data-chip="duration"] select')!;
    const advanced = container.querySelector<HTMLSelectElement>(
      ".generation-composer-advanced-panel select",
    )!;
    expect(Array.from(chip.options, (option) => option.textContent)).toEqual(["8s", "6s", "4s"]);
    expect(
      container
        .querySelector('[data-composer-trigger="spec"]')
        ?.parentElement?.nextElementSibling?.getAttribute("data-chip"),
    ).toBe("duration");
    fireEvent.change(chip, { target: { value: "8" } });
    expect(advanced.value).toBe("8");
    expect(container.querySelector('[data-composer-trigger="spec"]')?.textContent).toContain("8s");
    fireEvent.change(advanced, { target: { value: "4" } });
    expect(chip.value).toBe("4");
    fireEvent.click(screen.getByRole("button", { name: "Generate" }));
    expect(onSubmit.mock.calls[0]?.[0].output.video).toMatchObject({
      durationSec: 4,
      resolution: "768p",
      aspect: "16:9",
    });
  });

  it("图片模式两处都不出现时长，未加载能力的视频保留当前时长", () => {
    const { container, rerender } = render(<GenerationComposer {...composerProps()} />);
    expect(screen.queryByLabelText("Duration (seconds)")).toBeNull();
    expect(container.querySelector('[data-chip="duration"]')).toBeNull();
    rerender(
      <GenerationComposer {...composerProps({ recipe: makeVideoRecipe(), capability: null })} />,
    );
    expect(container.querySelector<HTMLSelectElement>('[data-chip="duration"] select')?.value).toBe(
      "6",
    );
  });

  it("非法当前时长保持可见且只描边，无内联冲突提示", () => {
    const recipe = makeVideoRecipe((base) => ({
      ...base,
      output: { video: { ...base.output.video, durationSec: 99 } },
    }));
    const { container } = render(
      <GenerationComposer {...composerProps({ recipe, capability: VIDEO_PROJECTION })} />,
    );
    expect(container.querySelector('[data-chip="duration"]')?.getAttribute("data-conflict")).toBe(
      "true",
    );
    expect(container.querySelector<HTMLSelectElement>('[data-chip="duration"] select')?.value).toBe(
      "99",
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("切分辨率保留合法时长，退档后两处控件同步且候选来自新分辨率", () => {
    const capability: UiCapabilityProjection = {
      ...VIDEO_PROJECTION,
      modes: [
        {
          ...VIDEO_PROJECTION.modes[0]!,
          resolutionDurations: [
            { resolution: "768p", durationsSec: [4, 6, 8] },
            { resolution: "1080p", durationsSec: [4] },
            { resolution: "480p", durationsSec: [6, 8] },
          ],
        },
      ],
    };
    function Controlled() {
      const [recipe, setRecipe] = useState(makeVideoRecipe());
      return (
        <GenerationComposer {...composerProps({ recipe, capability, onRecipeChange: setRecipe })} />
      );
    }
    const { container } = render(<Controlled />);
    fireEvent.click(container.querySelector('[data-composer-trigger="spec"]')!);
    fireEvent.click(document.querySelector('[data-spec-choice="480p"]')!);
    const chip = container.querySelector<HTMLSelectElement>('[data-chip="duration"] select')!;
    expect(chip.value).toBe("6");
    expect(Array.from(chip.options, (option) => option.value)).toEqual(["8", "6"]);
    fireEvent.click(document.querySelector('[data-spec-choice="1080p"]')!);
    expect(chip.value).toBe("4");
    expect(
      container.querySelector<HTMLSelectElement>(".generation-composer-advanced-panel select")
        ?.value,
    ).toBe("4");
  });

  it.each([
    ["en", "Cloud", "Local", "Available", "Degraded"],
    ["zh", "云端", "本地", "可用", "降级"],
    ["ja", "クラウド", "ローカル", "利用可能", "機能制限あり"],
  ] as const)(
    "%s 的视频固定三档与模型部署、状态说明实际可见",
    (locale, cloud, local, available, degraded) => {
      localStorage.setItem("mal_locale", locale);
      const capability: UiCapabilityProjection = {
        ...VIDEO_PROJECTION,
        modes: [
          {
            ...VIDEO_PROJECTION.modes[0]!,
            resolutionDurations: ["480p", "768p", "1080p", "2K"].map((resolution) => ({
              resolution,
              durationsSec: [6],
            })),
          },
        ],
      };
      const families = [
        catalogEntry({
          capability,
          tierNotes: { "480p": "draft", "768p": "native", "1080p": "hd", "2K": "upscaled" },
        }),
        catalogEntry({
          familyId: "fixture-local",
          familyLabel: "Fixture Local",
          deployment: "local",
          availability: "degraded",
        }),
        catalogEntry({ familyId: "fixture-unavailable", availability: "unavailable" }),
      ];
      const { container } = render(
        <I18nProvider>
          <GenerationComposer
            {...composerProps({ recipe: makeVideoRecipe(), capability, catalogFamilies: families })}
          />
        </I18nProvider>,
      );
      fireEvent.click(container.querySelector('[data-composer-trigger="spec"]')!);
      expect(
        Array.from(
          document.querySelectorAll(".generation-composer-resolution-row button"),
          (button) => button.textContent,
        ),
      ).toEqual(["480P", "720P", "1080P"]);
      expect(document.querySelector('[data-spec-choice="2K"]')).toBeNull();
      expect(
        document.querySelector(
          ".generation-composer-resolution-row .generation-composer-tier-note",
        ),
      ).toBeNull();
      fireEvent.keyDown(document, { key: "Escape" });
      fireEvent.click(container.querySelector('[data-composer-trigger="model"]')!);
      const meta = Array.from(
        document.querySelectorAll(".generation-composer-model-meta"),
        (node) => node.textContent,
      );
      expect(meta).toEqual([
        `Fixture Provider · ${cloud} · ${available}`,
        `Fixture Provider · ${local} · ${degraded}`,
        `Fixture Provider · ${cloud} · ${DICTIONARIES[locale].generationComposerModelUnavailable}`,
      ]);
      localStorage.removeItem("mal_locale");
    },
  );

  it("有目录但无对应档位说明不造空行；无目录也不渲染模型 meta", () => {
    const { container, rerender } = render(
      <GenerationComposer
        {...composerProps({
          recipe: makeVideoRecipe(),
          capability: VIDEO_PROJECTION,
          catalogFamilies: [catalogEntry({ tierNotes: {} })],
        })}
      />,
    );
    fireEvent.click(container.querySelector('[data-composer-trigger="spec"]')!);
    expect(document.querySelector(".generation-composer-tier-note")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    rerender(
      <GenerationComposer
        {...composerProps({ recipe: makeVideoRecipe(), capability: VIDEO_PROJECTION })}
      />,
    );
    fireEvent.click(container.querySelector('[data-composer-trigger="spec"]')!);
    expect(document.querySelector(".generation-composer-tier-note")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(container.querySelector('[data-composer-trigger="model"]')!);
    expect(document.querySelector('[data-composer-menu="model"]')?.textContent).toContain(
      "No models yet",
    );
    expect(document.querySelector(".generation-composer-model-meta")).toBeNull();
  });
});

describe("GenerationComposer submit flow (request_id / 防双击 / 错误)", () => {
  it("marks the submit unavailable with aria-disabled and pending copy while submitting", () => {
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ submitPending: true })} />,
    );
    expect(html).toContain('data-generation-submit="true"');
    // 20260912：用 `aria-disabled`（可聚焦、可解释）而不是 `disabled`。
    expect(html).toContain('aria-disabled="true"');
    // 20261007：按钮是圆形箭头（无文字），提交中转 spinner；可朗读名由 aria-label 提供。
    expect(html).toContain('aria-label="Generating…"');
    expect(html).toContain("gc-spin");
    expect(html).not.toContain(">Generate</button>");
    expect(html).not.toContain(">Generating…</span>");
  });

  it("keeps the round icon submit explainable on an invalid draft", () => {
    const broken = makeVideoRecipe((recipe) => ({
      ...recipe,
      output: { video: { ...recipe.output.video, aspect: "9:16" } },
    }));
    const html = renderToStaticMarkup(
      <GenerationComposer {...composerProps({ recipe: broken, capability: VIDEO_PROJECTION })} />,
    );
    // 草稿非法 → 进入不可用状态，但不失去可聚焦性。
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('data-unavailable="true"');
    // 绝不加硬的 `disabled` 属性（语义由 `aria-disabled` 承担）。
    expect(html).not.toContain('disabled=""');
  });

  // 20261007 产品决策：提交结果不再由 composer 行内呈现（原来是三个 `role="alert"` 的
  // `data-submit-error` 段落），改由父级发到共享反馈栈的右下角 toast。这里锁住 composer 侧
  // 一点提交结果都不渲染——旧的节点与三条文案都不能复活，否则会出现行内与 toast 两处同时报错。
  it("renders no submit result of its own (2026-10-07: moved to the feedback stack)", () => {
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps()} />);
    expect(html).not.toContain("data-submit-error");
    expect(html).not.toContain("Submission failed");
    expect(html).not.toContain("already submitted");
    expect(html).not.toContain("The workflow behind this model is gone");
  });

  it("keeps an unsupported current route from gating the submit away (20260926 mode chip removed)", () => {
    const stale = makeImageRecipe((recipe) => ({ ...recipe, mode: "first" as never }));
    const html = renderToStaticMarkup(<GenerationComposer {...composerProps({ recipe: stale })} />);
    // The route strip is gone: the mode is no longer user-editable, so nothing
    // renders the mode value back at the user.
    expect(html).not.toContain('data-chip="mode"');
    expect(html).not.toContain('value="first"');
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
    // 20260925 工具栏重设计：没有目录且策略是 auto 时，模型触发器显示
    // `t.generationComposerModelEmpty`（不虚构任何选项），提交入口照常接线。
    expect(html).toContain("No models yet");
    expect(html).toContain('data-generation-submit="true"');
    // 20260925 工具栏重设计：模型触发器总会渲染，没有目录时读作空态占位（不虚构任何模型行）——
    // 旧断言「没有目录就没有模型选择器」已过期，「不虚构」的契约由占位符与零候选行承担。
    expect(html).toContain('data-composer-trigger="model"');
    expect(html).toContain("generation-composer-trigger-placeholder");
    expect(html).not.toContain('data-composer-option="true"');
  });

  // F-033 曾要求空态解释原因与被过滤数量；20261007 反馈裁决反转：空态只显示「暂无模型」，
  // 不加任何解释——被过滤连接的状态由设置页承载，菜单不重复出现额外文案。
  it("shows only 暂无模型 in the empty model menu without any explanation", () => {
    const { container } = render(
      <GenerationComposer {...composerProps({ capability: null, catalogFamilies: [] })} />,
    );
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-composer-trigger="model"]')!);
    const menu = document.querySelector('[data-composer-menu="model"]');
    expect(menu?.textContent).toBe(DICTIONARIES.en.generationComposerModelEmpty);
    expect(document.querySelectorAll('[data-composer-option="true"]').length).toBe(0);
    cleanup();
  });

  it("renders the ratio popover choices for image modality", () => {
    const { container } = render(<GenerationComposer {...composerProps()} />);
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-composer-trigger="spec"]')!);
    const menu = document.querySelector('[data-composer-menu="spec"]');
    expect(menu).not.toBeNull();
    expect(menu?.textContent).toContain("Select aspect");
    expect(menu?.textContent).toContain("Select resolution");
    expect(menu?.textContent).toContain("Select count");
    // 1:1 是草稿的画幅——按下；16:9 来自投影。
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
    // 20260925 输入卡重设计：上传框在提示词左侧的附件列里，排在规格 chip 行/提交之前。
    const uploadIndex = html.indexOf('data-composer-upload="true"');
    const promptIndex = html.indexOf('aria-label="Prompt"');
    const chipsIndex = html.indexOf('data-composer-chips="true"');
    const submitIndex = html.indexOf('data-generation-submit="true"');
    expect(uploadIndex).toBeGreaterThanOrEqual(0);
    expect(uploadIndex).toBeLessThan(promptIndex);
    expect(uploadIndex).toBeLessThan(chipsIndex);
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
    // 图2：参考条是卡身的第一个元素，上传入口跟在它后面，提示词在附件列右侧。
    const trayIndex = html.indexOf('data-reference-tray="true"');
    const uploadIndex = html.indexOf('data-composer-upload="true"');
    const promptIndex = html.indexOf('aria-label="Prompt"');
    expect(trayIndex).toBeGreaterThanOrEqual(0);
    expect(trayIndex).toBeLessThan(uploadIndex);
    expect(uploadIndex).toBeLessThan(promptIndex);
    // 有参考时倾斜大框缩成紧凑 chip（没有说明文字）；上传的可访问名仍在。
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
    // 当前行带勾；选另一行会重定模态。
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(options[1]!);
    expect(onRecipeChange).toHaveBeenCalledTimes(1);
    const updated = onRecipeChange.mock.calls[0]?.[0] as GenerationRecipe;
    expect(updated.modality).toBe("video");
    cleanup();
  });

  it("re-pins the model selection to the new modality's catalog profile when switching with a catalog（regression: 跨模态切模态生成无响应，2026-10-07，fixlog docs/fixlog/2026-10-07-跨模态切模态生成无响应.md）", () => {
    const onRecipeChange = vi.fn();
    const recipe = makeVideoRecipe((base) => ({
      ...base,
      selection: {
        policy: "pinned" as const,
        providerId: COMFYUI_STUDIO_VIDEO_T2V_GENERATION_PROFILE.providerId,
        modelName: COMFYUI_STUDIO_VIDEO_T2V_GENERATION_PROFILE.modelName,
      },
    }));
    const { container } = render(
      <GenerationComposer
        {...composerProps({
          recipe,
          capability: VIDEO_PROJECTION,
          catalogFamilies: localCatalogFixture(),
          onRecipeChange,
        })}
      />,
    );
    fireEvent.click(
      container.querySelector<HTMLButtonElement>('[data-composer-trigger="modality"]')!,
    );
    const options = document.querySelectorAll<HTMLButtonElement>(
      '[data-composer-menu="modality"] [data-composer-option="true"]',
    );
    // 菜单行序固定 [image, video]；当前 video 行带勾，点第一行切到图片。
    expect(options[0]?.getAttribute("aria-selected")).toBe("false");
    fireEvent.click(options[0]!);
    expect(onRecipeChange).toHaveBeenCalledTimes(1);
    const updated = onRecipeChange.mock.calls[0]?.[0] as GenerationRecipe;
    expect(updated.modality).toBe("image");
    // 钉选必须跟着模态走：图片配方带着视频档的 pin 提交会被服务端按 capability_conflict
    // 拒掉，而界面只在模态 chip 上描边、模型触发器又兜底显示别的族——用户感知「点击没反应」。
    expect(updated.selection).toEqual({
      policy: "pinned",
      providerId: COMFYUI_STUDIO_IMAGE_T2I_GENERATION_PROFILE.providerId,
      modelName: COMFYUI_STUDIO_IMAGE_T2I_GENERATION_PROFILE.modelName,
    });
    cleanup();
  });

  it("lists ONE row per model family and reports the family pick (20260926)", () => {
    const onSelectModelFamily = vi.fn();
    const { container } = render(
      <GenerationComposer
        {...composerProps({
          recipe: makeVideoRecipe(),
          capability: VIDEO_PROJECTION,
          catalogFamilies: localCatalogFixture(),
          onSelectModelFamily,
        })}
      />,
    );
    // Trigger reads the family label, never a raw profile id.
    expect(container.querySelector('[data-composer-trigger="model"]')?.textContent).toContain(
      "MiniMax H3",
    );
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-composer-trigger="model"]')!);
    const menu = document.querySelector('[data-composer-menu="model"]');
    // The local H3 family bundles three profiles (t2v / i2v / ref2va) — one row.
    const options = document.querySelectorAll<HTMLButtonElement>(
      '[data-composer-menu="model"] [data-composer-option="true"]',
    );
    expect(options.length).toBe(1);
    expect(menu?.textContent).toContain("MiniMax H3");
    expect(menu?.textContent).not.toContain("cwf_");
    expect(menu?.textContent).not.toContain("comfyui:");
    fireEvent.click(options[0]!);
    expect(onSelectModelFamily).toHaveBeenCalledWith("minimax-h3-local");
    cleanup();
  });

  it("shows the localized family label as the trigger after a family pin", () => {
    const recipe = makeVideoRecipe((base) => ({
      ...base,
      selection: {
        policy: "pinned",
        providerId: "comfyui",
        modelName: "comfyui-minimax-h3-configa-ref2va",
      },
    }));
    const { container } = render(
      <GenerationComposer
        {...composerProps({
          recipe,
          capability: VIDEO_PROJECTION,
          catalogFamilies: localCatalogFixture(),
        })}
      />,
    );
    expect(container.querySelector('[data-composer-trigger="model"]')?.textContent).toContain(
      "MiniMax H3",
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
    // 20260925 反馈：行里显示文件名 + 缩略图，不再只显示 mime 类型。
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
      // 提示词留空：提及的触发点与插入下标都相对于用户刚输入的 DOM 值，受控 recipe 必须与之匹配。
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
    // 20261004 反馈：菜单行在文件名旁配缩略图——图片走授权媒体入口，视频行渲染种类图标不产破图。
    const options = container.querySelectorAll<HTMLButtonElement>('[data-mention-option="true"]');
    const imageThumb = options[0]?.querySelector("img");
    expect(imageThumb).not.toBeNull();
    expect(imageThumb?.getAttribute("src")).toBe("/api/media-versions/mv_a");
    expect(options[1]?.querySelector("img")).toBeNull();
    expect(options[1]?.querySelector(".generation-composer-asset-icon")).not.toBeNull();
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
    // 第 1 次调用是按键本身（受控编辑器）；第 2 次改写「@」。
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
    // 第 1 次调用是按键本身（受控编辑器）；第 2 次改写「@」。
    expect(onRecipeChange).toHaveBeenCalledTimes(2);
    const updated = onRecipeChange.mock.calls[1]?.[0] as GenerationRecipe;
    expect(updated.prompt.text).toBe("@wave.mp4 ");

    // 重新打开后 Escape 关闭且不选中（按键停在菜单里——不能冒泡到 shell 的抽屉处理）。
    type(textarea, "@");
    expect(container.querySelector('[data-mention-menu="true"]')).not.toBeNull();
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(container.querySelector('[data-mention-menu="true"]')).toBeNull();
    // 两次按键 + 一次选中；Escape 本身不改写任何内容。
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

/* 20261004 视频规格对齐即梦（参考图红框）：规格弹层的「选择生成数量」段 + 画幅方框随比例变形。 */

describe("GenerationComposer video spec panel (20261004 生成数量 / 方框变形)", () => {
  function renderVideoSpec(recipe = makeVideoRecipe()) {
    const onRecipeChange = vi.fn();
    const props = composerProps({ recipe, capability: VIDEO_PROJECTION, onRecipeChange });
    const { container } = render(<GenerationComposer {...props} />);
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-composer-trigger="spec"]')!);
    const menu = document.querySelector('[data-composer-menu="spec"]');
    if (!menu) throw new Error("spec menu missing");
    return { onRecipeChange, menu };
  }

  it("offers the 生成数量 section with 1-4 for video drafts and marks the current count", () => {
    const { menu } = renderVideoSpec();
    expect(menu.textContent).toContain("Select count");
    const counts = [1, 2, 3, 4].map(
      (count) => document.querySelector(`[data-spec-count="${count}"]`)!,
    );
    expect(counts.length).toBe(4);
    expect(counts[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(counts[3]?.getAttribute("aria-pressed")).toBe("false");
  });

  it("writes the picked count back into the video output block", () => {
    const { onRecipeChange } = renderVideoSpec();
    fireEvent.click(document.querySelector('[data-spec-count="3"]')!);
    expect(onRecipeChange).toHaveBeenCalledTimes(1);
    const next = onRecipeChange.mock.calls[0]?.[0] as GenerationRecipe;
    if (next.modality !== "video") throw new Error("expected a video recipe");
    expect(next.output.video.count).toBe(3);
    // 数量切换不惊动其它规格轴。
    expect(next.output.video.durationSec).toBe(6);
    expect(next.output.video.aspect).toBe("16:9");
  });

  it("treats a legacy draft without count as count 1 (aria-pressed on the 1 chip)", () => {
    // 旧草稿没有 count 字段；面板按 1 处理而不是报错。
    const { onRecipeChange } = renderVideoSpec();
    const one = document.querySelector('[data-spec-count="1"]')!;
    expect(one.getAttribute("aria-pressed")).toBe("true");
    expect(onRecipeChange).not.toHaveBeenCalled();
  });

  it("sizes the ratio boxes from the ratio (21:9 wide, 9:16 tall) instead of one fixed box", () => {
    const recipe = makeVideoRecipe((recipe) => ({
      ...recipe,
      output: {
        video: {
          ...recipe.output.video,
          aspect: "16:9",
        },
      },
    }));
    const capability: UiCapabilityProjection = {
      ...VIDEO_PROJECTION,
      modes: [
        {
          ...VIDEO_PROJECTION.modes[0]!,
          aspect: { kind: "fixed", values: ["21:9", "16:9", "1:1", "9:16"] },
        },
      ],
    };
    const props = composerProps({ recipe, capability });
    const { container } = render(<GenerationComposer {...props} />);
    fireEvent.click(container.querySelector<HTMLButtonElement>('[data-composer-trigger="spec"]')!);
    const wide = document.querySelector<HTMLElement>(
      '[data-spec-choice="21:9"] .generation-composer-ratio-icon',
    );
    const tall = document.querySelector<HTMLElement>(
      '[data-spec-choice="9:16"] .generation-composer-ratio-icon',
    );
    const square = document.querySelector<HTMLElement>(
      '[data-spec-choice="1:1"] .generation-composer-ratio-icon',
    );
    expect(wide?.style.width).toBe("14px");
    expect(wide?.style.height).toBe("6px");
    expect(tall?.style.width).toBe("8px");
    expect(tall?.style.height).toBe("14px");
    expect(square?.style.width).toBe("14px");
    expect(square?.style.height).toBe("14px");
  });
});

describe("GenerationComposer Ctrl+Enter / Cmd+Enter 快捷提交", () => {
  it("submits the form on Ctrl+Enter from prompt textarea", () => {
    const onSubmit = vi.fn();
    const { container } = render(<GenerationComposer {...composerProps({ onSubmit })} />);
    const textarea = container.querySelector("textarea")!;
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("submits the form on Cmd+Enter (metaKey) from prompt textarea", () => {
    const onSubmit = vi.fn();
    const { container } = render(<GenerationComposer {...composerProps({ onSubmit })} />);
    const textarea = container.querySelector("textarea")!;
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("does not submit on Ctrl+Enter if submitPending is true", () => {
    const onSubmit = vi.fn();
    const { container } = render(
      <GenerationComposer {...composerProps({ onSubmit, submitPending: true })} />,
    );
    const textarea = container.querySelector("textarea")!;
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
