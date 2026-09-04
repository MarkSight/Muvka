import assert from "node:assert/strict";
import test from "node:test";

import { TRIAL_ERROR_CODES, evaluateTrialDate, shouldEnforceTrial } from "./trial-policy.mjs";

test("trial date includes all of 2026-09-30 in local time", () => {
  assert.deepEqual(evaluateTrialDate(new Date(2026, 8, 30, 23, 59, 59, 999)), { ok: true });
});

test("trial date expires at local midnight after 2026-09-30", () => {
  assert.deepEqual(evaluateTrialDate(new Date(2026, 9, 1, 0, 0, 0, 0)), {
    ok: false,
    code: TRIAL_ERROR_CODES.expired,
  });
});

test("invalid wall clock fails closed and normal builds stay unrestricted", () => {
  assert.deepEqual(evaluateTrialDate(new Date(Number.NaN)), {
    ok: false,
    code: TRIAL_ERROR_CODES.clockInvalid,
  });
  assert.equal(shouldEnforceTrial("trial"), true);
  assert.equal(shouldEnforceTrial("development"), false);
  assert.equal(shouldEnforceTrial(undefined), false);
});
