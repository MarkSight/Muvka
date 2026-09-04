const MASK = 0x5a5a;
const LAST_USABLE = Object.freeze({
  year: 0x5db0 ^ MASK,
  month: 0x5a53 ^ MASK,
  day: 0x5a44 ^ MASK,
});

export const TRIAL_EDITION = "trial";
export const TRIAL_ERROR_CODES = Object.freeze({
  expired: "TRIAL_EXPIRED",
  clockInvalid: "TRIAL_CLOCK_INVALID",
  stateInvalid: "TRIAL_STATE_INVALID",
});

export function shouldEnforceTrial(edition = process.env.NEXT_PUBLIC_MARKARTLAND_EDITION) {
  return edition === TRIAL_EDITION;
}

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

export function trialErrorMessage(code) {
  if (code === TRIAL_ERROR_CODES.expired) {
    return "MarkArtLand 试用期已结束（有效期至 2026-09-30）。";
  }
  if (code === TRIAL_ERROR_CODES.stateInvalid) {
    return "MarkArtLand 试用状态校验失败，请联系试用版提供方。";
  }
  return "系统时间异常，MarkArtLand 试用版无法启动。";
}
