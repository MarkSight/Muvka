/**
 * 分集剧本面板的两条契约：编辑器 key 的形状，以及删除走共享确认框。
 *
 * 为什么用源码断言：第二条守的是「删除接在哪个确认 owner 上」这类装配关系，渲染断言看不到；面板要挂 query、
 * i18n 与确认网关，为读一条装配关系起整套渲染 fixture 不划算。第一条是纯函数，照常调用断言。
 * 守护的契约：
 *   1. `episodeEditorKey` 为 `${id}-${version}`；正文改了但版本没变时 key 不变，编辑器不重建，正在输入的内容
 *      不会被冲掉；
 *   2. 删除必须经 `ConfirmDialog`（`useConfirm`）并带影响文案 `t.deleteEpisodeBody`，不得回退到浏览器
 *      原生确认框 `window.confirm`。
 * 来源：`docs/designs/_map.md`「操作确认 owner」；被扫描的 `EpisodeScriptsPanel.tsx` 文件头已登记同一注释禁区。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { episodeEditorKey } from "./EpisodeScriptsPanel.logic";

describe("EpisodeScriptsPanel", () => {
  it("keys the selected editor by episode id and version", () => {
    const base = {
      id: "ep_1",
      episode: 1,
      name: "EP1",
      extractState: "idle",
      errorReason: null,
      updatedAt: 1000,
      content: "old script",
    };

    // 先用变量接收，躲开 TS 对对象字面量多余属性的检查（`base` 里没有 `content`）；要验证的是正文不同时
    // key 仍只由版本决定。
    const v1 = { ...base, version: 1 };
    const v2 = { ...base, version: 2, content: "new script" };
    expect(episodeEditorKey(v1)).toBe("ep_1-1");
    expect(episodeEditorKey(v2)).toBe("ep_1-2");
  });

  it("routes deletion through the shared confirmation owner with impact copy", () => {
    const source = readFileSync(new URL("./EpisodeScriptsPanel.tsx", import.meta.url), "utf8");
    expect(source).toContain('from "@/components/ConfirmDialog"');
    expect(source).toContain("t.deleteEpisodeBody");
    expect(source).toContain("removeSelectedEpisode");
    expect(source).not.toContain("window.confirm");
  });
});
