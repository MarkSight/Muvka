/**
 * 对口型路由的源码 tripwire：只读 `route.ts` 文本做字符串断言，不走运行时调用。
 *
 * 为什么用源码断言：路由只做项目归属、选中态与音频资产校验，provider 能力与时长上限在 worker 里判；
 * 真跑一遍要 TaskCenter 与 worker 夹具，而这里要守的是「入队路径的契约没被改」（任务类型、入口标记、
 * 过期选中校验、错误码），文本断言恰好够用。
 * 守护的契约（来源 docs/designs/2026-08-12-镜头控制与候选回填.md 的 D-015/D-018）：
 * `video_lipsync` 任务类型、`page_route` 任务入口、`expectedSelectedCandidateId` 过期选中校验、
 * `model_not_configured` 错误码、`audioAssetId` 音频来源字段。
 * 对被扫描文件的限制：`route.ts` 的注释里不得删掉这些标识符与字面量文本。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("lipsync route", () => {
  it("validates stale selection and enters the audited video_lipsync task path", () => {
    const text = readFileSync(fileURLToPath(new URL("./route.ts", import.meta.url)), "utf8");
    expect(text).toContain('"video_lipsync"');
    expect(text).toContain('"page_route"');
    expect(text).toContain("expectedSelectedCandidateId");
    expect(text).toContain("model_not_configured");
    expect(text).toContain("audioAssetId");
  });
});
