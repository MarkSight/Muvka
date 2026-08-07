import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { STAGE_CAPABILITIES, isKnownStageId, scenarioStagePlugins } from "./catalog";

const projectRoutes = join(__dirname, "..", "..", "app", "p", "[projectId]");
const REGISTERED_BEFORE_PAGE_PLUGINS = new Set(["promo_batch", "delivery"]);

describe("scenario stage route policy", () => {
  it("requires every stage id to match a real route directory", () => {
    const stages = [...STAGE_CAPABILITIES, ...scenarioStagePlugins].filter(
      (stage) => !REGISTERED_BEFORE_PAGE_PLUGINS.has(stage.id),
    );
    const missing = stages.filter(
      (stage) => !existsSync(join(projectRoutes, stage.id, "page.tsx")),
    );
    expect(missing.map((stage) => stage.id)).toEqual([]);
  });

  it("registers the game promotion stage capabilities before their pages ship", () => {
    expect(isKnownStageId("promo_batch")).toBe(true);
    expect(isKnownStageId("delivery")).toBe(true);
    expect(scenarioStagePlugins).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "promo_batch",
          labelKey: "promoBatch",
          icon: "layers",
          defaultPanel: false,
          renderMode: "builtin",
          countKey: "tasks",
        }),
        expect.objectContaining({
          id: "delivery",
          labelKey: "delivery",
          icon: "package-check",
          defaultPanel: false,
          renderMode: "builtin",
        }),
      ]),
    );
  });
});
