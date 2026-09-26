/**
 * 关键帧替换路由的源码 tripwire：只读 `route.ts` 文本做字符串断言，不走运行时调用。
 *
 * 为什么用源码断言：取值域、引用归属与整份替换事务都在 `trackCommands.replaceTrackKeyframes`，
 * 路由只做请求形状校验；运行时验这些字段需要造轨道与引用夹具，而这里要防的是「有人把入口或字段改回
 * 旧的整表替换」，文本断言足够且不依赖数据。
 * 守护的契约（来源 docs/designs/2026-08-12-镜头控制与候选回填.md 的 D-005/D-007）：仍走
 * `replaceTrackKeyframes`，body 仍保留 `holdSec` 与 `segmentNote`，条数上限仍是 `.max(10)`。
 * 对被扫描文件的限制：`route.ts` 的注释里不得删掉这些标识符文本。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("keyframe replacement route", () => {
  it("accepts bounded hold and segment metadata through the command boundary", () => {
    const text = readFileSync(fileURLToPath(new URL("./route.ts", import.meta.url)), "utf8");
    expect(text).toContain("replaceTrackKeyframes");
    expect(text).toContain("holdSec");
    expect(text).toContain("segmentNote");
    expect(text).toContain("max(10)");
  });
});
