/**
 * 数据对象写入口的静态守卫：`apps/web/src/app/api`、`apps/web/src/lib/server`、`packages` 下出现表写入
 * 调用的文件，必须在 `ownership.ts` 的登记表里以 command owner、具名例外或 append-only owner 的身份出现。
 *
 * 为什么用源码断言：要守的是「不存在未登记的写入口」这个全仓静态属性，运行时没有任何调用点能观察到
 * 「某个文件没写表」；因此扫描源文本（注释也在扫描范围内，约束见 `ownership.ts` 文件头）。
 * 不变量：`temporaryDirectWriters` 保持为空；例外路径只能是 `.ts`/`.mjs`；债务必须带 `retireTask` 任务 id。
 * 来源：docs/designs/2026-07-10-数据对象操作入口与owner治理设计.md。
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { PROJECT_DATA_MAP } from "../projectArchive/registry";
import { DATA_OBJECT_OWNERSHIP, ownershipByTable } from "./ownership";

interface DirectWriter {
  path: string;
  table: string;
}

const repoRoot = resolve(process.cwd(), "../..");
const sourceRoots = ["apps/web/src/app/api", "apps/web/src/lib/server", "packages", "scripts"];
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

  it("PROJECT_DATA_MAP 中除 projects 外所有 include 聚合必须声明 archiveException（含 importWriter.ts 与 slice.ts）", () => {
    const includeAggregates = new Set<string>();
    for (const [table, policy] of Object.entries(PROJECT_DATA_MAP)) {
      if (policy.mode === "include" && table !== "projects") {
        const ownership = ownershipByTable.get(table);
        if (ownership) {
          includeAggregates.add(ownership.aggregate);
        }
      }
    }

    expect(includeAggregates.size).toBe(19);

    for (const aggregateName of includeAggregates) {
      const ownership = DATA_OBJECT_OWNERSHIP.find((entry) => entry.aggregate === aggregateName);
      expect(ownership, `aggregate ${aggregateName} exists`).toBeDefined();
      const archiveExceptions = ownership?.writeExceptions.filter(
        (exception) => exception.kind === "archive",
      );
      expect(
        archiveExceptions?.some(
          (exception) =>
            exception.path === "apps/web/src/lib/server/projectArchive/importWriter.ts",
        ),
        `aggregate ${aggregateName} declares importWriter archive exception`,
      ).toBe(true);
      expect(
        archiveExceptions?.some(
          (exception) => exception.path === "apps/web/src/lib/server/projectArchive/slice.ts",
        ),
        `aggregate ${aggregateName} declares slice archive exception`,
      ).toBe(true);
    }
  });
});
