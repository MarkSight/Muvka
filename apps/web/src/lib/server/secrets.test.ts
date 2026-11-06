/**
 * provider 凭证归口（`secrets.ts`）的行为测试：密码类输入按引用存库、只在服务端还原、对外只回掩码。
 *
 * 守护的契约：`sealProviderInputValues` 把 password 输入写成 `secret://provider/<configId>/<key>`
 * 引用；未声明的遗留 key 不进掩码结果；重复提交空串或掩码值时保留原密文，只有显式 `clearKeys` 才清除；
 * 旧库里的明文由 `migrateProviderSecrets` 幂等迁移。
 */
import { createDb, providerConfigs, runMigrations } from "@muvka/db";
import type { ProviderDef } from "@muvka/shared";
import { describe, expect, it } from "vitest";
import {
  MASKED_VALUE,
  hydrateProviderConfig,
  maskedProviderInputValues,
  migrateProviderSecrets,
  networkSecretRef,
  providerInputValuesFingerprint,
  pruneNetworkSecrets,
  readNetworkSecret,
  sealProviderInputValues,
  writeNetworkSecret,
} from "./secrets";

/** 最小 provider 定义 fixture：`apiKey` 是 password 输入，`baseUrl` 是非敏感值，用来区分两种处理。 */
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
    // 未声明的遗留 key 不会传到客户端。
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

describe("network secrets namespace", () => {
  it("builds revisioned refs with encoded keys and round-trips values", () => {
    const ref = networkSecretRef("outbound-proxy/password", 3);
    expect(ref).toBe("secret://network/outbound-proxy%2Fpassword/3");
    writeNetworkSecret(ref, "proxy-pass-1");
    expect(readNetworkSecret(ref)).toBe("proxy-pass-1");
    expect(readNetworkSecret(networkSecretRef("outbound-proxy/password", 4))).toBeNull();
  });

  it("rejects refs outside the network namespace without touching provider refs", () => {
    expect(() => writeNetworkSecret("secret://provider/pcf_x/apiKey", "leak")).toThrow(
      "invalid_network_secret_ref",
    );
    expect(readNetworkSecret("secret://provider/pcf_x/apiKey")).toBeNull();
  });

  it("prunes only unreferenced network refs and keeps provider refs", () => {
    const keep = networkSecretRef("outbound-proxy/password", 10);
    const stale = networkSecretRef("outbound-proxy/password", 9);
    writeNetworkSecret(keep, "keep-me");
    writeNetworkSecret(stale, "drop-me");
    const sealed = sealProviderInputValues({
      configId: "pcf_prune",
      def,
      submitted: { apiKey: "provider-key", baseUrl: "https://x.test" },
    });
    pruneNetworkSecrets([keep]);
    expect(readNetworkSecret(keep)).toBe("keep-me");
    expect(readNetworkSecret(stale)).toBeNull();
    expect(hydrateProviderConfig({ inputValues: sealed }).inputValues.apiKey).toBe("provider-key");
  });

  it("does not let provider hydration read a network ref as a provider secret", () => {
    const ref = networkSecretRef("outbound-proxy/password", 11);
    writeNetworkSecret(ref, "net-secret");
    const hydrated = hydrateProviderConfig({ inputValues: { apiKey: ref } });
    expect(hydrated.inputValues.apiKey).toBe(ref);
  });

  it("exports the mask constant as the single owner", () => {
    expect(MASKED_VALUE).toBe("•••");
  });

  it("never echoes the plaintext in error messages", () => {
    expect(() => writeNetworkSecret("not-a-ref", "super-secret-value")).toThrow(
      /^invalid_network_secret_ref$/,
    );
  });
});
