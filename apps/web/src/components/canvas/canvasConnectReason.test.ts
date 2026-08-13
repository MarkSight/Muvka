import { describe, expect, it } from "vitest";
import { invalidConnectReason } from "./canvasConnectReason";
import { edgeKindColor, nodeKindColor } from "./canvasGraph";

const kinds = ["asset", "derived", "storyboard", "track"] as const;

describe("canvas connection semantics", () => {
  it("covers all 16 directions with stable invalid keys", () => {
    const legal = new Set(["asset:storyboard", "derived:storyboard", "storyboard:track"]);
    const reasons = new Set<string>();
    for (const from of kinds) {
      for (const to of kinds) {
        const reason = invalidConnectReason(from, to);
        if (legal.has(`${from}:${to}`)) expect(reason).toBeNull();
        else {
          expect(reason).toBeTruthy();
          reasons.add(reason ?? "");
        }
      }
    }
    expect(reasons.size).toBe(13);
    expect(invalidConnectReason("track", "asset")).toBe("trackToAsset");
  });

  it("maps all node and edge kinds to distinct colors", () => {
    expect(new Set(kinds.map(nodeKindColor)).size).toBe(4);
    expect(new Set(kinds.map(edgeKindColor)).size).toBe(4);
  });
});
