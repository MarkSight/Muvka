import { join } from "node:path";
import { AssetTagPanel, matchesAssetTags } from "@/components/assets/AssetTagPanel";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import {
  createAsset,
  deriveAsset,
  updateAsset,
  updateDerivedAsset,
} from "@/lib/server/dataObjects/assetCommands";
import { assets, createDb, derivedAssets, projects, runMigrations, users } from "@muvka/db";
import { eq } from "drizzle-orm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const en = DICTIONARIES.en;

vi.mock("@/lib/i18n/provider", () => ({ useI18n: () => ({ t: en }) }));

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P1", createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

const ctx = {
  projectId: "prj_1",
  actor: "user" as const,
  source: "api" as const,
  operationId: "op_1",
};

function insertedTags(
  db: ReturnType<typeof makeDb>,
  id: string,
  table: typeof assets | typeof derivedAssets,
) {
  return db.select({ tags: table.tags }).from(table).where(eq(table.id, id)).get()?.tags;
}

describe("E05 tag persistence (D-016)", () => {
  it("createAsset cleans tags: trims, drops empties/non-strings, dedupes", () => {
    const db = makeDb();
    const result = createAsset(db, ctx, {
      type: "character",
      name: "Hero",
      // @ts-expect-error deliberately dirty input to exercise the cleaner
      tags: ["  ", "tag-a", "tag-a", "tag-b", 7, null, " tag-a "],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(insertedTags(db, result.value.id, assets)).toEqual(["tag-a", "tag-b"]);
  });

  it("createAsset defaults projectDefaultVisible to true and honors an explicit false", () => {
    const db = makeDb();
    const defaulted = createAsset(db, ctx, { type: "prop", name: "Lamp" });
    expect(defaulted.ok).toBe(true);
    if (!defaulted.ok) return;
    expect(defaulted.value.projectDefaultVisible).toBe(true);
    const hidden = createAsset(db, ctx, {
      type: "prop",
      name: "Old",
      projectDefaultVisible: false,
    });
    expect(hidden.ok).toBe(true);
    if (!hidden.ok) return;
    expect(hidden.value.projectDefaultVisible).toBe(false);
  });

  it("updateAsset cleans tags through the patch path", () => {
    const db = makeDb();
    const created = createAsset(db, ctx, { type: "scene", name: "Plaza", tags: ["a"] });
    if (!created.ok) throw new Error("create failed");
    const updated = updateAsset(db, ctx, created.value.id, {
      tags: ["b", "b", "", "a"],
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(insertedTags(db, created.value.id, assets)).toEqual(["b", "a"]);
  });

  it("deriveAsset and updateDerivedAsset persist cleaned tags", () => {
    const db = makeDb();
    const base = createAsset(db, ctx, { type: "character", name: "Hero" });
    if (!base.ok) throw new Error("create failed");
    const derived = deriveAsset(db, ctx, {
      baseAssetId: base.value.id,
      kind: "costume",
      name: "Rainy",
      tags: ["rain", "rain", "  "],
    });
    expect(derived.ok).toBe(true);
    if (!derived.ok) return;
    expect(insertedTags(db, derived.value.id, derivedAssets)).toEqual(["rain"]);

    const updated = updateDerivedAsset(db, ctx, derived.value.id, {
      tags: ["wet", "rain", "wet"],
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(insertedTags(db, derived.value.id, derivedAssets)).toEqual(["wet", "rain"]);
  });
});

describe("AssetTagPanel (D-017/D-018)", () => {
  function render(mode: "edit" | "filter", props: Record<string, unknown> = {}) {
    return renderToStaticMarkup(
      createElement(AssetTagPanel as never, {
        mode,
        tags: mode === "edit" ? ["hero", "leader"] : ["hero", "leader", "villain"],
        onToggle: () => {},
        onAdd: () => {},
        ...props,
      }),
    );
  }

  it("edit mode renders chips with a remove affordance plus an add input", () => {
    const html = render("edit");
    expect(html).toContain("hero");
    expect(html).toContain("leader");
    expect(html).toContain(en.addTag);
  });

  it("edit mode renders tag labels as plain text, never as toggle buttons", () => {
    // 2026-09-05 治理:edit 模式曾把标签名渲染成 onToggle 按钮,而调用方
    // 只能传 no-op——看似可点实则无响应。锁死:edit 模式 HTML 不得出现
    // aria-pressed 切换按钮;filter 模式必须保留。
    const edit = render("edit");
    expect(edit).not.toContain("aria-pressed");
    const filter = render("filter", { selected: ["hero"], onToggle: () => {} });
    expect(filter).toContain("aria-pressed");
  });

  it("edit mode with no tags shows the empty hint plus add input", () => {
    const html = render("edit", { tags: [] });
    expect(html).toContain(en.noTags);
    expect(html).toContain(en.addTag);
  });

  it("filter mode renders toggle chips and clears only when something is selected", () => {
    const none = render("filter");
    expect(none).not.toContain(en.clearFilter);
    const selected = render("filter", { selected: ["hero"], onClear: () => {} });
    expect(selected).toContain(en.clearFilter);
  });

  it("edit mode reports remove per tag via onRemove wiring", () => {
    const onRemove = vi.fn();
    const html = render("edit", { onRemove });
    expect(html).toContain(en.addTag);
    expect(onRemove).not.toHaveBeenCalled();
  });
});

describe("asset library tag filter", () => {
  it("requires all selected tags, not all tags on the asset", () => {
    const base = { tags: ["hero", "night", "stunt"] };
    expect(matchesAssetTags(["hero", "night"], base)).toBe(true);
    expect(matchesAssetTags(["day"], base)).toBe(false);
    expect(matchesAssetTags([], {})).toBe(true);
  });

  it("matches a derived asset without combining tags from different cards", () => {
    const base = { tags: ["hero"] };
    const derived = [{ tags: ["night", "stunt"] }, { tags: ["day"] }];
    expect(matchesAssetTags(["night", "stunt"], base, derived)).toBe(true);
    expect(matchesAssetTags(["hero", "night"], base, derived)).toBe(false);
    expect(matchesAssetTags(["night", "day"], base, derived)).toBe(false);
  });
});
