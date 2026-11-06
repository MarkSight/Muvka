/**
 * 服务端全部凭证的读写边界（文件名 `provider-secrets.json` 是历史名，不改名以免搬动唯一凭证文件）：
 * 密码型输入值的明文只存在密钥文件里，`provider_configs.input_values` 存的是
 * `secret://provider/<configId>/<key>` 引用；出站代理密码走同一文件的第二个命名空间
 * `secret://network/<key>/<revision>`，由 `networkSecretRef` 系列函数读写，二者互不读取对方的引用。
 *
 * 数据通道：设置页提交 inputValues → `sealProviderInputValues` 换成引用后写库（明文落密钥文件）→
 * 调用方（`llm.ts`、provider 测试路由、远端视频恢复等）在服务端用 `hydrateProviderConfig` 换回明文。
 * 边界：本模块只按 `configId` 取密钥，不判断调用方是否有权读这一行；归属解析由
 * `resolveProviderConfigForOwner` 负责，两者一起构成隔离（docs/designs/2026-08-20-用户绑定LLM连接隔离.md）。
 * 不变量：
 *   1. 明文不写日志、不进错误信息、不入库；给客户端的形态只由 `maskedProviderInputValues` 产出。
 *   2. `configId` 是 `provider_configs` 行主键，所以个人连接与系统连接的密钥天然不共用。
 *   3. 密钥文件不存在按「没有密钥」处理（空表）；存在但读不动或 JSON 损坏时抛
 *      `provider_secret_store_unreadable`，不降级成空表——否则会把读不到密钥误当成没有密钥。
 * 测试：`VITEST` 下读写走进程内 `Map`，不碰真实密钥文件；见 `apps/web/src/lib/server/secrets.test.ts`。
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { dataPath, providerConfigs } from "@muvka/db";
import type { MuvkaDb } from "@muvka/db";
import type { ProviderConfig, ProviderDef } from "@muvka/shared";
import { eq } from "drizzle-orm";

/** 密钥引用的前缀，后接 `<configId>/<key>`；判定「这个值是不是引用」也用它。 */
const SECRET_PREFIX = "secret://provider/";
/** 密码字段回显给前端的占位符；提交时原样回传表示「保留已存密钥」。 */
export const MASKED_VALUE = "•••";
/** 出站代理等网络凭证的引用前缀，后接 `<key>/<revision>`。 */
const NETWORK_SECRET_PREFIX = "secret://network/";
/** `VITEST` 下的密钥表替身，避免测试读写开发机上的真实密钥文件。 */
const memorySecrets = new Map<string, string>();

/** 读库时的宽松形状：老行可能没有连接测试结论字段，这里放宽为可选，只为读取不报错。 */
type StoredProviderConfig = Omit<ProviderConfig, "lastTestAt" | "lastTestOk"> & {
  lastTestAt?: number | null;
  lastTestOk?: boolean | null;
};

/** 密钥文件路径，Data Root 下的 `security/provider-secrets.json`；默认位置由 `dataPath` 决定。 */
function secretsPath(): string {
  return dataPath("security", "provider-secrets.json");
}

/**
 * 读出整份 `key → 明文` 密钥表。
 *
 * 文件不存在返回空表；其它读取失败或 JSON 损坏抛 `provider_secret_store_unreadable`。
 * `VITEST` 下从内存 Map 复制一份返回，调用方改它不会影响后续测试。
 */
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

/**
 * 全量覆盖写密钥表。
 *
 * 先写同目录临时文件再 `rename`，避免进程中途退出留下半截 JSON 把整份密钥读废；
 * 目录 0700、文件 0600，Windows 没有 POSIX 权限位，两个 `chmodSync` 都跳过。
 * `VITEST` 下只覆盖内存 Map。
 */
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

/**
 * 拼出密钥引用。`configId` 与 `key` 分开编码，键名里出现 `/` 也不会让引用串被拆错。
 */
function secretRef(configId: string, key: string): string {
  return `${SECRET_PREFIX}${encodeURIComponent(configId)}/${encodeURIComponent(key)}`;
}

/** def 声明为 `password` 的输入键，就是需要落密钥文件的那些；不按 key 名硬编码。 */
function secretKeys(def: Pick<ProviderDef, "inputs">): Set<string> {
  return new Set(def.inputs.filter((input) => input.type === "password").map((input) => input.key));
}

/**
 * 合并「已保存的 inputValues」与本次提交值，得到封存后的目标形态——密码字段换成密钥引用。
 *
 * 纯计算：不读也不写密钥存储，只给出「如果现在封存会得到什么」。顺序与取舍与
 * {@link sealProviderInputValues} 一致：`clearKeys` 先执行（显式清空删掉该键），再应用
 * `submitted`，所以「同时清空并提交新值」不会把旧密钥留下；密码字段收到掩码占位符或空串
 * 都按「保留已存密钥」处理，真正删除只走 `clearKeys`。
 *
 * 返回的 `values` 是要写库的完整对象；`secretWrites`/`secretDeletes` 是需要落到密钥表的
 * 增量（ref → 明文 / 待删除的旧 ref），供 `sealProviderInputValues` 应用。
 * 校验方（`upsertProviderConfig` 的必填检查）用它先验证合并结果，再决定是否真的写密钥文件——
 * 顺序反了会让「校验失败 + 外层事务回滚」留下孤儿明文。
 */
export function mergeProviderInputValues(input: {
  configId: string;
  def: Pick<ProviderDef, "inputs">;
  existing?: Record<string, string>;
  submitted: Record<string, string>;
  /** 显式的清空动作：删除该键（连同其密钥），优先于本次提交值。 */
  clearKeys?: readonly string[];
}): {
  values: Record<string, string>;
  secretWrites: Record<string, string>;
  secretDeletes: string[];
} {
  const protectedKeys = secretKeys(input.def);
  const output = { ...(input.existing ?? {}) };
  const secretWrites: Record<string, string> = {};
  const secretDeletes: string[] = [];

  // 显式清空必须生效：先删引用和已存明文，再应用提交值。否则「清空 + 提交旧值」会把密钥留下。
  for (const key of input.clearKeys ?? []) {
    const previous = output[key];
    delete output[key];
    if (protectedKeys.has(key) && previous && previous.startsWith(SECRET_PREFIX)) {
      secretDeletes.push(previous);
    }
  }

  for (const [key, value] of Object.entries(input.submitted)) {
    if (!protectedKeys.has(key)) {
      output[key] = value;
      continue;
    }
    // 掩码回显与空串都表示「保留已存密钥」，都不删除；显式清空只走 `clearKeys`。
    if (value === MASKED_VALUE || value === "") continue;
    const ref = secretRef(input.configId, key);
    secretWrites[ref] = value;
    output[key] = ref;
  }
  return { values: output, secretWrites, secretDeletes };
}

/**
 * 合并「已保存的 inputValues」与本次提交值，密码字段换成密钥引用，返回要写库的完整对象。
 *
 * 副作用：有密钥增删改时写密钥文件；本函数不写 `provider_configs`，由调用方写入返回值。
 * `configId` 变化会为同一 key 生成新引用，旧引用随旧行一起作废。
 */
export function sealProviderInputValues(input: {
  configId: string;
  def: Pick<ProviderDef, "inputs">;
  existing?: Record<string, string>;
  submitted: Record<string, string>;
  /** 显式的清空动作：删除该键（连同其密钥），优先于本次提交值。 */
  clearKeys?: readonly string[];
}): Record<string, string> {
  const merged = mergeProviderInputValues(input);
  const secrets = readSecretMap();
  let secretsChanged = false;

  for (const ref of merged.secretDeletes) {
    if (secrets[ref] !== undefined) {
      delete secrets[ref];
      secretsChanged = true;
    }
  }
  for (const [ref, value] of Object.entries(merged.secretWrites)) {
    if (secrets[ref] !== value) {
      secrets[ref] = value;
      secretsChanged = true;
    }
  }
  // 只有密钥真的变了才写文件：改 URL 之类的普通保存不该重写整份密钥表。
  if (secretsChanged) writeSecretMap(secrets);
  return merged.values;
}

/**
 * 对整份 inputValues 生成与键顺序无关的指纹。
 *
 * 用途有两个：凭证变了就作废已存连接测试结论；丢弃与更新保存竞争后返回的旧测试结果。
 * 值本身不加密也不落盘，只是比较用的稳定串。
 */
export function providerInputValuesFingerprint(values: Record<string, string>): string {
  return JSON.stringify(
    Object.keys(values)
      .sort()
      .map((key) => [key, values[key]]),
  );
}

/**
 * 返回一份把密钥引用换成明文的副本，只在服务端使用——结果含明文，不得返回给客户端。
 *
 * 单个引用在密钥表里找不到时该字段变成空串（视为「这条引用没有对应密钥」），调用方随后会因空
 * 凭证而失败；这与「整个密钥文件读不动」不同，后者由 `readSecretMap` 抛错。
 */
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

/**
 * 把老库里明文存的密码字段搬进密钥文件，`input_values` 换成引用。启动时、worker 起来之前跑。
 *
 * 只处理 `defs` 里声明为 password、值非空且还不是引用的键；返回搬运的键数。
 * 幂等：值已是引用的行会被过滤掉，重复运行返回 0。`defs` 之外的 providerId 无法判断哪些键是密码，
 * 整行跳过。
 */
export function migrateProviderSecrets(db: MuvkaDb, defs: readonly ProviderDef[]): number {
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

/**
 * 给客户端的脱敏视图：只回 `def` 声明过的键，密码字段统一替换为 `MASKED_VALUE`，其余声明字段
 * 原样回显（URL 回显，D-003）；未声明的历史遗留键整个丢掉。`def` 取不到时返回空对象，宁可什么都不回显。
 */
export function maskedProviderInputValues(
  config: Pick<StoredProviderConfig, "inputValues">,
  def: Pick<ProviderDef, "inputs"> | undefined,
): Record<string, string> {
  const declared = def ? new Set(def.inputs.map((input) => input.key)) : new Set<string>();
  const protectedKeys = def ? secretKeys(def) : new Set<string>();
  return Object.fromEntries(
    Object.entries(config.inputValues)
      .filter(([key]) => declared.has(key))
      .map(([key, value]) => [key, protectedKeys.has(key) ? MASKED_VALUE : value]),
  );
}

/** 已声明且当前有值的键（密钥引用也算「已设置」），供设置页显示配置状态；未声明的遗留键不计入。 */
export function providerSetKeys(
  config: Pick<StoredProviderConfig, "inputValues">,
  def: Pick<ProviderDef, "inputs"> | undefined,
): string[] {
  const declared = def ? new Set(def.inputs.map((input) => input.key)) : new Set<string>();
  return Object.keys(config.inputValues).filter((key) => declared.has(key));
}

/** 拼出网络凭证引用；带 revision，使「保存失败留下的新引用」与「行指向的旧引用」可以并存。 */
export function networkSecretRef(key: string, revision: number): string {
  return `${NETWORK_SECRET_PREFIX}${encodeURIComponent(key)}/${revision}`;
}

/** 写一条网络凭证；引用不在 `secret://network/` 下直接拒绝，错误信息不带明文。 */
export function writeNetworkSecret(ref: string, value: string): void {
  if (!ref.startsWith(NETWORK_SECRET_PREFIX)) throw new Error("invalid_network_secret_ref");
  const secrets = readSecretMap();
  if (secrets[ref] === value) return;
  secrets[ref] = value;
  writeSecretMap(secrets);
}

/** 读一条网络凭证；引用不存在或不属于网络命名空间返回 null，整份文件读不动仍抛 store_unreadable。 */
export function readNetworkSecret(ref: string): string | null {
  if (!ref.startsWith(NETWORK_SECRET_PREFIX)) return null;
  return readSecretMap()[ref] ?? null;
}

/** 删除 `secret://network/` 下不在保留集里的引用；provider 引用一律不动。 */
export function pruneNetworkSecrets(keepRefs: readonly string[]): void {
  const keep = new Set(keepRefs);
  const secrets = readSecretMap();
  let changed = false;
  for (const ref of Object.keys(secrets)) {
    if (ref.startsWith(NETWORK_SECRET_PREFIX) && !keep.has(ref)) {
      delete secrets[ref];
      changed = true;
    }
  }
  if (changed) writeSecretMap(secrets);
}
