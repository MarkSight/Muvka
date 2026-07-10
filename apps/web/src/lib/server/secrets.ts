import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { dataPath, providerConfigs } from "@markartland/db";
import type { MarkArtLandDb } from "@markartland/db";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { eq } from "drizzle-orm";

const SECRET_PREFIX = "secret://provider/";
const MASKED_VALUE = "•••";
const memorySecrets = new Map<string, string>();

type StoredProviderConfig = Omit<ProviderConfig, "lastTestAt" | "lastTestOk"> & {
  lastTestAt?: number | null;
  lastTestOk?: boolean | null;
};

function secretsPath(): string {
  return dataPath("security", "provider-secrets.json");
}

function readSecretMap(): Record<string, string> {
  if (process.env.VITEST) return Object.fromEntries(memorySecrets);
  try {
    const parsed = JSON.parse(readFileSync(secretsPath(), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("provider_secret_store_unreadable");
  }
}

function writeSecretMap(values: Record<string, string>): void {
  if (process.env.VITEST) {
    memorySecrets.clear();
    for (const [key, value] of Object.entries(values)) memorySecrets.set(key, value);
    return;
  }
  const path = secretsPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(dirname(path), 0o700);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(values), { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

function secretRef(configId: string, key: string): string {
  return `${SECRET_PREFIX}${encodeURIComponent(configId)}/${encodeURIComponent(key)}`;
}

function secretKeys(def: Pick<ProviderDef, "inputs">): Set<string> {
  return new Set(def.inputs.filter((input) => input.type === "password").map((input) => input.key));
}

export function sealProviderInputValues(input: {
  configId: string;
  def: Pick<ProviderDef, "inputs">;
  existing?: Record<string, string>;
  submitted: Record<string, string>;
}): Record<string, string> {
  const secrets = readSecretMap();
  const protectedKeys = secretKeys(input.def);
  const output = { ...(input.existing ?? {}) };
  let changed = false;
  for (const [key, value] of Object.entries(input.submitted)) {
    if (!protectedKeys.has(key)) {
      output[key] = value;
      continue;
    }
    if (value === MASKED_VALUE) continue;
    const ref = secretRef(input.configId, key);
    secrets[ref] = value;
    output[key] = ref;
    changed = true;
  }
  if (changed) writeSecretMap(secrets);
  return output;
}

export function hydrateProviderConfig<T extends { inputValues: Record<string, string> }>(
  config: T,
): T {
  const secrets = readSecretMap();
  return {
    ...config,
    inputValues: Object.fromEntries(
      Object.entries(config.inputValues).map(([key, value]) => [
        key,
        value.startsWith(SECRET_PREFIX) ? (secrets[value] ?? "") : value,
      ]),
    ),
  };
}

/** Move legacy password values out of provider_configs before workers start. */
export function migrateProviderSecrets(db: MarkArtLandDb, defs: readonly ProviderDef[]): number {
  const byId = new Map(defs.map((def) => [def.id, def]));
  let migrated = 0;
  for (const config of db.select().from(providerConfigs).all()) {
    const def = byId.get(config.providerId);
    if (!def) continue;
    const protectedKeys = secretKeys(def);
    const submitted = Object.fromEntries(
      Object.entries(config.inputValues).filter(
        ([key, value]) => protectedKeys.has(key) && value && !value.startsWith(SECRET_PREFIX),
      ),
    );
    if (Object.keys(submitted).length === 0) continue;
    const inputValues = sealProviderInputValues({
      configId: config.id,
      def,
      existing: config.inputValues,
      submitted,
    });
    db.update(providerConfigs).set({ inputValues }).where(eq(providerConfigs.id, config.id)).run();
    migrated += Object.keys(submitted).length;
  }
  return migrated;
}

export function maskedProviderInputValues(config: StoredProviderConfig): Record<string, string> {
  return Object.fromEntries(Object.keys(config.inputValues).map((key) => [key, MASKED_VALUE]));
}
