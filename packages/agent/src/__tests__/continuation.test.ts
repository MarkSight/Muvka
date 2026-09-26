/**
 * 截断守卫 `isStalledAnnouncement` 的回归用例：守护「宣告了下一步却没调工具」必须判为停滞。
 *
 * 为何用单测锁：命中后主循环注入一次 `CONTINUATION_NUDGE` 再走一轮，漏报与误报都不当场报错，
 * 只体现在会话行为上，所以用真实文本样本把判定边界固定下来。
 * 样本来源：第一个用例的文本原文取自一次真实会话第 9 轮（`ses_d8b66a1d…`），模型把
 * 「现在写EP2剧本（…）。」当纯文本输出、不带工具调用，本轮就此结束，宣告的动作从未执行。
 * 守护的契约：
 *   1. 悬空冒号，以及中英文的第一人称即时动作，都算停滞；
 *   2. 本轮工具调用次数为 0 时一律不算，避免把开场白或首条回答当停滞；
 *   3. 以问号收尾（把决定权交回用户）或指向用户的交接，都算合法结束；
 *   4. 只看最后一句，同一段里前面已兑现的动作不触发。
 * 没有工具调用计数就判不了，所以每个用例都显式给第二个参数。
 */
import { describe, expect, it } from "vitest";
import { isStalledAnnouncement } from "../continuation.js";

describe("isStalledAnnouncement", () => {
  it("catches the real transcript stall (announced EP2 then stopped)", () => {
    // 原文照抄会话第 9 轮：模型把这句当纯文本写出、没有工具调用，本轮就结束了，这种必须判为停滞。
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
    // 前瞻动词在前一句里已经兑现过了，不该再算停滞。
    expect(isStalledAnnouncement("我已经写好了EP1。剧本保存完毕。", 3)).toBe(false);
  });
});
