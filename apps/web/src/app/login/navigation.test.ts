import { describe, expect, it, vi } from "vitest";
import { completeLoginNavigation } from "./navigation";

describe("completeLoginNavigation", () => {
  it("replaces the login page with a fresh authenticated page load", () => {
    const location = {
      replace: vi.fn(),
    };

    completeLoginNavigation(location);

    expect(location.replace).toHaveBeenCalledWith("/");
  });
});
