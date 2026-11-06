import { join } from "node:path";
import { assets, createDb, derivedAssets, projects, runMigrations, users } from "@muvka/db";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type ThreeViewDerivationAsset,
  derivationTemplateStates,
} from "../../../components/AssetDerivedRows";
import { THREE_VIEW_POSE_NAMES } from "../assetPrompt";
import { DERIVED_TEMPLATE_DEFAULTS } from "../promptGeneration";
import {
  COSTUME_PROP_SHEET_NAME,
  EXPRESSION_GRID_NAME,
  deriveCostumePropSheet,
  deriveExpressionGrid,
  deriveThreeViewPoses,
} from "./assetCommands";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P1", createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

function insertBaseAsset(
  db: ReturnType<typeof makeDb>,
  overrides: Partial<typeof assets.$inferInsert> = {},
) {
  const row = {
    id: "A1",
    projectId: "prj_1",
    type: "character" as const,
    name: "Hero",
    prompt: "base prompt",
    sheetKind: "three_view" as const,
    referenceImagePath: "media/ref.png",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
  db.insert(assets).values(row).run();
  return row;
}

function derivedRows(db: ReturnType<typeof makeDb>) {
  return db.select().from(derivedAssets).all();
}

const ctx = {
  projectId: "prj_1",
  actor: "user" as const,
  source: "api" as const,
  operationId: "op_1",
};

describe("E04 derived-asset templates", () => {
  beforeEach(() => {
    // 每个用例自己建一个新的内存库，这里没有要复位的模块级状态。
  });

  describe("deriveThreeViewPoses (D-013)", () => {
    it("rejects non-three-view or reference-less character sheets", () => {
      const db = makeDb();
      insertBaseAsset(db, { sheetKind: "single" });
      expect(deriveThreeViewPoses(db, ctx, "A1").ok).toBe(false);

      const db2 = makeDb();
      insertBaseAsset(db2, { referenceImagePath: null });
      expect(deriveThreeViewPoses(db2, ctx, "A1").ok).toBe(false);
    });

    it("rejects a base asset from another project", () => {
      const db = makeDb();
      insertBaseAsset(db, { projectId: "prj_2" });
      expect(deriveThreeViewPoses(db, ctx, "A1").ok).toBe(false);
    });

    it("creates the three canonical pose rows seeded with the base prompt (no prefilled template)", () => {
      const db = makeDb();
      insertBaseAsset(db, { prompt: "base prompt" });
      const result = deriveThreeViewPoses(db, ctx, "A1");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const rows = result.value;
      expect(rows.map((r) => r.name)).toEqual([...THREE_VIEW_POSE_NAMES]);
      for (const row of rows) {
        expect(row.kind).toBe("pose");
        expect(row.prompt).toBe("base prompt");
        expect(row.referenceImagePath).toBe("media/ref.png");
      }
      expect(result.reused).toBe(false);
    });

    it("reusing an existing pose row keeps idempotency (reused=true)", () => {
      const db = makeDb();
      insertBaseAsset(db);
      const first = deriveThreeViewPoses(db, ctx, "A1");
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.reused).toBe(false);
      const second = deriveThreeViewPoses(db, ctx, "A1");
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.reused).toBe(true);
      expect(derivedRows(db).length).toBe(THREE_VIEW_POSE_NAMES.length);
    });
  });

  describe("deriveExpressionGrid / deriveCostumePropSheet (D-012)", () => {
    it("rejects a base asset from another project with invalid_relation", () => {
      const db = makeDb();
      insertBaseAsset(db, { projectId: "prj_2" });
      const expression = deriveExpressionGrid(db, ctx, "A1");
      const sheet = deriveCostumePropSheet(db, ctx, "A1");
      expect(expression.ok).toBe(false);
      expect(sheet.ok).toBe(false);
      if (expression.ok || sheet.ok) return;
      expect(expression.code).toBe("invalid_relation");
      expect(sheet.code).toBe("invalid_relation");
    });

    it("rejects a base asset with neither reference nor generated image", () => {
      const db = makeDb();
      insertBaseAsset(db, { referenceImagePath: null, generatedImagePath: null });
      const expression = deriveExpressionGrid(db, ctx, "A1");
      const sheet = deriveCostumePropSheet(db, ctx, "A1");
      expect(expression.ok).toBe(false);
      expect(sheet.ok).toBe(false);
      if (expression.ok || sheet.ok) return;
      expect(expression.code).toBe("invalid_transition");
      expect(sheet.code).toBe("invalid_transition");
    });

    it("accepts a generated image as the precondition and seeds the row from it", () => {
      const db = makeDb();
      insertBaseAsset(db, { referenceImagePath: null, generatedImagePath: "media/gen.png" });
      const expression = deriveExpressionGrid(db, ctx, "A1");
      expect(expression.ok).toBe(true);
      if (!expression.ok) return;
      expect(expression.value.kind).toBe("expression_grid");
      expect(expression.value.name).toBe(EXPRESSION_GRID_NAME);
      expect(expression.value.referenceImagePath).toBe("media/gen.png");
      expect(expression.value.prompt).toBe("base prompt");
    });

    it("creates costume/prop sheet row with its fixed name", () => {
      const db = makeDb();
      insertBaseAsset(db);
      const result = deriveCostumePropSheet(db, ctx, "A1");
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.kind).toBe("costume_prop_sheet");
      expect(result.value.name).toBe(COSTUME_PROP_SHEET_NAME);
    });

    it("reusing the same kind+name returns the existing row (reused=true, no duplicate)", () => {
      const db = makeDb();
      insertBaseAsset(db);
      const first = deriveExpressionGrid(db, ctx, "A1");
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.reused).toBe(false);
      const second = deriveExpressionGrid(db, ctx, "A1");
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.reused).toBe(true);
      expect(derivedRows(db).length).toBe(1);
    });
  });

  describe("derivationTemplateStates (D-015 L5)", () => {
    function asset(overrides: Partial<ThreeViewDerivationAsset> = {}): ThreeViewDerivationAsset {
      return {
        type: "character",
        sheetKind: "three_view",
        referenceImagePath: "r.png",
        ...overrides,
      };
    }

    it("three-view sheet with reference enables all three templates", () => {
      const states = derivationTemplateStates(asset());
      expect(states.map((s) => s.kind)).toEqual(["pose", "expression_grid", "costume_prop_sheet"]);
      expect(states.every((s) => !s.disabled)).toBe(true);
    });

    it("pose needs a three-view character sheet; otherwise disabled with reason", () => {
      const states = derivationTemplateStates(asset({ type: "prop" }));
      expect(states[0]).toMatchObject({
        kind: "pose",
        disabled: true,
        reasonKey: "deriveNeedsThreeViewSheet",
      });
      expect(states[1]).toMatchObject({ kind: "expression_grid", disabled: false });
    });

    it("templates without any image are all disabled with the reference reason", () => {
      const states = derivationTemplateStates(
        asset({ referenceImagePath: null, generatedImagePath: null }),
      );
      expect(states.every((s) => s.disabled)).toBe(true);
      expect(states.every((s) => s.reasonKey === "deriveNeedsReference")).toBe(true);
    });

    it("a generated image alone satisfies the sheet templates but not pose", () => {
      const states = derivationTemplateStates(
        asset({ referenceImagePath: null, generatedImagePath: "g.png", sheetKind: null }),
      );
      expect(states[0]).toMatchObject({ kind: "pose", disabled: true });
      expect(states[1]).toMatchObject({ kind: "expression_grid", disabled: false });
      expect(states[2]).toMatchObject({ kind: "costume_prop_sheet", disabled: false });
    });
  });

  describe("DERIVED_TEMPLATE_DEFAULTS (D-011~D-014)", () => {
    it("covers exactly the template kinds (incl. single expression) with non-empty scenario text", () => {
      expect(Object.keys(DERIVED_TEMPLATE_DEFAULTS).sort()).toEqual(
        ["costume_prop_sheet", "expression", "expression_grid", "pose"].sort(),
      );
      for (const text of Object.values(DERIVED_TEMPLATE_DEFAULTS)) {
        expect(text.length).toBeGreaterThan(0);
      }
    });
  });
});
