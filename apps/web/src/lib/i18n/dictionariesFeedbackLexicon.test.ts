import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "./dictionaries";

const keys = [
  "feedbackDismiss",
  "feedbackRetry",
  "feedbackViewDetails",
  "feedbackAccept",
  "feedbackKeepOnly",
  "feedbackDiscard",
  "feedbackAccepted",
  "feedbackKeptOnly",
  "feedbackDiscarded",
  "feedbackStagingFailed",
] as const;

describe("feedback dictionary lexicon", () => {
  it("keeps the feedback vocabulary complete and non-promotional in every locale", () => {
    const forbidden = /会员|升级|限时|member|upgrade|limited.?time|会員|アップグレード|期間限定/i;
    for (const dictionary of Object.values(DICTIONARIES)) {
      for (const key of keys) {
        expect(dictionary[key]).toEqual(expect.any(String));
        expect(dictionary[key].trim()).not.toBe("");
        expect(dictionary[key]).not.toMatch(forbidden);
      }
    }
  });
});
