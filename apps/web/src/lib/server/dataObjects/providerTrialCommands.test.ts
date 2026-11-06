/**
 * 试生成命令 owner 的契约测试（T-E07-F02-101，设计 D-1211）：保留裁剪、同连接单活动、终态幂等、
 * 同 requestId 复用、按连接清理，以及视图不泄露凭证指纹。
 *
 * 真实 SQLite（`:memory:`）+ R: 下的临时 Data Root（结果文件的创建与删除走真实文件系统）。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  createDb,
  providerConfigs,
  providerTrials,
  resolveDataPath,
  runMigrations,
  users,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  PROVIDER_TRIAL_RETENTION,
  createProviderTrial,
  deleteTrialsForConfig,
  getTrialForUser,
  listTrialsForConfig,
  markTrialRunning,
  settleTrial,
} from "./providerTrialCommands";
import { deleteProviderConfig } from "./systemConfigCommands";

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E07-provider-trial";
mkdirSync(tempBase, { recursive: true });
const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tempBase, "commands-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const db = createDb(":memory:");
runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "one", passwordHash: "h", locale: "en", createdAt: 1 },
    { id: "usr_2", name: "two", passwordHash: "h", locale: "en", createdAt: 2 },
  ])
  .run();
db.insert(providerConfigs)
  .values([
    { id: "pcf_a", providerId: "vidu", userId: "usr_1", enabled: true, inputValues: {} },
    { id: "pcf_b", providerId: "kling", userId: "usr_1", enabled: true, inputValues: {} },
  ])
  .run();

let counter = 0;
function input(overrides: Partial<Parameters<typeof createProviderTrial>[1]> = {}) {
  counter += 1;
  return {
    userId: "usr_1",
    requestId: `request-${counter}-padding`,
    providerConfigId: "pcf_a",
    providerId: "vidu",
    modelName: "viduq3-pro",
    kind: "video" as const,
    credentialFingerprint: "fp-1",
    requestParams: { prompt: "p" },
    ...overrides,
  };
}

function create(overrides: Partial<Parameters<typeof createProviderTrial>[1]> = {}) {
  const result = createProviderTrial(db, input(overrides));
  if (!result.ok) throw new Error(`create failed: ${result.code}`);
  return result.value;
}

/** 写一个结果文件并把行结算为成功，返回文件绝对路径。 */
function succeedWithFile(trialId: string, userId = "usr_1") {
  const ref = `provider-trials/${userId}/${trialId}.png`;
  const full = resolveDataPath(ref);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, "bytes");
  markTrialRunning(db, trialId);
  const settled = settleTrial(db, trialId, {
    state: "succeeded",
    exchanges: [],
    omittedExchanges: 0,
    resultRef: ref,
    resultMediaType: "image/png",
  });
  if (!settled.ok) throw new Error("settle failed");
  return full;
}

beforeEach(() => {
  db.delete(providerTrials).run();
});

describe("createProviderTrial", () => {
  it("同连接已有活动试生成时返回 already_exists 并标明 trial_active", () => {
    create();
    const second = createProviderTrial(db, input());
    expect(second).toMatchObject({ ok: false, code: "already_exists" });
    if (!second.ok) expect(second.details).toEqual({ reason: "trial_active" });
  });

  it("不同连接互不影响，终态之后同连接可以再建", () => {
    const first = create();
    expect(createProviderTrial(db, input({ providerConfigId: "pcf_b" })).ok).toBe(true);
    markTrialRunning(db, first.id);
    settleTrial(db, first.id, {
      state: "failed",
      exchanges: [],
      omittedExchanges: 0,
      errorCode: "trial_failed",
    });
    expect(createProviderTrial(db, input()).ok).toBe(true);
  });

  it("同用户同 requestId 复用已有行而不是新建", () => {
    const base = input({ requestId: "same-request-id" });
    const first = createProviderTrial(db, base);
    const again = createProviderTrial(db, base);
    if (!first.ok || !again.ok) throw new Error("create failed");
    expect(again.reused).toBe(true);
    expect(again.value.id).toBe(first.value.id);
    expect(db.select().from(providerTrials).all()).toHaveLength(1);
  });

  it("不同用户的同一个 requestId 互不相干", () => {
    db.insert(providerConfigs)
      .values({ id: "pcf_u2", providerId: "vidu", userId: "usr_2", enabled: true, inputValues: {} })
      .run();
    const a = createProviderTrial(db, input({ requestId: "shared-request-id" }));
    const b = createProviderTrial(
      db,
      input({ requestId: "shared-request-id", userId: "usr_2", providerConfigId: "pcf_u2" }),
    );
    if (!a.ok || !b.ok) throw new Error("create failed");
    expect(a.value.id).not.toBe(b.value.id);
  });

  it("保留裁剪只留最近 20 条并删除被裁行的结果文件", () => {
    const files: string[] = [];
    for (let index = 0; index < PROVIDER_TRIAL_RETENTION + 2; index += 1) {
      const trial = create();
      // 递增创建时刻，让「最近」有确定顺序
      db.update(providerTrials)
        .set({ createdAt: 1000 + index })
        .where(eq(providerTrials.id, trial.id))
        .run();
      files.push(succeedWithFile(trial.id));
    }
    // 第 21、22 次创建时已经裁剪过；再创建一次触发最后一次裁剪
    create();
    const rows = db.select().from(providerTrials).all();
    expect(rows).toHaveLength(PROVIDER_TRIAL_RETENTION);
    const kept = new Set(rows.map((row) => row.resultRef));
    const existingFiles = files.filter((file) => existsSync(file));
    expect(existingFiles.length).toBeLessThan(files.length);
    for (const file of files) {
      const ref = `provider-trials/usr_1/${file.split(/[\\/]/).pop()}`;
      expect(existsSync(file)).toBe(kept.has(ref));
    }
  });

  it("裁剪只作用于同用户同连接", () => {
    const other = create({ providerConfigId: "pcf_b" });
    markTrialRunning(db, other.id);
    settleTrial(db, other.id, { state: "cancelled", exchanges: [], omittedExchanges: 0 });
    for (let index = 0; index < PROVIDER_TRIAL_RETENTION + 3; index += 1) {
      const trial = create();
      markTrialRunning(db, trial.id);
      settleTrial(db, trial.id, { state: "cancelled", exchanges: [], omittedExchanges: 0 });
    }
    expect(
      db.select().from(providerTrials).where(eq(providerTrials.providerConfigId, "pcf_b")).all(),
    ).toHaveLength(1);
  });
});

describe("settleTrial", () => {
  it("终态幂等：已终态再结算不改行并报告未应用", () => {
    const trial = create();
    markTrialRunning(db, trial.id);
    const first = settleTrial(db, trial.id, {
      state: "failed",
      exchanges: [],
      omittedExchanges: 0,
      errorCode: "provider_rejected",
      errorDetail: "first",
    });
    const second = settleTrial(db, trial.id, {
      state: "succeeded",
      exchanges: [],
      omittedExchanges: 0,
    });
    if (!first.ok || !second.ok) throw new Error("settle failed");
    expect(first.value.applied).toBe(true);
    expect(second.value.applied).toBe(false);
    expect(second.value.trial.state).toBe("failed");
    expect(second.value.trial.errorCode).toBe("provider_rejected");
  });

  it("errorDetail 在命令层再截断到 512 字符", () => {
    const trial = create();
    markTrialRunning(db, trial.id);
    const settled = settleTrial(db, trial.id, {
      state: "failed",
      exchanges: [],
      omittedExchanges: 0,
      errorCode: "trial_failed",
      errorDetail: "x".repeat(900),
    });
    if (!settled.ok) throw new Error("settle failed");
    expect(settled.value.trial.errorDetail).toHaveLength(512);
  });

  it("markTrialRunning 只接受 queued", () => {
    const trial = create();
    expect(markTrialRunning(db, trial.id).ok).toBe(true);
    expect(markTrialRunning(db, trial.id)).toMatchObject({ ok: false, code: "invalid_transition" });
  });
});

describe("读取与清理", () => {
  it("他人读取按不存在处理", () => {
    const trial = create();
    expect(getTrialForUser(db, "usr_2", trial.id)).toMatchObject({ ok: false, code: "not_found" });
    expect(getTrialForUser(db, "usr_1", trial.id).ok).toBe(true);
  });

  it("视图不含凭证指纹，结果以受控路由地址呈现", () => {
    const trial = create();
    succeedWithFile(trial.id);
    const views = listTrialsForConfig(db, "usr_1", "pcf_a");
    expect(views).toHaveLength(1);
    expect(JSON.stringify(views[0])).not.toContain("fp-1");
    expect(views[0]?.result).toEqual({
      url: `/api/me/provider-trials/${trial.id}/media`,
      mediaType: "image/png",
    });
    expect(views[0]).not.toHaveProperty("credentialFingerprint");
    expect(views[0]).not.toHaveProperty("resultRef");
  });

  it("按连接清理删除行与结果文件，不碰其他连接", () => {
    const a = create();
    const file = succeedWithFile(a.id);
    const b = create({ providerConfigId: "pcf_b" });
    expect(deleteTrialsForConfig(db, "usr_1", "pcf_a")).toBe(1);
    expect(existsSync(file)).toBe(false);
    const rows = db.select().from(providerTrials).all();
    expect(rows.map((row) => row.id)).toEqual([b.id]);
  });

  it("删除个人连接时一并删除该连接的试生成行与结果文件，别的连接与别的用户不受影响", () => {
    db.insert(providerConfigs)
      .values([
        { id: "pcf_del", providerId: "runway", userId: "usr_1", enabled: true, inputValues: {} },
        { id: "pcf_other", providerId: "runway", userId: "usr_2", enabled: true, inputValues: {} },
      ])
      .run();
    const mine = create({ providerConfigId: "pcf_del", providerId: "runway" });
    const file = succeedWithFile(mine.id);
    const theirs = create({
      userId: "usr_2",
      providerConfigId: "pcf_other",
      providerId: "runway",
    });
    const kept = create({ providerConfigId: "pcf_b", providerId: "kling" });

    deleteProviderConfig(db, "runway", "usr_1");

    expect(existsSync(file)).toBe(false);
    const ids = db
      .select()
      .from(providerTrials)
      .all()
      .map((row) => row.id);
    expect(ids).not.toContain(mine.id);
    expect(ids).toEqual(expect.arrayContaining([theirs.id, kept.id]));
    expect(
      db.select().from(providerConfigs).where(eq(providerConfigs.id, "pcf_del")).get(),
    ).toBeUndefined();
  });
});
