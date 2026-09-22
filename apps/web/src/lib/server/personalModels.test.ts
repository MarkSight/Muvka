import { join } from "node:path";
import {
  createDb,
  modelBindings,
  personalProviderDefinitions,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
import {
  PersonalProviderDefinitionInputSchema,
  buildPersonalProviderDefinition,
} from "@markartland/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { defaultModelRefForKind } from "./defaultModels";
import { resolveTextLlm } from "./llm";
import {
  OwnerModelSourceError,
  clearPersonalModelDefault,
  ownerDefaultModelSource,
  setPersonalModelDefault,
} from "./personalModels";
import { resolveJobProvider } from "./workers";

const migrationsDirectory = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values([
      { id: "usr_a", name: "A", passwordHash: "h", locale: "en", createdAt: 1 },
      { id: "usr_b", name: "B", passwordHash: "h", locale: "en", createdAt: 1 },
    ])
    .run();
  // usr_a's personal DeepSeek connection; usr_b has none.
  db.insert(providerConfigs)
    .values({
      id: "pcf_a_deepseek",
      providerId: "deepseek",
      userId: "usr_a",
      enabled: true,
      inputValues: { apiKey: "a-key", baseUrl: "https://a.example.test/v1" },
      enabledModels: ["deepseek-v4-flash"],
    })
    .run();
  // System-tier official connections (shared fallback for everyone).
  db.insert(providerConfigs)
    .values([
      {
        id: "pcf_sys_text",
        providerId: "openai-compatible",
        userId: null,
        enabled: true,
        inputValues: { apiKey: "official-key", baseUrl: "https://official.example.test/v1" },
        enabledModels: ["custom"],
      },
      {
        id: "pcf_sys_image",
        providerId: "generic-image",
        userId: null,
        enabled: true,
        inputValues: { apiKey: "official-key", baseUrl: "https://images.example.test" },
        enabledModels: [],
      },
    ])
    .run();
  // Global default text binding on the official provider.
  db.insert(modelBindings)
    .values({
      id: "bnd_text",
      projectId: null,
      kind: "text",
      slot: "default",
      providerId: "openai-compatible",
      modelName: "custom",
    })
    .run();
  // One project per user.
  db.$client
    .prepare("INSERT INTO projects (id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)")
    .run("prj_a", "usr_a", "A project", 1, 1);
  db.$client
    .prepare("INSERT INTO projects (id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)")
    .run("prj_b", "usr_b", "B project", 1, 1);
  return db;
}

describe("personal default model resolution (D-004)", () => {
  it("ranks the owner's personal default above the global binding", () => {
    const db = makeDb();
    setPersonalModelDefault(db, "usr_a", {
      kind: "text",
      providerId: "deepseek",
      modelName: "deepseek-v4-flash",
      scope: "user",
    });

    expect(defaultModelRefForKind(db, "prj_a", "text")).toBe("deepseek::deepseek-v4-flash");
  });

  it("honors an explicit official-scope default even when a personal connection exists", () => {
    const db = makeDb();
    setPersonalModelDefault(db, "usr_a", {
      kind: "text",
      providerId: "openai-compatible",
      modelName: "custom",
      scope: "system",
    });

    const source = ownerDefaultModelSource(db, "usr_a", "text");
    expect(source?.tier).toBe("system");
    expect(source?.unavailable).toBe(false);
    expect(defaultModelRefForKind(db, "prj_a", "text")).toBe("openai-compatible::custom");
  });

  it("blocks with connection_unavailable instead of silently draining the official source", () => {
    const db = makeDb();
    setPersonalModelDefault(db, "usr_a", {
      kind: "text",
      providerId: "deepseek",
      modelName: "deepseek-v4-flash",
      scope: "user",
    });
    db.update(providerConfigs).set({ enabled: false }).where(eqProvider("pcf_a_deepseek")).run();

    const source = ownerDefaultModelSource(db, "usr_a", "text");
    expect(source?.unavailable).toBe(true);
    // The ref survives (status lights can render it)…
    expect(defaultModelRefForKind(db, "prj_a", "text")).toBe("deepseek::deepseek-v4-flash");
    // …but a real call must fail with a stable error, never fall back.
    expect(() => resolveTextLlm(db, "prj_a", "deepseek::deepseek-v4-flash")).toThrow(
      /connection_unavailable/,
    );

    // Same semantics for media workers.
    setPersonalModelDefault(db, "usr_a", {
      kind: "image",
      providerId: "generic-image",
      modelName: "default",
      scope: "system",
    });
    db.update(providerConfigs).set({ enabled: false }).where(eqProvider("pcf_sys_image")).run();
    expect(() => resolveJobProvider(db, "prj_a", "image", null)).toThrow(/connection_unavailable/);
  });

  it("keeps defaults scoped per user", () => {
    const db = makeDb();
    setPersonalModelDefault(db, "usr_a", {
      kind: "text",
      providerId: "deepseek",
      modelName: "deepseek-v4-flash",
      scope: "user",
    });

    // usr_b has no personal deepseek connection and no default → global chain.
    expect(defaultModelRefForKind(db, "prj_b", "text")).toBe("openai-compatible::custom");
  });

  it("rejects illegal models and sources when saving", () => {
    const db = makeDb();
    expect(() =>
      setPersonalModelDefault(db, "usr_a", {
        kind: "text",
        providerId: "no-such-provider",
        modelName: "m",
        scope: "user",
      }),
    ).toThrow(OwnerModelSourceError);
    expect(() =>
      setPersonalModelDefault(db, "usr_b", {
        kind: "text",
        providerId: "deepseek",
        modelName: "deepseek-v4-flash",
        scope: "user",
      }),
    ).toThrow(/connection_not_enabled/);
    expect(() =>
      setPersonalModelDefault(db, "usr_a", {
        kind: "text",
        providerId: "deepseek",
        modelName: "not-a-real-model",
        scope: "user",
      }),
    ).toThrow(/model_not_available/);
    expect(() =>
      setPersonalModelDefault(db, "usr_a", {
        kind: "holocron" as never,
        providerId: "deepseek",
        modelName: "deepseek-v4-flash",
        scope: "user",
      }),
    ).toThrow(OwnerModelSourceError);
  });

  it("lets a real worker resolve the same config id the user picked", () => {
    const db = makeDb();
    setPersonalModelDefault(db, "usr_a", {
      kind: "image",
      providerId: "generic-image",
      modelName: "default",
      scope: "system",
    });

    const provider = resolveJobProvider(db, "prj_a", "image", null);
    expect(provider?.config.id).toBe("pcf_sys_image");
    expect(provider?.modelName).toBe("default");

    clearPersonalModelDefault(db, "usr_a", "image");
    const fallback = resolveJobProvider(db, "prj_a", "image", null);
    expect(fallback?.config.id).toBe("pcf_sys_image"); // only enabled image provider anyway
  });

  it("accepts a manually registered model under the kind its definition declares", () => {
    const db = makeDb();
    const definition = buildPersonalProviderDefinition(
      PersonalProviderDefinitionInputSchema.parse({
        name: "Alice text service",
        capabilities: ["text"],
        transport: "openai_compatible",
        models: [{ kind: "text", modelName: "manual-model", name: "Manual" }],
      }),
      "personal_a",
    );
    db.insert(personalProviderDefinitions)
      .values({
        id: "personal_a",
        userId: "usr_a",
        definition,
        capabilities: ["text"],
        revision: 1,
        requestId: "req-a",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(providerConfigs)
      .values({
        id: "pcf_a_personal",
        providerId: "personal_a",
        userId: "usr_a",
        enabled: true,
        inputValues: { apiKey: "a-key", baseUrl: "https://a.example.test/v1" },
        // `enabledModels` keeps its legacy bare-name semantics: no kind column.
        enabledModels: ["manual-model"],
      })
      .run();

    expect(() =>
      setPersonalModelDefault(db, "usr_a", {
        kind: "text",
        providerId: "personal_a",
        modelName: "manual-model",
        scope: "user",
      }),
    ).not.toThrow();
    expect(ownerDefaultModelSource(db, "usr_a", "text")?.ref).toBe("personal_a::manual-model");

    // The bare name is only legal for the kind the definition declares it under.
    expect(() =>
      setPersonalModelDefault(db, "usr_a", {
        kind: "tts",
        providerId: "personal_a",
        modelName: "manual-model",
        scope: "user",
      }),
    ).toThrow(/model_not_available/);

    // Another user cannot resolve this definition at all.
    expect(() =>
      setPersonalModelDefault(db, "usr_b", {
        kind: "text",
        providerId: "personal_a",
        modelName: "manual-model",
        scope: "user",
      }),
    ).toThrow(/unknown_provider/);
  });
});

function eqProvider(id: string) {
  return eq(providerConfigs.id, id);
}
