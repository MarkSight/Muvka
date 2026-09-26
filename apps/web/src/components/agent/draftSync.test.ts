import { describe, expect, it } from "vitest";
import { draftSync } from "./draftSync.js";

describe("draftSync", () => {
  it("restores the new conversation's draft on switch (never carries old input over)", () => {
    // 场景：切进会话 B，B 有自己的草稿，而输入框里还留着 A 的文本。要显示 B 的草稿，不能把 A 的
    // 文本存到 B 名下。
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
