import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("AgentConversation layout", () => {
  it("keeps usage, model picker, and send in one composer action row", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./AgentConversation.tsx", import.meta.url)),
      "utf8",
    );
    const chatInputCall = source.slice(source.indexOf("<ChatInput"), source.indexOf("</>"));
    const chatInput = source.slice(source.indexOf("function ChatInput"));

    expect(source).not.toContain("data-agent-model-bar");
    expect(source).not.toContain("\n\n      <UsageStrip projectId={projectId} messages={messages} />");
    expect(chatInputCall).toContain("usageStrip=");
    expect(chatInputCall).toContain("modelPicker=");
    expect(chatInput.indexOf("{usageStrip}")).toBeGreaterThan(-1);
    expect(chatInput.indexOf("{modelPicker}")).toBeGreaterThan(-1);
    expect(chatInput.indexOf("{usageStrip}")).toBeLessThan(chatInput.indexOf("{modelPicker}"));
    expect(chatInput.indexOf("{modelPicker}")).toBeLessThan(chatInput.indexOf("{streaming ?"));
  });
});
