import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DATA_OBJECT_OWNERSHIP, ownershipByTable } from "./ownership";

interface DirectWriter {
  path: string;
  table: string;
}

const repoRoot = resolve(process.cwd(), "../..");
const sourceRoots = ["apps/web/src/app/api", "apps/web/src/lib/server", "packages"];
const sourceExtensions = new Set([".ts", ".tsx", ".mts", ".mjs"]);

function sourceFiles(path: string): string[] {
  const absolute = resolve(repoRoot, path);
  if (!existsSync(absolute)) return [];
  if (!statSync(absolute).isDirectory()) return [absolute];
  return readdirSync(absolute, { withFileTypes: true }).flatMap((entry) => {
    if (
      entry.name === "node_modules" ||
      entry.name === "__fixtures__" ||
      entry.name.startsWith(".")
    ) {
      return [];
    }
    return sourceFiles(`${path}/${entry.name}`);
  });
}

function extension(path: string): string {
  const index = path.lastIndexOf(".");
  return index < 0 ? "" : path.slice(index);
}

function scanDirectWriters(): DirectWriter[] {
  const out: DirectWriter[] = [];
  for (const absolute of sourceRoots.flatMap(sourceFiles)) {
    const path = relative(repoRoot, absolute).replace(/\\/g, "/");
    if (!sourceExtensions.has(extension(path)) || /(?:^|\.)test\.[^.]+$/.test(path)) continue;
    const source = readFileSync(absolute, "utf8");
    for (const match of source.matchAll(
      /\.(?:insert|update|delete)\(\s*([A-Za-z][A-Za-z0-9_]*)/g,
    )) {
      const table = match[1];
      if (table && ownershipByTable.has(table)) out.push({ path, table });
    }
  }
  return out;
}

function ownerPaths(commandOwner: string): string[] {
  return commandOwner
    .split(";")
    .map((path) => path.trim().replace(/ \(planned\)$/, ""))
    .filter((path) => path.endsWith(".ts"));
}

function authorizedWriterPaths(table: string): Set<string> {
  const ownership = ownershipByTable.get(table);
  if (!ownership) return new Set();
  return new Set([
    ...ownerPaths(ownership.commandOwner),
    ...ownership.writeExceptions.map((entry) => entry.path),
    ...ownership.temporaryDirectWriters.map((entry) => entry.path),
  ]);
}

function findUnauthorizedWriters(writers: DirectWriter[]): DirectWriter[] {
  return writers.filter((writer) => !authorizedWriterPaths(writer.table).has(writer.path));
}

describe("data object ownership policy", () => {
  it("continuity 绑定表只有一个 command/query owner", () => {
    const continuityOwners = DATA_OBJECT_OWNERSHIP.filter((ownership) =>
      ownership.tables.includes("episodeCharacterBindings"),
    );

    expect(continuityOwners).toHaveLength(1);
    expect(continuityOwners[0]).toMatchObject({
      aggregate: "continuity",
      commandOwner: "apps/web/src/lib/server/dataObjects/continuityCommands.ts",
      queryOwner: "apps/web/src/lib/server/dataObjects/continuityCommands.ts",
      writePolicy: "owner_only",
      temporaryDirectWriters: [],
    });
  });

  it("accounts for every current direct writer", () => {
    expect(findUnauthorizedWriters(scanDirectWriters())).toEqual([]);
  });

  it("rejects an unregistered route mutation", () => {
    expect(
      findUnauthorizedWriters([
        { path: "apps/web/src/app/api/projects/unregistered/route.ts", table: "projects" },
      ]),
    ).toEqual([{ path: "apps/web/src/app/api/projects/unregistered/route.ts", table: "projects" }]);
  });

  it("rejects broad exception and debt paths", () => {
    expect(DATA_OBJECT_OWNERSHIP.flatMap((ownership) => ownership.temporaryDirectWriters)).toEqual(
      [],
    );
    for (const ownership of DATA_OBJECT_OWNERSHIP) {
      for (const exception of ownership.writeExceptions) {
        expect(exception.path).toMatch(/\.(?:ts|mjs)$/);
      }
      for (const debt of ownership.temporaryDirectWriters) {
        expect(debt.path).toMatch(/\.(?:ts|mjs)$/);
        expect(debt.retireTask).toMatch(/^T-E\d{2}-F\d{2}-\d{3}$/);
      }
    }
  });
});
