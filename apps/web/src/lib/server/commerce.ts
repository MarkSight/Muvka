/**
 * 平台积分账本与官方计费：套餐与单价配置、预占与结算凭证、管理调账与对账。
 *
 * 数据通道：worker 与 LLM 调用 → `withCreditCharge`/`reserveCredits` → `credit_ledger` 追加凭证 →
 * `balance` 求和得余额；配置存在 settings 的 `commerce.config.v1`。
 * 不变量：
 *   1. 账本只追加凭证，纠错写反向凭证（释放与补差），当前值 = 凭证聚合；不得改写或删除历史行
 *      （`packages/db/src/commerceSchema.ts` 的触发器会直接拒绝）。
 *   2. 金额单位是整数积分（平台零售标尺 1 积分 = $0.01）；`priceCents` 单位是美分；
 *      `SERVICE_UNITS` 是每个服务的计量单位。
 *   3. `withCreditCharge` 是官方调用的唯一扣分边界，其他入口不得自行扣分。
 *   4. 个人凭证调用与 admin 无限账号不扣平台积分；local/trial 发行拒绝官方计费调用。
 * @see docs/designs/2026-09-11-api-billing-roles.md（D-005、D-007、D-008）
 */

import { type MarkArtLandDb, eq, projects, settings, users } from "@markartland/db";
import { OpenAiImageRejectedError } from "@markartland/providers";
import { newId, now } from "@markartland/shared";
import { z } from "zod";
import { ComfySubmissionError, submissionFailureReleasesReservation } from "./comfySubmissionError";
import { isLocalEdition } from "./deployment";

/** 订阅等级；与安全角色 `users.role`（admin/user）是两套概念。 */
export const Tier = z.enum(["free", "plus", "pro", "ultra"]);
/** 计费服务种类；`SERVICE_UNITS` 以它为键。 */
export const Service = z.enum(["text", "image", "video", "tts"]);
/** 积分金额：非负整数，上限 10 亿（挡溢出与误填）。 */
const Amount = z.number().int().min(0).max(1_000_000_000);
const Plan = z.object({ priceCents: Amount, credits: Amount }).strict();
/**
 * 每个计费服务的计量单位（配置单价时用同一口径）：text 按 token、image 按张、video 按秒、tts 按字符。
 * `CommerceConfig` 会校验 tariff 的 `unit` 必须与 `kind` 匹配；`usage.ts` 的展示单位与此一致。
 */
export const SERVICE_UNITS = {
  text: "token",
  image: "image",
  video: "second",
  tts: "character",
} as const;
/**
 * 官方计费配置 schema（版本化后存在 settings）。
 *
 * `version` 每次发布新配置递增，`saveCommerceConfig` 要求恰好 +1；`plans` 是四档套餐的月价（美分）
 * 与额度（积分）；`tariffs` 是模型单价表，`creditsPerUnit` 单位是「积分/单位」。
 * 校验：同一 `providerId`+`model`+`kind` 不得重复，且 `unit` 必须等于该 kind 的单位。
 */
export const CommerceConfig = z
  .object({
    version: z.number().int().positive(),
    plans: z.object({ free: Plan, plus: Plan, pro: Plan, ultra: Plan }).strict(),
    tariffs: z
      .array(
        z
          .object({
            providerId: z.string().trim().min(1).max(128),
            model: z.string().trim().min(1).max(256),
            kind: Service,
            unit: z.enum(["token", "image", "second", "character"]),
            creditsPerUnit: z.number().finite().positive().max(1_000_000),
          })
          .strict(),
      )
      .max(2000),
  })
  .strict()
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    config.tariffs.forEach((row, index) => {
      const key = JSON.stringify([row.providerId, row.model, row.kind]);
      if (seen.has(key) || row.unit !== SERVICE_UNITS[row.kind])
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "invalid_tariff",
          path: ["tariffs", index],
        });
      seen.add(key);
    });
  });
/** 解析后的配置类型（`z.infer`），即存入 settings 的形状。 */
export type CommerceConfiguration = z.infer<typeof CommerceConfig>;
/**
 * 默认配置：四档套餐（$0/$20/$100/$200 对应 0/2000/10000/20000 积分），单价表为空。
 *
 * 空单价表意味着没有官方定价的模型会被预占拒绝（`price_unavailable`），这是刻意的默认：
 * 没配价就不生成。
 */
export const DEFAULT_COMMERCE_CONFIG: CommerceConfiguration = {
  version: 1,
  plans: {
    free: { priceCents: 0, credits: 0 },
    plus: { priceCents: 2000, credits: 2000 },
    pro: { priceCents: 10000, credits: 10000 },
    ultra: { priceCents: 20000, credits: 20000 },
  },
  tariffs: [],
};
/**
 * 外部集成的状态展示。`payments` 未配置；`serverConfigSync` 与 `officialProxy` 只是预留位，
 * 当前没有对应的远端端点，启动也不会去请求它们。
 */
export const COMMERCE_INTEGRATIONS = {
  payments: "not_configured",
  serverConfigSync: "reserved",
  officialProxy: "reserved",
} as const;
/** 公开契约新增客户端可依赖的字段时递增。 */
export const PUBLIC_CONTRACT_VERSION = 1;

/**
 * 版本化的公开目录契约：只含集成状态。
 *
 * `serverConfigSync` 在出现可信远端配置服务之前一直是 `reserved`；启动读本地持久化配置，
 * 永不请求未配置的端点。将来远端刷新失败时保留最近一次校验通过的配置继续服务——启动不得因为同步失败而失败。
 */
export function publicCommerceContract() {
  return { contractVersion: PUBLIC_CONTRACT_VERSION, integrations: { ...COMMERCE_INTEGRATIONS } };
}

/**
 * 计划中的支付集成：订单幂等键复用账本唯一 reference 的所有权，将来可信的 webhook 只需追加一行带这个
 * reference 的凭证即可发放积分，同一订单重复回放不会重复发放。
 *
 * 当前没有任何支付代码：没有按钮、没有 webhook、没有密钥下载，直到配置了支付服务商
 * （清偿条件见设计文档）。
 */
export function paymentOrderReference(orderId: string): string {
  return `payment_order:${orderId}`;
}
const CONFIG_KEY = "commerce.config.v1";
/** 读 settings 里的版本化配置；没有该行时返回默认配置，行内容损坏会抛 zod/JSON 错而不是静默降级。 */
export function commerceConfig(db: MarkArtLandDb): CommerceConfiguration {
  const row = db.select().from(settings).where(eq(settings.key, CONFIG_KEY)).get();
  return CommerceConfig.parse(row ? JSON.parse(row.value) : DEFAULT_COMMERCE_CONFIG);
}
/**
 * 保存新配置：版本必须恰好是当前版本 + 1，否则抛 `version_conflict`（乐观并发，不做字段合并）。
 * immediate 事务写入并返回解析后的配置。
 */
export function saveCommerceConfig(db: MarkArtLandDb, raw: unknown) {
  const value = CommerceConfig.parse(raw);
  return db.$client
    .transaction(() => {
      if (value.version !== commerceConfig(db).version + 1) throw new Error("version_conflict");
      db.insert(settings)
        .values({ key: CONFIG_KEY, value: JSON.stringify(value) })
        .onConflictDoUpdate({ target: settings.key, set: { value: JSON.stringify(value) } })
        .run();
      return value;
    })
    .immediate();
}
/**
 * `credit_ledger` 行（raw SQL 读，列名是 snake_case）。
 *
 * `delta` 单位积分：正数是入账与退回，负数是预占扣减；`reference` 唯一，是幂等键；
 * `metadata` 是 JSON 快照——预占行里存完整的 `Reservation`，结算按它复算。
 * `kind` 取值：`reserve`、`settle`、`release`、`uncertain`、`admin_adjustment`。
 */
export interface LedgerRow {
  id: string;
  user_id: string;
  delta: number;
  kind: string;
  reference: string;
  actor_id: string | null;
  reason: string;
  metadata: string;
  created_at: number;
}
/** 按唯一 reference 查一行凭证；查不到返回 `undefined`（不抛错）。 */
function receipt(db: MarkArtLandDb, reference: string): LedgerRow | undefined {
  return db.$client.prepare("SELECT * FROM credit_ledger WHERE reference=?").get(reference) as
    | LedgerRow
    | undefined;
}
/** 追加一行凭证，只写不查重；幂等由调用方负责（先 {@link receipt} 查再追加），`id`/`created_at` 在这里生成。 */
function append(db: MarkArtLandDb, row: Omit<LedgerRow, "id" | "created_at">) {
  db.$client
    .prepare(
      "INSERT INTO credit_ledger (id,user_id,delta,kind,reference,actor_id,reason,metadata,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .run(
      newId("crd"),
      row.user_id,
      row.delta,
      row.kind,
      row.reference,
      row.actor_id,
      row.reason,
      row.metadata,
      now(),
    );
}
/** 当前可用余额 = 该用户全部凭证的 `delta` 之和，单位积分；一行都没有时为 0。 */
export function balance(db: MarkArtLandDb, userId: string): number {
  return (
    db.$client
      .prepare("SELECT COALESCE(SUM(delta),0) AS total FROM credit_ledger WHERE user_id=?")
      .get(userId) as { total: number }
  ).total;
}
/**
 * 账户视图：余额、是否无限、订阅等级与到期时间。
 *
 * `unlimited` 只对非 local 发行的 admin 成立，是按角色算出来的能力，不落库（不存 Infinity）。
 * `tier` 在计划行缺失或已过期时降为 `free`，但已发余额保留——过期不退货；
 * `expires_at === null` 表示永不过期。用户不存在抛 `not_found`。
 */
export function accountCommerce(db: MarkArtLandDb, userId: string) {
  const user = db.select().from(users).where(eq(users.id, userId)).get();
  if (!user) throw new Error("not_found");
  const plan = db.$client
    .prepare("SELECT tier,expires_at FROM account_plans WHERE user_id=?")
    .get(userId) as { tier: z.infer<typeof Tier>; expires_at: number | null } | undefined;
  return {
    balance: balance(db, userId),
    unlimited: user.role === "admin" && !isLocalEdition(),
    tier: plan && (plan.expires_at === null || plan.expires_at > now()) ? plan.tier : "free",
    expiresAt: plan?.expires_at ?? null,
  };
}
/** 该用户最近的账本行，按 `created_at` 倒序、`id` 倒序，一页 50 条；`offset` 是分页游标。 */
export function accountLedger(db: MarkArtLandDb, userId: string, offset = 0) {
  return db.$client
    .prepare(
      "SELECT * FROM credit_ledger WHERE user_id=? ORDER BY created_at DESC,id DESC LIMIT 50 OFFSET ?",
    )
    .all(userId, offset) as LedgerRow[];
}
/**
 * 管理员调账输入：`targetBalance` 是调整后的目标余额（不是增量），单位积分；
 * `reason` 必填以便追溯；`requestId` 是幂等键，长度 8..128；`expiresAt` 为 `null` 表示不过期。
 */
export const AccountAdjustment = z
  .object({
    userId: z.string().min(1).max(128),
    tier: Tier,
    targetBalance: Amount,
    expiresAt: z.number().int().positive().nullable(),
    reason: z.string().trim().min(1).max(500),
    requestId: z.string().min(8).max(128),
  })
  .strict();
/**
 * 管理员调账：把指定用户的余额调到 `targetBalance`，同时把订阅计划设为输入的 tier 与 expiresAt。
 *
 * 幂等键是 `admin:<actorId>:<requestId>`：重复请求且 metadata 一致时直接返回当前账户视图，
 * metadata 不同抛 `idempotency_conflict`。写入的是差额凭证（目标值减当前聚合），历史不被改写；
 * 用户不存在由 `accountCommerce` 抛 `not_found`。
 */
export function adjustAccount(db: MarkArtLandDb, actorId: string, raw: unknown) {
  const input = AccountAdjustment.parse(raw);
  return db.$client
    .transaction(() => {
      const reference = `admin:${actorId}:${input.requestId}`;
      const previous = receipt(db, reference);
      const metadata = JSON.stringify(input);
      if (previous) {
        if (previous.metadata !== metadata) throw new Error("idempotency_conflict");
        return accountCommerce(db, input.userId);
      }
      accountCommerce(db, input.userId);
      append(db, {
        user_id: input.userId,
        delta: input.targetBalance - balance(db, input.userId),
        kind: "admin_adjustment",
        reference,
        actor_id: actorId,
        reason: input.reason,
        metadata,
      });
      db.$client
        .prepare(
          "INSERT INTO account_plans (user_id,tier,expires_at,updated_at) VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET tier=excluded.tier,expires_at=excluded.expires_at,updated_at=excluded.updated_at",
        )
        .run(input.userId, input.tier, input.expiresAt, now());
      return accountCommerce(db, input.userId);
    })
    .immediate();
}

/**
 * 一次官方调用的计费输入。
 *
 * `projectId` 用来解析账本 owner（项目所有者）；`requestId` 是调用级幂等键；
 * `maxUnits` 是本次的授权上限，单位是 `kind` 对应的单位（秒/张/字符/token）；`personal: true`
 * 表示走个人凭证、不扣平台积分；`taskId` 与 `configFingerprint` 供恢复与追踪，可选。
 */
const BillingRequest = z
  .object({
    projectId: z.string().min(1),
    providerId: z.string().min(1),
    model: z.string().min(1),
    kind: Service,
    personal: z.boolean(),
    requestId: z.string().min(1).max(256),
    maxUnits: z.number().finite().positive().max(1_000_000_000),
    taskId: z.string().optional(),
    configFingerprint: z.string().optional(),
  })
  .strict();
/** 计费输入的解析后类型（`z.infer`）。 */
export type BillingInput = z.infer<typeof BillingRequest>;
/**
 * 预占凭据（也存进凭证的 `metadata`）：`credits` 单位积分，是按授权上限向上取整后的额度；
 * `rate` 是预占时的单价（积分/单位），恢复结算按它复算，不重新报价；`version` 是当时的配置版本。
 */
export interface Reservation {
  userId: string;
  credits: number;
  rate: number;
  version: number;
  input: BillingInput;
}
/**
 * 预占积分：按配置单价对 `maxUnits` 报价并扣减余额，成功返回 {@link Reservation}。
 *
 * 返回 `null` 表示这次调用不扣平台积分（个人凭证或 admin 无限账号），不是失败。
 * 抛错语义：项目不存在或没有 owner → `billing_owner_missing`；local/trial 发行 →
 * `official_server_required`；该 provider+model+kind 没有单价 → `price_unavailable`；
 * 同一 `requestId` 已有预占 → `billing_request_pending`；报价超出上限 → `quote_too_large`；
 * 余额不足 → `insufficient_credits`。
 * 余额检查与追加凭证在同一个 immediate 事务里，防并发超支。
 */
export function reserveCredits(db: MarkArtLandDb, raw: BillingInput): Reservation | null {
  const input = BillingRequest.parse(raw);
  const userId = db.select().from(projects).where(eq(projects.id, input.projectId)).get()?.userId;
  if (!userId) throw new Error("billing_owner_missing");
  if (input.personal || accountCommerce(db, userId).unlimited) return null;
  if (isLocalEdition()) throw new Error("official_server_required");
  return db.$client
    .transaction(() => {
      const config = commerceConfig(db);
      const tariff = config.tariffs.find(
        (row) =>
          row.providerId === input.providerId &&
          row.model === input.model &&
          row.kind === input.kind,
      );
      if (!tariff) throw new Error("price_unavailable");
      const credits = Math.ceil(input.maxUnits * tariff.creditsPerUnit);
      if (!Number.isSafeInteger(credits) || credits > 1_000_000_000)
        throw new Error("quote_too_large");
      if (receipt(db, `${input.requestId}:reserve`)) throw new Error("billing_request_pending");
      if (balance(db, userId) < credits) throw new Error("insufficient_credits");
      const reservation = {
        userId,
        credits,
        rate: tariff.creditsPerUnit,
        version: config.version,
        input,
      };
      append(db, {
        user_id: userId,
        delta: -credits,
        kind: "reserve",
        reference: `${input.requestId}:reserve`,
        actor_id: userId,
        reason: input.kind,
        metadata: JSON.stringify(reservation),
      });
      return reservation;
    })
    .immediate();
}
/**
 * 结算一次预占：成功按实际用量扣、失败全额释放（`release`），多预占的部分由凭证退回。
 *
 * `units` 单位与预占时一致，必须是非负有限数；实扣 = `min(预占积分, ceil(units * rate))`，
 * `failed` 为真时实扣为 0。幂等键是 `<requestId>:settle`：重复调用 metadata 一致就直接返回，
 * 不一致抛 `idempotency_conflict`；预占行缺失或与传入的 `reservation` 不一致抛 `reservation_mismatch`
 * （防串单）。`reservation` 为 `null`（本来不扣分）时直接返回。管理员对账用 `reconciliation`
 * 传 actor 与理由，记进凭证。
 */
export function settleCredits(
  db: MarkArtLandDb,
  reservation: Reservation | null,
  units: number,
  failed = false,
  result?: string,
  reconciliation?: { actorId: string; reason: string },
) {
  if (!reservation) return;
  z.number().finite().nonnegative().parse(units);
  const actual = failed ? 0 : Math.min(reservation.credits, Math.ceil(units * reservation.rate));
  db.$client
    .transaction(() => {
      const reference = `${reservation.input.requestId}:settle`;
      const metadata = JSON.stringify({
        actual,
        units,
        failed,
        version: reservation.version,
        ...(result ? { result } : {}),
        ...(reconciliation ? { reconciliation } : {}),
      });
      const previous = receipt(db, reference);
      if (previous) {
        if (previous.metadata !== metadata) throw new Error("idempotency_conflict");
        return;
      }
      const original = receipt(db, `${reservation.input.requestId}:reserve`);
      if (!original || original.metadata !== JSON.stringify(reservation))
        throw new Error("reservation_mismatch");
      append(db, {
        user_id: reservation.userId,
        delta: reservation.credits - actual,
        kind: failed ? "release" : "settle",
        reference,
        actor_id: reconciliation?.actorId ?? reservation.userId,
        reason: reconciliation?.reason ?? reservation.input.kind,
        metadata,
      });
    })
    .immediate();
}
/**
 * 判断错误是不是「远端明确拒绝」——只有这种情况才允许把预占全额释放。
 *
 * 沿 `cause` 链查（带去重，防成环）：同步图片错误只在明确 4xx（408 除外）时释放，
 * `AsyncJobRejectedError` 沿用明确拒绝语义；状态码 4xx（408 超时除外）
 * 的 `AI_APICallError` 也算。`AsyncJobSubmissionUnknownError` 与超时、网络错误一律不算——结果不明，
 * 预占要留着等对账，不能当成没花钱。ComfyUI 提交失败只有「`/prompt` 尚未发出」（not_accepted，
 * 阶段为连接 / 上传）算明确未受理；maybe_accepted 与 rejected 都保持不释放。
 */
function confirmedRejection(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    // ComfyUI 提交失败只认阶段标记（`/prompt` 尚未发出才释放），外层分类即结论，不再沿 cause 往下找。
    if (current instanceof ComfySubmissionError)
      return submissionFailureReleasesReservation(current);
    const value = current as { name?: string; statusCode?: number; cause?: unknown };
    if (value.name === "AsyncJobSubmissionUnknownError") return false;
    if (current instanceof OpenAiImageRejectedError) {
      const status = current.httpStatus;
      return status !== undefined && status >= 400 && status < 500 && status !== 408;
    }
    if (value.name === "AsyncJobRejectedError") return true;
    if (
      value.name === "AI_APICallError" &&
      value.statusCode &&
      value.statusCode >= 400 &&
      value.statusCode < 500 &&
      value.statusCode !== 408
    )
      return true;
    current = value.cause;
  }
  return false;
}
/**
 * 官方调用的唯一扣分边界：预占 → 执行 `operation` → 按实际用量结算。
 *
 * 调用方必须传已解析的可信凭证信息，不得把客户端的计费标记当成事实。
 * 幂等重放：同一 `requestId` 已有预占且已成功结算时直接返回上次的 `result`；上次成功但没留下字符串结果，
 * 抛 `billing_request_completed`；已有预占但还没结算抛 `billing_request_pending`；上次是失败则把 requestId
 * 接上 `:retry` 重新预占，最多 20 次，超了抛 `billing_retry_limit`。
 * 用量未知（`actualUnits` 返回 `null`）时不伪造 0 消费的结算，而是追加一条 `uncertain` 凭证并保留预占，
 * 交给管理员对账。`operation` 抛错时：明确拒绝（见 {@link confirmedRejection}）全额释放；结果不明同样记
 * `uncertain` 并保留预占，然后把原错误抛给调用方。
 */
export async function withCreditCharge<T>(
  db: MarkArtLandDb,
  raw: BillingInput,
  operation: () => Promise<T>,
  actualUnits: (value: T) => number | null = () => raw.maxUnits,
): Promise<T> {
  let input = BillingRequest.parse(raw);
  for (let attempt = 0; attempt < 20; attempt++) {
    const previous = receipt(db, `${input.requestId}:reserve`);
    if (!previous) break;
    const reservation = JSON.parse(previous.metadata) as Reservation;
    if (JSON.stringify(reservation.input) !== JSON.stringify(input))
      throw new Error("idempotency_conflict");
    const settled = receipt(db, `${input.requestId}:settle`);
    if (!settled) throw new Error("billing_request_pending");
    const result = JSON.parse(settled.metadata) as { failed: boolean; result?: string };
    if (!result.failed) {
      if (result.result) return result.result as T;
      throw new Error("billing_request_completed");
    }
    input = { ...input, requestId: `${input.requestId}:retry` };
    if (attempt === 19) throw new Error("billing_retry_limit");
  }
  const reservation = reserveCredits(db, input);
  try {
    const result = await operation();
    const units = actualUnits(result);
    if (units === null) {
      if (!reservation) return result;
      // 成功但用量未知：不伪造 0 消费的结算，保留预占并打上标记等管理员对账。
      append(db, {
        user_id: reservation.userId,
        delta: 0,
        kind: "uncertain",
        reference: `${input.requestId}:uncertain`,
        actor_id: reservation.userId,
        reason: "usage_unknown",
        metadata: "{}",
      });
      return result;
    }
    settleCredits(db, reservation, units, false, typeof result === "string" ? result : undefined);
    return result;
  } catch (error) {
    if (reservation && !receipt(db, `${input.requestId}:settle`)) {
      if (confirmedRejection(error)) settleCredits(db, reservation, 0, true);
      else
        append(db, {
          user_id: reservation.userId,
          delta: 0,
          kind: "uncertain",
          reference: `${input.requestId}:uncertain`,
          actor_id: reservation.userId,
          reason: "provider_outcome_unknown",
          metadata: "{}",
        });
    }
    throw error;
  }
}
/**
 * 判断一条未结算预占现在能不能对账。
 *
 * 任务还在 pending/running/queued 时不许动——它随时可能正常结算；否则满足任一即可：已有
 * `:uncertain` 凭证、任务已 failed/cancelled、或预占已超过 24 小时（时间兜底，防任务行被清后永远卡住）。
 */
function canReconcile(db: MarkArtLandDb, row: LedgerRow): boolean {
  const reservation = JSON.parse(row.metadata) as Reservation;
  const task = reservation.input.taskId
    ? (db.$client.prepare("SELECT state FROM tasks WHERE id=?").get(reservation.input.taskId) as
        | { state: string }
        | undefined)
    : undefined;
  if (task && ["pending", "running", "queued"].includes(task.state)) return false;
  return (
    Boolean(receipt(db, `${reservation.input.requestId}:uncertain`)) ||
    (task && ["failed", "cancelled"].includes(task.state)) ||
    row.created_at < now() - 24 * 60 * 60 * 1000
  );
}
/**
 * 当前可对账的未结算预占：`kind='reserve'` 且没有对应的 `:settle` 行（拼 `:settle` 前先去掉
 * `:reserve` 这 8 个字符），最多查 500 条，再按 {@link canReconcile} 过滤。
 */
export function pendingReservations(db: MarkArtLandDb): LedgerRow[] {
  const rows = db.$client
    .prepare(
      "SELECT r.* FROM credit_ledger r LEFT JOIN credit_ledger s ON s.reference=substr(r.reference,1,length(r.reference)-8)||':settle' WHERE r.kind='reserve' AND s.id IS NULL ORDER BY r.created_at LIMIT 500",
    )
    .all() as LedgerRow[];
  return rows.filter((row) => canReconcile(db, row));
}
/** 管理员对账输入：`units` 是认定的实际用量（单位同预占），`failed` 为真则全额释放。 */
export const Reconciliation = z
  .object({
    reservationId: z.string().min(1).max(128),
    failed: z.boolean(),
    units: z.number().finite().nonnegative().max(1_000_000_000),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
/**
 * 管理员对一个未结算预占做最终结算：预占行不存在抛 `not_found`，仍不满足对账条件抛
 * `billing_request_active`；结算走 {@link settleCredits}，actor 与理由记进凭证。
 */
export function reconcileReservation(db: MarkArtLandDb, actorId: string, raw: unknown) {
  const input = Reconciliation.parse(raw);
  return db.$client
    .transaction(() => {
      const row = db.$client
        .prepare("SELECT * FROM credit_ledger WHERE id=? AND kind='reserve'")
        .get(input.reservationId) as LedgerRow | undefined;
      if (!row) throw new Error("not_found");
      if (!canReconcile(db, row)) throw new Error("billing_request_active");
      settleCredits(
        db,
        JSON.parse(row.metadata) as Reservation,
        input.units,
        input.failed,
        undefined,
        { actorId, reason: input.reason },
      );
    })
    .immediate();
}
/**
 * 远端恢复结算：按 `taskId` 找回原始预占，用原单价结算，不按当前价重新报价。
 *
 * 同一 task 匹配到多条未结算预占时抛 `ambiguous_recovery_charge`（不猜哪一条）；没有匹配则什么都不做。
 */
export function settleRecoveredMedia(
  db: MarkArtLandDb,
  taskId: string,
  result: string,
  units: number,
) {
  const rows = db.$client
    .prepare(
      "SELECT r.* FROM credit_ledger r LEFT JOIN credit_ledger s ON s.reference=substr(r.reference,1,length(r.reference)-8)||':settle' WHERE r.kind='reserve' AND s.id IS NULL AND json_extract(r.metadata,'$.input.taskId')=?",
    )
    .all(taskId) as LedgerRow[];
  if (rows.length > 1) throw new Error("ambiguous_recovery_charge");
  if (rows[0]) settleCredits(db, JSON.parse(rows[0].metadata) as Reservation, units, false, result);
}

/**
 * 按一个幂等计费 reference（逐镜头/逐请求）做恢复结算：用原始预占与原单价结算，绝不重新报价。
 *
 * 没预占过（个人或无限账号）或已经结算过的都是空操作。
 */
export function settleRecoveredRequest(
  db: MarkArtLandDb,
  requestId: string,
  result: string,
  units: number,
) {
  const row = receipt(db, `${requestId}:reserve`);
  if (!row || receipt(db, `${requestId}:settle`)) return;
  settleCredits(db, JSON.parse(row.metadata) as Reservation, units, false, result);
}
