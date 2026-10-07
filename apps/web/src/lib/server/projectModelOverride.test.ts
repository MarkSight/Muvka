/**
 * 项目级显式模型覆盖（2026-10-07「任务跟随面板选择」）的契约测试。
 *
 * 守护的契约：
 *   1. 解析顺序：项目显式覆盖 → 用户显式默认 → 全局绑定 → 首个启用 provider；
 *      覆盖只按 `(projectId, kind, slot)` 生效，不越 kind、不越项目；
 *   2. 写入口校验：定义可见、连接在 owner 生效层已启用、模型在连接上合法——
 *      与 `setPersonalModelDefault` 同一口径（`modelSelectableOnConnection` 共用）；
 *   3. 清除即回全局链，幂等；
 *   4. 入队预检 `textModelRefAvailable`：连接停用的 ref 判为不可用（对应
 *      chapters/extract 的 409 `model_connection_unavailable`）。
 * 断言全是运行时断言（真实 sqlite），不扫源码文本。
 */
import { join } from "node:path";
import { createDb, modelBindings, providerConfigs, runMigrations, users } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { defaultModelRefForKind } from "./defaultModels";
import { textModelRefAvailable } from "./llm";
import { setPersonalModelDefault } from "./personalModels";
import {
  ProjectModelOverrideError,
  clearProjectModelOverride,
  projectModelOverride,
  projectModelOverrideRef,
  setProjectModelOverride,
} from "./projectModelOverride";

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
  // usr_a 的个人 DeepSeek 连接（启用）；usr_b 没有。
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
  // usr_a 的个人 LM Studio 连接（停用）——预检与写校验的「连接不可用」样本。
  db.insert(providerConfigs)
    .values({
      id: "pcf_a_lmstudio",
      providerId: "lmstudio",
      userId: "usr_a",
      enabled: false,
      inputValues: { baseUrl: "http://127.0.0.1:1234" },
      enabledModels: [],
    })
    .run();
  // 系统层官方连接（所有人共享的回退），全局默认文本绑定指向它。
  db.insert(providerConfigs)
    .values({
      id: "pcf_sys_text",
      providerId: "openai-compatible",
      userId: null,
      enabled: true,
      inputValues: { apiKey: "official-key", baseUrl: "https://official.example.test/v1" },
      enabledModels: ["custom"],
    })
    .run();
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
  // 每个用户一个项目。
  db.$client
    .prepare("INSERT INTO projects (id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)")
    .run("prj_a", "usr_a", "A project", 1, 1);
  db.$client
    .prepare("INSERT INTO projects (id,user_id,name,created_at,updated_at) VALUES (?,?,?,?,?)")
    .run("prj_b", "usr_b", "B project", 1, 1);
  return db;
}

describe("project model override resolution order", () => {
  it("ranks the project override above the owner's personal default and the global binding", () => {
    const db = makeDb();
    setPersonalModelDefault(db, "usr_a", {
      kind: "text",
      providerId: "deepseek",
      modelName: "deepseek-v4-flash",
      scope: "user",
    });
    setProjectModelOverride(db, "prj_a", {
      kind: "text",
      providerId: "openai-compatible",
      modelName: "custom",
    });

    expect(defaultModelRefForKind(db, "prj_a", "text")).toBe("openai-compatible::custom");
  });

  it("scopes the override to its own project: another project keeps the global chain", () => {
    const db = makeDb();
    setProjectModelOverride(db, "prj_a", {
      kind: "text",
      providerId: "deepseek",
      modelName: "deepseek-v4-flash",
    });

    expect(defaultModelRefForKind(db, "prj_b", "text")).toBe("openai-compatible::custom");
    expect(defaultModelRefForKind(db, "prj_a", "text")).toBe("deepseek::deepseek-v4-flash");
  });

  it("clearing the override returns the project to the global chain (idempotent)", () => {
    const db = makeDb();
    setPersonalModelDefault(db, "usr_a", {
      kind: "text",
      providerId: "deepseek",
      modelName: "deepseek-v4-flash",
      scope: "user",
    });
    setProjectModelOverride(db, "prj_a", {
      kind: "text",
      providerId: "openai-compatible",
      modelName: "custom",
    });
    clearProjectModelOverride(db, "prj_a", "text");
    clearProjectModelOverride(db, "prj_a", "text");

    expect(projectModelOverride(db, "prj_a", "text")).toBeNull();
    expect(defaultModelRefForKind(db, "prj_a", "text")).toBe("deepseek::deepseek-v4-flash");
  });

  it("does not leak a text override into other kinds", () => {
    const db = makeDb();
    setProjectModelOverride(db, "prj_a", {
      kind: "text",
      providerId: "deepseek",
      modelName: "deepseek-v4-flash",
    });

    // image 没有任何可用来源（没有启用的 image provider），必须仍是 null 而不是文本覆盖。
    expect(defaultModelRefForKind(db, "prj_a", "image")).toBeNull();
  });

  it("upserts a single row per (project, kind, slot) on repeated writes", () => {
    const db = makeDb();
    setProjectModelOverride(db, "prj_a", {
      kind: "text",
      providerId: "deepseek",
      modelName: "deepseek-v4-flash",
    });
    setProjectModelOverride(db, "prj_a", {
      kind: "text",
      providerId: "openai-compatible",
      modelName: "custom",
    });

    const rows = db
      .select()
      .from(modelBindings)
      .where(and(eq(modelBindings.projectId, "prj_a"), eq(modelBindings.kind, "text")))
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ providerId: "openai-compatible", modelName: "custom" });
    expect(projectModelOverrideRef(db, "prj_a", "text")).toBe("openai-compatible::custom");
  });
});

describe("project model override write validation", () => {
  it("rejects when the project no longer exists (owner unresolvable)", () => {
    const db = makeDb();
    try {
      setProjectModelOverride(db, "prj_missing", {
        kind: "text",
        providerId: "deepseek",
        modelName: "deepseek-v4-flash",
      });
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ProjectModelOverrideError);
      expect((error as ProjectModelOverrideError).code).toBe("unknown_provider");
    }
  });

  it("rejects a visible builtin provider whose connection is not enabled for the owner", () => {
    const db = makeDb();
    // usr_b 的项目真实存在，deepseek 内置定义对它可见，但它没有任何启用的 deepseek 连接行。
    try {
      setProjectModelOverride(db, "prj_b", {
        kind: "text",
        providerId: "deepseek",
        modelName: "deepseek-v4-flash",
      });
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ProjectModelOverrideError);
      expect((error as ProjectModelOverrideError).code).toBe("connection_not_enabled");
    }
  });

  it("rejects a provider whose connection is not enabled at the owner's effective tier", () => {
    const db = makeDb();
    try {
      setProjectModelOverride(db, "prj_a", {
        kind: "text",
        providerId: "lmstudio",
        modelName: "qwen3-local",
      });
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ProjectModelOverrideError);
      expect((error as ProjectModelOverrideError).code).toBe("connection_not_enabled");
    }
  });

  it("rejects a model name the connection does not serve (whitelist honored)", () => {
    const db = makeDb();
    try {
      // deepseek 内置定义声明了 deepseek-v4-flash；未声明的名字且白名单非空不放行。
      setProjectModelOverride(db, "prj_a", {
        kind: "text",
        providerId: "deepseek",
        modelName: "undeclared-model",
      });
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ProjectModelOverrideError);
      expect((error as ProjectModelOverrideError).code).toBe("model_not_available");
    }
  });
});

describe("textModelRefAvailable (enqueue precheck)", () => {
  it("accepts a ref whose connection is enabled for the owner", () => {
    const db = makeDb();
    expect(textModelRefAvailable(db, "prj_a", "deepseek::deepseek-v4-flash")).toBe(true);
  });

  it("rejects a ref whose connection is disabled or missing", () => {
    const db = makeDb();
    expect(textModelRefAvailable(db, "prj_a", "lmstudio::qwen3-local")).toBe(false);
    expect(textModelRefAvailable(db, "prj_a", "nonexistent::whatever")).toBe(false);
  });
});
