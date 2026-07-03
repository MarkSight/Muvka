import { describe, expect, it } from "vitest";
import { confirmRegenerate, promptGenerationMode } from "./promptGeneration";

describe("promptGenerationMode", () => {
  it("is generate when there is no existing prompt", () => {
    expect(promptGenerationMode(false)).toBe("generate");
  });

  it("is regenerate when a prompt already exists", () => {
    expect(promptGenerationMode(true)).toBe("regenerate");
  });
});

describe("confirmRegenerate", () => {
  it("skips confirmation when there is nothing to overwrite", async () => {
    let called = false;
    const result = await confirmRegenerate(false, () => {
      called = true;
      return false;
    });
    expect(result).toBe(true);
    expect(called).toBe(false);
  });

  it("defers to the confirm function when overwriting", async () => {
    await expect(confirmRegenerate(true, () => true)).resolves.toBe(true);
    await expect(confirmRegenerate(true, () => false)).resolves.toBe(false);
    await expect(confirmRegenerate(true, async () => true)).resolves.toBe(true);
  });
});
