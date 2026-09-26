/** 埋点模式：`off` 关闭采集；`local` 只写本地库；`otlp` 目前同样只走本地，不发网络请求。 */
export type TelemetryMode = "off" | "local" | "otlp";

/** 埋点配置；两个 record 开关是预留位，当前恒为 false。 */
export interface TelemetryConfig {
  mode: TelemetryMode;
  /** 预留：当前实现固定不记录输入原文。 */
  recordInputs: false;
  /** 预留：当前实现固定不记录输出原文。 */
  recordOutputs: false;
}

/**
 * 从环境变量解析埋点配置：`MARKARTLAND_TELEMETRY` 只认 `off`/`local`/`otlp`，缺省与非法值都回落
 * `local`（不静默关闭采集）。`recordInputs`/`recordOutputs` 恒为 false——本地 owner 不采集提示词与
 * 输出正文，环境变量不会改变这一点（见 docs/designs/2026-07-04-ai-sdk-7-telemetry-owner-design.md）。
 */
export function telemetryConfigFromEnv(env: NodeJS.ProcessEnv = process.env): TelemetryConfig {
  const rawMode = (env.MARKARTLAND_TELEMETRY ?? "local").toLowerCase();
  const mode: TelemetryMode =
    rawMode === "off" || rawMode === "local" || rawMode === "otlp" ? rawMode : "local";
  return {
    mode,
    // 保留字段名给后续服务端可观测能力，但本地 owner 不允许采集提示词/输出正文
    recordInputs: false,
    recordOutputs: false,
  };
}
