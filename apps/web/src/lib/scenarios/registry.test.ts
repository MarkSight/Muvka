import {
  findBrokenCapabilityBindings,
  findBrokenNodeReviewGateReferences,
  findBrokenObjectRelations,
  findBrokenReviewGateReferences,
  findBrokenStageEdges,
  findBrokenStageObjectReferences,
  findUnknownObjectIds,
} from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { isKnownStageId } from "./catalog";
import {
  BUILTIN_SCENARIOS,
  DEFAULT_ENTRY_STAGE_ID,
  DEFAULT_SCENARIO_ID,
  composeScenario,
  getScenario,
} from "./registry";

/**
 * P1 invariant lock: the builtin comic_drama composition must reproduce the
 * original fixed nav byte-for-byte — stage order, icons, panel set, countKeys.
 * This is the exact stage list the pre-configurable registry shipped.
 */
const ORIGINAL_COMIC_DRAMA_STAGES = [
  { id: "agent", labelKey: "agent", icon: "bot", panel: false, countKey: undefined },
  { id: "novel", labelKey: "novel", icon: "book-open", panel: true, countKey: "chapters" },
  {
    id: "script",
    labelKey: "script",
    icon: "scroll-text",
    panel: true,
    countKey: "scriptEpisodes",
  },
  {
    id: "production",
    labelKey: "production",
    icon: "clapperboard",
    panel: true,
    countKey: "storyboards",
  },
  {
    id: "canvas",
    labelKey: "canvas",
    icon: "layout-dashboard",
    panel: false,
    countKey: "canvases",
  },
  { id: "tasks", labelKey: "tasks", icon: "list-checks", panel: false, countKey: "tasks" },
  { id: "skills", labelKey: "skills", icon: "sparkles", panel: false, countKey: undefined },
  { id: "assets", labelKey: "assets", icon: "boxes", panel: false, countKey: "assets" },
] as const;

const EMPTY_WORKFLOW_FIELDS = {
  objectGraph: { objects: [], relations: [] },
  stageGraph: { nodes: [], edges: [] },
  capabilityBindings: [],
  reviewGates: [],
};

describe("builtin comic_drama scenario (P1)", () => {
  it("reproduces the original fixed nav exactly", () => {
    const scenario = getScenario(DEFAULT_SCENARIO_ID);
    expect(scenario.stages).toEqual(ORIGINAL_COMIC_DRAMA_STAGES.map((stage) => ({ ...stage })));
    expect(scenario.entryStageId).toBe("novel");
    expect(scenario.available).toBe(true);
    // Empty skill filter + null rolePrompt keep the frozen agent prompt untouched (P3).
    expect(scenario.skills).toEqual([]);
    expect(scenario.rolePrompt).toBeNull();
  });

  it("keeps i18n display keys for builtin resolution", () => {
    const scenario = getScenario("comic_drama");
    expect(scenario.nameKey).toBe("scenario_comic_drama");
    expect(scenario.descriptionKey).toBe("scenario_comic_drama_desc");
  });
});

describe("getScenario fallback (D3)", () => {
  it("returns comic_drama for unknown, null, and undefined ids", () => {
    for (const id of ["nope", null, undefined]) {
      expect(getScenario(id).id).toBe(DEFAULT_SCENARIO_ID);
    }
  });

  it("returns future templates with complete object workflows but unpublished creation gates (P4)", () => {
    for (const id of ["video_course", "ad_series", "game_video"]) {
      const config = BUILTIN_SCENARIOS.find((item) => item.id === id);
      const scenario = getScenario(id);
      expect(scenario.id).toBe(id);
      expect(config?.published).toBe(false);
      expect(scenario.available).toBe(true);
      expect(scenario.stages.length).toBeGreaterThan(0);
      expect(scenario.objectGraph.objects.length).toBeGreaterThan(0);
      expect(scenario.stageGraph.nodes.length).toBeGreaterThan(0);
      expect(scenario.reviewGates.length).toBeGreaterThan(0);
    }
  });
});

describe("composeScenario", () => {
  it("drops stage ids missing from the catalog (D5)", () => {
    const scenario = composeScenario({
      id: "custom_one",
      name: "Custom",
      description: "",
      icon: "boxes",
      published: true,
      entryStageId: null,
      stages: [
        { id: "assets", panel: false },
        { id: "gone_stage", panel: true },
        { id: "tasks", panel: true },
      ],
      skills: [],
      rolePrompt: null,
      ...EMPTY_WORKFLOW_FIELDS,
    });
    expect(scenario.stages.map((stage) => stage.id)).toEqual(["assets", "tasks"]);
    expect(scenario.stages[1]?.panel).toBe(true);
    expect(scenario.available).toBe(true);
  });

  it("resolves the entry stage: config entry → first stage → novel fallback (D10)", () => {
    const base = {
      id: "custom_two",
      name: "C",
      description: "",
      icon: "boxes",
      published: true,
      skills: [],
      rolePrompt: null,
      ...EMPTY_WORKFLOW_FIELDS,
    };
    const stages = [
      { id: "tasks", panel: false },
      { id: "assets", panel: false },
    ];
    expect(composeScenario({ ...base, entryStageId: "assets", stages }).entryStageId).toBe(
      "assets",
    );
    expect(composeScenario({ ...base, entryStageId: "gone", stages }).entryStageId).toBe("tasks");
    expect(composeScenario({ ...base, entryStageId: null, stages: [] }).entryStageId).toBe(
      DEFAULT_ENTRY_STAGE_ID,
    );
  });
});

describe("builtin configs reference only real capabilities", () => {
  it("every builtin stage id exists in the catalog", () => {
    for (const scenario of BUILTIN_SCENARIOS) {
      for (const stage of scenario.stages ?? []) {
        expect(isKnownStageId(stage.id)).toBe(true);
      }
    }
  });

  it("every builtin object workflow references registered objects and local nodes", () => {
    for (const scenario of BUILTIN_SCENARIOS) {
      // Builtin configs are known to be complete; use any to bypass input type optionality
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const objectGraph = scenario.objectGraph as any;
      const stageGraph = scenario.stageGraph as any;
      const capabilityBindings = scenario.capabilityBindings as any;
      const reviewGates = scenario.reviewGates as any;
      expect(findUnknownObjectIds(objectGraph)).toEqual([]);
      expect(findBrokenObjectRelations(objectGraph)).toEqual([]);
      expect(findBrokenStageObjectReferences(objectGraph, stageGraph)).toEqual([]);
      expect(findBrokenStageEdges(stageGraph)).toEqual([]);
      expect(findBrokenCapabilityBindings(stageGraph, capabilityBindings)).toEqual([]);
      expect(findBrokenReviewGateReferences(objectGraph, reviewGates)).toEqual([]);
      expect(findBrokenNodeReviewGateReferences(stageGraph, reviewGates)).toEqual([]);
    }
  });
});
