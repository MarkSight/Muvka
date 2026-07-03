import { describe, expect, it } from "vitest";
import {
  SCENARIO_ID_RE,
  ScenarioConfigSchema,
  ScenarioConfigUpdateSchema,
  findDuplicateStageIds,
} from "./scenario.js";

describe("ScenarioConfigSchema", () => {
  it("accepts a full config and applies defaults", () => {
    const parsed = ScenarioConfigSchema.parse({ id: "my_scene", name: "My scene" });
    expect(parsed.published).toBe(false);
    expect(parsed.stages).toEqual([]);
    expect(parsed.skills).toEqual([]);
    expect(parsed.rolePrompt).toBeNull();
    expect(parsed.entryStageId).toBeNull();
  });

  it("rejects ids that are not snake_case slugs", () => {
    for (const bad of ["My-Scene", "UPPER", "has space", "", "trailing_"]) {
      expect(ScenarioConfigSchema.safeParse({ id: bad, name: "x" }).success).toBe(false);
    }
    expect(SCENARIO_ID_RE.test("scn_0a1b2c")).toBe(true);
  });

  it("rejects an empty name and an oversized role prompt", () => {
    expect(ScenarioConfigSchema.safeParse({ id: "a", name: "" }).success).toBe(false);
    expect(
      ScenarioConfigSchema.safeParse({ id: "a", name: "x", rolePrompt: "p".repeat(8001) }).success,
    ).toBe(false);
  });

  it("update schema omits the id (route provides it)", () => {
    const parsed = ScenarioConfigUpdateSchema.parse({ name: "x" });
    expect("id" in parsed).toBe(false);
  });
});

describe("findDuplicateStageIds", () => {
  it("returns duplicated stage ids once each", () => {
    expect(
      findDuplicateStageIds([
        { id: "novel", panel: true },
        { id: "assets", panel: false },
        { id: "novel", panel: false },
      ]),
    ).toEqual(["novel"]);
    expect(findDuplicateStageIds([{ id: "novel", panel: true }])).toEqual([]);
  });
});
