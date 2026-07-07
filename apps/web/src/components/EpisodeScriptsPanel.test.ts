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

    // Bind to a variable so the extra `content` field doesn't trip TS's
    // object-literal excess-property check; the point is that content can
    // differ while the key stays version-scoped.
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
