import { describe, expect, it } from "vitest";
import { createDb } from "../client.js";
import { ensureCommerceSchema } from "../commerceSchema.js";

describe("commerce schema", () => {
  it("is additive and repeatable and retains immutable adjustment evidence", () => {
    const db = createDb(":memory:");
    ensureCommerceSchema(db);
    const insert = db.$client.prepare(
      "INSERT INTO credit_ledger (id,user_id,delta,kind,reference,reason,created_at) VALUES (?,?,?,?,?,?,?)",
    );
    insert.run("one", "u", 100, "grant", "grant:1", "initial", 1);
    ensureCommerceSchema(db);
    insert.run("two", "u", -20, "correction", "reverse:1", "correct initial", 2);
    expect(db.$client.prepare("SELECT SUM(delta) AS balance FROM credit_ledger").get()).toEqual({
      balance: 80,
    });
    expect(db.$client.prepare("SELECT id FROM credit_ledger ORDER BY created_at").all()).toEqual([
      { id: "one" },
      { id: "two" },
    ]);
    expect(() => insert.run("three", "u", 1, "grant", "grant:1", "duplicate", 3)).toThrow();
    expect(() => insert.run("four", "u", 0.1, "grant", "fraction", "invalid", 4)).toThrow();
    expect(() => db.$client.exec("UPDATE credit_ledger SET delta=0")).toThrow(
      "immutable_credit_ledger",
    );
    expect(() => db.$client.exec("DELETE FROM credit_ledger")).toThrow("immutable_credit_ledger");
    db.$client.close();
  });
});
