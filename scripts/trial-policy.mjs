/**
 * 试用版的日期判定与错误文案。三处共用：`apps/web` 的 middleware（按构建期版本标记逐请求拦截）、
 * 便携启动器（打包时内联同一份判据）、以及运行期状态校验。
 *
 * 有效期含 2026-09-30 当天（按本机本地时间），2026-10-01 零点起拒绝启动。
 * 这是本地离线限制，不是硬件 DRM；系统时间可被改，回拨由 portable-launcher 的签名状态兜底。
 * `LAST_USABLE` 用掩码异或隐藏明文日期，只提高直接改常量的成本，不是安全边界。
 * 2026-09-30 含当天与 10-01 起失效的边界由 `scripts/trial-policy.test.mjs` 覆盖。
 */

const MASK = 0x5a5a;
const LAST_USABLE = Object.freeze({
  year: 0x5db0 ^ MASK,
  month: 0x5a53 ^ MASK,
  day: 0x5a44 ^ MASK,
});

/** 构建期注入的版本取值（`package-portable.mjs` 打包时以 `NEXT_PUBLIC_MARKARTLAND_EDITION` 传入）。 */
export const TRIAL_EDITION = "trial";
/** 试用失败的稳定错误码：launcher 用它作退出日志前缀，测试按字面量断言。 */
export const TRIAL_ERROR_CODES = Object.freeze({
  expired: "TRIAL_EXPIRED",
  clockInvalid: "TRIAL_CLOCK_INVALID",
  stateInvalid: "TRIAL_STATE_INVALID",
});

/**
 * 判断这次构建是否要做试用限制。
 *
 * 参数缺省读构建期注入的版本标记；开发、服务器部署等非 trial 构建一律不受限。
 */
export function shouldEnforceTrial(edition = process.env.NEXT_PUBLIC_MARKARTLAND_EDITION) {
  return edition === TRIAL_EDITION;
}

/**
 * 按本机本地时间判断试用是否仍在有效期内。
 *
 * 逐级比较年、月、日：早于最后可用日期通过，晚于则过期，相等通过，所以 2026-09-30 整天可用。
 * `now` 不是有效 `Date` 时按时钟异常返回失败（宁可拒绝启动，也不放行未知时间）。
 * 返回 `{ ok: true }` 或 `{ ok: false, code }`，`code` 取自 `TRIAL_ERROR_CODES`。
 */
export function evaluateTrialDate(now = new Date()) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    return { ok: false, code: TRIAL_ERROR_CODES.clockInvalid };
  }
  const current = [now.getFullYear(), now.getMonth() + 1, now.getDate()];
  const last = [LAST_USABLE.year, LAST_USABLE.month, LAST_USABLE.day];
  for (let index = 0; index < current.length; index += 1) {
    if (current[index] < last[index]) return { ok: true };
    if (current[index] > last[index]) {
      return { ok: false, code: TRIAL_ERROR_CODES.expired };
    }
  }
  return { ok: true };
}

/**
 * 把错误码映射成给用户看的提示，由 `PortableTrialError` 与启动失败日志使用。
 *
 * 未知 code 落到时钟异常文案，保证任何失败都有可读提示。
 */
export function trialErrorMessage(code) {
  if (code === TRIAL_ERROR_CODES.expired) {
    return "MarkArtLand 试用期已结束（有效期至 2026-09-30）。";
  }
  if (code === TRIAL_ERROR_CODES.stateInvalid) {
    return "MarkArtLand 试用状态校验失败，请联系试用版提供方。";
  }
  return "系统时间异常，MarkArtLand 试用版无法启动。";
}
