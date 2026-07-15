import { describe, expect, it, vi } from "vitest";

describe("agent session registry singleton", () => {
  it("survives independent module evaluation like separate Next.js route bundles", async () => {
    const first = await import("./agent");
    const firstIdentity = first.agentSessionRegistryIdentity();

    vi.resetModules();
    const second = await import("./agent");

    expect(second.agentSessionRegistryIdentity()).toBe(firstIdentity);
  }, 15_000);
});
