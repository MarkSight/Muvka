import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(process.cwd(), "src");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

describe("asset adapter ownership", () => {
  it("keeps asset routes, canvas and Agent behind assetCommands", () => {
    const files = [
      "app/api/projects/[projectId]/assets/route.ts",
      "app/api/projects/[projectId]/assets/[assetId]/route.ts",
      "app/api/projects/[projectId]/assets/[assetId]/derive/route.ts",
      "app/api/projects/[projectId]/assets/derived/[derivedId]/route.ts",
      "app/api/projects/[projectId]/assets/derived/[derivedId]/promote/route.ts",
      "app/api/projects/[projectId]/assets/import/route.ts",
      "app/api/projects/[projectId]/canvas/edit/route.ts",
      "lib/server/canvasNodes.ts",
      "lib/server/agent.ts",
    ].map(read);
    for (const source of files) {
      expect(source).not.toMatch(
        /(?:db|tx)\.(?:insert|update|delete)\((?:assets|derivedAssets|scriptEpisodeAssets)/,
      );
    }
    expect(files.join("\n")).toContain("assetCommands");
  });
});
