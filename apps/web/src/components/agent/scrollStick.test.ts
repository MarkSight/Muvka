/**
 * 聊天滚动跟随的回归守卫：首次渲染一律跳到底，用户自己滚开后不得抢回滚动位置。
 *
 * 原始失败：回到已有会话时 `scrollTop` 还是 0，按「离底部够近」判定必然不成立，视图停在最早那条消息上；
 * 见 `scrollStick.ts` 文件头。
 * fixture 说明：默认阈值 80（`scrollTop` 与 `clientHeight` 的取值只是把距底 20 / 100 / 3400 凑出来），
 * 自定义阈值那一组只改 `threshold`，确认两条判据的边界方向相反——跟随是「距底 ≤ 阈值」，暂停是「距底 >
 * 阈值」。
 */
import { describe, expect, it } from "vitest";
import { isUserInitiatedScrollPause, shouldStickToBottom } from "./scrollStick.js";

describe("shouldStickToBottom", () => {
  it("jumps to bottom on first render even when scrolled to the top", () => {
    // 正是「回到已有会话」的场景：长转写，scrollTop 为 0。
    expect(
      shouldStickToBottom({
        firstRender: true,
        scrollHeight: 5000,
        scrollTop: 0,
        clientHeight: 600,
      }),
    ).toBe(true);
  });

  it("sticks while the user is following along near the bottom", () => {
    expect(
      shouldStickToBottom({
        firstRender: false,
        scrollHeight: 5000,
        scrollTop: 4380,
        clientHeight: 600,
      }),
    ).toBe(true); // 距底 20，未超过 80
  });

  it("does NOT hijack scroll when the user has scrolled up to read", () => {
    expect(
      shouldStickToBottom({
        firstRender: false,
        scrollHeight: 5000,
        scrollTop: 1000,
        clientHeight: 600,
      }),
    ).toBe(false); // 距底 3400，远在阈值外
  });

  it("respects a custom threshold", () => {
    const base = { firstRender: false, scrollHeight: 5000, scrollTop: 4300, clientHeight: 600 };
    expect(shouldStickToBottom({ ...base })).toBe(false); // 距底 100 > 80
    expect(shouldStickToBottom({ ...base, threshold: 120 })).toBe(true);
  });

  it("pauses only when a real user scroll moves beyond the threshold", () => {
    expect(
      isUserInitiatedScrollPause({
        distanceFromBottom: 81,
        sourceIsProgrammatic: false,
      }),
    ).toBe(true);
    expect(
      isUserInitiatedScrollPause({
        distanceFromBottom: 80,
        sourceIsProgrammatic: false,
      }),
    ).toBe(false);
  });

  it("does not pause for a programmatic scroll event", () => {
    expect(
      isUserInitiatedScrollPause({
        distanceFromBottom: 5000,
        sourceIsProgrammatic: true,
      }),
    ).toBe(false);
  });

  it("uses a custom pause threshold", () => {
    expect(
      isUserInitiatedScrollPause({
        distanceFromBottom: 121,
        threshold: 120,
        sourceIsProgrammatic: false,
      }),
    ).toBe(true);
    expect(
      isUserInitiatedScrollPause({
        distanceFromBottom: 120,
        threshold: 120,
        sourceIsProgrammatic: false,
      }),
    ).toBe(false);
  });
});
