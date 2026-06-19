import { describe, expect, it } from "vitest";
import { draftSync } from "./draftSync.js";

describe("draftSync", () => {
  it("restores the new conversation's draft on switch (never carries old input over)", () => {
    // Switched into conversation B which has its own saved draft; the box still
    // holds conversation A's text. We must show B's, not persist A's under B.
    expect(draftSync({ keyChanged: true, saved: "B draft", input: "A leftover" })).toEqual({
      type: "restore",
      value: "B draft",
    });
  });

  it("clears the box when switching into a conversation with no draft", () => {
    expect(draftSync({ keyChanged: true, saved: null, input: "A leftover" })).toEqual({
      type: "restore",
      value: "",
    });
  });

  it("is a no-op on switch when the box already matches the saved draft", () => {
    expect(draftSync({ keyChanged: true, saved: "same", input: "same" })).toEqual({ type: "none" });
  });

  it("persists the current input while the key is unchanged", () => {
    expect(draftSync({ keyChanged: false, saved: null, input: "typing…" })).toEqual({
      type: "save",
      value: "typing…",
    });
  });

  it("clears storage when the input is emptied (e.g. after send)", () => {
    expect(draftSync({ keyChanged: false, saved: "old", input: "" })).toEqual({ type: "clear" });
  });
});
