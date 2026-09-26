/**
 * `scripts/trial-policy.mjs` 的类型声明，声明试用判定的导出形状。
 *
 * 运行实现与截止日语义见 `.mjs`；这里只描述契约，不含判定逻辑。
 */

/** 构建期注入的打包版标记值；`shouldEnforceTrial` 用它判断是否启用试用限制。 */
export const TRIAL_EDITION: "trial";
/** 试用失败的稳定错误码：便携启动器按 `[code] message` 打进启动日志，测试按字面量断言。 */
export const TRIAL_ERROR_CODES: Readonly<{
  expired: "TRIAL_EXPIRED";
  clockInvalid: "TRIAL_CLOCK_INVALID";
  stateInvalid: "TRIAL_STATE_INVALID";
}>;

/**
 * 判断这次构建是否要做试用限制。
 *
 * `edition` 缺省读构建期注入的版本标记；只有等于 `TRIAL_EDITION` 的打包版受限，开发与服务器部署不受限。
 */
export function shouldEnforceTrial(edition?: string): boolean;
/**
 * 按本机本地时间判断试用是否仍在有效期内。
 *
 * 逐级比较年、月、日：早于最后可用日期通过，晚于则过期，相等也通过（有效期含最后一天整天）。
 * `now` 不是有效 `Date` 时按时钟异常失败（宁可拒绝启动，也不放行未知时间）。
 */
export function evaluateTrialDate(
  now?: Date,
): { ok: true } | { ok: false; code: "TRIAL_EXPIRED" | "TRIAL_CLOCK_INVALID" };
/** 把错误码映射成给用户看的提示；未知 code 落到时钟异常的文案，保证任何失败都有可读提示。 */
export function trialErrorMessage(code: string): string;
