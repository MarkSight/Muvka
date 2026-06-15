import type * as Fs from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep, win32 } from "node:path";

const BOOTSTRAP_FILE = "bootstrap.json";
const nodeRequire = createRequire(import.meta.url);
const FS_MODULE = "node:" + "fs";

interface BootstrapConfig {
  version: number;
  dataRoot?: string;
  updatedAt?: number;
}

function fs(): typeof Fs {
  return nodeRequire(FS_MODULE) as typeof Fs;
}

/** Default data root: ~/.markartland. */
export function defaultDataDir(): string {
  return join(homedir(), ".markartland");
}

export function bootstrapConfigPath(): string {
  if (process.env.MARKARTLAND_BOOTSTRAP_CONFIG?.trim()) {
    return resolve(process.env.MARKARTLAND_BOOTSTRAP_CONFIG);
  }
  return join(homedir(), `.markartland-${BOOTSTRAP_FILE}`);
}

function readBootstrapDataRoot(): string | null {
  const file = bootstrapConfigPath();
  if (!fs().existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs().readFileSync(file, "utf8")) as BootstrapConfig;
    return typeof parsed.dataRoot === "string" && parsed.dataRoot.trim()
      ? parsed.dataRoot.trim()
      : null;
  } catch {
    return null;
  }
}

export function writeBootstrapDataRoot(root: string): string {
  const dataRootPath = resolve(root);
  const file = bootstrapConfigPath();
  fs().mkdirSync(dirname(file), { recursive: true });
  fs().writeFileSync(
    file,
    JSON.stringify({ version: 1, dataRoot: dataRootPath, updatedAt: Date.now() }, null, 2),
    "utf8",
  );
  return dataRootPath;
}

/** Current Data Root: env override, then bootstrap config, then ~/.markartland. */
export function dataRoot(): string {
  const envRoot = process.env.MARKARTLAND_DATA_DIR?.trim();
  const nextBuild = process.env.NEXT_PHASE === "phase-production-build";
  return resolve(envRoot || (nextBuild ? null : readBootstrapDataRoot()) || defaultDataDir());
}

export function dataPath(...segments: string[]): string {
  return join(dataRoot(), ...segments);
}

export function isRemoteRef(value: unknown): value is string {
  return typeof value === "string" && /^(https?:|data:|blob:)/i.test(value);
}

function isAbsoluteLocalPath(value: string): boolean {
  return value.startsWith("\\\\") || win32.isAbsolute(value) || resolve(value) === value;
}

function assertInsideDataRoot(absPath: string): void {
  const root = resolve(dataRoot());
  const full = resolve(absPath);
  const rel = relative(root, full);
  const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsoluteLocalPath(rel);
  if (outside) throw new Error(`Path is outside Data Root: ${absPath}`);
}

function toPortableRef(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\/+/, "");
}

function normalizePortableRef(value: string): string {
  const portable = toPortableRef(value);
  const parts = portable.split("/").filter(Boolean);
  if (parts.includes("..")) throw new Error(`Data Root ref is outside Data Root: ${value}`);
  return parts.join("/");
}

function legacyMarkArtLandRef(value: string): string | null {
  const parts = value.replace(/\\/g, "/").split("/");
  const marker = parts.findIndex((part) => part === ".markartland");
  if (marker === -1 || marker === parts.length - 1) return null;
  return toPortableRef(parts.slice(marker + 1).join("/"));
}

export function resolveDataPath(ref: string): string {
  if (isRemoteRef(ref)) throw new Error(`Remote refs are not Data Root paths: ${ref}`);
  if (isAbsoluteLocalPath(ref)) throw new Error(`Data Root ref must not be absolute: ${ref}`);
  const normalized = normalizePortableRef(ref);
  if (!normalized) throw new Error(`Data Root ref is outside Data Root: ${ref}`);
  const full = resolve(dataRoot(), ...normalized.split("/"));
  assertInsideDataRoot(full);
  return full;
}

export function toDataRef(absPath: string): string {
  if (!isAbsoluteLocalPath(absPath)) return toPortableRef(absPath);
  const root = resolve(dataRoot());
  const full = resolve(absPath);
  const rel = relative(root, full);
  const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsoluteLocalPath(rel);
  if (outside) throw new Error(`Path is outside Data Root: ${absPath}`);
  return toPortableRef(rel);
}

export function normalizeStoredRef(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (isRemoteRef(trimmed)) return trimmed;
  if (isAbsoluteLocalPath(trimmed)) {
    try {
      return toDataRef(trimmed);
    } catch {
      return legacyMarkArtLandRef(trimmed) ?? trimmed;
    }
  }
  return normalizePortableRef(trimmed);
}

export function materializeForProvider(value: string): string {
  if (isRemoteRef(value)) return value;
  if (isAbsoluteLocalPath(value)) {
    const normalized = normalizeStoredRef(value);
    return normalized && normalized !== value ? resolveDataPath(normalized) : value;
  }
  return resolveDataPath(value);
}
