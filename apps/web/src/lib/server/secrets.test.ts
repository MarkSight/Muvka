import { createDb, providerConfigs, runMigrations } from "@markartland/db";
import type { ProviderDef } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import {
  hydrateProviderConfig,
  maskedProviderInputValues,
  migrateProviderSecrets,
  providerInputValuesFingerprint,
  sealProviderInputValues,
} from "./secrets";

const def: ProviderDef = {
  id: "secure-provider",
  version: "1.0",
  name: "Secure",
  description: "",
  transport: "openai_compatible",
  inputs: [
    {
      key: "apiKey",
      label: "API key",
      type: "password",
      required: true,
      placeholder: "",
      fixed: false,
    },
    { key: "baseUrl", label: "URL", type: "url", required: true, placeholder: "", fixed: false },
  ],
  endpoints: {
    baseUrl: "",
    submitPath: "",
    pollPath: "",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
  },
  models: [],
  defaultConcurrency: 1,
  defaultRateLimitPerMin: 0,
};

describe("provider secret owner", () => {
  it("stores password inputs by reference and hydrates only on the server", () => {
    const stored = sealProviderInputValues({
      configId: "pcf_1",
      def,
      submitted: { apiKey: "top-secret", baseUrl: "https://api.example.test" },
    });

    expect(stored.apiKey).toBe("secret://provider/pcf_1/apiKey");
    expect(JSON.stringify(stored)).not.toContain("top-secret");
    expect(hydrateProviderConfig({ inputValues: stored }).inputValues.apiKey).toBe("top-secret");
  });

  it("migrates legacy plaintext idempotently and leaves non-secret inputs readable", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    db.insert(providerConfigs)
      .values({
        id: "pcf_legacy",
        providerId: def.id,
        enabled: true,
        inputValues: { apiKey: "legacy-secret", baseUrl: "https://api.example.test" },
        enabledModels: [],
      })
      .run();

    expect(migrateProviderSecrets(db, [def])).toBe(1);
    expect(migrateProviderSecrets(db, [def])).toBe(0);
    const stored = db.select().from(providerConfigs).get();
    expect(stored?.inputValues).toEqual({
      apiKey: "secret://provider/pcf_legacy/apiKey",
      baseUrl: "https://api.example.test",
    });
    expect(hydrateProviderConfig(stored!).inputValues.apiKey).toBe("legacy-secret");
  });

  it("masks secrets but echoes declared non-sensitive values like the base URL (D-003)", () => {
    const stored = sealProviderInputValues({
      configId: "pcf_mask",
      def,
      submitted: { apiKey: "top-secret", baseUrl: "https://api.example.test" },
    });
    const publicValues = maskedProviderInputValues({ inputValues: stored }, def);

    expect(publicValues.baseUrl).toBe("https://api.example.test");
    expect(JSON.stringify(publicValues)).not.toContain("top-secret");
    expect(publicValues.apiKey).toBe("•••");
    // Undeclared legacy keys never reach the client.
    expect(
      Object.keys(maskedProviderInputValues({ inputValues: { ...stored, rogue: "x" } }, def)),
    ).toEqual(["apiKey", "baseUrl"]);
  });

  it("keeps a saved secret on blank or masked submissions; explicit clear removes it (D-003)", () => {
    const first = sealProviderInputValues({
      configId: "pcf_keep",
      def,
      submitted: { apiKey: "keep-me", baseUrl: "https://api.example.test" },
    });

    const resaved = sealProviderInputValues({
      configId: "pcf_keep",
      def,
      existing: first,
      submitted: { apiKey: "", baseUrl: "https://other.example.test" },
    });
    expect(resaved.apiKey).toBe(first.apiKey);
    expect(resaved.baseUrl).toBe("https://other.example.test");

    const masked = sealProviderInputValues({
      configId: "pcf_keep",
      def,
      existing: first,
      submitted: { apiKey: "•••" },
    });
    expect(masked.apiKey).toBe(first.apiKey);

    const cleared = sealProviderInputValues({
      configId: "pcf_keep",
      def,
      existing: first,
      submitted: { apiKey: "•••" },
      clearKeys: ["apiKey"],
    });
    expect(cleared.apiKey).toBeUndefined();
    expect(hydrateProviderConfig({ inputValues: cleared }).inputValues.apiKey).toBeUndefined();
  });

  it("fingerprints input values independently of key order", () => {
    expect(providerInputValuesFingerprint({ a: "1", b: "2" })).toBe(
      providerInputValuesFingerprint({ b: "2", a: "1" }),
    );
    expect(providerInputValuesFingerprint({ a: "1" })).not.toBe(
      providerInputValuesFingerprint({ a: "2" }),
    );
  });
});
