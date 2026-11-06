/**
 * 资产页的视角与光影入口（D-713 / D-714 / D-716）：新增视角按钮与对话框、场景光影基准区，
 * 以及页面接线用的纯函数（基准解析、视角默认名、分镜场景光影取回）。
 */
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import type { LightingSpec, ViewAngleSpec } from "@muvka/shared";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";

vi.mock("@/lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: "en", t: DICTIONARIES.en }) };
});
vi.mock("../lib/i18n/provider", async () => {
  const { DICTIONARIES } = await import("@/lib/i18n/dictionaries");
  return { useI18n: () => ({ locale: "en", t: DICTIONARIES.en }) };
});

import {
  AddViewDialog,
  AssetDerivedRows,
  SceneLightingBaseline,
  addViewEntry,
  defaultViewAngleName,
  parseLightingBaseline,
  sceneLightingForAssets,
} from "./AssetDerivedRows";

const t = DICTIONARIES.en;

beforeEach(() => {
  // jsdom 不实现原生模态：只模拟 open / close
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      writable: true,
      value() {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      writable: true,
      value() {
        this.open = false;
        this.dispatchEvent(new Event("close"));
      },
    },
  });
});
afterEach(cleanup);

const lighting: LightingSpec = {
  version: 1,
  preset: "golden_hour",
  key: { direction: "back_right", height: "low", quality: "medium" },
  rim: { side: "right", strength: "subtle" },
  colorTempK: 3200,
  contrast: "medium",
};

describe("parseLightingBaseline", () => {
  it("接受 JSON 文本与对象，非法值返回 null", () => {
    expect(parseLightingBaseline(JSON.stringify(lighting))).toEqual(lighting);
    expect(parseLightingBaseline(lighting)).toEqual(lighting);
    expect(parseLightingBaseline(null)).toBeNull();
    expect(parseLightingBaseline("not json")).toBeNull();
    expect(parseLightingBaseline(JSON.stringify({ version: 1, preset: "nope" }))).toBeNull();
  });
});

describe("addViewEntry", () => {
  it("只有角色 / 场景 / 道具有入口；没有任何图时禁用并说明原因", () => {
    expect(addViewEntry({ type: "audio", referenceImagePath: "x" })).toBeNull();
    expect(addViewEntry({ type: "character", referenceImagePath: null })).toEqual({
      disabled: true,
      reasonKey: "deriveNeedsReference",
    });
    expect(
      addViewEntry({ type: "scene", referenceImagePath: null, generatedImagePath: "g.png" }),
    ).toEqual({ disabled: false, reasonKey: null });
    expect(addViewEntry({ type: "prop", referenceImagePath: "r.png" })).toEqual({
      disabled: false,
      reasonKey: null,
    });
  });
});

describe("defaultViewAngleName", () => {
  it("由视角参数拼出确定的短标签，且不超过服务端的 80 字符上限", () => {
    const view: ViewAngleSpec = {
      version: 1,
      azimuthDeg: 45,
      elevationDeg: 15,
      shotSize: "medium",
      lensMm: 50,
    };
    const name = defaultViewAngleName(view, t);
    expect(name).toContain("45°");
    expect(name).toContain("15°");
    expect(name).toContain("50mm");
    expect(name.length).toBeLessThanOrEqual(80);
    expect(defaultViewAngleName(view, t)).toBe(name);
  });
});

describe("sceneLightingForAssets", () => {
  const scene = { id: "a1", type: "scene", lightingBaseline: JSON.stringify(lighting) };
  const other = { id: "a2", type: "scene", lightingBaseline: null };
  const character = { id: "a3", type: "character", lightingBaseline: JSON.stringify(lighting) };

  it("取分镜关联资产里第一个有基准的场景（按资产 id 排序，与服务端清单一致）", () => {
    expect(sceneLightingForAssets(["a3", "a2", "a1"], [character, other, scene])).toEqual(lighting);
  });

  it("没有场景或场景没有基准时返回 null", () => {
    expect(sceneLightingForAssets(["a3"], [character])).toBeNull();
    expect(sceneLightingForAssets(["a2"], [other])).toBeNull();
    expect(sceneLightingForAssets([], [scene])).toBeNull();
  });
});

describe("AssetDerivedRows 新增视角按钮", () => {
  const baseAsset = { type: "character", sheetKind: null, referenceImagePath: "ref.png" };

  it("有入口且有图时可点，点击交回父页面", () => {
    const onAddView = vi.fn();
    render(
      <AssetDerivedRows
        projectId="p1"
        derived={[]}
        candidatesById={new Map()}
        ratio="16:9"
        onSelectCandidate={() => {}}
        onOpenPreview={() => {}}
        baseAsset={baseAsset}
        onAddView={onAddView}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: t.viewAngleAdd }));
    expect(onAddView).toHaveBeenCalledTimes(1);
  });

  it("没有任何图时按钮禁用，并用 title 说明原因", () => {
    render(
      <AssetDerivedRows
        projectId="p1"
        derived={[]}
        candidatesById={new Map()}
        ratio="16:9"
        onSelectCandidate={() => {}}
        onOpenPreview={() => {}}
        baseAsset={{ type: "character", sheetKind: null, referenceImagePath: null }}
        onAddView={() => {}}
      />,
    );
    const button = screen.getByRole("button", { name: t.viewAngleAdd });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", t.deriveNeedsReference);
  });

  it("不支持视角的资产类型不显示按钮", () => {
    render(
      <AssetDerivedRows
        projectId="p1"
        derived={[]}
        candidatesById={new Map()}
        ratio="16:9"
        onSelectCandidate={() => {}}
        onOpenPreview={() => {}}
        baseAsset={{ type: "audio", sheetKind: null, referenceImagePath: "x" }}
        onAddView={() => {}}
        onDeriveTemplate={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: t.viewAngleAdd })).toBeNull();
  });
});

describe("AddViewDialog", () => {
  it("提交默认视角与默认名称，成功后关闭", async () => {
    const onSubmit = vi.fn().mockResolvedValue(null);
    const onClose = vi.fn();
    render(<AddViewDialog baseName="Hero" onSubmit={onSubmit} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: t.viewAngleAdd }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const input = onSubmit.mock.calls[0]?.[0] as { view: ViewAngleSpec; name: string };
    expect(input.view).toMatchObject({ version: 1, shotSize: "medium", lensMm: 50 });
    expect(input.name).toBe(defaultViewAngleName(input.view, t));
  });

  it("调参后名称跟着变；手改过名称后不再被覆盖", async () => {
    const onSubmit = vi.fn().mockResolvedValue(null);
    render(<AddViewDialog baseName="Hero" onSubmit={onSubmit} onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "135" }));
    const nameInput = screen.getByLabelText(t.assetName) as HTMLInputElement;
    expect(nameInput.value).toContain("135mm");
    fireEvent.change(nameInput, { target: { value: "My side view" } });
    fireEvent.click(screen.getByRole("button", { name: "24" }));
    expect(nameInput.value).toBe("My side view");
    fireEvent.click(screen.getByRole("button", { name: t.viewAngleAdd }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({
      name: "My side view",
      view: { lensMm: 24 },
    });
  });

  it("提交失败：显示错误并保持打开，提交中禁用按钮", async () => {
    let finish: (value: string | null) => void = () => {};
    const onSubmit = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          finish = resolve;
        }),
    );
    const onClose = vi.fn();
    render(<AddViewDialog baseName="Hero" onSubmit={onSubmit} onClose={onClose} />);
    const submit = screen.getByRole("button", { name: t.viewAngleAdd });
    fireEvent.click(submit);
    await waitFor(() => expect(submit).toBeDisabled());
    finish("No image model is set.");
    expect(await screen.findByText("No image model is set.")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(submit).not.toBeDisabled();
  });
});

describe("SceneLightingBaseline", () => {
  it("未设置基准：可保存，没有清除按钮；保存提交当前草稿", () => {
    const onSave = vi.fn();
    render(
      <SceneLightingBaseline value={null} pending={false} onSave={onSave} onClear={() => {}} />,
    );
    expect(screen.getByText(t.lightingBaselineTitle)).toBeInTheDocument();
    expect(screen.getByText(t.lightingBaselineHint)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.lightingBaselineClear })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t.lightingPreset_golden_hour }));
    fireEvent.click(screen.getByRole("button", { name: t.lightingBaselineSave }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({ version: 1, preset: "golden_hour" });
  });

  it("已有基准：未改动时保存禁用，清除可用；改动后保存可用", () => {
    const onClear = vi.fn();
    render(
      <SceneLightingBaseline
        value={lighting}
        pending={false}
        onSave={() => {}}
        onClear={onClear}
      />,
    );
    const save = screen.getByRole("button", { name: t.lightingBaselineSave });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: t.lightingPreset_overcast }));
    expect(save).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: t.lightingBaselineClear }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("保存中禁用两个按钮；错误文本以 alert 显示", () => {
    render(
      <SceneLightingBaseline
        value={lighting}
        pending
        errorText="Only scenes have a lighting baseline."
        onSave={() => {}}
        onClear={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: t.lightingBaselineSave })).toBeDisabled();
    expect(screen.getByRole("button", { name: t.lightingBaselineClear })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Only scenes have a lighting baseline.");
  });
});
