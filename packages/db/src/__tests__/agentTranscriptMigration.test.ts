import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";

describe("agent transcript migration", () => {
  it("adds a non-destructive empty presentation transcript to existing conversations", () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(`
      CREATE TABLE agent_sessions (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        messages TEXT NOT NULL,
        chunks TEXT NOT NULL,
        model TEXT NOT NULL,
        title TEXT NOT NULL,
        deleted_at INTEGER NOT NULL,
        last_message_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO agent_sessions VALUES (
        'session-1',
        'project-1',
        'system',
        '[{"role":"user","content":"legacy"}]',
        '[]',
        '',
        'Legacy',
        0,
        1,
        1,
        1
      );
    `);
    const migration = readFileSync(
      new URL("../../drizzle/0011_agent_transcript.sql", import.meta.url),
      "utf8",
    );

    for (const statement of migration.split("--> statement-breakpoint")) {
      if (statement.trim()) sqlite.exec(statement);
    }

    expect(
      sqlite
        .prepare("SELECT messages, transcript FROM agent_sessions WHERE id = ?")
        .get("session-1"),
    ).toEqual({
      messages: '[{"role":"user","content":"legacy"}]',
      transcript: '{"version":1,"messages":[],"pendingUserQuestion":null,"turn":null,"revision":0}',
    });
  });
});
