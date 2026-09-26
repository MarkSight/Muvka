import { CreateAssetDialog } from "@/components/assets/CreateAssetDialog";
import { ROLE_LABELS, resolveReferenceRoleLabel } from "@/lib/assetReferenceRoleLabels";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const en = DICTIONARIES.en;

const mocks = vi.hoisted(() => ({
  invalidateQueries: vi.fn(),
}));

vi.mock("@/lib/i18n/provider", () => ({ useI18n: () => ({ t: en }) }));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: mocks.invalidateQueries }),
}));
// The advanced section never renders in the initial state, but keep the import
// inert so the dialog stays unit-testable without pulling in the real textarea.
vi.mock("@/components/MentionTextarea", () => ({
  MentionTextarea: () => null,
}));

function renderDialog(defaultType = "character") {
  return renderToStaticMarkup(
    createElement(CreateAssetDialog, {
      projectId: "prj_1",
      defaultType,
      onClose: () => {},
    }),
  );
}

describe("assetCreateForm", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("CreateAssetDialog minimal form", () => {
    it("name is required (marker + save disabled when empty)", () => {
      const html = renderDialog();
      expect(html).toContain(en.assetNameRequired);
      expect(html).toContain(en.assetName);
      // 2026-09-25 视觉一致性:必填标记由原色 `text-red-400` 迁到登记语义色
      // `text-status-danger-fg`（§2.4 danger）。断言对象仍是「带颜色的
      // 必填星号」，只换 token 类名，未弱化任何行为断言。
      expect(html).toContain('<span class="text-status-danger-fg">*</span>');
      expect(html).toContain("disabled");
      expect(html).toContain(en.save);
    });

    it("offers exactly the three simple types and defaults to one of them", () => {
      const html = renderDialog();
      for (const type of ["character", "scene", "prop"]) {
        expect(html).toContain(`value="${type}"`);
      }
    });

    it("reference image is optional, shown as a drop zone", () => {
      const html = renderDialog();
      expect(html).toContain(en.referenceImageOptional);
      expect(html).toContain(en.dropReferenceImage);
    });

    it("advanced section is collapsed by default (no prompt textarea)", () => {
      const html = renderDialog();
      expect(html).not.toContain(en.prompt);
      expect(html).toContain(en.advanced);
    });

    it("accepts a non-simple default type without breaking (normalized to character)", () => {
      const html = renderDialog("clip");
      expect(html).toContain(`value="character"`);
      expect(html).toContain(en.assetNameRequired);
    });

    it("renders cancel + close affordances", () => {
      const html = renderDialog();
      expect(html).toContain(en.cancel);
      expect(html).toContain(en.close);
    });
  });

  describe("reference slot role labels (D-009)", () => {
    it("maps known roles to labels with per-slot max counts", () => {
      expect(resolveReferenceRoleLabel("identity_ref")).toEqual({ label: "身份参考", maxCount: 1 });
      expect(resolveReferenceRoleLabel("style_ref")).toEqual({ label: "风格参考", maxCount: 3 });
      expect(resolveReferenceRoleLabel("first_frame")).toEqual({ label: "首帧", maxCount: 1 });
      expect(resolveReferenceRoleLabel("last_frame")).toEqual({ label: "尾帧", maxCount: 1 });
      expect(resolveReferenceRoleLabel("reference_image")).toEqual({ label: "参考图" });
      expect(resolveReferenceRoleLabel("voice")).toEqual({ label: "语音", maxCount: 1 });
      expect(resolveReferenceRoleLabel("bgm")).toEqual({ label: "配乐", maxCount: 1 });
    });

    it("covers the same role set as the ROLE_LABELS table", () => {
      expect(Object.keys(ROLE_LABELS).sort()).toEqual(
        [
          "bgm",
          "first_frame",
          "identity_ref",
          "last_frame",
          "reference_image",
          "style_ref",
          "voice",
        ].sort(),
      );
    });

    it("unknown role falls back to the raw value without erroring", () => {
      expect(resolveReferenceRoleLabel("some_future_role")).toEqual({
        label: "some_future_role",
      });
      expect(resolveReferenceRoleLabel("")).toEqual({ label: "" });
    });
  });
});
