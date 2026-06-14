import { describe, expect, it } from "vitest";
import { coerceChatError } from "./error";

describe("coerceChatError", () => {
  it("converts browser events into readable errors", () => {
    const error = coerceChatError(new Event("error"));

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain("Chat request failed");
    expect(error.message).not.toBe("[object Event]");
  });
});
