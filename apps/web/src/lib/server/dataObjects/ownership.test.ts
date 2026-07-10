import * as schema from "@markartland/db";
import { isTable } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { DATA_OBJECT_OWNERSHIP, ownershipByTable } from "./ownership";

function schemaTableKeys(): string[] {
  return Object.entries(schema)
    .flatMap(([key, value]) => (isTable(value) ? [key] : []))
    .sort();
}

describe("data object ownership registry", () => {
  it("classifies every schema table exactly once", () => {
    const classified = DATA_OBJECT_OWNERSHIP.flatMap((entry) => entry.tables).sort();
    expect(classified).toEqual(schemaTableKeys());
    expect(new Set(classified).size).toBe(classified.length);
    expect(ownershipByTable.size).toBe(classified.length);
  });

  it("keeps established owners as registry authorities", () => {
    expect(ownershipByTable.get("projects")?.commandOwner).toContain("projectDeletion.ts");
    expect(ownershipByTable.get("storyboards")?.commandOwner).toContain("storyboardWrite.ts");
    expect(ownershipByTable.get("mediaCandidates")?.commandOwner).toContain("mediaCandidates.ts");
    expect(ownershipByTable.get("chapterEvents")?.commandOwner).toContain("novelOrdering.ts");
    expect(ownershipByTable.get("scenarioConfigs")?.commandOwner).toContain("scenarios.ts");
    expect(ownershipByTable.get("skillRoutes")?.commandOwner).toContain("skillRouting");
  });

  it("limits direct-write exceptions to named maintenance paths", () => {
    const exceptions = DATA_OBJECT_OWNERSHIP.flatMap((entry) => entry.writeExceptions);
    expect(exceptions.length).toBeGreaterThan(0);
    for (const exception of exceptions) {
      expect(exception.path).toMatch(/\.(?:ts|mjs)$/);
      expect(exception.reason.length).toBeGreaterThan(10);
      expect(exception.kind).toMatch(/^(?:purge|legacy|migration|maintenance|bootstrap)$/);
    }
  });

  it("forbids update and delete for append-only records", () => {
    for (const table of ["approvalEvents", "usageRecords", "versionSnapshots"]) {
      expect(ownershipByTable.get(table)?.writePolicy).toBe("append_only");
    }
  });
});
