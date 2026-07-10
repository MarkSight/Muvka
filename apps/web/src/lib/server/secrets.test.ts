import { createDb, providerConfigs, runMigrations } from "@markartland/db";
import type { ProviderDef } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { hydrateProviderConfig, migrateProviderSecrets, sealProviderInputValues } from "./secrets";

const def: ProviderDef = {
  id: "secure-provider",
  version: "1.0",
  name: "Secure",
  description: "",
  transport: "openai_compatible",
  inputs: [
    { key: "apiKey", label: "API key", type: "password", required: true, placeholder: "" },
    { key: "baseUrl", label: "URL", type: "url", required: true, placeholder: "" },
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
});
