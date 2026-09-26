/**
 * 运行预算账本的命令入口：授权、预留、结算、释放、纠正都以不可变凭证落库，余额由凭证聚合得出。
 *
 * 数据通道：调用方（worker / HTTP 适配层）→ 本模块 → `appendProductionBudgetEvent` 写入
 * `productionBudgetEvents`（该表 `writePolicy: append_only`）→ `applyBudgetEvents` 折叠成
 * `BudgetView` 供读取方使用。用量表仍是观测日志，本模块不碰它。
 * 不变量：
 *   1. 同一个 `eventKey` 只有正文完全一致才算重放（返回 `reused`）；正文不同是
 *      `version_conflict`，绝不覆盖旧凭证。
 *   2. 预留必须有已持久化的授权凭证；调用方可以要求更窄的上限，但不能把已持久化的授权放大。
 *   3. 金额单位一律是货币最小单位（如 CNY 的「分」），`"unknown"` 与 0 是两回事，不得互相替代。
 * 隔离：每个命令先按 `context.projectId` 校验 `runId` 归属，跨项目的运行一律按 `not_found` 处理，
 * 不区分「不存在」与「不属于本项目」。
 */

import {
  type DbTransaction,
  type MarkArtLandDb,
  productionBudgetEvents,
  productionRuns,
} from "@markartland/db";
import {
  type BudgetAmount,
  type BudgetEvent,
  type BudgetView,
  applyBudgetEvents,
  checkBudgetHardCap,
} from "@markartland/shared";
import { now } from "@markartland/shared";
import { and, eq, sql } from "drizzle-orm";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { appendProductionBudgetEvent } from "./dataObjects/productionRunCommands";

/** 所有预算命令共用的入参字段。 */
export interface BudgetCommandBase {
  /** 运行 id；必须属于 `context.projectId`。 */
  runId: string;
  /** 幂等去重键；同键同正文按重放处理，同键不同正文拒绝。 */
  eventKey: string;
  /** 关联的操作键；授权凭证不绑操作，其余类型必填（见 {@link validateBase}）。 */
  operationKey?: string | null;
  /** 尝试序号，从 1 起的正整数；授权凭证不绑尝试。 */
  attempt?: number | null;
  /** 货币代码，3～8 个字符；入库前 trim 并转大写。 */
  currency: string;
  /** 金额，货币最小单位（分）的非负整数，或 `"unknown"`；未知金额不能当 0 用。 */
  amount: BudgetAmount;
  /** 报价版本，用于追溯金额来自哪次询价，可为 `null`。 */
  quoteVersion?: string | null;
  /** 外部来源标识（如 provider 侧单据号），可为 `null`。 */
  sourceId?: string | null;
  /** 本次命令自带的上限，货币最小单位；`null` 表示用已持久化的授权额当边界。 */
  hardCapMinor?: number | null;
  /** 请求标识，透传给命令回执，便于对账，可为 `null`。 */
  requestId?: string | null;
}

/** 授权：给这次运行定一个可花的额度，本身不占额度。 */
export interface AuthorizeBudgetInput extends BudgetCommandBase {
  operationKey?: null;
  attempt?: null;
}

/** 预留：按操作占用额度，等待结算；必须先有授权凭证。 */
export interface ReserveBudgetInput extends BudgetCommandBase {
  operationKey: string;
  attempt: number;
}

/** 结算：把预留转为实扣，金额以 provider 实际用量为准。 */
export interface SettleBudgetInput extends BudgetCommandBase {
  operationKey: string;
  attempt: number;
}

/** 释放：把没花掉的预留还回可用额度。 */
export interface ReleaseBudgetInput extends BudgetCommandBase {
  operationKey: string;
  attempt: number;
}

/** 纠正：追加一条反向凭证；金额与身份完全照抄被纠正的那条。 */
export interface ReverseBudgetInput {
  runId: string;
  /** 纠正凭证自己的幂等键。 */
  eventKey: string;
  /** 被纠正凭证的 `eventKey`。 */
  reversalOf: string;
  requestId?: string | null;
}

/** 命令结果：本次落库（或命中的重放）凭证，加折叠后的当前视图。 */
export interface BudgetCommandResult {
  event: BudgetEvent;
  view: BudgetView;
  /** 为真表示命中了已有同键同正文凭证，本次没有新增行。 */
  reused?: boolean;
}

/** 非空字符串校验：`trim` 后还有内容才算填了。 */
function validText(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * 把账本行转成契约事件。
 * `amountUnknown` 为真时金额给 `"unknown"`，否则取 `amountMinor ?? 0`；`createdAtMs` 取
 * `createdAt`（单位 ms）。
 */
function eventToContract(row: typeof productionBudgetEvents.$inferSelect): BudgetEvent {
  return {
    eventKey: row.eventKey,
    runId: row.runId,
    operationKey: row.operationKey,
    attempt: row.attempt,
    type: row.type as BudgetEvent["type"],
    currency: row.currency,
    amount: row.amountUnknown ? "unknown" : (row.amountMinor ?? 0),
    quoteVersion: row.quoteVersion,
    sourceId: row.sourceId,
    reversalOf: row.reversalOf,
    createdAtMs: row.createdAt,
  };
}

/**
 * 按 `context.projectId` 取运行并校验归属。
 *
 * `context.projectId` 缺失返回 `invalid_input`；运行不存在或属于别的项目统一返回 `not_found`，
 * 避免用错误码泄露跨项目运行是否存在。
 */
function ownedRun(db: MarkArtLandDb | DbTransaction, context: OperationContext, runId: string) {
  const projectId = context.projectId?.trim();
  if (!projectId)
    return { error: domainFailure("invalid_input", "projectId is required") } as const;
  const run = db
    .select()
    .from(productionRuns)
    .where(and(eq(productionRuns.id, runId), eq(productionRuns.projectId, projectId)))
    .get();
  if (!run) return { error: domainFailure("not_found", "run not found") } as const;
  return { run } as const;
}

/**
 * 读出一次运行的全部凭证并转成契约事件，按记账顺序返回。
 *
 * 排序键必须是 `createdAt`（毫秒精度）加 `rowid`：事件 id 是随机的，只按时间戳排会让同毫秒的
 * 两条凭证在重启后换序，算出不同余额。SQLite 的 `rowid` 才是这张普通 rowid 表的持久插入顺序，
 * 只用它兜底；折叠算法仍然只有一个，即 `applyBudgetEvents`。
 */
function readEvents(db: MarkArtLandDb | DbTransaction, runId: string): BudgetEvent[] {
  return db
    .select({
      row: productionBudgetEvents,
      insertionOrder: sql<number>`rowid`,
    })
    .from(productionBudgetEvents)
    .where(eq(productionBudgetEvents.runId, runId))
    .all()
    .sort((a, b) => a.row.createdAt - b.row.createdAt || a.insertionOrder - b.insertionOrder)
    .map(({ row }) => eventToContract(row));
}

/** 逐字段比对已存在的凭证与本次入参正文是否一致；`currency` 先统一 trim + 大写再比。 */
function bodyMatches(
  row: typeof productionBudgetEvents.$inferSelect,
  input: {
    runId: string;
    operationKey?: string | null;
    attempt?: number | null;
    type: BudgetEvent["type"];
    currency: string;
    amount: BudgetAmount;
    quoteVersion?: string | null;
    sourceId?: string | null;
    reversalOf?: string | null;
  },
): boolean {
  return (
    row.runId === input.runId &&
    row.operationKey === (input.operationKey ?? null) &&
    row.attempt === (input.attempt ?? null) &&
    row.type === input.type &&
    row.currency === input.currency.trim().toUpperCase() &&
    (row.amountUnknown ? "unknown" : (row.amountMinor ?? 0)) === input.amount &&
    row.quoteVersion === (input.quoteVersion ?? null) &&
    row.sourceId === (input.sourceId ?? null) &&
    row.reversalOf === (input.reversalOf ?? null)
  );
}

/**
 * 校验命令公共字段：`runId`/`eventKey`/`currency` 非空，金额是「非负整数或 unknown」，
 * `hardCapMinor` 是非负整数或 null，`currency` 长度 3～8，`attempt` 是正整数；
 * 非授权类型的凭证必须带 `operationKey`。返回失败即拒绝落库。
 */
function validateBase(
  input: BudgetCommandBase,
  type: BudgetEvent["type"],
): DomainResult<BudgetCommandBase> {
  if (!validText(input.runId) || !validText(input.eventKey) || !validText(input.currency)) {
    return domainFailure("invalid_input", "runId, eventKey and currency are required");
  }
  if (!Number.isInteger(input.amount) && input.amount !== "unknown") {
    return domainFailure("invalid_input", "amount must be a non-negative integer or unknown");
  }
  if (typeof input.amount === "number" && input.amount < 0) {
    return domainFailure("invalid_input", "amount must be non-negative");
  }
  if (
    input.hardCapMinor !== undefined &&
    input.hardCapMinor !== null &&
    (!Number.isInteger(input.hardCapMinor) || input.hardCapMinor < 0)
  ) {
    return domainFailure("invalid_input", "hardCapMinor must be a non-negative integer or null");
  }
  if (input.currency.trim().length < 3 || input.currency.trim().length > 8) {
    return domainFailure("invalid_input", "currency must be a 3–8 character code");
  }
  if (
    input.attempt !== undefined &&
    input.attempt !== null &&
    (!Number.isInteger(input.attempt) || input.attempt < 1)
  ) {
    return domainFailure("invalid_input", "attempt must be a positive integer");
  }
  if (type !== "authorization" && !validText(input.operationKey)) {
    return domainFailure("invalid_input", "operationKey is required for operation budget events");
  }
  return domainSuccess(input);
}

/**
 * 用刚写入的凭证重新折叠出视图并组装结果。
 * `reused` 在 `value` 与结果的顶层各放一份：读 value 的调用方和读结果的适配层都能看到。
 */
function budgetResult(
  db: MarkArtLandDb,
  runId: string,
  event: BudgetEvent,
  reused = false,
): DomainResult<BudgetCommandResult> {
  return domainSuccess({ event, view: applyBudgetEvents(readEvents(db, runId)), reused }, [], {
    reused,
  });
}

/**
 * 各类预算命令的共同实现：校验归属与入参后，在同一个事务里完成「查重 → 折叠 → 校验 → 写入」。
 *
 * 事务是必需的：没有它，两个不同的预留键可以先后通过同一次授权检查，把额度卖超。
 * 检查顺序：同键重放（正文一致才算重放）→ 预留必须有已持久化授权 → 上限只能收窄 →
 * 折叠后校验硬上限（未知金额配上限会得到 `recoverable` 的暂停，超限是不可重试的拒绝）→
 * 预留加实扣不得超过授权额。写入后回读比对，防止并发把同一个 `eventKey` 写成别的正文。
 */
function appendBudgetEvent(
  db: MarkArtLandDb,
  context: OperationContext,
  type: BudgetEvent["type"],
  input: BudgetCommandBase,
): DomainResult<BudgetCommandResult> {
  const runCheck = ownedRun(db, context, input.runId);
  if (runCheck.error !== undefined) return runCheck.error;
  const valid = validateBase(input, type);
  if (!valid.ok) return valid;

  type CommitResult =
    | { event: BudgetEvent; reused: boolean }
    | { failure: ReturnType<typeof domainFailure> };
  // 折叠与不可变插入共用一个 SQLite 事务；见上方函数注释。
  const committed = db.transaction((tx): CommitResult => {
    const txDb = tx;
    const existing = txDb
      .select()
      .from(productionBudgetEvents)
      .where(eq(productionBudgetEvents.eventKey, input.eventKey))
      .get();
    if (existing) {
      if (!bodyMatches(existing, { ...input, type })) {
        return {
          failure: domainFailure(
            "version_conflict",
            "eventKey already identifies different budget facts",
            {
              retryable: false,
              details: { eventKey: input.eventKey },
            },
          ),
        };
      }
      return { event: eventToContract(existing), reused: true };
    }

    const prior = readEvents(txDb, input.runId);
    const nextEvent: BudgetEvent = {
      eventKey: input.eventKey,
      runId: input.runId,
      operationKey: input.operationKey ?? null,
      attempt: input.attempt ?? null,
      type,
      currency: input.currency.trim().toUpperCase(),
      amount: input.amount,
      quoteVersion: input.quoteVersion ?? null,
      sourceId: input.sourceId ?? null,
      reversalOf: null,
      createdAtMs: now(),
    };
    const prospective = applyBudgetEvents([...prior, nextEvent]);
    const hasPersistentAuthorization = prior.some(
      (event) => event.type === "authorization" && event.reversalOf === null,
    );
    // 没授权就不能占用额度，否则预留会凭空造出可用余额。
    if (type === "reservation" && !hasPersistentAuthorization) {
      return {
        failure: domainFailure(
          "invalid_transition",
          "reservation requires a persisted budget authorization",
          {
            retryable: false,
            details: { reason: "authorization_required" },
          },
        ),
      };
    }
    // 调用方可以要更窄的上限，但不能把已持久化的授权放大。省略上限时以授权额本身为边界，
    // 所以「不传上限」不可能把无授权的预留变成可花的钱。
    const persistedCap = prospective.authorizationMinor;
    if (
      input.hardCapMinor !== undefined &&
      input.hardCapMinor !== null &&
      persistedCap !== null &&
      input.hardCapMinor > persistedCap
    ) {
      return {
        failure: domainFailure(
          "invalid_transition",
          "requested hard cap exceeds persisted authorization",
          {
            retryable: false,
            details: { hardCapMinor: input.hardCapMinor, authorizationMinor: persistedCap },
          },
        ),
      };
    }
    const effectiveHardCap = input.hardCapMinor ?? persistedCap;
    if (effectiveHardCap !== null) {
      const cap = checkBudgetHardCap({ view: prospective, hardCapMinor: effectiveHardCap });
      if (!cap.ok) {
        // 超限不可重试；金额未知配上限是 recoverable，交给上层暂停并询问。
        return {
          failure: domainFailure("invalid_transition", cap.message, {
            retryable: cap.recoverable,
            details: { reason: cap.code, ...(typeof cap.details === "object" ? cap.details : {}) },
          }),
        };
      }
    }
    // 未知金额下不比较总额：拿未知当 0 会放行一笔实际超出授权的预留。
    if (
      type === "reservation" &&
      prospective.authorizationMinor !== null &&
      !prospective.hasUnknownAmount
    ) {
      const committedAmount = prospective.reservedMinor + prospective.actualMinor;
      if (committedAmount > prospective.authorizationMinor) {
        return {
          failure: domainFailure(
            "invalid_transition",
            "reservation exceeds the authorized budget",
            {
              retryable: false,
              details: {
                committed: committedAmount,
                authorizationMinor: prospective.authorizationMinor,
              },
            },
          ),
        };
      }
    }

    const inserted = appendProductionBudgetEvent(txDb, {
      projectId: runCheck.run.projectId,
      event: nextEvent,
    });
    const stored = txDb
      .select()
      .from(productionBudgetEvents)
      .where(eq(productionBudgetEvents.eventKey, nextEvent.eventKey))
      .get();
    if (!stored) {
      return { failure: domainFailure("operation_failed", "budget voucher was not persisted") };
    }
    // 并发下同一 eventKey 可能被别人先写成别的正文，回读比对后再报重放/冲突。
    if (!bodyMatches(stored, nextEvent)) {
      return {
        failure: domainFailure(
          "version_conflict",
          "eventKey was concurrently assigned different budget facts",
        ),
      };
    }
    return { event: eventToContract(stored), reused: !inserted };
  });
  if ("failure" in committed) return committed.failure;
  return budgetResult(db, input.runId, committed.event, committed.reused);
}

/**
 * 登记这次运行的预算授权，作为后续预留的上界；授权本身不占用额度。
 * 同 `eventKey` 重放时返回原凭证与 `reused: true`。
 */
export function authorizeBudget(
  db: MarkArtLandDb,
  context: OperationContext,
  input: AuthorizeBudgetInput,
): DomainResult<BudgetCommandResult> {
  return appendBudgetEvent(db, context, "authorization", input);
}

/**
 * 为某个操作的某次尝试预留额度。必须已有授权凭证，且预留加实扣不得超过授权额；
 * 同键重放不会重复占用。
 */
export function reserveBudget(
  db: MarkArtLandDb,
  context: OperationContext,
  input: ReserveBudgetInput,
): DomainResult<BudgetCommandResult> {
  return appendBudgetEvent(db, context, "reservation", input);
}

/**
 * 结算某个操作某次尝试的实扣金额，从对应预留里抵扣；金额以 provider 实际用量为准。
 * 同键重放不会重复扣。
 */
export function settleBudget(
  db: MarkArtLandDb,
  context: OperationContext,
  input: SettleBudgetInput,
): DomainResult<BudgetCommandResult> {
  return appendBudgetEvent(db, context, "actual", input);
}

/** 释放没花掉的预留，把额度还给可用余额；同键重放不会重复释放。 */
export function releaseBudget(
  db: MarkArtLandDb,
  context: OperationContext,
  input: ReleaseBudgetInput,
): DomainResult<BudgetCommandResult> {
  return appendBudgetEvent(db, context, "release", input);
}

/**
 * 追加一条纠正凭证，金额、操作键、尝试号、货币都照抄被纠正的原凭证——历史凭证不原地修改。
 *
 * 原凭证必须同属这次运行，否则 `not_found`；同 `eventKey` 且指向同一原凭证视为重放，
 * 指向别处则 `version_conflict`。纠正只追加一次，需要反向修正就再纠正纠正项。
 */
export function reverseBudget(
  db: MarkArtLandDb,
  context: OperationContext,
  input: ReverseBudgetInput,
): DomainResult<BudgetCommandResult> {
  const runCheck = ownedRun(db, context, input.runId);
  if (runCheck.error !== undefined) return runCheck.error;
  if (!validText(input.eventKey) || !validText(input.reversalOf)) {
    return domainFailure("invalid_input", "eventKey and reversalOf are required");
  }
  const original = db
    .select()
    .from(productionBudgetEvents)
    .where(
      and(
        eq(productionBudgetEvents.runId, input.runId),
        eq(productionBudgetEvents.eventKey, input.reversalOf),
      ),
    )
    .get();
  if (!original) return domainFailure("not_found", "budget voucher to reverse was not found");
  const existing = db
    .select()
    .from(productionBudgetEvents)
    .where(eq(productionBudgetEvents.eventKey, input.eventKey))
    .get();
  if (existing) {
    if (existing.reversalOf !== input.reversalOf || existing.type !== "correction") {
      return domainFailure(
        "version_conflict",
        "correction eventKey already identifies different facts",
      );
    }
    return budgetResult(db, input.runId, eventToContract(existing), true);
  }
  const event: BudgetEvent = {
    eventKey: input.eventKey,
    runId: input.runId,
    operationKey: original.operationKey,
    attempt: original.attempt,
    type: "correction",
    currency: original.currency,
    amount: original.amountUnknown ? "unknown" : (original.amountMinor ?? 0),
    quoteVersion: original.quoteVersion,
    sourceId: original.sourceId,
    reversalOf: original.eventKey,
    createdAtMs: now(),
  };
  const inserted = appendProductionBudgetEvent(db, { projectId: runCheck.run.projectId, event });
  const stored = db
    .select()
    .from(productionBudgetEvents)
    .where(eq(productionBudgetEvents.eventKey, event.eventKey))
    .get();
  if (!stored) return domainFailure("operation_failed", "budget correction was not persisted");
  return budgetResult(db, input.runId, eventToContract(stored), !inserted);
}

/**
 * 汇总这次运行当前的可用额度，单位是货币最小单位。
 *
 * `availableMinor` = 授权额 − 未结预留 − 已实扣，下限取 0；出现未知金额或还没有授权凭证时返回
 * `null`（表示「算不出来」，不是「余额为 0」），此时 `view.hasUnknownAmount` 在未知金额这一种
 * 情形下为 true。
 */
export function availableBudget(
  db: MarkArtLandDb,
  context: OperationContext,
  runId: string,
): DomainResult<{ view: BudgetView; availableMinor: number | null }> {
  const runCheck = ownedRun(db, context, runId);
  if (runCheck.error !== undefined) return runCheck.error;
  const view = applyBudgetEvents(readEvents(db, runId));
  const availableMinor =
    view.hasUnknownAmount || view.authorizationMinor === null
      ? null
      : Math.max(0, view.authorizationMinor - view.reservedMinor - view.actualMinor);
  return domainSuccess({ view, availableMinor });
}

export { applyBudgetEvents };
