import * as schema from "@muvka/db";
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
      expect(exception.kind).toMatch(/^(?:purge|legacy|migration|maintenance|bootstrap|archive)$/);
    }
  });

  it("forbids update and delete for append-only records", () => {
    for (const table of ["approvalEvents", "usageRecords", "versionSnapshots"]) {
      expect(ownershipByTable.get(table)?.writePolicy).toBe("append_only");
    }
  });

  it("registers the capability-upgrade tables with their command owners", () => {
    expect(ownershipByTable.get("mediaCandidateSources")?.commandOwner).toContain(
      "mediaCandidates.ts",
    );
    for (const table of [
      "referenceBreakdowns",
      "referenceBreakdownShots",
      "storyboardReferenceSuggestions",
    ]) {
      expect(ownershipByTable.get(table)?.commandOwner).toContain("referenceBreakdownCommands.ts");
    }
    expect(ownershipByTable.get("agentQueuedInputs")?.commandOwner).toContain(
      "agentQueueCommands.ts",
    );
    expect(ownershipByTable.get("providerTrials")?.commandOwner).toContain(
      "providerTrialCommands.ts",
    );
    for (const table of ["agentQueuedInputs", "providerTrials", "referenceBreakdowns"]) {
      expect(ownershipByTable.get(table)?.writePolicy).toBe("owner_only");
    }
  });

  it("adds read-only query owners without widening command owners", () => {
    expect(ownershipByTable.get("settings")?.queryOwner).toContain("outboundNetworkSettings.ts");
    expect(ownershipByTable.get("assets")?.queryOwner).toContain("assetMentionCatalog.ts");
    expect(ownershipByTable.get("novels")?.queryOwner).toContain("projectTextSearch.ts");
    for (const ownership of DATA_OBJECT_OWNERSHIP) {
      expect(ownership.commandOwner).not.toContain("projectTextSearch.ts");
      expect(ownership.commandOwner).not.toContain("assetMentionCatalog.ts");
      expect(ownership.commandOwner).not.toContain("outboundNetworkSettings.ts");
    }
  });

  it("allows the archive exception kind only for the archive import writer and export slice", () => {
    const archive = DATA_OBJECT_OWNERSHIP.flatMap((entry) => entry.writeExceptions).filter(
      (exception) => exception.kind === "archive",
    );
    expect(archive.length).toBeGreaterThan(0);
    for (const exception of archive) {
      expect([
        "apps/web/src/lib/server/projectArchive/importWriter.ts",
        "apps/web/src/lib/server/projectArchive/slice.ts",
      ]).toContain(exception.path);
      expect(exception.reason.length).toBeGreaterThan(10);
    }
    const sessionOwners = ["agentSessions", "agentContextPins", "agentDecisionCandidates"].flatMap(
      (table) => ownershipByTable.get(table)?.writeExceptions ?? [],
    );
    expect(sessionOwners.some((exception) => exception.kind === "archive")).toBe(false);
  });
});
