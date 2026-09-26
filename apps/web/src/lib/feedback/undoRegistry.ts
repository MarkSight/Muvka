/**
 * 撤销命令注册表：业务方登记一个命名命令，用户点撤销时按 id 单次消费执行。
 *
 * 数据通道：业务方 `registerUndoAction` 登记 → 反馈条的撤销按钮 → `runUndoAction(id)`。
 * 边界：与业务无关——零快照、零 diff、零并发控制；撤销到底成没成由命令自己的 `execute` 回答。
 * 不变量：
 *   1. id 在表内唯一，重复注册直接抛错，不覆盖旧命令。
 *   2. 单次消费：`runUndoAction` 先把命令摘出表再执行，所以同一 id 第二次调用必得 `not_found`
 *      （用户延迟点击、连点两次都走这条路径）。
 *   3. 注册时就拒绝已过期的 `expiresAt`；执行前再查一次，过期返回 `expired`。
 *   4. `runUndoAction` 永不抛错，`execute` 抛出的异常收敛成 `execute_threw`。
 * 设计来源：`docs/designs/2026-08-12-交互反馈与撤销原语.md` D-016/D-017/D-018；
 * `resetUndoRegistry` 只给测试用。
 */

/** 一条可撤销命令。 */
export interface UndoCommand {
  /** 注册表内唯一的 id；撤销按钮与命令靠它对应。 */
  id: string;
  /** 调用方自用的命名空间标签，本模块不解释含义。 */
  scope: string;
  /** 已本地化的动作名，供调用方自己的 UI 使用，本模块不渲染。 */
  label: string;
  /** 执行撤销。业务失败用 `{ ok: false, reason }` 表达；抛异常会被收敛成 `execute_threw`。 */
  execute: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  /** 过期时刻，epoch ms；缺省表示不会过期，直到被执行或显式注销。 */
  expiresAt?: number;
}

/** 撤销执行结果；`reason` 是业务失败原因或注册表的三个 code。 */
export type UndoRunResult =
  | { ok: true }
  | { ok: false; reason: string }
  | { ok: false; reason: "not_found" | "expired" | "execute_threw" };

const commands = new Map<string, UndoCommand>();

/**
 * 注册一条撤销命令，返回注销函数。
 *
 * 重复 id 或 `expiresAt` 已是过去时间都抛错——这两种都是调用方 bug，注册表不替它兜底。
 * 返回的注销函数按 id 删除，不校验是不是自己那条：命令被消费后若又注册了同 id 的新命令，
 * 旧注销函数会误删新的那条，所以只应对「仍在表里」的命令调用它。
 */
export function registerUndoAction(command: UndoCommand): () => void {
  if (commands.has(command.id)) {
    throw new Error(`undo action already registered: ${command.id}`);
  }
  if (command.expiresAt !== undefined && command.expiresAt <= Date.now()) {
    throw new Error(`undo action is already expired: ${command.id}`);
  }
  commands.set(command.id, command);
  return () => commands.delete(command.id);
}

/** 命令是否还在表里（还没被执行或注销）。 */
export function hasUndoAction(id: string) {
  return commands.has(id);
}

/**
 * 消费并执行一条撤销命令。
 *
 * 先摘出表再执行，所以无论成功失败都不会有第二次执行；返回值区分 `not_found`（没注册过或已被消费）、
 * `expired`（执行时已过期）、`execute_threw`（命令内部抛异常）与命令自己返回的业务失败。
 * 业务失败后不能拿同一个 id 重试，调用方要重新注册一条新命令。
 */
export async function runUndoAction(id: string): Promise<UndoRunResult> {
  const command = commands.get(id);
  if (!command) return { ok: false, reason: "not_found" };
  commands.delete(id);
  if (command.expiresAt !== undefined && command.expiresAt <= Date.now()) {
    return { ok: false, reason: "expired" };
  }
  try {
    return await command.execute();
  } catch {
    return { ok: false, reason: "execute_threw" };
  }
}

/** 清空注册表；只给测试用，运行时不调用（命令是标签页内的模块级单例）。 */
export function resetUndoRegistry() {
  commands.clear();
}
