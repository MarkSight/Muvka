import { describe, expect, it } from "vitest";
import { isStalledAnnouncement } from "../continuation.js";

describe("isStalledAnnouncement", () => {
  it("catches the real transcript stall (announced EP2 then stopped)", () => {
    // Verbatim from session ses_d8b66a1d… turn 9: the model wrote this as plain
    // text with no tool call, and the turn ended. This must be detected.
    const text =
      "EP1内容验证通过。现在写EP2剧本（第1章事件3-7：烤鸭出炉→小美尝鸭→马修出现→马修动摇→逃离）。";
    expect(isStalledAnnouncement(text, 8)).toBe(true);
  });

  it("treats a dangling colon as a stall", () => {
    expect(isStalledAnnouncement("好的，现在写入EP1剧本：", 3)).toBe(true);
    expect(isStalledAnnouncement("Now writing the storyboard table:", 2)).toBe(true);
  });

  it("catches English announce-then-stop", () => {
    expect(isStalledAnnouncement("Great. Now I'll generate the assets.", 4)).toBe(true);
    expect(isStalledAnnouncement("Let me write episode two.", 2)).toBe(true);
  });

  it("does NOT fire before any tool call ran (greeting / first answer)", () => {
    expect(isStalledAnnouncement("现在写EP2剧本。", 0)).toBe(false);
    expect(isStalledAnnouncement("Now I'll write episode two.", 0)).toBe(false);
  });

  it("does NOT fire when the turn ends asking the user", () => {
    expect(isStalledAnnouncement("接下来要不要直接生成资产？", 5)).toBe(false);
    expect(isStalledAnnouncement("Shall I proceed to write EP2?", 5)).toBe(false);
  });

  it("does NOT fire on a hand-off directed at the user", () => {
    expect(isStalledAnnouncement("接下来你可以进入导演计划。", 6)).toBe(false);
    expect(isStalledAnnouncement("Next, you can review the assets.", 6)).toBe(false);
  });

  it("does NOT fire on a plain completion summary", () => {
    expect(isStalledAnnouncement("EP1剧本已写入工作台，共三个场景。", 4)).toBe(false);
    expect(isStalledAnnouncement("Done. The script is saved.", 4)).toBe(false);
  });

  it("only inspects the final sentence (satisfied earlier action ignored)", () => {
    // The forward-looking verb was already completed in an earlier sentence.
    expect(isStalledAnnouncement("我已经写好了EP1。剧本保存完毕。", 3)).toBe(false);
  });
});
