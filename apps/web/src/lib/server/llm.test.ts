/**
 * `llm.ts` 的模型解析、技能上传准备与响应性能字段的契约测试。
 *
 * 为什么有一条源码文本断言：`response.performance` 的装配是私有实现细节，行为级断言要跑到真实 provider 流
 * 才能观察到；这里改为要求 `llm.ts` 源码里保留 `response.performance = mergePerformance`、
 * `function mergePerformance`、`timeToFirstOutputMs: timing.timeToFirstOutputMs`
 * 与 `LlmResponsePerformance`，防止重构时把字段装配整个删掉。
 * 行为级覆盖在会话级测试（断言 performance 进入 usage SessionEvent）。
 * 来源：docs/designs/2026-07-05-ai-sdk-7-lifecycle-audit-contract-design.md。
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDb,
  modelBindings,
  projects,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  createLifecyclePerformanceCollector,
  defaultTextModelName,
  encodeModelRef,
  prepareProviderSkillUploadOptions,
  resolveTextModelCandidate,
  withResolvedModelRef,
} from "./llm";

const defs: ProviderDef[] = [
  {
    id: "deepseek",
    version: "1.0",
    name: "DeepSeek",
    description: "",
    transport: "openai_compatible",
    defaultConcurrency: 4,
    defaultRateLimitPerMin: 0,
    inputs: [],
    endpoints: {
      baseUrl: "https://api.deepseek.com/v1",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "text",
        name: "DeepSeek V4 Flash",
        modelName: "deepseek-v4-flash",
        supportsThinking: false,
        contextWindow: 128000,
        maxOutputTokens: 8192,
        supportsPromptCache: true,
      },
    ],
  },
  {
    id: "lmstudio",
    version: "1.0",
    name: "LM Studio",
    description: "",
    transport: "openai_compatible",
    defaultConcurrency: 4,
    defaultRateLimitPerMin: 0,
    inputs: [],
    endpoints: {
      baseUrl: "http://127.0.0.1:1234/v1",
      submitPath: "",
      pollPath: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
    },
    models: [
      {
        kind: "text",
        name: "Loaded local model",
        modelName: "local-model",
        supportsThinking: false,
        contextWindow: 131072,
        maxOutputTokens: 32768,
        supportsPromptCache: false,
      },
    ],
  },
];

const configs: ProviderConfig[] = defs.map((def) => ({
  id: `cfg_${def.id}`,
  providerId: def.id,
  enabled: true,
  concurrency: null,
  rateLimitPerMin: null,
  inputValues: {},
  enabledModels: [],
  lastTestAt: null,
  lastTestOk: null,
}));

describe("resolveTextModelCandidate", () => {
  it("honors encoded provider references for dynamic model names", () => {
    const resolved = resolveTextModelCandidate(
      [configs[0]!, configs[1]!],
      defs,
      encodeModelRef("lmstudio", "qwen3-local"),
    );

    expect(resolved).toMatchObject({ providerId: "lmstudio", modelName: "qwen3-local" });
  });

  it("uses a dynamic model name when a single enabled text provider is available", () => {
    const resolved = resolveTextModelCandidate([configs[1]!], defs, "qwen3-local");

    expect(resolved).toMatchObject({ providerId: "lmstudio", modelName: "qwen3-local" });
  });

  it("does not guess a provider for an unknown dynamic model with multiple enabled providers", () => {
    expect(resolveTextModelCandidate(configs, defs, "qwen3-local")).toBeNull();
  });
});

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

describe("defaultTextModelName", () => {
  it("falls back when the saved global text binding points at a disabled provider", () => {
    const db = makeDb();
    db.insert(users)
      .values({ id: "usr_1", name: "Mark", passwordHash: "hash", locale: "zh", createdAt: 1 })
      .run();
    db.insert(projects)
      .values({
        id: "prj_1",
        userId: "usr_1",
        name: "Novel",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(providerConfigs)
      .values([
        {
          id: "pcf_deepseek",
          providerId: "deepseek",
          enabled: true,
          inputValues: {},
          enabledModels: [],
          concurrency: null,
          rateLimitPerMin: null,
          lastTestAt: null,
          lastTestOk: null,
        },
        {
          id: "pcf_lmstudio",
          providerId: "lmstudio",
          enabled: false,
          inputValues: {},
          enabledModels: [],
          concurrency: null,
          rateLimitPerMin: null,
          lastTestAt: null,
          lastTestOk: null,
        },
      ])
      .run();
    db.insert(modelBindings)
      .values({
        id: "bnd_1",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "lmstudio",
        modelName: "qwen3-local",
      })
      .run();

    expect(defaultTextModelName(db, "prj_1")).toBe("deepseek::deepseek-v4-flash");
  });
});

describe("prepareProviderSkillUploadOptions", () => {
  it("uploads the active skill and attaches Anthropic providerOptions", async () => {
    const db = makeDb();
    const root = mkdtempSync(join(tmpdir(), "mal-provider-skill-"));
    const skillRoot = join(root, "skills", "style-pack");
    mkdirSync(skillRoot, { recursive: true });
    writeFileSync(
      join(skillRoot, "SKILL.md"),
      "---\nname: style-pack\ndescription: Style pack\n---\n\n# Style",
      "utf8",
    );
    const anthropic = BUILTIN_PROVIDERS.find((provider) => provider.id === "anthropic")!;
    const providerConfig: ProviderConfig = {
      id: "pcf_anthropic",
      providerId: "anthropic",
      enabled: true,
      inputValues: { apiKey: "test-key" },
      enabledModels: [],
      concurrency: null,
      rateLimitPerMin: null,
      lastTestAt: null,
      lastTestOk: null,
    };
    // `provider_skill_references.configId` 是真外键，fixture 要配一行真实的 `provider_configs`。
    db.insert(providerConfigs).values(providerConfig).run();

    const prepared = await prepareProviderSkillUploadOptions(
      db,
      {
        system: "system",
        messages: [{ role: "user", content: "use the style pack" }],
        tools: [],
        model: "anthropic::claude-sonnet-4-6",
        activeSkill: {
          name: "style-pack",
          description: "Style pack",
          execution: "inject",
          instructions: "Style rules",
          enabled: true,
          version: 1,
          md5: "style-md5",
          rootDir: skillRoot,
          files: ["SKILL.md"],
        },
      },
      {
        model: {} as any,
        providerDef: anthropic,
        providerConfig,
        providerId: "anthropic",
        modelName: "claude-sonnet-4-6",
        maxOutputTokens: 4096,
        matchedTier: "system",
      },
      {
        upload: async () =>
          ({ providerReference: { anthropic: "skill_ref_1" }, warnings: [] }) as any,
      },
    );

    expect(prepared.providerOptions).toEqual({
      anthropic: {
        container: {
          skills: [{ type: "custom", providerReference: { anthropic: "skill_ref_1" } }],
        },
      },
    });
  });

  it("leaves local-only skills on the existing path", async () => {
    const db = makeDb();
    const local = defs[0]!;
    const providerConfig = configs[0]!;

    const prepared = await prepareProviderSkillUploadOptions(
      db,
      {
        system: "system",
        messages: [{ role: "user", content: "use local skill" }],
        tools: [],
        activeSkill: {
          name: "local-only",
          description: "Local only",
          execution: "inject",
          instructions: "Rules",
          enabled: true,
          version: 1,
        },
      },
      {
        model: {} as any,
        providerDef: local,
        providerConfig,
        providerId: local.id,
        modelName: "deepseek-v4-flash",
        maxOutputTokens: 4096,
        matchedTier: "system",
      },
    );

    expect(prepared.providerOptions).toBeUndefined();
  });
});

describe("lifecycle performance collector", () => {
  it("captures step and tool timing when performance fields are present", () => {
    const collector = createLifecyclePerformanceCollector();
    collector.observe({
      kind: "step_end",
      status: "completed",
      callId: "call_1",
      idSource: "generated",
      timestampMs: 1,
      performance: { stepDurationMs: 120, toolDurationMs: 50 },
    });
    expect(collector.snapshot()).toEqual({ stepDurationMs: 120, toolDurationMs: 50 });
  });

  it("returns null snapshot when performance is missing", () => {
    const collector = createLifecyclePerformanceCollector();
    collector.observe({
      kind: "call_end",
      status: "completed",
      callId: "call_1",
      idSource: "generated",
      timestampMs: 1,
    });
    expect(collector.snapshot()).toEqual({ stepDurationMs: null, toolDurationMs: null });
  });

  it("filters out non-finite performance values", () => {
    const collector = createLifecyclePerformanceCollector();
    collector.observe({
      kind: "step_end",
      status: "completed",
      callId: "call_1",
      idSource: "generated",
      timestampMs: 1,
      performance: { stepDurationMs: Number.NaN, toolDurationMs: Number.POSITIVE_INFINITY },
    });
    expect(collector.snapshot()).toEqual({ stepDurationMs: null, toolDurationMs: null });
  });

  it("does not throw when performance payload is malformed", () => {
    const collector = createLifecyclePerformanceCollector();
    expect(() =>
      collector.observe({
        kind: "step_end",
        status: "completed",
        callId: "call_1",
        idSource: "generated",
        timestampMs: 1,
        performance: "not-an-object" as unknown as { stepDurationMs: number },
      }),
    ).not.toThrow();
    expect(collector.snapshot()).toEqual({ stepDurationMs: null, toolDurationMs: null });
  });
});

describe("A1: response.performance aggregation", () => {
  it("LlmResponse exposes optional performance field with step/tool/timeToFirstOutput timings", async () => {
    const { buildRecordingLlmClient } = await import("./llm");
    // 源码结构断言：`mergePerformance` 必须把生命周期计时与本地计时合成到 `response.performance`。
    const source = await import("node:fs/promises").then((fs) =>
      fs.readFile(new URL("./llm.ts", import.meta.url), "utf8"),
    );
    expect(source).toContain("response.performance = mergePerformance");
    expect(source).toContain("function mergePerformance");
    expect(source).toContain("timeToFirstOutputMs: timing.timeToFirstOutputMs");
    // 类型必须导出，调用方（Agent 会话）才能读到。
    expect(source).toContain("LlmResponsePerformance");
    // 冒烟：`buildRecordingLlmClient` 可调用；完整链路由会话级测试覆盖
    // （断言 performance 传到 usage SessionEvent）。
    expect(typeof buildRecordingLlmClient).toBe("function");
  });
});

describe("withResolvedModelRef", () => {
  const resolved = { providerId: "qwen-studio", modelName: "Qwen3.8-27B-FP8" } as never;
  const input = { system: "s", messages: [], tools: [] } as never;

  it("fills the resolved provider::model when the caller named no model", () => {
    expect(withResolvedModelRef(input, resolved).model).toBe("qwen-studio::Qwen3.8-27B-FP8");
  });

  it("keeps an explicit model untouched", () => {
    const explicit = { ...(input as object), model: "deepseek::deepseek-v4-flash" } as never;
    expect(withResolvedModelRef(explicit, resolved)).toBe(explicit);
  });
});
