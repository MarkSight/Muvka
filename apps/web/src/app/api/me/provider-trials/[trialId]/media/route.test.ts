/**
 * `/api/me/provider-trials/[trialId]/media` 的契约测试（T-E07-F02-101，设计 D-1212）：
 * 只有本人能取到结果字节，响应带正确类型且不缓存；无结果或文件缺失按 404 处理。
 *
 * 真实 SQLite（`:memory:`）+ R: 下的临时 Data Root。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const { createDb, runMigrations, providerConfigs, providerTrials, resolveDataPath, users } =
  await import("@muvka/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { GET } = await import("./route");

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E07-provider-trial";
mkdirSync(tempBase, { recursive: true });
const previousDataDir = process.env.MUVKA_DATA_DIR;
const dataDir = mkdtempSync(join(tempBase, "media-"));
process.env.MUVKA_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "one", passwordHash: "h", locale: "en", createdAt: 1 },
    { id: "usr_2", name: "two", passwordHash: "h", locale: "en", createdAt: 2 },
  ])
  .run();
db.insert(providerConfigs)
  .values({ id: "pcf_1", providerId: "vidu", userId: "usr_1", enabled: true, inputValues: {} })
  .run();

const BYTES = Buffer.from("fake-video-bytes");

function seedTrial(
  id: string,
  overrides: Partial<typeof providerTrials.$inferInsert> = {},
  writeFile = true,
) {
  const ref = `provider-trials/usr_1/${id}.mp4`;
  db.insert(providerTrials)
    .values({
      id,
      userId: "usr_1",
      providerConfigId: "pcf_1",
      providerId: "vidu",
      modelName: "viduq3-turbo",
      kind: "video",
      state: "succeeded",
      credentialFingerprint: "hash",
      requestParams: {},
      exchanges: [],
      omittedExchanges: 0,
      resultRef: ref,
      resultMediaType: "video/mp4",
      createdAt: 1,
      ...overrides,
    })
    .run();
  if (writeFile) {
    const full = resolveDataPath(ref);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, BYTES);
  }
}

function get(trialId: string) {
  return GET(new Request(`http://localhost/api/me/provider-trials/${trialId}/media`), {
    params: Promise.resolve({ trialId }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.currentUserId.mockResolvedValue("usr_1");
  db.delete(providerTrials).run();
});

describe("GET /api/me/provider-trials/[trialId]/media", () => {
  it("本人取到结果字节，带结果类型且不缓存", async () => {
    seedTrial("ptr_ok");
    const response = await get("ptr_ok");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("video/mp4");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(Buffer.from(await response.arrayBuffer()).equals(BYTES)).toBe(true);
  });

  it("非本人与不存在一律 404", async () => {
    seedTrial("ptr_ok");
    mocks.currentUserId.mockResolvedValue("usr_2");
    expect((await get("ptr_ok")).status).toBe(404);
    mocks.currentUserId.mockResolvedValue("usr_1");
    expect((await get("ptr_missing")).status).toBe(404);
  });

  it("没有结果的行返回 404", async () => {
    seedTrial("ptr_none", { state: "failed", resultRef: null, resultMediaType: null });
    expect((await get("ptr_none")).status).toBe(404);
  });

  it("结果文件已不在磁盘上返回 404", async () => {
    seedTrial("ptr_gone", {}, false);
    expect((await get("ptr_gone")).status).toBe(404);
  });

  it("未登录返回 401", async () => {
    seedTrial("ptr_ok");
    mocks.currentUserId.mockResolvedValue(null);
    expect((await get("ptr_ok")).status).toBe(401);
  });
});
