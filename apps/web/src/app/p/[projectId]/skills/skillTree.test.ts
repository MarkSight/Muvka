import { describe, expect, it } from "vitest";
import { isSkillToggleVisible, visibleSkillTreeChildren } from "./skillTree";

describe("skill tree interaction", () => {
  it("collapses child nodes by default", () => {
    expect(visibleSkillTreeChildren("execution", new Set(), false)).toBe(false);
  });

  it("shows child nodes after explicit expansion", () => {
    expect(visibleSkillTreeChildren("execution", new Set(["execution"]), false)).toBe(true);
  });

  it("reveals matching paths while filtering without changing expansion state", () => {
    expect(visibleSkillTreeChildren("execution", new Set(), true)).toBe(true);
  });

  it("shows enable controls only for executable skills", () => {
    expect(isSkillToggleVisible({ type: "skill", isOverview: false })).toBe(true);
    expect(isSkillToggleVisible({ type: "overview", isOverview: true })).toBe(false);
    expect(isSkillToggleVisible({ type: "directory", isOverview: false })).toBe(false);
    expect(isSkillToggleVisible({ type: "file", isOverview: false })).toBe(false);
  });
});
