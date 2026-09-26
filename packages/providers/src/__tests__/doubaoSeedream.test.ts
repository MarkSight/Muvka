import type { ProviderConfig } from "@markartland/shared";
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import { checkConnection } from "../status.js";

function provider(id: string) {
  const value = BUILTIN_PROVIDERS.find((candidate) => candidate.id === id);
  if (!value) throw new Error(`provider_missing:${id}`);
  return value;
}

function config(inputValues: Record<string, string>): ProviderConfig {
  return {
    id: "pcf_1",
    providerId: "doubao-seedream",
    enabled: true,
    inputValues,
    enabledModels: [],
    concurrency: null,
    rateLimitPerMin: null,
    lastTestAt: null,
    lastTestOk: null,
  } as unknown as ProviderConfig;
}

/**
 * 豆包图片 (Doubao Seedream) on Volcengine Ark. The reported failure was a
 * connection that could never work: it used `generic_async_job` (a submit/poll
 * transport) against an endpoint that answers SYNCHRONOUSLY, pointed at the
 * non-existent `/api/plan/v3` base, with a URL pasted into the API key field.
 * These cases pin the declaration that makes the working path the default.
 */
describe("doubao-seedream builtin", () => {
  const def = provider("doubao-seedream");

  it("uses the synchronous openai_image transport, not a submit/poll one", () => {
    expect(def.transport).toBe("openai_image");
    expect(def.endpoints.submitPath).toBe("/images/generations");
    // A poll path would be a lie: the endpoint never mints a job id.
    expect(def.endpoints.pollPath).toBe("");
  });

  it("pins the official /api/v3 base (not the non-existent /api/plan/v3)", () => {
    expect(def.endpoints.baseUrl).toBe("https://ark.cn-beijing.volces.com/api/v3");
    const baseUrlInput = def.inputs.find((input) => input.key === "baseUrl");
    // `fixed` keeps the definition's own host authoritative so a stale
    // user-stored value can never win.
    expect(baseUrlInput?.fixed).toBe(true);
  });

  it("declares image models only, with real Ark model ids", () => {
    expect(def.models.length).toBeGreaterThan(0);
    for (const model of def.models) {
      expect(model.kind).toBe("image");
      // Ark ids carry a trailing date suffix; a bare name 404s.
      expect(model.modelName).toMatch(/^doubao-seedream-[a-z0-9-]+-\d{6}$/);
    }
    expect(def.models.map((m) => m.modelName)).toContain("doubao-seedream-4-0-250828");
  });

  it("probes the credential against the model listing on the SAME base", async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      seen.push(url);
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const status = await checkConnection(def, config({ apiKey: "ark-abc" }), fetchImpl);

    expect(seen[0]).toBe("https://ark.cn-beijing.volces.com/api/v3/models");
    expect(status.state).toBe("connected");
  });

  it("reports a rejected credential as disconnected, not as an inconclusive probe", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: "The API key format is incorrect" } }), {
          status: 401,
        }),
    ) as unknown as typeof fetch;

    const status = await checkConnection(def, config({ apiKey: "https://not-a-key" }), fetchImpl);
    expect(status.state).toBe("disconnected");
    expect(status.detail).toContain("401");
  });
});
