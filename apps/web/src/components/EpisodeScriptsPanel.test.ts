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

    expect(episodeEditorKey({ ...base, version: 1 })).toBe("ep_1-1");
    expect(episodeEditorKey({ ...base, version: 2, content: "new script" })).toBe("ep_1-2");
  });
});
