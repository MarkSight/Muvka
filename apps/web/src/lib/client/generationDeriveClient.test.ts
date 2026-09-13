import { requestJson } from "@/lib/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDerivation } from "./generationDeriveClient";

// ---------------------------------------------------------------------------
// Mock requestJson so we control every call without touching the network.
// ---------------------------------------------------------------------------
vi.mock("@/lib/api", () => ({
  requestJson: vi.fn(),
}));

const mockRequestJson = vi.mocked(requestJson);

afterEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// createDerivation
// ---------------------------------------------------------------------------

describe("createDerivation", () => {
  const deriveResult = {
    requestId: "greq_derive_1",
    attemptId: "gat_derive_1",
    threadId: "thr_1",
    operation: "variant" as const,
  };

  it("returns data on successful variant derivation", async () => {
    mockRequestJson.mockResolvedValue({ ok: true, data: deriveResult });

    const result = await createDerivation({
      sourceCandidateId: "gout_1",
      operation: "variant",
    });

    expect(result).toEqual(deriveResult);
    expect(mockRequestJson).toHaveBeenCalledWith("/api/generations/derive", {
      method: "POST",
      json: {
        sourceCandidateId: "gout_1",
        operation: "variant",
        recipeOverrides: {},
      },
    });
  });

  it("returns data on successful extend derivation", async () => {
    const extendResult = { ...deriveResult, operation: "extend" as const };
    mockRequestJson.mockResolvedValue({ ok: true, data: extendResult });

    const result = await createDerivation({
      sourceCandidateId: "gout_2",
      operation: "extend",
    });

    expect(result).toEqual(extendResult);
    expect(mockRequestJson).toHaveBeenCalledWith("/api/generations/derive", {
      method: "POST",
      json: {
        sourceCandidateId: "gout_2",
        operation: "extend",
        recipeOverrides: {},
      },
    });
  });

  it("returns data on successful regenerate derivation", async () => {
    const regenerateResult = { ...deriveResult, operation: "regenerate" as const };
    mockRequestJson.mockResolvedValue({ ok: true, data: regenerateResult });

    const result = await createDerivation({
      sourceCandidateId: "gout_3",
      operation: "regenerate",
    });

    expect(result).toEqual(regenerateResult);
    expect(mockRequestJson).toHaveBeenCalledWith("/api/generations/derive", {
      method: "POST",
      json: {
        sourceCandidateId: "gout_3",
        operation: "regenerate",
        recipeOverrides: {},
      },
    });
  });

  it("passes recipeOverrides when provided", async () => {
    mockRequestJson.mockResolvedValue({ ok: true, data: deriveResult });

    await createDerivation({
      sourceCandidateId: "gout_1",
      operation: "variant",
      recipeOverrides: { prompt: { text: "Override prompt" } },
    });

    expect(mockRequestJson).toHaveBeenCalledWith("/api/generations/derive", {
      method: "POST",
      json: {
        sourceCandidateId: "gout_1",
        operation: "variant",
        recipeOverrides: { prompt: { text: "Override prompt" } },
      },
    });
  });

  it("throws on HTTP failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 404, body: null },
    });

    await expect(
      createDerivation({
        sourceCandidateId: "gout_missing",
        operation: "variant",
      }),
    ).rejects.toThrow("derive_failed_404");
  });

  it("throws on 401 unauthorized", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 401, body: null },
    });

    await expect(
      createDerivation({
        sourceCandidateId: "gout_1",
        operation: "regenerate",
      }),
    ).rejects.toThrow("derive_failed_401");
  });

  it("throws on 422 capability conflict", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 422, body: null },
    });

    await expect(
      createDerivation({
        sourceCandidateId: "gout_1",
        operation: "extend",
      }),
    ).rejects.toThrow("derive_failed_422");
  });

  it("throws on network failure", async () => {
    mockRequestJson.mockResolvedValue({
      ok: false,
      failure: { status: 0, body: null },
    });

    await expect(
      createDerivation({
        sourceCandidateId: "gout_1",
        operation: "variant",
      }),
    ).rejects.toThrow("derive_failed_0");
  });
});
