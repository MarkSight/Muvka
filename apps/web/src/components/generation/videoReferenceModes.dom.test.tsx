import { localCatalogFixture } from "@/lib/creationModelCatalog.fixture";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { I18nProvider } from "@/lib/i18n/provider";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GenerationComposer, type GenerationComposerProps } from "./GenerationComposer";
import { initialGenerationRecipe } from "./creationComposerModel";

/** 真实本地目录复现参考入口消失；合成参考能力只验证菜单与草稿，不证明模型部署。 */
function videoProps(): GenerationComposerProps {
  const catalog = localCatalogFixture().filter((entry) => entry.capability.modality === "video");
  return {
    recipe: { ...initialGenerationRecipe("video"), prompt: { text: "A continuous shot" } },
    catalogFamilies: catalog,
    capability: catalog[0]!.capability,
    onRecipeChange: vi.fn(),
    remoteConflicts: [],
    submitPending: false,
    onValidateRequest: vi.fn(),
    onSubmit: vi.fn(),
  };
}

/** 沿用真实规格轴，只替换模式输入为两张参考图，避免与实际部署能力混淆。 */
function withReferenceCatalog(props: GenerationComposerProps): GenerationComposerProps {
  const entry = props.catalogFamilies![0]!;
  return {
    ...props,
    catalogFamilies: [
      ...props.catalogFamilies!,
      {
        ...entry,
        capability: {
          ...entry.capability,
          modes: [
            {
              ...entry.capability.modes[0]!,
              mode: "reference",
              inputRoles: [{ role: "reference_image", min: 1, max: 2 }],
              maxMixedInputs: 2,
            },
          ],
        },
      },
    ],
  };
}

function openModes(container: HTMLElement) {
  fireEvent.click(container.querySelector('[data-composer-trigger="mode"]')!);
  return screen.getByRole("listbox");
}

afterEach(() => {
  cleanup();
  localStorage.removeItem("mal_locale");
});

describe("video reference mode discovery", () => {
  // 对应 docs/fixlog/2026-10-07-video-reference-modes.md。
  it.each(["en", "zh", "ja"] as const)(
    "regression: 本地模型只支持帧模式时参考入口仍可见（2026-10-07） %s",
    (locale) => {
      localStorage.setItem("mal_locale", locale);
      const props = videoProps();
      const { container } = render(
        <I18nProvider>
          <GenerationComposer {...props} />
        </I18nProvider>,
      );
      const menu = openModes(container);
      const t = DICTIONARIES[locale];
      const labels = [
        t.generationComposerModeVideoText,
        t.generationComposerModeReference,
        t.generationComposerModeFirstLast,
        t.generationComposerModeSmartMultiFrame,
      ];
      expect([...menu.querySelectorAll('[role="option"]')].map((row) => row.textContent)).toEqual(
        labels,
      );
      for (const label of [
        t.generationComposerModeReference,
        t.generationComposerModeSmartMultiFrame,
      ]) {
        const row = screen.getByRole("option", { name: label }) as HTMLButtonElement;
        expect(row.disabled).toBe(true);
        expect(row.title).toBe(t["generation.capability.mode_unsupported"]);
        fireEvent.click(row);
      }
      expect(props.onRecipeChange).not.toHaveBeenCalled();
      expect(
        (
          screen.getByRole("option", {
            name: t.generationComposerModeVideoText,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
      expect(
        (
          screen.getByRole("option", {
            name: t.generationComposerModeFirstLast,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
    },
  );

  it.each([
    ["generationComposerModeReference", undefined],
    ["generationComposerModeSmartMultiFrame", "smart_multi_frame"],
  ] as const)("目录更新后 %s 可选择且保留原策略", (labelKey, strategy) => {
    const props = videoProps();
    const { container, rerender } = render(<GenerationComposer {...props} />);
    openModes(container);
    rerender(<GenerationComposer {...withReferenceCatalog(props)} />);
    const row = screen.getByRole("option", {
      name: DICTIONARIES.en[labelKey],
    }) as HTMLButtonElement;
    expect(row.disabled).toBe(false);
    fireEvent.click(row);
    expect(props.onRecipeChange).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "reference",
        controls: expect.objectContaining(strategy ? { videoReferenceStrategy: strategy } : {}),
      }),
    );
    expect(vi.mocked(props.onRecipeChange).mock.calls[0]![0].controls.videoReferenceStrategy).toBe(
      strategy,
    );
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("显式空目录保留四项并禁止选择", () => {
    const props = { ...videoProps(), catalogFamilies: [] };
    const { container } = render(<GenerationComposer {...props} />);
    const rows = openModes(container).querySelectorAll<HTMLButtonElement>('[role="option"]');
    expect(rows.length).toBe(4);
    expect([...rows].every((row) => row.disabled)).toBe(true);
  });

  it("目录未提供时保留四项草稿编辑入口", () => {
    const props = { ...videoProps(), catalogFamilies: undefined };
    const { container } = render(<GenerationComposer {...props} />);
    const rows = openModes(container).querySelectorAll<HTMLButtonElement>('[role="option"]');
    expect(rows.length).toBe(4);
    expect([...rows].every((row) => !row.disabled)).toBe(true);
  });

  it("旧首帧草稿仍显示选中项且保留四个常驻入口", () => {
    const props = videoProps();
    props.recipe = { ...props.recipe, mode: "first" };
    const { container } = render(<GenerationComposer {...props} />);
    expect(openModes(container).querySelectorAll('[role="option"]').length).toBe(5);
    expect(
      screen
        .getByRole("option", { name: DICTIONARIES.en.generationComposerModeFirst })
        .getAttribute("aria-selected"),
    ).toBe("true");
  });
});
