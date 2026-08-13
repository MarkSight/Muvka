import { describe, expect, it } from "vitest";
import { createDb } from "../client";
import { ensureChapterEventSourceAnchorSchema, runMigrations } from "../migrate";

describe("chapter event source anchor compatibility", () => {
  it("adds nullable anchors and pending defaults idempotently", () => {
    const db = createDb(":memory:");
    runMigrations(db);
    ensureChapterEventSourceAnchorSchema(db);

    const columns = db.$client.prepare("PRAGMA table_info(chapter_events)").all() as {
      name: string;
      dflt_value: string | null;
    }[];
    const byName = new Map(columns.map((column) => [column.name, column]));
    expect(byName.get("source_start")?.dflt_value).toBeNull();
    expect(byName.get("source_end")?.dflt_value).toBeNull();
    expect(byName.get("source_quote")?.dflt_value).toBe("''");
    expect(byName.get("confirm_state")?.dflt_value).toBe("'pending'");
    expect(byName.get("confirmed_at")?.dflt_value).toBeNull();

    expect(() => ensureChapterEventSourceAnchorSchema(db)).not.toThrow();
  });
});
