/**
 * `@muvka/db` 的公共入口：转出 schema、连接、迁移与聚合函数。
 *
 * 后一行单独转出几个 drizzle 查询算子，让消费方不必直接依赖 drizzle-orm；
 * 需要别的算子时在这里补一行，而不是在 app 里 import 第三方包。
 */
export * from "./schema.js";
export * from "./approvalEvents.js";
export * from "./dataRoot.js";
export * from "./client.js";
export * from "./migrate.js";
export * from "./migrations.js";
export * from "./legacy.js";
export * from "./legacySchema.js";
export * from "./slice.js";
export { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
