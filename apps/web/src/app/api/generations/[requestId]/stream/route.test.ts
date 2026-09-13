import { fileURLToPath } from "node:url";
import { type MarkArtLandDb, createDb, runMigrations, users } from "@markartland/db";
import { describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  type DbHolder = { user: Promise<string | null> | null; db: MarkArtLandDb | null };
  const holder: DbHolder = { user: null, db: null };
  return {
    holder,
    currentUser: vi.fn(() => holder.user),
    serverContext: vi.fn(() => ({ db: holder.db as MarkArtLandDb, taskCenter: {} })),
  };
});

vi.mock("@/lib/server/auth", () => ({
  currentUserId: hoisted.currentUser,
}));
vi.mock("@/lib/server/context", () => ({
  serverContext: hoisted.serverContext,
}));

import { GET } from "./route";

// stream → [requestId] → generations → api → app → src → web → apps → 根：8 层。
const DRIZZLE_DIR = fileURLToPath(
  new URL("../../../../../../../../packages/db/drizzle", import.meta.url),
);

const T0 = 1_700_000_000_000;

async function readSse(response: Response): Promise<string> {
  return response.text();
}

describe("creation generation stream API (T029)", () => {
  it("returns 401 without a session and 404 for foreign or missing requests", async () => {
    const db = createDb(":memory:");
    runMigrations(db, DRIZZLE_DIR);
    hoisted.holder.db = db;
    hoisted.holder.user = Promise.resolve(null);
    const unauthorized = await GET(new Request("http://localhost/api/generations/gr/stream"), {
      params: Promise.resolve({ requestId: "gr1" }),
    });
    expect(unauthorized.status).toBe(401);

    hoisted.holder.user = Promise.resolve("usr_1");
    const missing = await GET(new Request("http://localhost/api/generations/gr/stream"), {
      params: Promise.resolve({ requestId: "gr_ghost" }),
    });
    expect(missing.status).toBe(404);
    db.$client.close();
  });

  it("projects append-only events with ids and closes on the terminal event", async () => {
    const db = createDb(":memory:");
    runMigrations(db, DRIZZLE_DIR);
    db.insert(users).values({ id: "usr_1", name: "Alice", passwordHash: "h", createdAt: T0 }).run();
    db.$client.exec(`
      INSERT INTO creation_scopes (id, kind, owner_user_id, project_id, created_at)
        VALUES ('sc1', 'private', 'usr_1', NULL, ${T0});
      INSERT INTO creation_threads (id, scope_id, created_at, updated_at)
        VALUES ('th1', 'sc1', ${T0}, ${T0});
      INSERT INTO generation_requests (id, scope_id, thread_id, client_request_id, modality,
        recipe, recipe_hash, capability_snapshot, resolver_trace, state, created_at, updated_at)
        VALUES ('gr1', 'sc1', 'th1', 'crq1', 'video', '{}', 'h', '{}', '{}', 'succeeded', ${T0}, ${T0});
      INSERT INTO generation_events (id, request_id, seq, type, payload, created_at) VALUES
        ('gev_1', 'gr1', 1, 'accepted', '{"providerId":"hailuo-minimax"}', ${T0}),
        ('gev_2', 'gr1', 2, 'candidate', '{"ordinal":0}', ${T0}),
        ('gev_3', 'gr1', 3, 'completed', '{"succeeded":1,"total":1}', ${T0});
    `);
    hoisted.holder.db = db;
    hoisted.holder.user = Promise.resolve("usr_1");

    const response = await GET(new Request("http://localhost/api/generations/gr1/stream"), {
      params: Promise.resolve({ requestId: "gr1" }),
    });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const body = await readSse(response);
    // Full replay: every event with its id line, in seq order.
    expect(body).toContain("id: 1\nevent: accepted\n");
    expect(body).toContain("id: 2\nevent: candidate\n");
    expect(body).toContain("id: 3\nevent: completed\n");
    // Terminal event closes the stream: nothing follows the completed frame.
    expect(body.trimEnd().endsWith('data: {"succeeded":1,"total":1}')).toBe(true);
    db.$client.close();
  });

  it("resumes strictly after Last-Event-ID without replaying acknowledged events", async () => {
    const db = createDb(":memory:");
    runMigrations(db, DRIZZLE_DIR);
    db.insert(users).values({ id: "usr_1", name: "Alice", passwordHash: "h", createdAt: T0 }).run();
    db.$client.exec(`
      INSERT INTO creation_scopes (id, kind, owner_user_id, project_id, created_at)
        VALUES ('sc1', 'private', 'usr_1', NULL, ${T0});
      INSERT INTO creation_threads (id, scope_id, created_at, updated_at)
        VALUES ('th1', 'sc1', ${T0}, ${T0});
      INSERT INTO generation_requests (id, scope_id, thread_id, client_request_id, modality,
        recipe, recipe_hash, capability_snapshot, resolver_trace, state, created_at, updated_at)
        VALUES ('gr1', 'sc1', 'th1', 'crq1', 'video', '{}', 'h', '{}', '{}', 'succeeded', ${T0}, ${T0});
      INSERT INTO generation_events (id, request_id, seq, type, payload, created_at) VALUES
        ('gev_1', 'gr1', 1, 'accepted', '{}', ${T0}),
        ('gev_2', 'gr1', 2, 'queued', '{}', ${T0}),
        ('gev_3', 'gr1', 3, 'completed', '{}', ${T0});
    `);
    hoisted.holder.db = db;
    hoisted.holder.user = Promise.resolve("usr_1");

    const response = await GET(
      new Request("http://localhost/api/generations/gr1/stream", {
        headers: { "last-event-id": "2" },
      }),
      { params: Promise.resolve({ requestId: "gr1" }) },
    );
    const body = await readSse(response);
    expect(body).not.toContain("event: accepted");
    expect(body).not.toContain("event: queued");
    expect(body).toContain("id: 3\nevent: completed");
    db.$client.close();
  });
});
