/**
 * 自动生产策略的门面：调用方可省略 db（默认进程单例），真正实现在 `automationPolicyStore.ts`。
 *
 * 数据通道：设置页 / `/api/settings/automation` / 生成入口 / worker → 本模块 → `settings`；
 * 判据本身是 `@muvka/shared` 的纯函数，本模块只负责取默认 db。
 * 边界：不是项目级配置，所有项目共用一份（与 `agentSettings` 同口径）；写入是同步读-改-写。
 * 为什么拆文件：`automationPolicyStore.ts` 不依赖 `./context`；被 `promoClipPipeline` 间接引用的
 * `deliveryGateAssertion` 必须 import store，否则形成模块循环（见 store 文件头）。本门面只给
 * route / 设置页 / 测试等「已经处在 context 可用路径上」的调用方使用。
 * 不变量（复用 store）：默认自动生产；坏数据回退逐项人工确认；写回完整 schema。
 */

import type { MuvkaDb } from "@muvka/db";
import type { AutomationGates, AutomationPolicy } from "@muvka/shared";
import type { AutomationPolicyPatch, AutomationPolicyView } from "./automationPolicyStore";
import {
  automationActive as storeAutomationActive,
  automationGateActive as storeAutomationGateActive,
  automationPolicyView as storeAutomationPolicyView,
  readAutomationPolicy as storeReadAutomationPolicy,
  writeAutomationPolicy as storeWriteAutomationPolicy,
} from "./automationPolicyStore";
import { serverContext } from "./context";

export type {
  AutomationPolicyPatch,
  AutomationPolicyView,
} from "./automationPolicyStore";

/** 读当前策略（默认进程单例 db）。见 `automationPolicyStore.readAutomationPolicy`。 */
export function readAutomationPolicy(db: MuvkaDb = serverContext().db): AutomationPolicy {
  return storeReadAutomationPolicy(db);
}

/** 写回策略（默认进程单例 db）。见 `automationPolicyStore.writeAutomationPolicy`。 */
export function writeAutomationPolicy(
  patch: AutomationPolicyPatch,
  db: MuvkaDb = serverContext().db,
): AutomationPolicy {
  return storeWriteAutomationPolicy(patch, db);
}

/** 单门是否自动（默认进程单例 db）。 */
export function automationGateActive(
  gate: keyof AutomationGates,
  db: MuvkaDb = serverContext().db,
): boolean {
  return storeAutomationGateActive(gate, db);
}

/** 总开关是否为自动生产（默认进程单例 db）。 */
export function automationActive(db: MuvkaDb = serverContext().db): boolean {
  return storeAutomationActive(db);
}

/** 设置页只读视图（默认进程单例 db）。 */
export function automationPolicyView(db: MuvkaDb = serverContext().db): AutomationPolicyView {
  return storeAutomationPolicyView(db);
}

/**
 * 保持与 shared 同名类型可见：设置页/路由从门面 import 时不必同时知道 store 存在。
 * 这些是纯类型别名，不产生运行时 import。
 */
export type { AutomationGateMode, AutomationGates, AutomationMode } from "@muvka/shared";
