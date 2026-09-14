// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createAsset: vi.fn(),
  requireProject: vi.fn(async (): Promise<{ id: string } | null> => ({ id: "p" })),
  storeBytes: vi.fn(() => "data:storage/videos/uploaded.mp4"),
}));
const { createAsset, requireProject, storeBytes } = mocks;

vi.mock("@/lib/server/guard", () => ({
  requireProject: mocks.requireProject,
}));
vi.mock("@/lib/server/context", () => ({
  serverContext: vi.fn(() => ({ db: {} })),
}));
vi.mock("@/lib/server/dataObjects/assetCommands", () => ({ createAsset: mocks.createAsset }));
vi.mock("@/lib/server/storage", () => ({ storeBytes: mocks.storeBytes }));

import { POST } from "./route";

function request(type: string, file: File) {
  const form = new FormData();
  form.set("type", type);
  form.set("name", "Capture");
  form.set("file", file);
  return new Request("http://localhost/api/projects/p/assets/upload", {
    method: "POST",
    body: form,
  });
}

function batchRequest(type: string, files: File[], sheetKind = "single") {
  const form = new FormData();
  form.set("type", type);
  form.set("sheetKind", sheetKind);
  for (const file of files) form.append("files", file);
  return new Request("http://localhost/api/projects/p/assets/upload", {
    method: "POST",
    body: form,
  });
}

describe("promo asset upload route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireProject.mockResolvedValue({ id: "p" });
    createAsset.mockReturnValue({
      ok: true,
      reused: false,
      value: { id: "ast_1", type: "gameplay_clip", name: "Capture" },
    });
  });

  it("accepts the three listed gameplay video branches", async () => {
    for (const [mimeType, fileName] of [
      ["video/mp4", "capture.mp4"],
      ["video/webm", "capture.webm"],
      ["video/quicktime", "capture.mov"],
    ] as const) {
      const response = await POST(
        request("gameplay_clip", new File(["video"], fileName, { type: mimeType })),
        { params: Promise.resolve({ projectId: "p" }) },
      );
      expect(response.status).toBe(201);
    }
    expect(storeBytes).toHaveBeenCalledTimes(3);
    expect(createAsset).toHaveBeenCalledTimes(3);
  });

  it("rejects an unlisted video format before writing storage", async () => {
    const response = await POST(
      request("gameplay_clip", new File(["video"], "capture.avi", { type: "video/avi" })),
      { params: Promise.resolve({ projectId: "p" }) },
    );
    expect(response.status).toBe(400);
    expect(storeBytes).not.toHaveBeenCalled();
    expect(createAsset).not.toHaveBeenCalled();
  });

  it("handles the batch character/scene/prop upload contract", async () => {
    createAsset.mockImplementation(
      (_db: unknown, _context: unknown, input: Record<string, unknown>) => ({
        ok: true,
        reused: false,
        value: { id: `ast_${createAsset.mock.calls.length}`, ...input },
      }),
    );

    const valid = (name: string) => new File(["png"], name, { type: "image/png" });
    const invalid = new File(["gif"], "bad.gif", { type: "image/gif" });

    const allValid = await POST(
      batchRequest("character", [valid("hero.png"), valid("hero-side.png")], "three_view"),
      { params: Promise.resolve({ projectId: "p" }) },
    );
    expect(allValid.status).toBe(200);
    expect((await allValid.json()).created).toHaveLength(2);

    const partial = await POST(batchRequest("scene", [valid("yard.png"), invalid]), {
      params: Promise.resolve({ projectId: "p" }),
    });
    expect(partial.status).toBe(200);
    await expect(partial.json()).resolves.toMatchObject({
      created: expect.any(Array),
      rejected: [{ name: "bad.gif", reason: "unsupported_media_type" }],
    });

    const allInvalid = await POST(
      batchRequest("prop", [invalid, new File(["x"], "bad.bmp", { type: "image/bmp" })]),
      { params: Promise.resolve({ projectId: "p" }) },
    );
    expect(allInvalid.status).toBe(200);
    expect((await allInvalid.json()).created).toEqual([]);

    const tooMany = await POST(
      batchRequest(
        "character",
        Array.from({ length: 101 }, (_, index) => valid(`f${index}.png`)),
      ),
      { params: Promise.resolve({ projectId: "p" }) },
    );
    expect(tooMany.status).toBe(400);
    expect(storeBytes).toHaveBeenCalledTimes(3);

    requireProject.mockResolvedValueOnce(null);
    const forbidden = await POST(batchRequest("character", [valid("secret.png")]), {
      params: Promise.resolve({ projectId: "p" }),
    });
    expect(forbidden.status).toBe(404);
  });
});
