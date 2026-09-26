import type { CreationModelCatalogResponse } from "@/lib/creationModelCatalog";
import { describe, expect, it, vi } from "vitest";

/*
 * Model catalog contract: real SQLite (:memory:) + the real route; only the
 * cookie-session guard is stubbed. The catalog is what the composer boots
 * from, so it must (1) list exactly the registry the submit API resolves
 * over, (2) report per-user availability, (3) hand out recommended defaults
 * that are legal for every mode of their profile.
 */

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const { createDb, runMigrations, providerConfigs, users } = await import("@markartland/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { GET } = await import("./route");
const { CREATION_GENERATION_PROFILE_REGISTRY } = await import(
  "@/lib/server/creationGenerationRegistry"
);

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "other", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();
db.insert(providerConfigs)
  .values([
    {
      id: "pcf_personal_comfyui",
      providerId: "comfyui",
      userId: "usr_1",
      enabled: true,
      inputValues: { baseUrl: "http://127.0.0.1:8188" },
    },
  ])
  .run();

async function catalogFor(userId: string | null) {
  mocks.currentUserId.mockResolvedValue(userId);
  const response = await GET();
  return { status: response.status, body: (await response.json()) as CreationModelCatalogResponse };
}

describe("GET /api/generations/catalog", () => {
  it("rejects anonymous callers", async () => {
    expect((await catalogFor(null)).status).toBe(401);
  });

  it("lists exactly the submit registry, grouped into local model families", async () => {
    const { status, body } = await catalogFor("usr_1");
    expect(status).toBe(200);
    expect(body.models.map((entry) => entry.capability.profileRef).sort()).toEqual(
      CREATION_GENERATION_PROFILE_REGISTRY.map(
        (profile) => `${profile.providerId}:${profile.modelName}:${profile.profileVersion}`,
      ).sort(),
    );
    const families = new Set(body.models.map((entry) => entry.familyId));
    expect(families).toEqual(
      new Set(["minimax-h3-local", "comfyui-image-local", "doubao-seedream-image"]),
    );
    // 20260926: the cloud image extension (Ark Seedream) rides alongside the
    // local families — same registry, per-family deployment badges.
    expect(
      body.models
        .filter((entry) => entry.familyId === "doubao-seedream-image")
        .every((entry) => entry.deployment === "cloud"),
    ).toBe(true);
    expect(
      body.models
        .filter((entry) => entry.familyId !== "doubao-seedream-image")
        .every((entry) => entry.deployment === "local"),
    ).toBe(true);
    // 20260926: every row carries the family's display name + backing provider,
    // so the composer's model dropdown shows ONE row per family instead of a
    // raw profile id (`comfyui:comfyui-minimax-h3-configa-ref2va:cwf_…`).
    expect(body.models.every((entry) => entry.familyLabel.trim() !== "")).toBe(true);
    expect(
      body.models
        .filter((entry) => entry.familyId !== "doubao-seedream-image")
        .every((entry) => entry.familyProviderName === "ComfyUI"),
    ).toBe(true);
    expect(
      body.models
        .filter((entry) => entry.familyId === "doubao-seedream-image")
        .every((entry) => entry.familyProviderName === "Doubao Image (Volcengine Ark)"),
    ).toBe(true);
    expect(
      body.models
        .filter((entry) => entry.familyId === "minimax-h3-local")
        .every((entry) => entry.familyLabel === "MiniMax H3"),
    ).toBe(true);
  });

  it("reports availability for the caller's own connection tier", async () => {
    const own = await catalogFor("usr_1");
    expect(
      own.body.models
        .filter((entry) => entry.capability.providerId === "comfyui")
        .every((entry) => entry.availability === "connected"),
    ).toBe(true);
    // The cloud extension stays unavailable without a matching connection.
    expect(
      own.body.models
        .filter((entry) => entry.capability.providerId === "doubao-seedream")
        .every((entry) => entry.availability === "unavailable"),
    ).toBe(true);
    const other = await catalogFor("usr_2");
    expect(other.body.models.every((entry) => entry.availability === "unavailable")).toBe(true);
  });

  it("recommends defaults that are legal for every mode of the profile", async () => {
    const { body } = await catalogFor("usr_1");
    for (const entry of body.models) {
      for (const mode of entry.capability.modes) {
        const { aspect, resolution, durationSec } = entry.recommended;
        const aspectLegal =
          mode.aspect.kind === "fixed" || mode.aspect.kind === "adaptive_or_fixed"
            ? mode.aspect.values.includes(aspect)
            : true;
        expect(aspectLegal, `${entry.capability.profileRef}/${mode.mode} aspect`).toBe(true);
        const tier = mode.resolutionDurations.find((row) => row.resolution === resolution);
        expect(tier, `${entry.capability.profileRef}/${mode.mode} resolution`).toBeDefined();
        if (entry.capability.modality === "video") {
          expect(tier?.durationsSec).toContain(durationSec);
        }
      }
    }
  });
});
