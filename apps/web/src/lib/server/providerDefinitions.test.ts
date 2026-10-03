import { join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  personalProviderDefinitions,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import {
  PersonalProviderDefinitionInputSchema,
  buildPersonalProviderDefinition,
} from "@markartland/shared";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ProviderResolutionError,
  assertInternalOwnerId,
  findVisibleProviderDefinition,
  offeredKinds,
  personalProviderDefinitionRows,
  providerDefinitionRevisionToken,
  visibleDefinitionDeclaresModel,
  visibleProviderDefinitionEntries,
  visibleProviderDefinitions,
} from "./providerDefinitions";

/**
 * 「某个身份能看到哪些 provider」这一份唯一答案的单元测试（D-004、D-005）。
 *
 * 守护的契约：catalog、默认值解析、调度器与 worker 都消费这同一份答案。这里钉住三种身份的
 * 互不可见（用户 A / 用户 B / 系统），钉住个人定义永远不能顶掉内置 id，也钉住禁用后的回退行为
 * 与改造前完全一致。
 */

const DRIZZLE_DIR = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");

let db: MarkArtLandDb;

function makeDefinition(input: Parameters<typeof buildPersonalProviderDefinition>[0], id: string) {
  return buildPersonalProviderDefinition(input, id);
}

/** 插入一行个人 provider 定义；`capabilities`/`revision` 有缺省值，时间戳固定 10。 */
function insertPersonal(input: {
  id: string;
  userId: string;
  requestId: string;
  definition: Record<string, unknown>;
  capabilities?: string[];
  revision?: number;
}) {
  db.insert(personalProviderDefinitions)
    .values({
      id: input.id,
      userId: input.userId,
      definition: input.definition,
      capabilities: input.capabilities ?? ["text"],
      revision: input.revision ?? 1,
      requestId: input.requestId,
      createdAt: 10,
      updatedAt: 10,
    })
    .run();
}

const textDefinition = () =>
  PersonalProviderDefinitionInputSchema.parse({
    name: "Alice text service",
    capabilities: ["text"],
    transport: "openai_compatible",
    models: [{ kind: "text", modelName: "alice-text", name: "Alice text" }],
  });

const videoDefinition = () =>
  PersonalProviderDefinitionInputSchema.parse({
    name: "Alice video service",
    capabilities: ["video"],
    transport: "vidu_video",
    models: [{ kind: "video", modelName: "alice-video", name: "Alice video" }],
  });

beforeEach(() => {
  db = createDb(":memory:");
  runMigrations(db, DRIZZLE_DIR);
  db.insert(users)
    .values([
      { id: "uA", name: "alice", passwordHash: "h", locale: "en", createdAt: 1 },
      { id: "uB", name: "bob", passwordHash: "h", locale: "en", createdAt: 1 },
      { id: "admin", name: "admin", passwordHash: "h", role: "admin", locale: "en", createdAt: 1 },
    ])
    .run();
});

describe("visibleProviderDefinitions", () => {
  // 回归来源：docs/fixlog/2026-10-01-media-connections.md。
  it("regression: 旧媒体连接读出完整路径且不修改原数据库（2026-10-01）", () => {
    const def = makeDefinition(
      PersonalProviderDefinitionInputSchema.parse({
        name: "旧语音",
        transport: "generic_tts",
        capabilities: ["tts"],
        models: [{ kind: "tts", modelName: "speech" }],
      }),
      "personal_old",
    );
    const legacy = { ...def, endpoints: { ...def.endpoints, submitPath: "", pollPath: "" } };
    insertPersonal({ id: legacy.id, userId: "uA", requestId: "req-old", definition: legacy });
    expect(findVisibleProviderDefinition(db, "uA", legacy.id)?.endpoints.submitPath).toBe(
      "/audio/speech",
    );
    expect(findVisibleProviderDefinition(db, "uB", legacy.id)).toBeNull();
    const stored = db
      .select()
      .from(personalProviderDefinitions)
      .where(eq(personalProviderDefinitions.id, legacy.id))
      .get();
    expect((stored?.definition as { endpoints: { submitPath: string } }).endpoints.submitPath).toBe(
      "",
    );
    expect(stored?.revision).toBe(1);
  });
  it("returns built-ins only for a null (system / signed-out) owner", () => {
    insertPersonal({
      id: "personal_alice",
      userId: "uA",
      requestId: "req-a",
      definition: makeDefinition(textDefinition(), "personal_alice"),
    });
    const defs = visibleProviderDefinitions(db, null);
    expect(defs.map((def) => def.id)).toEqual(BUILTIN_PROVIDERS.map((def) => def.id));
    expect(defs.some((def) => def.id === "personal_alice")).toBe(false);
  });

  it("adds the owner's own definitions after the built-ins, without duplicates", () => {
    insertPersonal({
      id: "personal_alice",
      userId: "uA",
      requestId: "req-a",
      definition: makeDefinition(textDefinition(), "personal_alice"),
    });
    const defs = visibleProviderDefinitions(db, "uA");
    expect(defs).toHaveLength(BUILTIN_PROVIDERS.length + 1);
    expect(defs[defs.length - 1]?.id).toBe("personal_alice");
    // 内置 id 排在最前且只出现一次。
    const builtinIds = BUILTIN_PROVIDERS.map((def) => def.id);
    expect(defs.slice(0, builtinIds.length).map((def) => def.id)).toEqual(builtinIds);
    expect(new Set(defs.map((def) => def.id)).size).toBe(defs.length);
  });

  it("keeps A/B/system mutually invisible", () => {
    insertPersonal({
      id: "personal_alice",
      userId: "uA",
      requestId: "req-a",
      definition: makeDefinition(textDefinition(), "personal_alice"),
    });
    insertPersonal({
      id: "personal_bob",
      userId: "uB",
      requestId: "req-b",
      definition: makeDefinition(videoDefinition(), "personal_bob"),
    });

    expect(visibleProviderDefinitions(db, "uA").map((def) => def.id)).toContain("personal_alice");
    expect(visibleProviderDefinitions(db, "uA").map((def) => def.id)).not.toContain("personal_bob");
    expect(visibleProviderDefinitions(db, "uB").map((def) => def.id)).toContain("personal_bob");
    expect(visibleProviderDefinitions(db, "uB").map((def) => def.id)).not.toContain(
      "personal_alice",
    );
    // admin 在这里只是普通用户：没有读别人行的旁路。
    expect(visibleProviderDefinitions(db, "admin").map((def) => def.id)).toEqual(
      BUILTIN_PROVIDERS.map((def) => def.id),
    );
    expect(findVisibleProviderDefinition(db, "uB", "personal_alice")).toBeNull();
    expect(findVisibleProviderDefinition(db, "admin", "personal_alice")).toBeNull();
    expect(findVisibleProviderDefinition(db, null, "personal_bob")).toBeNull();
  });

  it("drops a stored definition that does not satisfy the closed provider schema", () => {
    insertPersonal({
      id: "personal_broken",
      userId: "uA",
      requestId: "req-broken",
      // 未知 transport——行存在，但不得被解析出来。
      definition: { id: "personal_broken", name: "Broken", transport: "not_a_transport" },
    });
    insertPersonal({
      id: "personal_mismatch",
      userId: "uA",
      requestId: "req-mismatch",
      // payload 里的 id 与行 id 不一致。
      definition: makeDefinition(textDefinition(), "personal_other"),
    });
    const ids = visibleProviderDefinitions(db, "uA").map((def) => def.id);
    expect(ids).not.toContain("personal_broken");
    expect(ids).not.toContain("personal_mismatch");
    expect(personalProviderDefinitionRows(db, "uA")).toEqual([]);
  });
});

describe("findVisibleProviderDefinition", () => {
  it("resolves a built-in id for every identity and a personal id only for its owner", () => {
    insertPersonal({
      id: "personal_alice",
      userId: "uA",
      requestId: "req-a",
      definition: makeDefinition(textDefinition(), "personal_alice"),
    });
    for (const owner of [null, "uA", "uB", "admin"]) {
      expect(findVisibleProviderDefinition(db, owner, "deepseek")?.id).toBe("deepseek");
    }
    expect(findVisibleProviderDefinition(db, "uA", "personal_alice")?.name).toBe(
      "Alice text service",
    );
    expect(findVisibleProviderDefinition(db, "uB", "personal_alice")).toBeNull();
  });

  it("never lets a personal row shadow a built-in id, even if a row carries one", () => {
    // 构造一行恶意或损坏数据，声称占用内置 id。
    insertPersonal({
      id: "deepseek",
      userId: "uA",
      requestId: "req-shadow",
      definition: { ...makeDefinition(textDefinition(), "deepseek"), name: "Not DeepSeek" },
    });
    const entries = visibleProviderDefinitionEntries(db, "uA");
    expect(entries.filter((entry) => entry.def.id === "deepseek")).toHaveLength(1);
    expect(entries.find((entry) => entry.def.id === "deepseek")?.origin).toBe("builtin");
    expect(findVisibleProviderDefinition(db, "uA", "deepseek")?.name).not.toBe("Not DeepSeek");
  });

  it("returns null instead of falling back to another provider", () => {
    expect(findVisibleProviderDefinition(db, "uA", "personal_ghost")).toBeNull();
    expect(findVisibleProviderDefinition(db, "uA", "totally-unknown")).toBeNull();
  });
});

describe("definition entries and revision token", () => {
  it("carries origin / revision / requestId metadata the settings view needs", () => {
    insertPersonal({
      id: "personal_alice",
      userId: "uA",
      requestId: "req-a",
      revision: 4,
      definition: makeDefinition(textDefinition(), "personal_alice"),
    });
    const entries = visibleProviderDefinitionEntries(db, "uA");
    const personal = entries.find((entry) => entry.def.id === "personal_alice");
    expect(personal).toMatchObject({
      origin: "personal",
      revision: 4,
      requestId: "req-a",
      personalDefinitionId: "personal_alice",
    });
    const builtin = entries.find((entry) => entry.def.id === "deepseek");
    expect(builtin).toMatchObject({ origin: "builtin", revision: null, requestId: null });
  });

  it("changes the cache token when a personal definition is edited, and stays stable otherwise", () => {
    insertPersonal({
      id: "personal_alice",
      userId: "uA",
      requestId: "req-a",
      revision: 1,
      definition: makeDefinition(textDefinition(), "personal_alice"),
    });
    const first = providerDefinitionRevisionToken(db, "personal_alice", "uA");
    expect(providerDefinitionRevisionToken(db, "personal_alice", "uA")).toBe(first);
    // 模型改动会推高 revision，缓存下来的发现列表随之失效。
    db.update(personalProviderDefinitions)
      .set({ revision: 2 })
      .where(eq(personalProviderDefinitions.id, "personal_alice"))
      .run();
    expect(providerDefinitionRevisionToken(db, "personal_alice", "uA")).not.toBe(first);
    // 内置 provider 用声明版本号，未知 id 有稳定 token。
    expect(providerDefinitionRevisionToken(db, "deepseek", "uA")).toBe(
      `deepseek@${BUILTIN_PROVIDERS.find((def) => def.id === "deepseek")?.version}`,
    );
    expect(providerDefinitionRevisionToken(db, "ghost", "uA")).toBe("ghost@0");
    // 别的用户看不到个人定义的 revision token。
    expect(providerDefinitionRevisionToken(db, "personal_alice", "uB")).toBe("personal_alice@0");
  });
});

describe("capability projection", () => {
  it("offers only declared categories that have a model on a legal transport", () => {
    const text = makeDefinition(textDefinition(), "personal_text");
    expect(offeredKinds(text)).toEqual(["text"]);
    const video = makeDefinition(videoDefinition(), "personal_video");
    expect(offeredKinds(video)).toEqual(["video"]);
    const draft = makeDefinition(
      PersonalProviderDefinitionInputSchema.parse({
        name: "draft",
        capabilities: ["image", "tts"],
        transport: "generic_async_job",
        models: [{ kind: "image", modelName: "only-image" }],
      }),
      "personal_draft",
    );
    // tts 已声明但还没有模型：分类视图里的草稿标记来自 `capabilities`，不来自这里。
    expect(offeredKinds(draft)).toEqual(["image"]);
  });

  it("answers exact providerId/modelName/kind membership", () => {
    const defs = [makeDefinition(textDefinition(), "personal_alice"), ...BUILTIN_PROVIDERS];
    expect(visibleDefinitionDeclaresModel(defs, "personal_alice", "text", "alice-text")).toBe(true);
    expect(visibleDefinitionDeclaresModel(defs, "personal_alice", "video", "alice-text")).toBe(
      false,
    );
    expect(visibleDefinitionDeclaresModel(defs, "personal_alice", "text", "ghost")).toBe(false);
    expect(visibleDefinitionDeclaresModel(defs, "personal_missing", "text", "alice-text")).toBe(
      false,
    );
  });
});

describe("credential tier isolation is unchanged", () => {
  it("does not touch providerConfigs or leak another user's credential into a definition", () => {
    db.insert(providerConfigs)
      .values([
        {
          id: "pcf_system",
          providerId: "deepseek",
          userId: null,
          enabled: true,
          inputValues: { apiKey: "secret://provider/pcf_system/apiKey" },
          enabledModels: [],
        },
        {
          id: "pcf_alice",
          providerId: "deepseek",
          userId: "uA",
          enabled: true,
          inputValues: { apiKey: "secret://provider/pcf_alice/apiKey" },
          enabledModels: [],
        },
      ])
      .run();
    insertPersonal({
      id: "personal_alice",
      userId: "uA",
      requestId: "req-a",
      definition: makeDefinition(textDefinition(), "personal_alice"),
    });

    const before = db.select().from(providerConfigs).all();
    visibleProviderDefinitions(db, "uA");
    findVisibleProviderDefinition(db, "uA", "personal_alice");
    visibleProviderDefinitionEntries(db, "uB");
    // 解析是只读的：不得写凭证或配置。
    expect(db.select().from(providerConfigs).all()).toEqual(before);
    // 定义里完全不带凭证材料。
    const def = findVisibleProviderDefinition(db, "uA", "personal_alice");
    expect(JSON.stringify(def)).not.toContain("secret://");
  });
});

describe("internal owner guarding", () => {
  it("accepts null (system tier) and a non-blank id", () => {
    expect(assertInternalOwnerId(null)).toBeNull();
    expect(assertInternalOwnerId(undefined)).toBeNull();
    expect(assertInternalOwnerId("uA")).toBe("uA");
  });

  it("throws on a blank id instead of silently degrading to the system tier", () => {
    for (const bad of ["", "   ", 42 as unknown as string]) {
      expect(() => assertInternalOwnerId(bad)).toThrow(ProviderResolutionError);
    }
  });

  it("logs only redacted, structured fields", () => {
    const error = new ProviderResolutionError("model_not_available", "resolveTextLlm", {
      ownerId: "uA",
      providerId: "personal_alice",
      modelName: "alice-text",
      kind: "text",
    });
    expect(error.toLogRecord()).toEqual({
      code: "model_not_available",
      source: "providerDefinitions",
      layer: "resolveTextLlm",
      ownerScope: "user",
      providerId: "personal_alice",
      modelName: "alice-text",
      kind: "text",
    });
    expect(Object.keys(error.toLogRecord())).not.toContain("inputValues");
  });
});
