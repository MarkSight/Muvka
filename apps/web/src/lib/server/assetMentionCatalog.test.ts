/**
 * 资产引用目录的唯一 owner 守卫：底资产与衍生资产合并、衍生类型继承底资产、只看本项目，
 * 并断言仓库里不再有第二份同名实现（收敛前 storyboardWrite 与 promptInjectionPolicy 各有一份）。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assets, createDb, derivedAssets, projects, runMigrations, users } from "@muvka/db";
import { describe, expect, it } from "vitest";
import {
  assetMentionCatalog,
  canonicalizeMentionFields,
  mentionIssueDetails,
} from "./assetMentionCatalog";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["prj_1", "prj_2"]) {
    db.insert(projects).values({ id, userId: "usr_1", name: id, createdAt: 1, updatedAt: 1 }).run();
  }
  return db;
}

describe("assetMentionCatalog", () => {
  it("合并底资产与衍生资产，衍生资产类型继承底资产，且只含本项目", () => {
    const db = makeDb();
    db.insert(assets)
      .values([
        {
          id: "ast_1",
          projectId: "prj_1",
          type: "scene",
          name: "Cafe",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "ast_2",
          projectId: "prj_2",
          type: "prop",
          name: "Other",
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    db.insert(derivedAssets)
      .values({
        id: "drv_1",
        projectId: "prj_1",
        baseAssetId: "ast_1",
        kind: "costume",
        name: "Cafe night",
        prompt: "p",
        createdAt: 1,
      })
      .run();

    expect(assetMentionCatalog(db, "prj_1")).toEqual([
      { assetId: "ast_1", assetKind: "asset", name: "Cafe", type: "scene" },
      { assetId: "drv_1", assetKind: "derived_asset", name: "Cafe night", type: "scene" },
    ]);
  });

  it("旧调用点的两处同名实现已删除，只有新 owner 文件定义它", () => {
    const dir = __dirname;
    for (const file of ["storyboardWrite.ts", "promptInjectionPolicy.ts"]) {
      expect(readFileSync(join(dir, file), "utf8")).not.toMatch(/function assetMentionCatalog/);
    }
    expect(readFileSync(join(dir, "assetMentionCatalog.ts"), "utf8")).toMatch(
      /export function assetMentionCatalog/,
    );
  });
});

describe("canonicalizeMentionFields", () => {
  function seeded() {
    const db = makeDb();
    db.insert(assets)
      .values([
        {
          id: "ast_cafe",
          projectId: "prj_1",
          type: "scene",
          name: "Cafe",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "ast_twin1",
          projectId: "prj_1",
          type: "character",
          name: "Twin",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "ast_twin2",
          projectId: "prj_1",
          type: "character",
          name: "Twin",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "ast_other",
          projectId: "prj_2",
          type: "scene",
          name: "Elsewhere",
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    return db;
  }

  it("rewrites unique names to ids across fields, leaves other text and empty fields alone", () => {
    const db = seeded();
    const result = canonicalizeMentionFields(db, "prj_1", {
      description: "at @[asset:Cafe], 100% sure",
      prompt: undefined,
      note: "no tokens",
    });
    expect(result.fields).toEqual({
      description: "at @[asset:ast_cafe], 100% sure",
      prompt: undefined,
      note: "no tokens",
    });
    expect(result.changed).toBe(true);
    expect(mentionIssueDetails(result.issues)).toBeUndefined();
  });

  it("reports ambiguous and unresolved names once and honours preferredIds; other projects do not leak in", () => {
    const db = seeded();
    const result = canonicalizeMentionFields(db, "prj_1", {
      a: "@[asset:Twin] @[asset:Elsewhere]",
      b: "@[asset:Twin] @[asset:Elsewhere]",
    });
    expect(result.fields.a).toBe("@[asset:Twin] @[asset:Elsewhere]");
    expect(mentionIssueDetails(result.issues)).toEqual({
      mentionIssues: { unresolved: ["Elsewhere"], ambiguous: ["Twin"] },
    });
    const preferred = canonicalizeMentionFields(
      db,
      "prj_1",
      { a: "@[asset:Twin]" },
      { preferredIds: new Set(["ast_twin2"]) },
    );
    expect(preferred.fields.a).toBe("@[asset:ast_twin2]");
  });
});
