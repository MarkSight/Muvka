/**
 * 命令层的公共契约：操作上下文、稳定错误码与 `DomainResult` 结果形状。
 *
 * 用途：`dataObjects/*` 的命令统一返回 `DomainResult`，路由与 worker 只看 `ok`、`code` 和
 * `changes`，不靠捕获异常判断业务失败。
 * 约定：`changes` 是项目版本投影的输入，构造时交给共享层的 `collectProjectChanges` 归一化
 * （按身份去重并保留首次出现顺序），所以命令重复上报同一条变更不会有副作用。
 * 边界：本文件只有类型与三个纯构造器，不碰数据库、不做 IO。被
 * `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描，
 * 注释里不得出现调用形态的表写入。
 */

import { type ProjectChange, collectProjectChanges } from "@muvka/shared";

/** 发起操作的类别，用于审计与策略判断。 */
export type OperationActor = "user" | "agent" | "worker" | "system";

/** 操作来源通道；与 {@link OperationActor} 正交，同一 actor 可能来自多个通道。 */
export type OperationSource = "api" | "agent_tool" | "canvas" | "task" | "recovery" | "maintenance";

/** 一次命令调用携带的上下文；命令靠它做项目隔离与乐观并发。 */
export interface OperationContext {
  /** 项目隔离键；项目内命令缺它就返回 `invalid_input`。 */
  projectId?: string;
  actor: OperationActor;
  source: OperationSource;
  /** 调用方自选的本次操作标识，用于日志与幂等排查。 */
  operationId: string;
  /** 乐观并发期望版本；给了就必须与库里当前版本相等，否则 `version_conflict`。 */
  expectedVersion?: number;
}

/**
 * 稳定错误码集合。调用方按 code 分支，不要去解析 `message`；
 * 新增 code 前先确认已有分支能处理，否则等于给出一个无人识别的失败。
 */
export type DomainErrorCode =
  | "invalid_input"
  | "not_found"
  | "invalid_relation"
  | "version_conflict"
  | "invalid_transition"
  | "already_exists"
  | "candidate_not_backfillable"
  | "continuity_unavailable"
  | "operation_failed"
  /** 骨架生成进行中，来源（项目行/章节/事件/骨架工作区）被锁，写入被拒（D-004）。 */
  | "skeleton_source_locked";

/** 成功结果；`version` 与 `reused` 只在调用方显式给出时存在。 */
export interface DomainSuccess<T> {
  ok: true;
  value: T;
  /** 本次涉及的项目变更，已按身份去重；由路由汇总成版本投影。 */
  changes: ProjectChange[];
  /** 写入后的对象版本；只读命令一般不给。 */
  version?: number;
  /** true 表示命中了已有数据、本次没有实际写入。 */
  reused?: boolean;
  /** 结构化补充信息；写入边界规范化资产引用后残留的问题放在 `mentionIssues`。 */
  details?: unknown;
}

/** 失败结果；不抛异常，靠 `ok: false` 与 `code` 传递。 */
export interface DomainFailure {
  ok: false;
  code: DomainErrorCode;
  message: string;
  /** 仅表示「原样重试可能成功」（如版本冲突）；校验类失败恒为 false。 */
  retryable: boolean;
  /** 结构化补充信息，形状由各 code 自定，调用方按需读取。 */
  details?: unknown;
}

/** 命令的统一返回类型；用 `ok` 判别成功与失败。 */
export type DomainResult<T> = DomainSuccess<T> | DomainFailure;

/**
 * 校验并归一化操作上下文。
 *
 * `operationId` 去空白后必须非空；`projectId` 一旦给出就不能是空白；`expectedVersion`
 * 一旦给出就不能是负数。违反时抛 `Error`：这些是调用方的编程错误，不走 `DomainFailure`。
 * 返回值里的 `operationId` 已去空白，其他字段原样保留。
 */
export function createOperationContext(input: OperationContext): OperationContext {
  const operationId = input.operationId.trim();
  if (!operationId) throw new Error("operationId must not be blank");
  if (input.projectId !== undefined && !input.projectId.trim()) {
    throw new Error("projectId must not be blank when provided");
  }
  if (input.expectedVersion !== undefined && input.expectedVersion < 0) {
    throw new Error("expectedVersion must be non-negative when provided");
  }
  return { ...input, operationId };
}

/**
 * 构造成功结果；`changes` 经 `collectProjectChanges` 按身份去重。
 * `version`/`reused`/`details` 只在显式给出时才写入对象，避免多出 `undefined` 键影响结果的相等比较。
 */
export function domainSuccess<T>(
  value: T,
  changes: ProjectChange[] = [],
  metadata: { version?: number; reused?: boolean; details?: unknown } = {},
): DomainSuccess<T> {
  return {
    ok: true,
    value,
    changes: collectProjectChanges(changes),
    ...(metadata.version === undefined ? {} : { version: metadata.version }),
    ...(metadata.reused === undefined ? {} : { reused: metadata.reused }),
    ...(metadata.details === undefined ? {} : { details: metadata.details }),
  };
}

/**
 * 构造失败结果；`retryable` 缺省 false，只有调用方确认「原样重试可能成功」时才置 true。
 * `details` 同样只在给出时写入。
 */
export function domainFailure(
  code: DomainErrorCode,
  message: string,
  options: { retryable?: boolean; details?: unknown } = {},
): DomainFailure {
  return {
    ok: false,
    code,
    message,
    retryable: options.retryable ?? false,
    ...(options.details === undefined ? {} : { details: options.details }),
  };
}
