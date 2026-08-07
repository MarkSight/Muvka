import { describe, expect, it } from "vitest";
import { planningState } from "./PromoPlanningFlow";

describe("promo planning four-state contract", () => {
  it("distinguishes loading, empty, ready, and error", () => {
    expect(planningState({ isLoading: true, isError: false, content: "" })).toBe("loading");
    expect(planningState({ isLoading: false, isError: false, content: "" })).toBe("empty");
    expect(planningState({ isLoading: false, isError: false, content: "world" })).toBe("ready");
    expect(planningState({ isLoading: false, isError: true, content: "" })).toBe("error");
  });
});
