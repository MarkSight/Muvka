import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireProject: vi.fn(),
  startProductionRun: vi.fn(),
  db: {
    select: vi.fn(),
    insert: vi.fn(),
  },
  existingRun: {
    id: "run_1",
    projectId: "prj_1",
    scenario: "ad_series",
    planId: "plan_1",
    planRevision: 1,
    status: "running",
    executionMode: "auto",
    expectedDeliverables: ["del_1"],
    revision: 0,
    requestId: "req_1",
    requestHash: "hash_1",
    blockedReason: null,
    controlIntent: null,
    schemaVersion: 1,
    createdAt: 1000,
    updatedAt: 1000,
  },
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({ db: mocks.db }),
}));
vi.mock("@/lib/server/dataObjects/productionRunCommands", () => ({
  startProductionRun: mocks.startProductionRun,
}));
vi.mock("@/lib/server/auth", () => ({
  currentUserId: vi.fn(async () => "usr_1"),
}));

import { GET, POST } from "./route";

const context = { params: Promise.resolve({ projectId: "prj_1" }) };

function getRequest(url?: string) {
  return new Request(url ?? "http://localhost/api/projects/prj_1/production-runs", {
    method: "GET",
  });
}

function postRequest(body: unknown) {
  return new Request("http://localhost/api/projects/prj_1/production-runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("GET /api/projects/:projectId/production-runs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireProject.mockResolvedValue({ id: "prj_1" });
    mocks.db.select.mockReturnValue({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: () => ({
              offset: () => ({
                all: () => [mocks.existingRun],
              }),
            }),
          }),
        }),
      }),
    });
  });

  it("returns list of runs for authorized project", async () => {
    const response = await GET(getRequest(), context);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.runs).toHaveLength(1);
    expect(body.runs[0].id).toBe("run_1");
    expect(body.runs[0].projectId).toBe("prj_1");
  });

  it("returns 404 when project not found", async () => {
    mocks.requireProject.mockResolvedValue(null);
    const response = await GET(getRequest(), context);
    expect(response.status).toBe(404);
  });

  it("returns empty list when no runs exist", async () => {
    mocks.db.select.mockReturnValue({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: () => ({
              offset: () => ({
                all: () => [],
              }),
            }),
          }),
        }),
      }),
    });
    const response = await GET(getRequest(), context);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.runs).toHaveLength(0);
  });

  it("supports limit and offset query params", async () => {
    const url = "http://localhost/api/projects/prj_1/production-runs?limit=5&offset=10";
    const response = await GET(getRequest(url), context);
    expect(response.status).toBe(200);
  });
});

describe("POST /api/projects/:projectId/production-runs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireProject.mockResolvedValue({ id: "prj_1" });
    mocks.startProductionRun.mockReturnValue({
      ok: true,
      value: {
        run: {
          id: "run_new",
          projectId: "prj_1",
          status: "running",
          planId: "plan_1",
          planRevision: 1,
          revision: 0,
          requestId: "req_new",
          createdAt: 2000,
          updatedAt: 2000,
        },
      },
      reused: false,
    });
  });

  it("creates a new run and returns 201", async () => {
    const response = await POST(
      postRequest({
        planId: "plan_1",
        requestId: "req_new",
        expectedRevision: 1,
        deliverableIds: ["del_1"],
        executionMode: "auto",
      }),
      context,
    );

    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.run.id).toBe("run_new");
    expect(body.run.status).toBe("running");
    expect(body.reused).toBe(false);
  });

  it("returns 404 when project not found", async () => {
    mocks.requireProject.mockResolvedValue(null);
    const response = await POST(
      postRequest({
        planId: "plan_1",
        requestId: "req_new",
        expectedRevision: 1,
        deliverableIds: ["del_1"],
      }),
      context,
    );
    expect(response.status).toBe(404);
  });

  it("returns 400 on invalid body", async () => {
    const response = await POST(postRequest({}), context);
    expect(response.status).toBe(400);
  });

  it("returns 400 when deliverableIds is missing", async () => {
    const response = await POST(
      postRequest({
        planId: "plan_1",
        requestId: "req_new",
        expectedRevision: 1,
      }),
      context,
    );
    expect(response.status).toBe(400);
  });

  it("returns 409 on stale revision", async () => {
    mocks.startProductionRun.mockReturnValue({
      ok: false,
      code: "version_conflict",
      message: "stale plan revision",
      retryable: true,
    });

    const response = await POST(
      postRequest({
        planId: "plan_1",
        requestId: "req_stale",
        expectedRevision: 0,
        deliverableIds: ["del_1"],
      }),
      context,
    );

    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error).toBe("version_conflict");
  });
});
