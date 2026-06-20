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
});
