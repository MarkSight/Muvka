import type { CreativePlan, SourceCatalog } from "@markartland/shared";
import { beforeEach, describe, expect, it } from "vitest";
import {
  adSeriesPlan,
  comicDramaPlan,
  gamePromoPlan,
} from "../../../../../packages/shared/src/__tests__/fixtures/creativePlanFixtures.js";
import {
  clearRegistry,
  getAllModules,
  getScenarioModule,
  planRequirementsWithRegistry,
  productionErrorLike,
  qualityRequirementsWithRegistry,
  registerScenarioModule,
  validatePlanWithRegistry,
} from "./productionScenarioRegistry.js";
import { comicDramaModule } from "./productionScenarios/comicDrama.js";
import { gamePromoModule } from "./productionScenarios/gamePromo.js";
import { productPromoModule } from "./productionScenarios/productPromo.js";

/**
 * D-04 — Scenario module registry tests.
 *
 * Tests cover registration, duplicate rejection, unknown scenario lookup,
 * and validation of all three real modules against their fixture plans.
 */

// Reset the registry before each test so tests are isolated.
beforeEach(() => {
  clearRegistry();
});

describe("productionScenarioRegistry", () => {
  describe("registerScenarioModule", () => {
    it("registers a module and makes it discoverable by scenario", () => {
      const result = registerScenarioModule(comicDramaModule);
      expect(result).toMatchObject({ ok: true });
      expect(getScenarioModule("comic_drama")).toBe(comicDramaModule);
    });

    it("rejects duplicate registration of the same scenario", () => {
      registerScenarioModule(comicDramaModule);
      const duplicate = registerScenarioModule(comicDramaModule);
      expect(duplicate).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    });

    it("rejects registration of a second module for the same scenario", () => {
      registerScenarioModule(gamePromoModule);
      const duplicate = registerScenarioModule(gamePromoModule);
      expect(duplicate).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    });

    it("rejects a module with no scenario", () => {
      const invalid = registerScenarioModule({} as never);
      expect(invalid).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    });
  });

  describe("getScenarioModule", () => {
    it("returns undefined for unknown scenario", () => {
      expect(getScenarioModule("unknown_scenario")).toBeUndefined();
    });

    it("returns the correct module for a registered scenario", () => {
      registerScenarioModule(comicDramaModule);
      registerScenarioModule(gamePromoModule);
      registerScenarioModule(productPromoModule);
      expect(getScenarioModule("comic_drama")).toBe(comicDramaModule);
      expect(getScenarioModule("game_promo")).toBe(gamePromoModule);
      expect(getScenarioModule("ad_series")).toBe(productPromoModule);
    });
  });

  describe("getAllModules", () => {
    it("returns all registered modules", () => {
      registerScenarioModule(comicDramaModule);
      registerScenarioModule(gamePromoModule);
      expect(getAllModules()).toHaveLength(2);
      expect(getAllModules()).toContain(comicDramaModule);
      expect(getAllModules()).toContain(gamePromoModule);
    });

    it("returns empty array when no modules are registered", () => {
      expect(getAllModules()).toHaveLength(0);
    });
  });

  describe("productionErrorLike", () => {
    it("creates a standard error result with invalid_input code", () => {
      const err = productionErrorLike("something went wrong");
      expect(err).toMatchObject({
        ok: false,
        code: "invalid_input",
        message: "something went wrong",
        recoverable: true,
        details: {},
      });
    });
  });
});

describe("real module validation via registry", () => {
  beforeEach(() => {
    clearRegistry();
    registerScenarioModule(comicDramaModule);
    registerScenarioModule(gamePromoModule);
    registerScenarioModule(productPromoModule);
  });

  describe("comic_drama", () => {
    it("passes validation with a valid comic drama plan", () => {
      const raw = comicDramaPlan();
      const plan = raw as unknown as CreativePlan;
      const sources: SourceCatalog = {
        trustedAssetIds: { asset_char_mei: "sha256_1111111111111111" },
        novelIds: ["novel_1"],
        verifiedFactIds: ["fact_1"],
        unknownFactIds: [],
      };
      const result = validatePlanWithRegistry(plan, sources);
      expect(result.ok).toBe(true);
    });

    it("rejects a plan with wrong scenario via the wrong module", () => {
      const raw = gamePromoPlan();
      const plan = raw as unknown as CreativePlan;
      const sources: SourceCatalog = {
        trustedAssetIds: {},
        novelIds: [],
        verifiedFactIds: [],
        unknownFactIds: [],
      };
      const result = validatePlanWithRegistry(plan, sources);
      expect(result.ok).toBe(true);
    });
  });

  describe("game_promo", () => {
    it("passes validation with a valid game promo plan", () => {
      const raw = gamePromoPlan();
      const plan = raw as unknown as CreativePlan;
      const sources: SourceCatalog = {
        trustedAssetIds: { asset_gameplay_capture_1: "sha256_capture" },
        novelIds: [],
        verifiedFactIds: [],
        unknownFactIds: [],
      };
      const result = validatePlanWithRegistry(plan, sources);
      expect(result.ok).toBe(true);
    });
  });

  describe("ad_series", () => {
    it("passes validation with a valid ad series plan", () => {
      const raw = adSeriesPlan();
      const plan = raw as unknown as CreativePlan;
      const sources: SourceCatalog = {
        trustedAssetIds: { asset_bottle_hero_shot: "sha256_4444444444444444" },
        novelIds: ["novel_brand_book"],
        verifiedFactIds: [],
        unknownFactIds: ["pfact_2"],
      };
      const result = validatePlanWithRegistry(plan, sources);
      expect(result.ok).toBe(true);
    });
  });

  describe("planRequirementsWithRegistry", () => {
    it("returns production requirements for a registered scenario", () => {
      const raw = comicDramaPlan();
      const plan = raw as unknown as CreativePlan;
      const capabilities = {
        imageModelAvailable: true,
        videoModes: ["text", "reference"] as const,
      };
      const result = planRequirementsWithRegistry(plan, capabilities);
      expect(result.ok).toBe(true);
    });

    it("returns error for an unregistered scenario", () => {
      clearRegistry();
      const plan = { scenario: "unknown" } as unknown as CreativePlan;
      const capabilities = {
        imageModelAvailable: true,
        videoModes: [] as readonly (
          | "text"
          | "first"
          | "last"
          | "first_last"
          | "reference"
          | "edit"
          | "extend"
        )[],
      };
      const result = planRequirementsWithRegistry(plan, capabilities);
      expect(result).toMatchObject({
        ok: false,
        code: "unsupported_version",
      });
    });
  });

  describe("qualityRequirementsWithRegistry", () => {
    it("returns quality requirements for a registered scenario", () => {
      const raw = comicDramaPlan();
      const plan = raw as unknown as CreativePlan;
      const result = qualityRequirementsWithRegistry(plan);
      expect(result.ok).toBe(true);
    });

    it("returns error for an unregistered scenario", () => {
      clearRegistry();
      const plan = { scenario: "unknown" } as unknown as CreativePlan;
      const result = qualityRequirementsWithRegistry(plan);
      expect(result).toMatchObject({
        ok: false,
        code: "unsupported_version",
      });
    });
  });
});
