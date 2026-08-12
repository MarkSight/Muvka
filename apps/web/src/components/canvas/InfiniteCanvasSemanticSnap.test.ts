import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { computeSnapGuides } from "./canvasSnapping";

describe("InfiniteCanvas semantic snap integration", () => {
  it("executes the pure snap owner before the UI integration", () => {
    expect(
      computeSnapGuides(
        { id: "dragged", x: 104, y: 0, width: 100, height: 80 },
        [{ id: "other", x: 100, y: 0, width: 100, height: 80 }],
        1,
      ),
    ).toHaveLength(1);
  });

  it("wires all semantic owners through InfiniteCanvas", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );
    for (const token of [
      "computeSnapGuides",
      "CanvasSnapGuides",
      "invalidConnectReason",
      "findNearestInDirection",
      "nextCandidateId",
      "resolveLodTier",
      "resolveRegenerateFlow",
      "data-canvas-node={node.id}",
    ])
      expect(source).toContain(token);
    expect(source.match(/window\.addEventListener\("keydown"/g)).toHaveLength(1);
  });
});
