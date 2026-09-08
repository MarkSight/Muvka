export const TRIAL_EDITION: "trial";
export const TRIAL_ERROR_CODES: Readonly<{
  expired: "TRIAL_EXPIRED";
  clockInvalid: "TRIAL_CLOCK_INVALID";
  stateInvalid: "TRIAL_STATE_INVALID";
}>;

export function shouldEnforceTrial(edition?: string): boolean;
export function evaluateTrialDate(
  now?: Date,
): { ok: true } | { ok: false; code: "TRIAL_EXPIRED" | "TRIAL_CLOCK_INVALID" };
export function trialErrorMessage(code: string): string;
