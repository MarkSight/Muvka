/**
 * 系统级配置的写入口：provider 连接行、用户自定义 provider 定义、全局模型绑定与
 * ComfyUI workflow 文件行。
 *
 * 数据通道：`/api/providers/*`（admin）与 `/api/me/providers/*`（普通用户）→ 本模块 →
 * `providerConfigs`、`personalProviderDefinitions`、`modelBindings`、`comfyApiFiles`；
 * 读取由 `connectionStatus`、`providerDefinitions`、`comfyAdapt` 负责。
 * 隔离（D-024）：admin 路径只触达 `userId IS NULL` 的系统行，没有管理员旁路；
 * 个人行必须带 `userId`。没有任何一次写入允许跨用户改别人的行 —— 别人的 id 与不存在的 id
 * 都按同一种「找不到」返回。
 * 幂等：provider 连接按 `(providerId, userId)` 一条；模型绑定按 `(kind, slot)` 一条；
 * ComfyUI workflow 行按内容寻址的稳定 id 复用；删除不存在的行是空操作。
 * 并发：个人定义的更新用 `revision` 做乐观锁，读后写不一致就抛 `PersonalProviderRevisionConflict`。
 * 不变量：本文件同时是 `providerConfigs`、`personalProviderDefinitions`、`comfyApiFiles` 的
 * 写 owner（见 `dataObjects/ownership.ts`），`modelBindings` 见 providers 聚合。被
 * `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：注释里不得
 * 出现调用形态的表写入；被 `scripts/security-policy.test.mjs` 扫描，要求文件里出现
 * `sealProviderInputValues`（凭证写入必须经过它）。
 */

import { createHash } from "node:crypto";
import {
  type DbTransaction,
  type MuvkaDb,
  comfyApiFiles,
  modelBindings,
  personalProviderDefinitions,
  providerConfigs,
} from "@muvka/db";
import {
  type ExistingPersonalModelRef,
  OUTBOUND_NETWORK_SETTING_KEY,
  type OutboundNetworkSave,
  OutboundNetworkSaveSchema,
  type OutboundNetworkStored,
  type OutboundNetworkView,
  PERSONAL_PROVIDER_ID_PREFIX,
  type ProviderDef,
  ProviderDefSchema,
  conflictingPersonalModelRefs,
  isPersonalProviderId,
  newId,
  now,
} from "@muvka/shared";
import { and, eq, isNull } from "drizzle-orm";
import { repairInvalidDefaultModelBindings } from "../defaultModels";
import {
  publishOutboundNetworkState,
  readOutboundNetworkStored,
  toOutboundNetworkView,
} from "../outboundNetworkSettings";
import {
  MASKED_VALUE,
  hydrateProviderConfig,
  mergeProviderInputValues,
  networkSecretRef,
  providerInputValuesFingerprint,
  pruneNetworkSecrets,
  sealProviderInputValues,
  writeNetworkSecret,
} from "../secrets";
import { type DomainResult, domainFailure, domainSuccess } from "./contracts";
import { deleteTrialsForConfig } from "./providerTrialCommands";

/**
 * 行内容的稳定 id：同样的 `(kind, name, json)` 重复导入到干净库时会落在同一个 id 上，
 * 重新注册不会让已冻结的 workflow 引用变成孤儿（D-004）。这个方案之前建的行保留原 id。
 */
export function comfyWorkflowStableId(kind: string, name: string, json: string): string {
  return `cwf_${createHash("sha256")
    .update(`${kind}\u0000${name}\u0000${json}`)
    .digest("hex")
    .slice(0, 16)}`;
}

/** 合并后的连接值仍缺必填项时抛出；`keys` 是缺的输入键，路由据此提示要补哪些字段。 */
export class MissingRequiredProviderInputs extends Error {
  constructor(readonly keys: string[]) {
    super("missing_required_inputs");
  }
}

/**
 * 按 `(providerId, userId)` upsert 一条 provider 连接。
 *
 * `ownerId = null` 写系统行（admin 的共享连接，行为不变）；非 null 写该用户的个人覆盖行 ——
 * 只有 `/api/me/providers/*` 会传。admin 与个人两条路由都走这个函数，`provider_configs`
 * 因此只有一个写 owner（D-024）。
 *
 * `def` 声明为通用的 `ProviderDef`（而不是内置字面量联合）：用户自己提交生成的个人定义在这里
 * 与内置定义同级，走同一套封存、掩码与必填检查。
 */
export function upsertProviderConfig(
  db: MuvkaDb | DbTransaction,
  def: ProviderDef,
  patch: {
    enabled?: boolean;
    /** 提交的连接值；没列出的键保留已存值，密钥经 `sealProviderInputValues` 封存。 */
    inputValues?: Record<string, string>;
    /** 显式清空已声明的输入键（例如用户删掉了保存的密码）。 */
    clearKeys?: readonly string[];
    enabledModels?: string[];
    /** 并发覆盖；null 表示回退 provider 定义里的默认值。 */
    concurrency?: number | null;
    /** 每分钟请求上限覆盖；null 表示回退定义默认。 */
    rateLimitPerMin?: number | null;
  },
  ownerId: string | null = null,
  /** 预生成的 config id，让调用方能在自己的事务里先封存密钥。 */
  configId?: string,
) {
  const ownerClause = ownerId
    ? eq(providerConfigs.userId, ownerId)
    : isNull(providerConfigs.userId);
  const existing = db
    .select()
    .from(providerConfigs)
    .where(and(eq(providerConfigs.providerId, def.id), ownerClause))
    .get();
  const savingValues = patch.inputValues !== undefined || patch.clearKeys !== undefined;
  if (existing) {
    // 库里存的是密钥引用，只有 hydrate 之后才看得出凭证变没变：先在新密钥写入同一个引用之前
    // 取一次指纹，写完再比。
    const beforeFingerprint = providerInputValuesFingerprint(
      hydrateProviderConfig({ inputValues: existing.inputValues }).inputValues,
    );
    // 校验必须先于封存：`sealProviderInputValues` 会把明文写进密钥文件（不随事务回滚），
    // 缺必填项就直接失败，别让被拒的提交留下孤儿明文。
    if (savingValues) {
      const merged = mergeProviderInputValues({
        configId: existing.id,
        def,
        existing: existing.inputValues,
        submitted: patch.inputValues ?? {},
        clearKeys: patch.clearKeys,
      });
      assertRequiredInputs(def, merged.values, patch.clearKeys);
    }
    const inputValues = savingValues
      ? sealProviderInputValues({
          configId: existing.id,
          def,
          existing: existing.inputValues,
          submitted: patch.inputValues ?? {},
          clearKeys: patch.clearKeys,
        })
      : undefined;
    // 只有凭证真的变了才作废已存的连通性测试结论：旧结论不能继续给新值背书。启用开关不改
    // 凭证，切换它保留结论（F-004：此前切启用会让 Connected 回到 Not tested）。
    const credentialsChanged =
      inputValues !== undefined &&
      providerInputValuesFingerprint(hydrateProviderConfig({ inputValues }).inputValues) !==
        beforeFingerprint;
    db.update(providerConfigs)
      .set({
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(inputValues ? { inputValues } : {}),
        ...(credentialsChanged ? { lastTestAt: null, lastTestOk: null } : {}),
        ...(patch.enabledModels ? { enabledModels: patch.enabledModels } : {}),
        ...(patch.concurrency !== undefined ? { concurrency: patch.concurrency } : {}),
        ...(patch.rateLimitPerMin !== undefined ? { rateLimitPerMin: patch.rateLimitPerMin } : {}),
      })
      .where(eq(providerConfigs.id, existing.id))
      .run();
  } else {
    const id = configId ?? newId("pcf");
    // 与上行分支同理：必填校验先于封存，缺必填项时不写密钥文件。
    if (savingValues) {
      const merged = mergeProviderInputValues({
        configId: id,
        def,
        submitted: patch.inputValues ?? {},
        clearKeys: patch.clearKeys,
      });
      assertRequiredInputs(def, merged.values, patch.clearKeys);
    }
    const inputValues = savingValues
      ? sealProviderInputValues({
          configId: id,
          def,
          submitted: patch.inputValues ?? {},
          clearKeys: patch.clearKeys,
        })
      : {};
    db.insert(providerConfigs)
      .values({
        id,
        providerId: def.id,
        userId: ownerId,
        enabled: patch.enabled ?? false,
        inputValues,
        enabledModels: patch.enabledModels ?? [],
        concurrency: patch.concurrency ?? null,
        rateLimitPerMin: patch.rateLimitPerMin ?? null,
      })
      .run();
  }
  // 全局默认绑定只需要对系统层（所有用户共用的回退）成立，个人层的写入不能牵动它。
  if (!ownerId) repairInvalidDefaultModelBindings(db);
}

/**
 * 必填项按合并后的值检查（提交值 ∪ 已存值），所以只改 base URL 的重存不会把已存的 API key
 * 判成缺失。同一次调用里被显式清掉的键例外 —— 清空是用户的本意，不能又被静默保留。
 */
function assertRequiredInputs(
  def: ProviderDef,
  mergedInputValues: Record<string, string>,
  clearedKeys?: readonly string[],
) {
  const cleared = new Set(clearedKeys);
  const missing = def.inputs
    .filter((input) => input.required && !mergedInputValues[input.key] && !cleared.has(input.key))
    .map((input) => input.key);
  if (missing.length > 0) throw new MissingRequiredProviderInputs(missing);
}

/**
 * 删除一条个人 provider 连接。幂等：行不存在（已经删过或从没建过）是空操作。
 * 只按 `(providerId, ownerId)` 删，不动系统行；该连接的试生成行与结果文件一并删除（连接没了就没有
 * 可复现的上下文，留着结果文件只会占盘）。
 */
export function deleteProviderConfig(db: MuvkaDb, providerId: string, ownerId: string): void {
  const row = db
    .select({ id: providerConfigs.id })
    .from(providerConfigs)
    .where(and(eq(providerConfigs.providerId, providerId), eq(providerConfigs.userId, ownerId)))
    .get();
  if (row) deleteTrialsForConfig(db, ownerId, row.id);
  db.delete(providerConfigs)
    .where(and(eq(providerConfigs.providerId, providerId), eq(providerConfigs.userId, ownerId)))
    .run();
}

/**
 * 写全局默认模型绑定：`(projectId IS NULL, kind, slot)` 上一条。
 * 已存在就改 provider/模型，不存在就按 `bnd` 前缀新生成 id；两种情况的调用方都不用先查。
 */
export function upsertGlobalModelBinding(
  db: MuvkaDb,
  input: {
    kind: "text" | "image" | "video" | "tts" | "transcription";
    slot: string;
    providerId: string;
    modelName: string;
  },
) {
  const existing = db
    .select()
    .from(modelBindings)
    .where(
      and(
        isNull(modelBindings.projectId),
        eq(modelBindings.kind, input.kind),
        eq(modelBindings.slot, input.slot),
      ),
    )
    .get();
  if (existing)
    db.update(modelBindings)
      .set({ providerId: input.providerId, modelName: input.modelName })
      .where(eq(modelBindings.id, existing.id))
      .run();
  else
    db.insert(modelBindings)
      .values({ id: newId("bnd"), projectId: null, ...input })
      .run();
}

/**
 * 登记一个导入的 ComfyUI workflow 文件行，状态从 `adapting` 开始。
 *
 * 幂等：id 由内容寻址得到（见 {@link comfyWorkflowStableId}），同一 `(kind, name, json)`
 * 重复导入复用既有行，只把状态重置回 `adapting` 并清掉上次的失败原因 —— 否则每次重新导入都
 * 会造出新 id，让已冻结的请求引用变成孤儿（D-004）。
 */
export function createComfyWorkflowFile(
  db: MuvkaDb,
  input: { name: string; kind: "image" | "video" | "audio"; json: string },
) {
  // 内容寻址：同一个 workflow（kind、name、json 都相同）重复导入复用既有行，
  // 不另铸 id —— 新 id 会让钉在原行上的冻结请求静默变成孤儿（D-004）。
  const id = comfyWorkflowStableId(input.kind, input.name, input.json);
  const existing = db.select().from(comfyApiFiles).where(eq(comfyApiFiles.id, id)).get();
  if (existing) {
    db.update(comfyApiFiles)
      .set({ status: "adapting", errorReason: null })
      .where(eq(comfyApiFiles.id, id))
      .run();
    return { ...existing, status: "adapting", errorReason: null };
  }
  const row = { id, ...input, status: "adapting" as const, errorReason: null, createdAt: now() };
  db.insert(comfyApiFiles).values(row).run();
  return row;
}

/**
 * 确保一个 workflow 行存在：已存在原样返回（不重置状态，区别于 {@link createComfyWorkflowFile}
 * 的重新导入语义），不存在才新建。内置工作流的自动注册走这里，重复调用既不增行也不把已适配的行
 * 打回 `adapting`。`created` 告诉调用方是否需要为新行发起适配。
 */
export function ensureComfyWorkflowFile(
  db: MuvkaDb,
  input: { name: string; kind: "image" | "video" | "audio"; json: string },
) {
  const id = comfyWorkflowStableId(input.kind, input.name, input.json);
  const existing = db.select().from(comfyApiFiles).where(eq(comfyApiFiles.id, id)).get();
  if (existing) return { row: existing, created: false as const };
  return { row: createComfyWorkflowFile(db, input), created: true as const };
}

/** 把 workflow 行标成适配失败并记下原因；供适配流程在解析或试跑失败时调用。 */
export function failComfyWorkflowFile(db: MuvkaDb, id: string, reason: string) {
  db.update(comfyApiFiles)
    .set({ status: "failed", errorReason: reason })
    .where(eq(comfyApiFiles.id, id))
    .run();
}

/** 删除 workflow 行，返回实际删除的行数（0 表示行本来就不在）。 */
export function deleteComfyWorkflowFile(db: MuvkaDb, id: string) {
  return db.delete(comfyApiFiles).where(eq(comfyApiFiles.id, id)).run().changes;
}

/* ── 个人 provider 定义（D-006） ───────────────────────────────────────── */

/**
 * 提交的创建请求里 `requestId` 已经存过。存的那份内容与新的一致就是重试（幂等成功），
 * 不一致则是真冲突 —— 客户端拿同一个重试键提交了另一份表单。
 */
export class PersonalProviderRequestConflict extends Error {
  constructor(readonly providerId: string) {
    super("request_conflict");
  }
}

/** 提交的更新里 `expectedRevision` 与行上的 `revision` 对不上（乐观锁失败），路由回 409。 */
export class PersonalProviderRevisionConflict extends Error {
  /**
   * 冲突时把库里的真实版本带出事务回调，路由据此回 409 并让客户端刷新后重试。
   */
  constructor(
    readonly providerId: string,
    /** 库里当前版本，供客户端刷新后重试。 */
    readonly currentRevision: number,
  ) {
    super("revision_conflict");
  }
}

/** 提交的创建里某个模型 id 与该用户另一个定义里的重了（D-002 的裸模型名歧义）。 */
export class PersonalProviderModelConflict extends Error {
  /**
   * 带上冲突另一方的定义 id 与占用它的 `(kind, modelName)`，路由据此告诉用户该改哪个模型。
   */
  constructor(
    readonly providerId: string,
    readonly kind: string,
    readonly modelName: string,
  ) {
    super("provider_in_use");
  }
}

/** 写一个不属于当前用户的个人定义；按「找不到」上报，不确认别人的 id 是否存在。 */
export class PersonalProviderNotFound extends Error {
  constructor(readonly providerId: string) {
    super("unknown_provider");
  }
}

export interface PersonalProviderDefinitionInput {
  id: string;
  userId: string;
  requestId: string;
  definition: ProviderDef;
  capabilities: readonly string[];
  revision: number;
}

/**
 * 存量行的定义与候选是否逐字节相同（用于把重新提交的表单认成同一次提交而不是新的）。
 * 比较用稳定的键序，不看对象身份；`id` 两侧都排除，因为存量行的 payload 在写入时被换成了
 * 当时铸出的 id。
 */
function sameDefinitionIgnoringId(stored: unknown, candidate: ProviderDef): boolean {
  const { id: _storedId, ...rest } = (stored ?? {}) as Record<string, unknown>;
  const { id: _candidateId, ...candidateRest } = candidate as unknown as Record<string, unknown>;
  return stableJson(rest) === stableJson(candidateRest);
}

/** 按递归排好键序（数组保持顺序）序列化，供上面的等价比较使用。 */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(",")}}`;
}

/**
 * 在同一个事务里创建个人定义和它那条默认 `disabled` 的连接行（D-006）。要么都成，要么都不成：
 * 只写了一半的定义会对外宣称一个没有凭证行的 provider，用户重试还会再铸一个重复行。
 *
 * 幂等：`(userId, requestId)` 相同且内容相同就返回原行（丢了响应的表单重试）；内容不同抛
 * {@link PersonalProviderRequestConflict}。
 * 约束：`requestId` 永远不当 provider id —— id 在这里用 `personal_` 前缀铸出，个人定义因此
 * 不可能顶掉内置定义。模型 id 与该用户其他定义冲突时抛
 * {@link PersonalProviderModelConflict}，内置定义不参与（它们不属于任何用户，也改不了）。
 */
export function createPersonalProviderDefinition(
  db: MuvkaDb,
  input: {
    userId: string;
    requestId: string;
    definition: ProviderDef;
    capabilities: readonly string[];
    /** 连接值；密钥经 `sealProviderInputValues` 封存进既有密钥存储，行里只留引用。 */
    inputValues?: Record<string, string>;
    enabled?: boolean;
  },
): { providerId: string; revision: number; reused: boolean; configId: string } {
  const existing = db
    .select()
    .from(personalProviderDefinitions)
    .where(
      and(
        eq(personalProviderDefinitions.userId, input.userId),
        eq(personalProviderDefinitions.requestId, input.requestId),
      ),
    )
    .get();
  if (existing) {
    // 存量 payload 写入时已被换成铸出的 id，比较要忽略 `id`：同一份表单的重试必须认成同一次
    // 提交，而不是冲突。
    if (!sameDefinitionIgnoringId(existing.definition, input.definition)) {
      throw new PersonalProviderRequestConflict(existing.id);
    }
    const config = db
      .select({ id: providerConfigs.id })
      .from(providerConfigs)
      .where(
        and(eq(providerConfigs.providerId, existing.id), eq(providerConfigs.userId, input.userId)),
      )
      .get();
    return {
      providerId: existing.id,
      revision: existing.revision,
      reused: true,
      configId: config?.id ?? "",
    };
  }

  const providerId = newId(PERSONAL_PROVIDER_ID_PREFIX.slice(0, -1));
  const configId = newId("pcf");
  const timestamp = now();
  // 调用方在建 id 之前就组装了运行时定义，这里把占位 id 换成真正铸出的那个：存量 payload 与
  // 凭证行都要带上它 —— 解析器会拒绝 payload id 与行 id 不一致的行，凭证行对不上则会让连接
  // 永远停在「未配置」。
  const definition: ProviderDef = { ...input.definition, id: providerId };

  // D-002：同一个模型 id 不能挂在同一用户的两个分类下 —— 裸 `modelName` 引用（旧
  // `enabledModels` 的语义）否则就分不清指谁。内置定义不在范围内：它们不属于任何用户，也不能编辑。
  const siblings: ExistingPersonalModelRef[] = [];
  for (const row of db
    .select({
      id: personalProviderDefinitions.id,
      definition: personalProviderDefinitions.definition,
    })
    .from(personalProviderDefinitions)
    .where(eq(personalProviderDefinitions.userId, input.userId))
    .all()) {
    const parsed = ProviderDefSchema.safeParse(row.definition);
    if (!parsed.success) continue;
    for (const model of parsed.data.models) {
      siblings.push({ providerId: row.id, kind: model.kind, modelName: model.modelName });
    }
  }
  const conflicts = conflictingPersonalModelRefs(
    { providerId, models: definition.models },
    siblings,
  );
  const firstConflict = conflicts[0];
  if (firstConflict) {
    throw new PersonalProviderModelConflict(
      firstConflict.providerId,
      firstConflict.kind,
      firstConflict.modelName,
    );
  }

  db.transaction((tx) => {
    tx.insert(personalProviderDefinitions)
      .values({
        definition: definition as unknown as Record<string, unknown>,
        id: providerId,
        userId: input.userId,
        capabilities: [...input.capabilities],
        revision: 1,
        requestId: input.requestId,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    // 凭证行必须经 tx 写进同一个事务：经外层 db 写会让这行逃出事务，回滚时留下
    // 没有定义行的孤儿凭证（对照 mediaVersionCommands 的同款写法）。
    upsertProviderConfig(
      tx,
      definition,
      {
        enabled: input.enabled ?? false,
        inputValues: input.inputValues ?? {},
        enabledModels: [],
      },
      input.userId,
      configId,
    );
  });
  return { providerId, revision: 1, reused: false, configId };
}

/**
 * 个人定义的乐观锁更新。`expectedRevision` 与存量行不一致就什么都不写，由调用方回 409 ——
 * 两个打开的编辑器不能互相静默覆盖。
 *
 * 只改定义自己的行，凭证行保持原 id：改模型不会让用户已保存的 API key 失效。
 */
export function updatePersonalProviderDefinition(
  db: MuvkaDb | DbTransaction,
  input: {
    userId: string;
    providerId: string;
    expectedRevision: number;
    definition?: ProviderDef;
    capabilities?: readonly string[];
  },
): { providerId: string; revision: number } {
  const existing = db
    .select()
    .from(personalProviderDefinitions)
    .where(eq(personalProviderDefinitions.id, input.providerId))
    .get();
  if (!existing || existing.userId !== input.userId) {
    // 别人的行与不存在的行报同一种错：接口不确认另一个用户的 id 存在。
    throw new PersonalProviderNotFound(input.providerId);
  }
  if (existing.revision !== input.expectedRevision) {
    throw new PersonalProviderRevisionConflict(input.providerId, existing.revision);
  }
  const nextRevision = existing.revision + 1;
  const changes = db
    .update(personalProviderDefinitions)
    .set({
      ...(input.definition
        ? { definition: input.definition as unknown as Record<string, unknown> }
        : {}),
      ...(input.capabilities ? { capabilities: [...input.capabilities] } : {}),
      revision: nextRevision,
      updatedAt: now(),
    })
    .where(
      and(
        eq(personalProviderDefinitions.id, input.providerId),
        eq(personalProviderDefinitions.userId, input.userId),
        eq(personalProviderDefinitions.revision, input.expectedRevision),
      ),
    )
    .run().changes;
  if (changes !== 1) {
    // 上面读过版本，这里仍把版本写进条件：并发更新会在这一步落空，再读一次当前版本回报冲突，
    // 而不是把别人的新版本盖掉。
    const current = db
      .select({ revision: personalProviderDefinitions.revision })
      .from(personalProviderDefinitions)
      .where(eq(personalProviderDefinitions.id, input.providerId))
      .get();
    throw new PersonalProviderRevisionConflict(input.providerId, current?.revision ?? 0);
  }
  return { providerId: input.providerId, revision: nextRevision };
}

/**
 * 在一个事务里删掉个人定义、它的凭证行与发现缓存项。
 *
 * 幂等：对象已经不存在时返回 `{ deleted: false }`（路由回 204）；别人的 id 抛
 * `PersonalProviderNotFound`，与不存在的 id 同一种上报。
 * 引用保护（已绑定的默认值、项目绑定、在跑的任务、外部文件）由路由在调用之前检查，
 * 所以还在被使用的定义不会走到这里。
 * 事务内顺序固定：先删凭证行、再删定义行，最后清发现缓存并写墓碑。
 */
export function deletePersonalProviderDefinition(
  db: MuvkaDb,
  input: { userId: string; providerId: string },
): { deleted: boolean } {
  const existing = db
    .select({ id: personalProviderDefinitions.id })
    .from(personalProviderDefinitions)
    .where(eq(personalProviderDefinitions.id, input.providerId))
    .get();
  if (existing && !definitionIsOwnedBy(db, input.providerId, input.userId)) {
    throw new PersonalProviderNotFound(input.providerId);
  }
  if (!existing) return { deleted: false };
  db.transaction((tx) => {
    tx.delete(providerConfigs)
      .where(
        and(
          eq(providerConfigs.providerId, input.providerId),
          eq(providerConfigs.userId, input.userId),
        ),
      )
      .run();
    tx.delete(personalProviderDefinitions)
      .where(
        and(
          eq(personalProviderDefinitions.id, input.providerId),
          eq(personalProviderDefinitions.userId, input.userId),
        ),
      )
      .run();
    // 发现缓存按 providerId 存：删掉的定义不能留下缓存，否则将来同名的行会读到旧列表。
    db.$client
      .prepare("DELETE FROM settings WHERE key LIKE ?")
      .run(`model_discovery:${input.providerId}:%`);
    // 属于本人的墓碑。它让「重复删除自己已经删掉的连接」保持幂等 204，而别人的 id 仍然 404 ——
    // 行没了之后这两种情况本来无法区分。墓碑里不带定义也不带凭证。
    db.$client
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
      .run(deletedDefinitionSettingsKey(input.userId, input.providerId), String(now()));
  });
  return { deleted: true };
}

/** `settings` 里记「该用户已删掉这个定义」的键。 */
export function deletedDefinitionSettingsKey(userId: string, providerId: string): string {
  return `deleted_provider_definition:${userId}:${providerId}`;
}

/** 该用户此前是否删过这个定义（是则重复删除回 204）。非个人 id 直接 false。 */
export function definitionWasDeletedBy(db: MuvkaDb, providerId: string, userId: string): boolean {
  if (!isPersonalProviderId(providerId)) return false;
  return Boolean(
    db.$client
      .prepare("SELECT 1 FROM settings WHERE key = ?")
      .get(deletedDefinitionSettingsKey(userId, providerId)),
  );
}

/** 路由在任何跨用户判断之前用它确认归属；非个人 id 一律 false。 */
export function definitionIsOwnedBy(db: MuvkaDb, providerId: string, userId: string): boolean {
  if (!isPersonalProviderId(providerId)) return false;
  const row = db
    .select({ userId: personalProviderDefinitions.userId })
    .from(personalProviderDefinitions)
    .where(eq(personalProviderDefinitions.id, providerId))
    .get();
  return row?.userId === userId;
}

/** 出站代理密码在密钥文件里的键；引用另带 revision（见 `networkSecretRef`）。 */
const OUTBOUND_PASSWORD_SECRET_KEY = "outbound-proxy/password";

/**
 * 保存出站网络设置（系统级单例，`settings` 表键 `outbound_network`）。
 *
 * 顺序：校验 → 比对 `expectedRevision`（行不存在或损坏时当前 revision 为 0）→ 写新密钥（新 ref，带 revision）
 * → 写设置行 → 清理旧 ref → 发布新配置。行写失败时旧 ref 未删，有效密码与行 revision 始终一致，孤儿由下次
 * 保存清掉。`password` 缺省、空串或掩码表示保留已存密码，`clearPassword` 显式清除且优先；
 * 模式不是 `custom` 且 `custom` 为 null 时保留已存的自定义字段，切回来不用重填。
 * 返回的视图永不含密码。
 */
export function saveOutboundNetworkSettings(
  db: MuvkaDb,
  input: OutboundNetworkSave,
  actorId: string,
): DomainResult<{ settings: OutboundNetworkView }> {
  const parsed = OutboundNetworkSaveSchema.safeParse(input);
  if (!parsed.success) {
    return domainFailure("invalid_input", "Invalid outbound network settings", {
      retryable: false,
      details: {
        fields: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          code: issue.message,
        })),
      },
    });
  }
  const draft = parsed.data;
  const current = readOutboundNetworkStored(db);
  const currentRevision = typeof current === "string" ? 0 : current.revision;
  if (draft.expectedRevision !== currentRevision) {
    return domainFailure(
      "version_conflict",
      "Outbound network settings changed after they were loaded",
      {
        retryable: true,
        details: { currentRevision },
      },
    );
  }

  const revision = currentRevision + 1;
  const existingCustom = typeof current === "string" ? null : current.custom;
  let custom: OutboundNetworkStored["custom"] = existingCustom;
  if (draft.custom) {
    let passwordRef = existingCustom?.passwordRef ?? null;
    const submitted = draft.custom.password;
    if (draft.clearPassword) passwordRef = null;
    else if (submitted !== undefined && submitted !== "" && submitted !== MASKED_VALUE) {
      passwordRef = networkSecretRef(OUTBOUND_PASSWORD_SECRET_KEY, revision);
      writeNetworkSecret(passwordRef, submitted);
    }
    custom = {
      scheme: draft.custom.scheme,
      host: draft.custom.host,
      port: draft.custom.port,
      username: draft.custom.username,
      passwordRef,
    };
  } else if (draft.clearPassword && existingCustom) {
    custom = { ...existingCustom, passwordRef: null };
  }

  const next: OutboundNetworkStored = {
    version: 1,
    mode: draft.mode,
    custom,
    bypass: draft.bypass.map((rule) => rule.trim()).filter((rule) => rule.length > 0),
    remoteMedia: draft.remoteMedia,
    revision,
    updatedAt: now(),
    updatedBy: actorId,
  };
  db.$client
    .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
    .run(OUTBOUND_NETWORK_SETTING_KEY, JSON.stringify(next));
  pruneNetworkSecrets(custom?.passwordRef ? [custom.passwordRef] : []);
  publishOutboundNetworkState(db);
  return domainSuccess({ settings: toOutboundNetworkView(next, custom?.passwordRef != null) });
}
