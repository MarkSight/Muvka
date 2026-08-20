import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  SCENARIO_TASK_TYPES_WITHOUT_WORKER,
  TaskType,
  findBrokenCapabilityBindings,
  findBrokenNodeReviewGateReferences,
  findBrokenObjectRelations,
  findBrokenReviewGateReferences,
  findBrokenStageEdges,
  findBrokenStageObjectReferences,
  findUnknownBindingTaskTypes,
  findUnknownObjectIds,
  scenarioSourceKind,
  taskCapability,
} from "@markartland/shared";
import { ScenarioConfigSchema } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { isKnownStageId } from "./catalog";
import {
  BUILTIN_SCENARIOS,
  DEFAULT_ENTRY_STAGE_ID,
  DEFAULT_SCENARIO_ID,
  composeScenario,
  getScenario,
} from "./registry";

/** The scenarios seeded by the project brief rather than a source novel. */
const BRIEF_SOURCED_IDS = ["video_course", "ad_series", "game_video"] as const;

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

const ORIGINAL_GAME_VIDEO_SHA256 =
  "09dfe443cb24cc6a23a05d2ea82aa7d389856b2c420cd3ecaa543107abe96755";

const WORKERS_SOURCE = readFileSync(
  fileURLToPath(new URL("../server/workers.ts", import.meta.url)),
  "utf8",
);

function registeredWorkerTypes(): Set<string> {
  const types = new Set(
    [...WORKERS_SOURCE.matchAll(/registerAuditedWorker\(\s*taskCenter,\s*"([a-z_]+)"/g)]
      .map((match) => match[1])
      .filter((type): type is string => !!type),
  );
  if (WORKERS_SOURCE.includes("of SCENARIO_TASK_TYPES_WITHOUT_WORKER")) {
    for (const type of SCENARIO_TASK_TYPES_WITHOUT_WORKER) types.add(type);
  }
  return types;
}

function findUnexecutableBindingTaskTypes(
  bindings: Array<{ taskTypes: readonly string[] }>,
): string[] {
  const registered = registeredWorkerTypes();
  // These two disabled legacy rows are part of the frozen pre-promo scenario
  // combinations. New game_promo bindings must not introduce any disabled type.
  const frozenLegacyBindings = new Set(["image_flow_generation", "export"]);
  return [
    ...new Set(
      bindings.flatMap((binding) =>
        binding.taskTypes.filter((type) => {
          const parsed = TaskType.safeParse(type);
          return (
            !parsed.success ||
            !registered.has(type) ||
            (taskCapability(parsed.data).availability === "disabled" &&
              !frozenLegacyBindings.has(type))
          );
        }),
      ),
    ),
  ];
}

describe("game_promo scenario definition", () => {
  it("adds an independent published scenario without changing game_video", () => {
    const gamePromo = BUILTIN_SCENARIOS.find((scenario) => scenario.id === "game_promo");
    expect(gamePromo).toMatchObject({
      id: "game_promo",
      published: true,
    });
    expect(gamePromo).not.toBeUndefined();

    const gameVideo = BUILTIN_SCENARIOS.find((scenario) => scenario.id === "game_video");
    expect(
      createHash("sha256")
        .update(JSON.stringify({ ...gameVideo, published: true }), "utf8")
        .digest("hex"),
    ).toBe(ORIGINAL_GAME_VIDEO_SHA256);
    expect(gameVideo?.published).toBe(false);
  });

  it("declares the promotion object graph, ordered stage graph, and bindings", () => {
    const config = BUILTIN_SCENARIOS.find((scenario) => scenario.id === "game_promo");
    expect(config).toBeDefined();
    if (!config?.objectGraph || !config.stageGraph?.nodes || !config.capabilityBindings) {
      throw new Error("game_promo workflow graph is missing");
    }
    expect(config.objectGraph.objects).toEqual(
      expect.arrayContaining(["clip_plan", "delivery_variant"]),
    );
    expect(config.objectGraph.relations).toEqual(
      expect.arrayContaining([
        { from: "script_workspace", to: "clip_plan", type: "owns" },
        { from: "clip_plan", to: "script_episode", type: "renders_to" },
        { from: "video_track", to: "delivery_variant", type: "renders_to" },
      ]),
    );
    expect(config.stageGraph.nodes.map((node) => node.id)).toEqual([
      "brief_input",
      "world_bible",
      "promo_strategy",
      "clip_plan",
      "clip_script",
      "production_plan",
      "asset_design",
      "storyboard_plan",
      "clip_video",
      "delivery_review",
    ]);
    expect(config.stageGraph.nodes.find((node) => node.id === "clip_video")?.parallel).toBe(true);
    expect(config.stageGraph.edges).toEqual(
      expect.arrayContaining([
        { from: "production_plan", to: "asset_design", condition: null },
        { from: "production_plan", to: "storyboard_plan", condition: null },
        { from: "asset_design", to: "storyboard_plan", condition: null },
      ]),
    );
    const nodeIds = new Set(config.stageGraph.nodes.map((node) => node.id));
    expect(config.capabilityBindings.map((binding) => binding.nodeId)).toEqual(
      expect.arrayContaining([...nodeIds]),
    );
    expect(config.capabilityBindings.flatMap((binding) => binding.taskTypes)).not.toContain(
      "level_generation",
    );
  });
});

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

describe("game_promo navigation and legacy publication state", () => {
  it("has the six promotion stages and keeps game_video resolvable while unpublished", () => {
    const promo = getScenario("game_promo");
    expect(promo.stages.map((stage) => stage.id)).toEqual([
      "script",
      "assets",
      "canvas",
      "production",
      "promo_batch",
      "delivery",
    ]);
    expect(promo.entryStageId).toBe("script");

    const legacy = getScenario("game_video");
    expect(legacy.available).toBe(true);
    expect(legacy.stages.length).toBeGreaterThan(0);
    expect(BUILTIN_SCENARIOS.find((scenario) => scenario.id === "game_video")?.published).toBe(
      false,
    );
  });
});

describe("capability binding execution guard", () => {
  it("rejects a disabled task type even when it is represented in the worker coverage set", () => {
    const scenario = ScenarioConfigSchema.parse(
      BUILTIN_SCENARIOS.find((item) => item.id === "game_promo"),
    );
    const broken = [
      ...scenario.capabilityBindings,
      {
        ...scenario.capabilityBindings[0]!,
        taskTypes: ["level_generation" as const],
      },
    ];
    expect(findUnexecutableBindingTaskTypes(broken)).toEqual(["level_generation"]);
    expect(TaskType.safeParse("level_generation").success).toBe(true);
    expect(taskCapability("level_generation").availability).toBe("disabled");
  });
});

describe("getScenario fallback (D3)", () => {
  it("returns comic_drama for unknown, null, and undefined ids", () => {
    for (const id of ["nope", null, undefined]) {
      expect(getScenario(id).id).toBe(DEFAULT_SCENARIO_ID);
    }
  });

  it("ships the brief-sourced templates as published, creatable scenarios", () => {
    for (const id of BRIEF_SOURCED_IDS) {
      const config = BUILTIN_SCENARIOS.find((item) => item.id === id);
      const scenario = getScenario(id);
      expect(scenario.id).toBe(id);
      expect(config?.published).toBe(id !== "game_video");
      expect(scenario.available).toBe(true);
      expect(scenario.stages.length).toBeGreaterThan(0);
      expect(scenario.objectGraph.objects.length).toBeGreaterThan(0);
      expect(scenario.stageGraph.nodes.length).toBeGreaterThan(0);
      expect(scenario.reviewGates.length).toBeGreaterThan(0);
    }
  });

  it("keeps brief-sourced templates off the novel chain and on the shared entity chain", () => {
    for (const id of BRIEF_SOURCED_IDS) {
      const scenario = getScenario(id);
      // No novel object → scenarioSourceKind is "brief" → the first planning
      // document is generated from the project brief, not from chapter events.
      expect(scenarioSourceKind(scenario)).toBe("brief");
      expect(scenario.stages.map((stage) => stage.id)).not.toContain("novel");
      // …and every object it does declare is one the product can actually
      // produce rows for, so no node renders permanently empty.
      expect(scenario.objectGraph.objects).toEqual(
        expect.arrayContaining([
          "script_workspace",
          "script_episode",
          "production_workspace",
          "asset",
          "storyboard",
          "video_track",
        ]),
      );
      expect(scenario.entryStageId).toBe("script");
    }
  });

  it("keeps comic_drama novel-sourced", () => {
    expect(scenarioSourceKind(getScenario(DEFAULT_SCENARIO_ID))).toBe("novel");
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

describe("ad_series independent pipeline", () => {
  it("has dedicated product/selling-point/concept nodes beyond the shared chain", () => {
    const scenario = getScenario("ad_series");
    const nodeIds = scenario.stageGraph.nodes.map((n) => n.id);
    expect(nodeIds).toContain("product_intake");
    expect(nodeIds).toContain("selling_point_extract");
    expect(nodeIds).toContain("campaign_concept");
    expect(nodeIds).toContain("channel_variant_plan");
    expect(nodeIds).toContain("channel_variant_render");
    expect(nodeIds).toContain("spot_video");
    expect(nodeIds).toContain("delivery_review");
  });

  it("declares ad-specific objects in the object graph", () => {
    const scenario = getScenario("ad_series");
    expect(scenario.objectGraph.objects).toEqual(
      expect.arrayContaining([
        "product",
        "selling_point",
        "campaign_concept",
        "channel_variant",
        "delivery_variant",
      ]),
    );
  });

  it("has conditional edges for multi_channel branching", () => {
    const scenario = getScenario("ad_series");
    const conditionalEdges = scenario.stageGraph.edges.filter((e) => e.condition !== null);
    expect(conditionalEdges.length).toBeGreaterThanOrEqual(2);
    const multiChannelEdges = conditionalEdges.filter(
      (e) => e.condition?.field === "multi_channel",
    );
    expect(multiChannelEdges.length).toBe(2);
  });

  it("registers parameters and required providers", () => {
    const config = BUILTIN_SCENARIOS.find((s) => s.id === "ad_series");
    const resolved = ScenarioConfigSchema.parse(config);
    expect(resolved.parameters.length).toBe(3);
    expect(resolved.parameters.map((p) => p.key)).toEqual([
      "budget_tier",
      "multi_channel",
      "target_platform",
    ]);
    expect(resolved.requiredProviders).toEqual(["text", "image", "video", "tts"]);
  });

  it("does not carry a scenario-level custom task type escape hatch", () => {
    // `channel_variant_render` is a STAGE id, not a task type. It used to be
    // duplicated into `customTaskTypes`, which nothing persisted or executed and
    // which only weakened the unknown-task-type check.
    const resolved = ScenarioConfigSchema.parse(
      BUILTIN_SCENARIOS.find((s) => s.id === "ad_series"),
    );
    expect("customTaskTypes" in resolved).toBe(false);
    expect(resolved.stageGraph.nodes.map((node) => node.id)).toContain("channel_variant_render");
  });

  it("has a review gate with approver and timeout", () => {
    const scenario = getScenario("ad_series");
    const gate = scenario.reviewGates.find((g) => g.id === "ad_series_delivery_review");
    expect(gate).toBeDefined();
    expect(gate?.approvers).toEqual([{ role: "creative_director", required: true }]);
    expect(gate?.timeoutHours).toBe(48);
    expect(gate?.autoApproveOnTimeout).toBe(false);
  });
});

describe("builtin configs reference only real capabilities", () => {
  it("makes every published review gate reachable through a review_note output", () => {
    for (const config of BUILTIN_SCENARIOS) {
      if (!config.published) continue;

      const resolved = ScenarioConfigSchema.parse(config);
      for (const gate of resolved.reviewGates) {
        const reviewNodes = resolved.stageGraph.nodes.filter(
          (node) => node.type === "review" && node.reviewGateId === gate.id,
        );
        expect(reviewNodes).not.toEqual([]);
        expect(reviewNodes.every((node) => node.outputObjects.includes("review_note"))).toBe(true);
        expect(resolved.objectGraph.objects).toContain("review_note");
      }
    }
  });

  it("every builtin stage id exists in the catalog", () => {
    for (const scenario of BUILTIN_SCENARIOS) {
      for (const stage of scenario.stages ?? []) {
        expect(isKnownStageId(stage.id)).toBe(true);
      }
    }
  });

  it("every builtin object workflow references registered objects and local nodes", () => {
    for (const scenario of BUILTIN_SCENARIOS) {
      // BUILTIN_SCENARIOS is ScenarioConfigInput[] (optional defaulted fields);
      // parsing once yields fully-resolved values, so these assertions need no
      // casts and check what the resolver will actually see.
      const resolved = ScenarioConfigSchema.parse(scenario);
      expect(findUnknownObjectIds(resolved.objectGraph, resolved.customObjects)).toEqual([]);
      expect(findBrokenObjectRelations(resolved.objectGraph)).toEqual([]);
      expect(findBrokenStageObjectReferences(resolved.objectGraph, resolved.stageGraph)).toEqual(
        [],
      );
      expect(findBrokenStageEdges(resolved.stageGraph)).toEqual([]);
      expect(
        findBrokenCapabilityBindings(resolved.stageGraph, resolved.capabilityBindings),
      ).toEqual([]);
      expect(findBrokenReviewGateReferences(resolved.objectGraph, resolved.reviewGates)).toEqual(
        [],
      );
      expect(findBrokenNodeReviewGateReferences(resolved.stageGraph, resolved.reviewGates)).toEqual(
        [],
      );
      // A binding naming a non-builtin task type is a node that can never fire
      // (and could never be persisted as a task row); the save boundary rejects
      // it, so a builtin must never ship one either.
      expect(findUnknownBindingTaskTypes(resolved.capabilityBindings)).toEqual([]);
    }
  });
});
