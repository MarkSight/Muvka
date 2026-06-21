import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "./dictionaries";

describe("i18n dictionaries", () => {
  it("uses the concise Chinese label for the first agent quick action", () => {
    expect(DICTIONARIES.zh.qaNext).toBe("下一步");
  });

  it("covers production table labels, shot terms, camera terms, and model-kind labels", () => {
    for (const dict of Object.values(DICTIONARIES)) {
      expect(dict.storyboardScene).toBeTruthy();
      expect(dict.shotSize).toBeTruthy();
      expect(dict.cameraMovement).toBeTruthy();
      expect(dict.dialogue).toBeTruthy();
      expect(dict.modelKindText).toBeTruthy();
      expect(dict.shotSize_close_up).toBeTruthy();
      expect(dict.cameraMovement_push_in).toBeTruthy();
      expect(dict.refreshModels).toBeTruthy();
      expect(dict.videoProgress).toBeTruthy();
      expect(dict.providerDesc_openai_compatible).toBeTruthy();
      expect(dict.inputApiKey).toBeTruthy();
      expect(dict.inputSet).toBeTruthy();
      expect(dict.modelLabel_custom).toBeTruthy();
      expect(dict.modelLabel_default_tts).toBeTruthy();
      expect(dict.assetDescriptionLabel).toBeTruthy();
      expect(dict.assetPromptLabel).toBeTruthy();
    }
  });

  it("keeps client UI CJK copy inside the dictionary file", () => {
    const production = readFileSync(
      fileURLToPath(new URL("../../app/p/[projectId]/production/page.tsx", import.meta.url)),
      "utf8",
    );
    const connectionIndicators = readFileSync(
      fileURLToPath(new URL("../../app/p/[projectId]/connectionIndicators.ts", import.meta.url)),
      "utf8",
    );

    expect(`${production}\n${connectionIndicators}`).not.toMatch(
      /"[^"]*[\u4e00-\u9fffぁ-んァ-ン][^"]*"|'[^']*[\u4e00-\u9fffぁ-んァ-ン][^']*'/,
    );
  });
});
