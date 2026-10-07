/**
 * 对话输入区的两条契约：composer 操作区可换行但不能挤掉发送按钮；输入法组合期间按回车不提交。
 *
 * 为什么用源码断言：两条守的都是 JSX 形状——`ChatInput` 段内的 flex 类名、用量条与模型选择器的先后顺序，
 * 以及组合判断与提交调用的相对位置。渲染断言要先把整条 `useChat` 链路跑起来，成本远高于收益。
 * 切片锚点：`<ChatInput` → `</>` 取调用处，`function ChatInput` 之后取定义段；锚点是
 * `AgentConversation.tsx` 的原文，改标记会连带改断言。
 * 守护的契约：用量条与模型选择器以 props 传进 `ChatInput`，调用处不再单独渲染 `UsageStrip`；操作区用
 * `flex-nowrap items-center gap-2 overflow-hidden`，发送按钮保持 `min-w-16 shrink-0 whitespace-nowrap`；
 * 顺序为用量条 → 模型选择器 → 发送态；回车提交前必须过 `!nativeEvent.isComposing` 与
 * `keyCode !== 229` 两道组合输入判断。
 * 被扫描文件：`AgentConversation.tsx`，其文件头登记了注释禁区。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("AgentConversation layout", () => {
  it("lets composer actions wrap without squeezing the send button", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );
    const chatInputCall = source.slice(source.indexOf("<ChatInput"), source.indexOf("</>"));
    const chatInput = source.slice(source.indexOf("function ChatInput"));

    expect(source).not.toContain("data-agent-model-bar");
    expect(source).not.toContain(
      "\n\n      <UsageStrip projectId={projectId} messages={messages} />",
    );
    expect(chatInputCall).toContain("usageStrip=");
    expect(chatInputCall).toContain("modelPicker=");
    expect(chatInput).toContain("flex-nowrap items-center gap-2 overflow-hidden");
    expect(chatInput).not.toContain("flex w-full min-w-0 items-center gap-2");
    expect(chatInput).toContain("min-w-16 shrink-0 whitespace-nowrap");
    expect(chatInput.indexOf("{usageStrip}")).toBeGreaterThan(-1);
    expect(chatInput.indexOf("{modelPicker}")).toBeGreaterThan(-1);
    expect(chatInput.indexOf("{usageStrip}")).toBeLessThan(chatInput.indexOf("{modelPicker}"));
    expect(chatInput.indexOf("{modelPicker}")).toBeLessThan(chatInput.indexOf("{streaming ?"));
  });

  it("does not submit while an IME composition is choosing a candidate with Enter", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );
    const chatInput = source.slice(source.indexOf("function ChatInput"));

    expect(chatInput).toContain("onCompositionStart={() => setComposing(true)}");
    expect(chatInput).toContain("onCompositionEnd={() => setComposing(false)}");
    expect(chatInput).toContain("!nativeEvent.isComposing");
    expect(chatInput).toContain("nativeEvent.keyCode !== 229");
    expect(chatInput.indexOf("!nativeEvent.isComposing")).toBeLessThan(
      chatInput.indexOf("formRef.current?.requestSubmit()"),
    );
  });

  it("wires the model picker to the server-side project override and a reset affordance", () => {
    // 2026-10-07「任务跟随面板选择」：面板选定的模型要双写服务端的项目显式覆盖
    // （后台任务的默认模型跟着走），并给一个一键回到全局链的清除按钮。
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );
    const chatSession = source.slice(source.indexOf("function ChatSession"));

    expect(chatSession).toContain("`/api/projects/${projectId}/model-override`");
    expect(chatSession).toContain('method: "PUT"');
    expect(chatSession).toContain('method: "DELETE"');
    // 挂载回显以服务端为准：先读覆盖，读不到才退回 localStorage。
    expect(chatSession.indexOf("`/api/projects/${projectId}/model-override`")).toBeGreaterThan(
      chatSession.indexOf("useEffect"),
    );
    // 清除按钮夹在模型选择器与强度选择器之间，仅在有选择时出现。
    const pickerBlock = chatSession.slice(
      chatSession.indexOf("modelPicker={"),
      chatSession.indexOf("<EffortPicker"),
    );
    expect(pickerBlock).toContain("<ModelPicker");
    expect(pickerBlock).toContain("agentModelFollowDefault");
    expect(pickerBlock.indexOf("agentModelFollowDefault")).toBeGreaterThan(
      pickerBlock.indexOf("<ModelPicker"),
    );
  });
});
