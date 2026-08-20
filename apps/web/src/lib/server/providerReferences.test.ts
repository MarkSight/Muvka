import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  eq,
  providerConfigs,
  providerFileReferences,
  providerSkillReferences,
  runMigrations,
  toDataRef,
  users,
} from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import type { ProviderConfig } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { auditOwner } from "./audit/auditOwner";
import {
  type ProviderSkillSourceForUpload,
  anthropicSkillProviderOptions,
  resolveProviderFileReference,
  resolveProviderSkillReference,
} from "./providerReferences";

const anthropic = BUILTIN_PROVIDERS.find((provider) => provider.id === "anthropic")!;
const compatible = BUILTIN_PROVIDERS.find((provider) => provider.id === "openai-compatible")!;

function makeDb() {
  const root = mkdtempSync(join(tmpdir(), "mal-provider-refs-"));
  process.env.MARKARTLAND_DATA_DIR = root;
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return { db, root };
}

// `configId` on provider_file_references/provider_skill_references is a real
// FK, so tests must back every fixture ProviderConfig with an actual row —
// insert is idempotent since the same providerId may be seeded more than
// once per test file (fresh :memory: db per test, but not per call).
function config(db: MarkArtLandDb, providerId: string): ProviderConfig {
  const row: ProviderConfig = {
    id: `cfg_${providerId}`,
    providerId,
    enabled: true,
    inputValues: { apiKey: "test-key" },
    enabledModels: [],
    concurrency: null,
    rateLimitPerMin: null,
    lastTestAt: null,
    lastTestOk: null,
  };
  db.insert(providerConfigs).values(row).onConflictDoNothing().run();
  return row;
}

describe("provider reference resolver", () => {
  it("uploads a local file once and reuses the cached provider reference", async () => {
    const { db, root } = makeDb();
    const filePath = join(root, "projects", "p1", "uploads", "a.pdf");
    mkdirSync(join(filePath, ".."), { recursive: true });
    writeFileSync(filePath, "pdf bytes");
    const localRef = toDataRef(filePath);
    const calls: unknown[] = [];

    const first = await resolveProviderFileReference({
      db,
      localRef,
      filename: "a.pdf",
      mediaType: "application/pdf",
      providerDef: anthropic,
      providerConfig: config(db, "anthropic"),
      modelName: "claude-sonnet-4-6",
      sourceKind: "agent_attachment",
      upload: async (input) => {
        calls.push(input);
        return { providerReference: { anthropic: "file_1" }, warnings: [] } as any;
      },
    });
    const second = await resolveProviderFileReference({
      db,
      localRef,
      filename: "a.pdf",
      mediaType: "application/pdf",
      providerDef: anthropic,
      providerConfig: config(db, "anthropic"),
      modelName: "claude-sonnet-4-6",
      sourceKind: "agent_attachment",
      upload: async () => {
        throw new Error("cache miss");
      },
    });

    expect(first).toMatchObject({
      mode: "provider_reference",
      cache: "uploaded",
      providerReference: { anthropic: "file_1" },
    });
    expect(second).toMatchObject({
      mode: "provider_reference",
      cache: "hit",
      providerReference: { anthropic: "file_1" },
    });
    expect(calls).toHaveLength(1);
    expect(db.select().from(providerFileReferences).get()?.state).toBe("ready");
  });

  it("does not reuse a cached provider reference after the local file is deleted", async () => {
    const { db, root } = makeDb();
    const filePath = join(root, "projects", "p1", "uploads", "deleted.pdf");
    mkdirSync(join(filePath, ".."), { recursive: true });
    writeFileSync(filePath, "deleted bytes");
    const localRef = toDataRef(filePath);

    await resolveProviderFileReference({
      db,
      localRef,
      filename: "deleted.pdf",
      mediaType: "application/pdf",
      providerDef: anthropic,
      providerConfig: config(db, "anthropic"),
      modelName: "claude-sonnet-4-6",
      sourceKind: "agent_attachment",
      upload: async () =>
        ({ providerReference: { anthropic: "file_deleted" }, warnings: [] }) as any,
    });
    unlinkSync(filePath);

    const result = await resolveProviderFileReference({
      db,
      localRef,
      filename: "deleted.pdf",
      mediaType: "application/pdf",
      providerDef: anthropic,
      providerConfig: config(db, "anthropic"),
      modelName: "claude-sonnet-4-6",
      sourceKind: "agent_attachment",
      upload: async () => {
        throw new Error("deleted local file must not reuse provider cache");
      },
    });

    expect(result).toMatchObject({
      mode: "unsupported",
      errorCode: "provider_reference_local_file_missing",
    });
  });

  it("does not share provider references across different purposes", async () => {
    const { db, root } = makeDb();
    const filePath = join(root, "projects", "p1", "uploads", "scoped.pdf");
    mkdirSync(join(filePath, ".."), { recursive: true });
    writeFileSync(filePath, "scoped bytes");
    const localRef = toDataRef(filePath);
    let calls = 0;

    const resolve = (purpose: string) =>
      resolveProviderFileReference({
        db,
        localRef,
        filename: "scoped.pdf",
        mediaType: "application/pdf",
        providerDef: anthropic,
        providerConfig: config(db, "anthropic"),
        modelName: "claude-sonnet-4-6",
        sourceKind: "agent_attachment",
        purpose,
        upload: async () => {
          calls += 1;
          return { providerReference: { anthropic: `file_${calls}` }, warnings: [] } as any;
        },
      });

    const first = await resolve("inference");
    const second = await resolve("style_pack_reference");

    expect(first).toMatchObject({ providerReference: { anthropic: "file_1" } });
    expect(second).toMatchObject({ providerReference: { anthropic: "file_2" } });
    expect(calls).toBe(2);
    expect(db.select().from(providerFileReferences).all()).toHaveLength(2);
  });

  it("does not reuse a provider file reference uploaded under a different owner's connection (D10)", async () => {
    const { db, root } = makeDb();
    const filePath = join(root, "projects", "p1", "uploads", "owned.pdf");
    mkdirSync(join(filePath, ".."), { recursive: true });
    writeFileSync(filePath, "owned bytes");
    const localRef = toDataRef(filePath);
    let calls = 0;

    const ownerConfig = (suffix: string): ProviderConfig => {
      // Distinct userId per owner — two NULL-userId (system-tier) rows for the
      // same providerId would collide on provider_configs_system_unique, which
      // isn't what this test is exercising (D10 is about *different owners*).
      db.insert(users)
        .values({
          id: `usr_${suffix}`,
          name: `usr_${suffix}`,
          passwordHash: "h",
          locale: "en",
          createdAt: 1,
        })
        .onConflictDoNothing()
        .run();
      const row = { ...config(db, "anthropic"), id: `cfg_anthropic_${suffix}` };
      db.insert(providerConfigs)
        .values({ ...row, userId: `usr_${suffix}` })
        .onConflictDoNothing()
        .run();
      return row;
    };

    const resolve = (providerConfig: ProviderConfig) =>
      resolveProviderFileReference({
        db,
        localRef,
        filename: "owned.pdf",
        mediaType: "application/pdf",
        providerDef: anthropic,
        providerConfig,
        modelName: "claude-sonnet-4-6",
        sourceKind: "agent_attachment",
        upload: async () => {
          calls += 1;
          return { providerReference: { anthropic: `file_${calls}` }, warnings: [] } as any;
        },
      });

    const first = await resolve(ownerConfig("a"));
    const second = await resolve(ownerConfig("b"));

    expect(first).toMatchObject({ providerReference: { anthropic: "file_1" } });
    // If the second owner's identical file content reused the first owner's
    // reference, this would be cache: "hit" — it must upload fresh instead.
    expect(second).toMatchObject({ providerReference: { anthropic: "file_2" }, cache: "uploaded" });
    expect(calls).toBe(2);
    expect(db.select().from(providerFileReferences).all()).toHaveLength(2);
  });

  it("records provider reference audit summaries without file contents", async () => {
    const { db, root } = makeDb();
    const filePath = join(root, "projects", "p1", "uploads", "audit.pdf");
    mkdirSync(join(filePath, ".."), { recursive: true });
    writeFileSync(filePath, "secret file bytes");
    const trace = auditOwner.openTrace({ kind: "chat_turn", projectId: "p1", sessionId: "s1" });

    await auditOwner.runInTrace(trace, async () => {
      await resolveProviderFileReference({
        db,
        localRef: toDataRef(filePath),
        filename: "audit.pdf",
        mediaType: "application/pdf",
        providerDef: anthropic,
        providerConfig: config(db, "anthropic"),
        modelName: "claude-sonnet-4-6",
        sourceKind: "agent_attachment",
        sourceId: "att_1",
        upload: async () =>
          ({ providerReference: { anthropic: "file_audit" }, warnings: [] }) as any,
      });
      await resolveProviderFileReference({
        db,
        localRef: toDataRef(filePath),
        filename: "audit.pdf",
        mediaType: "application/pdf",
        providerDef: anthropic,
        providerConfig: config(db, "anthropic"),
        modelName: "claude-sonnet-4-6",
        sourceKind: "agent_attachment",
        sourceId: "att_1",
        upload: async () => {
          throw new Error("cache miss");
        },
      });
    });

    const events = auditOwner
      .getEvents(trace.id)
      .filter((event) => event.category === "provider_reference");
    expect(events.map((event) => (event.payload as Record<string, unknown>).decision)).toEqual([
      "uploaded",
      "hit",
    ]);
    const payloadText = JSON.stringify(events.map((event) => event.payload));
    expect(payloadText).toContain('"sha256Prefix"');
    expect(payloadText).toContain('"byteLength"');
    expect(payloadText).not.toContain("secret file bytes");
  });

  it("falls back to inline data when a provider does not support file uploads", async () => {
    const { db, root } = makeDb();
    const filePath = join(root, "projects", "p1", "uploads", "a.png");
    mkdirSync(join(filePath, ".."), { recursive: true });
    writeFileSync(filePath, "image bytes");

    const result = await resolveProviderFileReference({
      db,
      localRef: toDataRef(filePath),
      filename: "a.png",
      mediaType: "image/png",
      providerDef: compatible,
      providerConfig: config(db, "openai-compatible"),
      modelName: "custom",
      sourceKind: "agent_attachment",
    });

    expect(result).toMatchObject({
      mode: "inline",
      reason: "provider_file_upload_unsupported",
    });
    expect(db.select().from(providerFileReferences).all()).toEqual([]);
  });

  it("marks upload failures and returns inline data for the current turn", async () => {
    const { db, root } = makeDb();
    const filePath = join(root, "projects", "p1", "uploads", "b.pdf");
    mkdirSync(join(filePath, ".."), { recursive: true });
    writeFileSync(filePath, "broken");

    const result = await resolveProviderFileReference({
      db,
      localRef: toDataRef(filePath),
      filename: "b.pdf",
      mediaType: "application/pdf",
      providerDef: anthropic,
      providerConfig: config(db, "anthropic"),
      modelName: "claude-sonnet-4-6",
      sourceKind: "agent_attachment",
      upload: async () => {
        throw new Error("provider down");
      },
    });

    expect(result).toMatchObject({
      mode: "inline",
      reason: "provider_file_upload_failed_fallback",
    });
    expect(db.select().from(providerFileReferences).get()).toMatchObject({
      state: "failed",
      errorCode: "provider_file_upload_failed",
    });
  });

  it("does not throw when a legacy local ref cannot be materialized", async () => {
    const { db } = makeDb();

    const result = await resolveProviderFileReference({
      db,
      localRef: "../outside.pdf",
      filename: "outside.pdf",
      mediaType: "application/pdf",
      providerDef: anthropic,
      providerConfig: config(db, "anthropic"),
      modelName: "claude-sonnet-4-6",
      sourceKind: "agent_attachment",
    });

    expect(result).toMatchObject({
      mode: "unsupported",
      errorCode: "provider_reference_local_ref_invalid",
    });
  });

  it("reuploads an expired ready file reference", async () => {
    const { db, root } = makeDb();
    const filePath = join(root, "projects", "p1", "uploads", "expired.pdf");
    mkdirSync(join(filePath, ".."), { recursive: true });
    writeFileSync(filePath, "expired bytes");
    const localRef = toDataRef(filePath);

    await resolveProviderFileReference({
      db,
      localRef,
      filename: "expired.pdf",
      mediaType: "application/pdf",
      providerDef: anthropic,
      providerConfig: config(db, "anthropic"),
      modelName: "claude-sonnet-4-6",
      sourceKind: "agent_attachment",
      now: () => 100,
      upload: async () => ({ providerReference: { anthropic: "file_old" }, warnings: [] }) as any,
    });
    db.update(providerFileReferences)
      .set({ expiresAt: 150 })
      .where(eq(providerFileReferences.providerId, "anthropic"))
      .run();

    const result = await resolveProviderFileReference({
      db,
      localRef,
      filename: "expired.pdf",
      mediaType: "application/pdf",
      providerDef: anthropic,
      providerConfig: config(db, "anthropic"),
      modelName: "claude-sonnet-4-6",
      sourceKind: "agent_attachment",
      now: () => 200,
      upload: async () => ({ providerReference: { anthropic: "file_new" }, warnings: [] }) as any,
    });

    expect(result).toMatchObject({
      mode: "provider_reference",
      cache: "uploaded",
      providerReference: { anthropic: "file_new" },
    });
  });

  it("deduplicates concurrent uploads for the same file cache key", async () => {
    const { db, root } = makeDb();
    const filePath = join(root, "projects", "p1", "uploads", "same.pdf");
    mkdirSync(join(filePath, ".."), { recursive: true });
    writeFileSync(filePath, "same bytes");
    let calls = 0;

    const request = () =>
      resolveProviderFileReference({
        db,
        localRef: toDataRef(filePath),
        filename: "same.pdf",
        mediaType: "application/pdf",
        providerDef: anthropic,
        providerConfig: config(db, "anthropic"),
        modelName: "claude-sonnet-4-6",
        sourceKind: "agent_attachment",
        upload: async () => {
          calls += 1;
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { providerReference: { anthropic: "file_same" }, warnings: [] } as any;
        },
      });

    const [first, second] = await Promise.all([request(), request()]);

    expect(first).toMatchObject({ mode: "provider_reference" });
    expect(second).toMatchObject({ mode: "provider_reference" });
    expect(calls).toBe(1);
  });

  it("falls back while another process owns a fresh file upload", async () => {
    const { db, root } = makeDb();
    const filePath = join(root, "projects", "p1", "uploads", "fresh.pdf");
    mkdirSync(join(filePath, ".."), { recursive: true });
    writeFileSync(filePath, "fresh bytes");
    const localRef = toDataRef(filePath);
    const providerConfig = config(db, "anthropic");
    db.insert(providerFileReferences)
      .values({
        id: "pfr_fresh",
        localRef,
        sha256: "77adb2a9da88edeb144d4048bd2a858e815194843e39dcabdd709b07fd31973c",
        byteLength: 11,
        mediaType: "application/pdf",
        filename: "fresh.pdf",
        providerId: "anthropic",
        modelName: "claude-sonnet-4-6",
        purpose: "inference",
        sourceKind: "agent_attachment",
        sourceId: "",
        configId: providerConfig.id,
        state: "uploading",
        createdAt: 100,
        updatedAt: 100,
      })
      .run();

    const result = await resolveProviderFileReference({
      db,
      localRef,
      filename: "fresh.pdf",
      mediaType: "application/pdf",
      providerDef: anthropic,
      providerConfig,
      modelName: "claude-sonnet-4-6",
      sourceKind: "agent_attachment",
      now: () => 150,
      uploadTakeoverMs: 1_000,
      upload: async () => {
        throw new Error("must not duplicate upload");
      },
    });

    expect(result).toMatchObject({
      mode: "inline",
      reason: "provider_file_upload_in_progress_fallback",
    });
    expect(db.select().from(providerFileReferences).get()).toMatchObject({
      state: "uploading",
      errorCode: null,
    });
  });

  it("takes over a stale file upload and stores the new provider reference", async () => {
    const { db, root } = makeDb();
    const filePath = join(root, "projects", "p1", "uploads", "stale.pdf");
    mkdirSync(join(filePath, ".."), { recursive: true });
    writeFileSync(filePath, "stale bytes");
    const localRef = toDataRef(filePath);
    const providerConfig = config(db, "anthropic");
    db.insert(providerFileReferences)
      .values({
        id: "pfr_stale",
        localRef,
        sha256: "0b7af717ff704a709badd6d2690899cfb844ad70cd7797252b4003050163ca25",
        byteLength: 11,
        mediaType: "application/pdf",
        filename: "stale.pdf",
        providerId: "anthropic",
        modelName: "claude-sonnet-4-6",
        purpose: "inference",
        sourceKind: "agent_attachment",
        sourceId: "",
        configId: providerConfig.id,
        state: "uploading",
        createdAt: 100,
        updatedAt: 100,
      })
      .run();

    const result = await resolveProviderFileReference({
      db,
      localRef,
      filename: "stale.pdf",
      mediaType: "application/pdf",
      providerDef: anthropic,
      providerConfig,
      modelName: "claude-sonnet-4-6",
      sourceKind: "agent_attachment",
      now: () => 2_000,
      uploadTakeoverMs: 1_000,
      upload: async () =>
        ({ providerReference: { anthropic: "file_takeover" }, warnings: [] }) as any,
    });

    expect(result).toMatchObject({
      mode: "provider_reference",
      cache: "uploaded",
      providerReference: { anthropic: "file_takeover" },
    });
    expect(db.select().from(providerFileReferences).get()).toMatchObject({
      id: "pfr_stale",
      state: "ready",
      providerReference: { anthropic: "file_takeover" },
    });
  });

  it("uploads a skill package once and reuses the cached provider reference", async () => {
    const { db, root } = makeDb();
    const skillRoot = join(root, "skills", "style-pack");
    mkdirSync(join(skillRoot, "references"), { recursive: true });
    writeFileSync(join(skillRoot, "SKILL.md"), "# Style\n");
    writeFileSync(join(skillRoot, "references", "guide.md"), "guide");
    const skill: ProviderSkillSourceForUpload = {
      name: "style-pack",
      md5: "style-md5",
      rootDir: skillRoot,
      files: ["references/guide.md"],
    };
    const uploadFiles: { path: string; data: string }[][] = [];

    const first = await resolveProviderSkillReference({
      db,
      skill,
      providerDef: anthropic,
      providerConfig: config(db, "anthropic"),
      modelName: "claude-sonnet-4-6",
      upload: async (input) => {
        uploadFiles.push(
          input.files.map((file) => ({
            path: file.path,
            data: Buffer.from(file.data as Uint8Array).toString("utf8"),
          })),
        );
        return { providerReference: { anthropic: "skill_1" }, warnings: [] } as any;
      },
    });
    const second = await resolveProviderSkillReference({
      db,
      skill,
      providerDef: anthropic,
      providerConfig: config(db, "anthropic"),
      modelName: "claude-sonnet-4-6",
      upload: async () => {
        throw new Error("cache miss");
      },
    });

    expect(first).toMatchObject({
      mode: "provider_reference",
      cache: "uploaded",
      providerReference: { anthropic: "skill_1" },
    });
    expect(second).toMatchObject({
      mode: "provider_reference",
      cache: "hit",
      providerReference: { anthropic: "skill_1" },
    });
    expect(uploadFiles).toEqual([
      [
        { path: "style-pack/SKILL.md", data: "# Style\n" },
        { path: "style-pack/references/guide.md", data: "guide" },
      ],
    ]);
    expect(db.select().from(providerSkillReferences).get()?.state).toBe("ready");
  });

  it("does not reuse skill references after the skill md5 changes", async () => {
    const { db, root } = makeDb();
    const skillRoot = join(root, "skills", "style-pack");
    mkdirSync(skillRoot, { recursive: true });
    writeFileSync(join(skillRoot, "SKILL.md"), "# Style\n");
    let calls = 0;

    const resolve = (md5: string) =>
      resolveProviderSkillReference({
        db,
        skill: { name: "style-pack", md5, rootDir: skillRoot, files: [] },
        providerDef: anthropic,
        providerConfig: config(db, "anthropic"),
        modelName: "claude-sonnet-4-6",
        upload: async () => {
          calls += 1;
          return { providerReference: { anthropic: `skill_${calls}` }, warnings: [] } as any;
        },
      });

    const first = await resolve("md5-old");
    const second = await resolve("md5-new");

    expect(first).toMatchObject({ providerReference: { anthropic: "skill_1" } });
    expect(second).toMatchObject({ providerReference: { anthropic: "skill_2" } });
    expect(calls).toBe(2);
    expect(db.select().from(providerSkillReferences).all()).toHaveLength(2);
  });

  it("keeps local skill execution when the provider does not support skill uploads", async () => {
    const { db, root } = makeDb();
    const skillRoot = join(root, "skills", "local-skill");
    mkdirSync(skillRoot, { recursive: true });
    writeFileSync(join(skillRoot, "SKILL.md"), "# Local\n");

    const result = await resolveProviderSkillReference({
      db,
      skill: { name: "local-skill", md5: "local-md5", rootDir: skillRoot, files: [] },
      providerDef: compatible,
      providerConfig: config(db, "openai-compatible"),
      modelName: "custom",
      upload: async () => {
        throw new Error("unsupported provider must not upload skill");
      },
    });

    expect(result).toMatchObject({
      mode: "unsupported",
      errorCode: "provider_skill_upload_unsupported",
    });
    expect(db.select().from(providerSkillReferences).all()).toEqual([]);
  });

  it("does not duplicate a fresh skill upload from another process", async () => {
    const { db, root } = makeDb();
    const skillRoot = join(root, "skills", "style-pack");
    mkdirSync(skillRoot, { recursive: true });
    writeFileSync(join(skillRoot, "SKILL.md"), "# Style\n");
    const skill: ProviderSkillSourceForUpload = {
      name: "style-pack",
      md5: "style-md5",
      rootDir: skillRoot,
      files: [],
    };
    const providerConfigFresh = config(db, "anthropic");
    db.insert(providerSkillReferences)
      .values({
        id: "psr_fresh",
        skillName: skill.name,
        skillMd5: skill.md5,
        providerId: "anthropic",
        modelName: "claude-sonnet-4-6",
        configId: providerConfigFresh.id,
        state: "uploading",
        createdAt: 100,
        updatedAt: 100,
      })
      .run();

    const result = await resolveProviderSkillReference({
      db,
      skill,
      providerDef: anthropic,
      providerConfig: providerConfigFresh,
      modelName: "claude-sonnet-4-6",
      now: () => 150,
      uploadTakeoverMs: 1_000,
      upload: async () => {
        throw new Error("must not duplicate skill upload");
      },
    });

    expect(result).toMatchObject({
      mode: "unsupported",
      errorCode: "provider_skill_upload_in_progress",
    });
    expect(db.select().from(providerSkillReferences).get()).toMatchObject({
      state: "uploading",
      errorCode: null,
    });
  });

  it("takes over a stale skill upload and stores the new provider reference", async () => {
    const { db, root } = makeDb();
    const skillRoot = join(root, "skills", "style-pack");
    mkdirSync(skillRoot, { recursive: true });
    writeFileSync(join(skillRoot, "SKILL.md"), "# Style\n");
    const skill: ProviderSkillSourceForUpload = {
      name: "style-pack",
      md5: "style-md5",
      rootDir: skillRoot,
      files: [],
    };
    const providerConfigStale = config(db, "anthropic");
    db.insert(providerSkillReferences)
      .values({
        id: "psr_stale",
        skillName: skill.name,
        skillMd5: skill.md5,
        providerId: "anthropic",
        modelName: "claude-sonnet-4-6",
        configId: providerConfigStale.id,
        state: "uploading",
        createdAt: 100,
        updatedAt: 100,
      })
      .run();

    const result = await resolveProviderSkillReference({
      db,
      skill,
      providerDef: anthropic,
      providerConfig: providerConfigStale,
      modelName: "claude-sonnet-4-6",
      now: () => 2_000,
      uploadTakeoverMs: 1_000,
      upload: async () =>
        ({ providerReference: { anthropic: "skill_takeover" }, warnings: [] }) as any,
    });

    expect(result).toMatchObject({
      mode: "provider_reference",
      cache: "uploaded",
      providerReference: { anthropic: "skill_takeover" },
    });
    expect(db.select().from(providerSkillReferences).get()).toMatchObject({
      id: "psr_stale",
      state: "ready",
      providerReference: { anthropic: "skill_takeover" },
    });
  });

  it("marks skill upload failures when package files are missing", async () => {
    const { db, root } = makeDb();
    const skillRoot = join(root, "skills", "broken-skill");
    mkdirSync(skillRoot, { recursive: true });
    const skill: ProviderSkillSourceForUpload = {
      name: "broken-skill",
      md5: "broken-md5",
      rootDir: skillRoot,
      files: [],
    };

    const result = await resolveProviderSkillReference({
      db,
      skill,
      providerDef: anthropic,
      providerConfig: config(db, "anthropic"),
      modelName: "claude-sonnet-4-6",
      upload: async () => {
        throw new Error("should not upload");
      },
    });

    expect(result).toMatchObject({
      mode: "unsupported",
      errorCode: "provider_skill_upload_failed",
    });
    expect(db.select().from(providerSkillReferences).get()).toMatchObject({
      state: "failed",
      errorCode: "provider_skill_upload_failed",
    });
  });

  it("builds Anthropic container skill provider options from uploaded skill references", () => {
    expect(
      anthropicSkillProviderOptions([
        {
          mode: "provider_reference",
          providerReference: { anthropic: "skill_1" },
          cache: "hit",
        },
        {
          mode: "unsupported",
          errorCode: "provider_skill_upload_unsupported",
          reason: "fallback",
        },
      ]),
    ).toEqual({
      anthropic: {
        container: {
          skills: [{ type: "custom", providerReference: { anthropic: "skill_1" } }],
        },
      },
    });
    expect(anthropicSkillProviderOptions([])).toBeUndefined();
  });
});
