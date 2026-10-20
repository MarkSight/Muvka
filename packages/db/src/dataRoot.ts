/**
 * Data Root 的唯一决定处，以及 Data Root 相对路径与宿主文件系统路径之间的换算。
 *
 * 取值顺序：`MUVKA_DATA_DIR` 环境变量 → 引导配置里的 `dataRoot` → 默认目录。
 * 其他模块只调用 `dataRoot()` / `dataPath()`，不要在别处复述默认路径或自己拼环境变量。
 *
 * 库里存的是「data ref」：相对 Data Root、以 `/` 分隔的可移植路径；
 * 绝对路径、`..` 越界与 http(s)/data/blob URL 走不同分支——URL 原样透传给 provider，
 * 绝对路径必须先经 `toDataRef` 收敛。`resolveDataPath` 是唯一允许把 ref 变成宿主路径的入口。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep, win32 } from "node:path";

/** 引导配置文件名；实际位置默认在主目录下，可用 `MUVKA_BOOTSTRAP_CONFIG` 指定。 */
const BOOTSTRAP_FILE = "bootstrap.json";
/** 改名前的默认 Data Root 目录名与引导配置文件名，只在一次性迁移里读取。 */
const LEGACY_DATA_DIR_NAME = ".markartland";
const LEGACY_BOOTSTRAP_NAME = ".markartland-bootstrap.json";

/** 引导配置的内容形状；字段名与写出的 JSON 键一一对应。 */
interface BootstrapConfig {
  version: number;
  /** 用户选定的 Data Root，绝对路径。 */
  dataRoot?: string;
  /** 写入时刻，epoch ms。 */
  updatedAt?: number;
}

/** 默认 Data Root：主目录下的 `.muvka`。不读环境变量，需要最终取值请用 {@link dataRoot}。 */
export function defaultDataDir(): string {
  return join(homedir(), ".muvka");
}

/**
 * 引导配置文件位置；`MUVKA_BOOTSTRAP_CONFIG` 非空时以它为准（便携版由 launcher 指向安装目录）。
 */
export function bootstrapConfigPath(): string {
  if (process.env.MUVKA_BOOTSTRAP_CONFIG?.trim()) {
    return resolve(process.env.MUVKA_BOOTSTRAP_CONFIG);
  }
  return join(homedir(), `.muvka-${BOOTSTRAP_FILE}`);
}

/** 读引导配置里的 Data Root；文件不存在、JSON 损坏或字段为空都返回 null，不回退也不抛。 */
function readBootstrapDataRoot(): string | null {
  const file = bootstrapConfigPath();
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as BootstrapConfig;
    return typeof parsed.dataRoot === "string" && parsed.dataRoot.trim()
      ? parsed.dataRoot.trim()
      : null;
  } catch {
    // 引导文件坏了就当没配置：启动回退默认目录，不因为一个 JSON 文件解析失败而失败。
    return null;
  }
}

/**
 * 把选定的 Data Root 写进引导配置并返回解析后的绝对路径。
 *
 * 直接覆盖写（非原子替换）；调用方负责保证写入前目录可用、且不与其它写入并发。
 */
export function writeBootstrapDataRoot(root: string): string {
  const dataRootPath = resolve(root);
  const file = bootstrapConfigPath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({ version: 1, dataRoot: dataRootPath, updatedAt: Date.now() }, null, 2),
    "utf8",
  );
  return dataRootPath;
}

/**
 * 把改名前的 `~/.markartland` 与 `~/.markartland-bootstrap.json` 迁到新名字。
 *
 * 只处理主目录默认位置；`MUVKA_DATA_DIR` 与自定义 `MUVKA_BOOTSTRAP_CONFIG` 都视为调用方
 * 显式指定，不做任何移动。目录改名失败（被占用、无权限）时保留旧目录，`dataRoot()` 继续
 * 使用它，下次启动还会再试，不能因为迁移失败让用户的数据「消失」。
 */
export function migrateLegacyHomeLayout(home = homedir()): void {
  const legacyDir = join(home, LEGACY_DATA_DIR_NAME);
  const dataDir = join(home, ".muvka");
  const legacyBootstrap = join(home, LEGACY_BOOTSTRAP_NAME);
  const bootstrap = join(home, `.muvka-${BOOTSTRAP_FILE}`);
  if (existsSync(bootstrap)) return;

  const moveDefaultDir = () => {
    if (existsSync(dataDir) || !existsSync(legacyDir)) return true;
    try {
      renameSync(legacyDir, dataDir);
      return true;
    } catch {
      return false;
    }
  };

  if (!existsSync(legacyBootstrap)) {
    moveDefaultDir();
    return;
  }

  let config: BootstrapConfig | null = null;
  try {
    config = JSON.parse(readFileSync(legacyBootstrap, "utf8")) as BootstrapConfig;
  } catch {
    // 旧引导文件本身损坏：原样搬过去，读取侧仍按「没配置」处理，不在这里造一份新的。
  }
  if (!config) {
    try {
      renameSync(legacyBootstrap, bootstrap);
    } catch {}
    return;
  }
  if (!moveDefaultDir()) return;
  // 旧配置可能把默认目录写成绝对路径；目录改名后不改这一项，下次启动就会指回不存在的旧路径。
  if (config.dataRoot && resolve(config.dataRoot) === resolve(legacyDir) && existsSync(dataDir)) {
    config.dataRoot = dataDir;
  }
  try {
    writeFileSync(bootstrap, JSON.stringify(config, null, 2), "utf8");
    rmSync(legacyBootstrap, { force: true });
  } catch {}
}

/**
 * 当前生效的 Data Root，绝对路径。
 *
 * 顺序：环境变量 → 引导配置 → 默认目录。`next build` 阶段跳过引导配置——
 * 构建产物不应取决于构建机上某个用户已选的数据目录。
 */
export function dataRoot(): string {
  const envRoot = process.env.MUVKA_DATA_DIR?.trim();
  if (envRoot) return resolve(envRoot);
  const nextBuild = process.env.NEXT_PHASE === "phase-production-build";
  if (nextBuild) return defaultDataDir();
  if (!process.env.MUVKA_BOOTSTRAP_CONFIG?.trim()) migrateLegacyHomeLayout();
  const configured = readBootstrapDataRoot();
  if (configured) return resolve(configured);
  const next = defaultDataDir();
  const legacy = join(homedir(), LEGACY_DATA_DIR_NAME);
  // 迁移失败时不能让新目录顶替旧目录：旧数据还在旧路径，继续用旧路径。
  return resolve(!existsSync(next) && existsSync(legacy) ? legacy : next);
}

/** 在 Data Root 下拼一个宿主路径（仅拼接，不校验越界；写入前用 {@link resolveDataPath}）。 */
export function dataPath(...segments: string[]): string {
  return join(dataRoot(), ...segments);
}

/** 是否为远端引用（http/https/data/blob）；远端引用不是 Data Root 路径，原样透传。 */
export function isRemoteRef(value: unknown): value is string {
  return typeof value === "string" && /^(https?:|data:|blob:)/i.test(value);
}

/** 绝对路径判定：Windows 的 UNC 前缀、win32 绝对路径，或已归一化（`resolve` 后不变）的路径。 */
function isAbsoluteLocalPath(value: string): boolean {
  return value.startsWith("\\\\") || win32.isAbsolute(value) || resolve(value) === value;
}

/** 解析后的路径必须落在 Data Root 内，否则抛错；防止 DB 里的 ref 指到根目录之外。 */
function assertInsideDataRoot(absPath: string): void {
  const root = resolve(dataRoot());
  const full = resolve(absPath);
  const rel = relative(root, full);
  const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsoluteLocalPath(rel);
  if (outside) throw new Error(`Path is outside Data Root: ${absPath}`);
}

/** 反斜杠转正斜杠并去掉前导斜杠：入库的 ref 统一是可移植形式。 */
function toPortableRef(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\/+/, "");
}

/** 归一化可移植 ref：折叠空段，出现 `..` 直接抛错（越界 ref 不得入库）。 */
function normalizePortableRef(value: string): string {
  const portable = toPortableRef(value);
  const parts = portable.split("/").filter(Boolean);
  if (parts.includes("..")) throw new Error(`Data Root ref is outside Data Root: ${value}`);
  return parts.join("/");
}

/**
 * 从旧版绝对路径里取 Data Root 相对部分：老版本把绝对路径整段存库，
 * 路径中出现 `.markartland`（改名前的默认根）或 `.muvka`（改名后的默认根）段时，
 * 其后的部分就是 ref。没有该段（或恰好指向根目录本身）返回 null。
 */
function legacyDataRootRef(value: string): string | null {
  const parts = value.replace(/\\/g, "/").split("/");
  const marker = parts.findIndex((part) => part === LEGACY_DATA_DIR_NAME || part === ".muvka");
  if (marker === -1 || marker === parts.length - 1) return null;
  return toPortableRef(parts.slice(marker + 1).join("/"));
}

/**
 * 把 data ref 解析成宿主文件系统绝对路径。
 *
 * 远端引用与绝对路径都拒绝（各自应走 {@link materializeForProvider} 与 {@link toDataRef}）；
 * ref 归一化后为空或越界时抛错。
 */
export function resolveDataPath(ref: string): string {
  if (isRemoteRef(ref)) throw new Error(`Remote refs are not Data Root paths: ${ref}`);
  if (isAbsoluteLocalPath(ref)) throw new Error(`Data Root ref must not be absolute: ${ref}`);
  const normalized = normalizePortableRef(ref);
  if (!normalized) throw new Error(`Data Root ref is outside Data Root: ${ref}`);
  const full = resolve(dataRoot(), ...normalized.split("/"));
  assertInsideDataRoot(full);
  return full;
}

/**
 * 把宿主路径转成 data ref。
 *
 * 已经是相对路径时只做分隔符归一（不解析 `..`）；绝对路径落在 Data Root 外则抛错。
 */
export function toDataRef(absPath: string): string {
  if (!isAbsoluteLocalPath(absPath)) return toPortableRef(absPath);
  const root = resolve(dataRoot());
  const full = resolve(absPath);
  const rel = relative(root, full);
  const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsoluteLocalPath(rel);
  if (outside) throw new Error(`Path is outside Data Root: ${absPath}`);
  return toPortableRef(rel);
}

/**
 * 归一化从库里读出的路径值：远端引用原样返回，绝对路径转 ref（失败时再试旧版 `.markartland` / `.muvka` 前缀）。
 *
 * null / 空串表示该列没有值，返回 null；越界且无旧前缀时抛错，不返回 null——
 * 「没有值」和「值非法」必须区分开。
 */
export function normalizeStoredRef(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (isRemoteRef(trimmed)) return trimmed;
  if (isAbsoluteLocalPath(trimmed)) {
    try {
      return toDataRef(trimmed);
    } catch {
      const legacy = legacyDataRootRef(trimmed);
      if (legacy) return legacy;
      throw new Error(`Path is outside Data Root: ${trimmed}`);
    }
  }
  return normalizePortableRef(trimmed);
}

/** 交给 provider / ffmpeg 前物化成宿主绝对路径；远端 URL 保持不变（由对方自己拉取）。 */
export function materializeForProvider(value: string): string {
  if (isRemoteRef(value)) return value;
  if (isAbsoluteLocalPath(value)) {
    const normalized = normalizeStoredRef(value);
    if (!normalized) throw new Error(`Invalid Data Root path: ${value}`);
    return resolveDataPath(normalized);
  }
  return resolveDataPath(value);
}
