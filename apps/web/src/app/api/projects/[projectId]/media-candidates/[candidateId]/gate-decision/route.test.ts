import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

/*
 * 人工门禁决定路由：候选必须属于路径里的项目（项目隔离），批准把候选的门证据推到 `manual`，
 * 驳回不放行。真实 SQLite (:memory:) + 真实命令；只替换会话 cookie 守卫与 Data Root。
 */

const dataDir = mkdtempSync(join(tmpdir(), "gate-decision-route-"));
const previousDataDir = process.env.MARKARTLAND_DATA_DIR;
process.env.MARKARTLAND_DATA_DIR = dataDir;
afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
  else process.env.MARKARTLAND_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const { createDb, runMigrations, projects, storyboards, users, resolveDataPath } = await import(
  "@markartland/db"
);
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { POST } = await import("./route");
const { recordMediaCandidate } = await import("@/lib/server/mediaCandidates");

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "other", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();
db.insert(projects)
  .values([
    { id: "prj_1", userId: "usr_1", name: "mine", createdAt: 1, updatedAt: 1 },
    { id: "prj_2", userId: "usr_2", name: "theirs", createdAt: 1, updatedAt: 1 },
  ])
  .run();
db.insert(storyboards)
  .values([
    { id: "sb_1", projectId: "prj_1", order: 0, createdAt: 1, updatedAt: 1 },
    { id: "sb_2", projectId: "prj_2", order: 0, createdAt: 1, updatedAt: 1 },
  ])
  .run();

function candidate(projectId: string, storyboardId: string, name: string): string {
  const filePath = `storage/images/${name}.png`;
  const fullPath = resolveDataPath(filePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, `bytes ${name}`);
  const row = recordMediaCandidate(db, {
    projectId,
    targetKind: "storyboard",
    targetId: storyboardId,
    mediaKind: "image",
    filePath,
    state: "succeeded",
    generationSnapshotRef: JSON.stringify({ snapshotId: name, canonicalHash: `canonical-${name}` }),
    inputFingerprint: `fingerprint-${name}`,
    select: false,
    createdAt: 10,
  });
  return row.id;
}

function post(projectId: string, candidateId: string, body: unknown) {
  return POST(
    new Request("http://localhost/api", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId, candidateId }) },
  );
}

describe("POST media-candidates/:id/gate-decision", () => {
  it("approves an own candidate and reports the manual gate evidence", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const id = candidate("prj_1", "sb_1", "own-approve");

    const response = await post("prj_1", id, { decision: "approve", reason: "checked by eye" });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { gate: { status: string; manual: unknown } };
    expect(body.gate.status).toBe("manual");
    expect(body.gate.manual).toMatchObject({ decision: "approve", reviewerId: "usr_1" });
  });

  it("records a rejection without making the candidate qualified", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const id = candidate("prj_1", "sb_1", "own-reject");

    const response = await post("prj_1", id, { decision: "reject", reason: "wrong face" });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { gate: { status: string } };
    expect(body.gate.status).not.toBe("manual");
    expect(body.gate.status).not.toBe("pass");
  });

  it("returns 404 for a candidate that belongs to another project", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const foreign = candidate("prj_2", "sb_2", "foreign");

    const response = await post("prj_1", foreign, { decision: "approve", reason: "sneaky" });

    expect(response.status).toBe(404);
  });

  it("returns 404 when the project itself is not visible to the user", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const foreign = candidate("prj_2", "sb_2", "foreign-project");

    const response = await post("prj_2", foreign, { decision: "approve", reason: "sneaky" });

    expect(response.status).toBe(404);
  });

  it("rejects a malformed body", async () => {
    mocks.currentUserId.mockResolvedValue("usr_1");
    const id = candidate("prj_1", "sb_1", "bad-body");

    const response = await post("prj_1", id, { decision: "maybe", reason: "" });

    expect(response.status).toBe(400);
  });
});
