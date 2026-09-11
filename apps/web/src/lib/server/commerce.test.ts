import { createDb, projects, runMigrations, users } from "@markartland/db";
import { AsyncJobRejectedError } from "@markartland/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_COMMERCE_CONFIG,
  accountCommerce,
  adjustAccount,
  balance,
  pendingReservations,
  reconcileReservation,
  reserveCredits,
  saveCommerceConfig,
  settleCredits,
  settleRecoveredMedia,
  withCreditCharge,
} from "./commerce";

const databases: ReturnType<typeof createDb>[] = [];
function fixture() {
  const db = createDb(":memory:");
  databases.push(db);
  runMigrations(db);
  db.insert(users)
    .values([
      { id: "u", name: "user", passwordHash: "h", createdAt: 1 },
      { id: "a", name: "admin", passwordHash: "h", role: "admin", createdAt: 1 },
    ])
    .run();
  db.insert(projects)
    .values({ id: "p", name: "project", userId: "u", createdAt: 1, updatedAt: 1 })
    .run();
  adjustAccount(db, "a", {
    userId: "u",
    tier: "plus",
    targetBalance: 100,
    expiresAt: null,
    requestId: "initial-grant",
    reason: "initial grant",
  });
  saveCommerceConfig(db, {
    ...DEFAULT_COMMERCE_CONFIG,
    version: 2,
    tariffs: [
      { providerId: "api", model: "m", kind: "text", unit: "token", creditsPerUnit: 0.01 },
      { providerId: "api", model: "m", kind: "image", unit: "image", creditsPerUnit: 10 },
      { providerId: "api", model: "m", kind: "video", unit: "second", creditsPerUnit: 2 },
      { providerId: "api", model: "m", kind: "tts", unit: "character", creditsPerUnit: 0.01 },
    ],
  });
  return db;
}
const input = {
  projectId: "p",
  providerId: "api",
  model: "m",
  kind: "image" as const,
  personal: false,
  requestId: "job1",
  maxUnits: 2,
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const db of databases.splice(0)) db.$client.close();
});
describe("commercial credit ledger", () => {
  it("reserves before external work, settles actual units and replays once", async () => {
    const db = fixture();
    const operation = vi.fn(async () => {
      expect(balance(db, "u")).toBe(80);
      return "/image.png";
    });
    await withCreditCharge(db, input, operation, () => 1);
    expect(balance(db, "u")).toBe(90);
    expect(await withCreditCharge(db, input, operation)).toBe("/image.png");
    expect(operation).toHaveBeenCalledTimes(1);
    await expect(withCreditCharge(db, { ...input, projectId: "other" }, operation)).rejects.toThrow(
      "idempotency_conflict",
    );
  });
  it("personal connections are free and administrators are unlimited only on server", async () => {
    const db = fixture();
    await withCreditCharge(db, { ...input, personal: true }, async () => "result");
    expect(balance(db, "u")).toBe(100);
    expect(accountCommerce(db, "a").unlimited).toBe(true);
    vi.stubEnv("NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT", "local");
    expect(accountCommerce(db, "a").unlimited).toBe(false);
    await expect(withCreditCharge(db, input, async () => "bad")).rejects.toThrow(
      "official_server_required",
    );
  });
  it("blocks unpriced, zero-unit and overdrawn requests before external work", async () => {
    const db = fixture();
    const call = vi.fn(async () => "result");
    await expect(withCreditCharge(db, { ...input, model: "unknown" }, call)).rejects.toThrow(
      "price_unavailable",
    );
    await expect(withCreditCharge(db, { ...input, maxUnits: 11 }, call)).rejects.toThrow(
      "insufficient_credits",
    );
    await expect(withCreditCharge(db, { ...input, maxUnits: 0 }, call)).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
  });
  it("concurrent calls cannot spend the same balance", async () => {
    const db = fixture();
    let finish!: () => void;
    const hold = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const first = withCreditCharge(db, { ...input, maxUnits: 8 }, async () => {
      await hold;
      return "first";
    });
    await expect(
      withCreditCharge(db, { ...input, requestId: "second", maxUnits: 3 }, async () => "bad"),
    ).rejects.toThrow("insufficient_credits");
    finish();
    await first;
    expect(balance(db, "u")).toBe(20);
  });
  it("releases structured rejection and retries without a second release", async () => {
    const db = fixture();
    await expect(
      withCreditCharge(db, input, async () => {
        throw new AsyncJobRejectedError("denied", 401);
      }),
    ).rejects.toThrow();
    expect(balance(db, "u")).toBe(100);
    await withCreditCharge(db, input, async () => "ok");
    expect(balance(db, "u")).toBe(80);
  });
  it("untrusted error text cannot trigger a refund; uncertain results require reconciliation", async () => {
    const db = fixture();
    reserveCredits(db, { ...input, requestId: "active" });
    expect(pendingReservations(db)).toEqual([]);
    await expect(
      withCreditCharge(db, input, async () => {
        throw new Error("HTTP 401 rejected timeout");
      }),
    ).rejects.toThrow();
    expect(balance(db, "u")).toBe(60);
    await expect(withCreditCharge(db, input, async () => "duplicate")).rejects.toThrow(
      "billing_request_pending",
    );
    const rows = pendingReservations(db);
    expect(rows).toHaveLength(1);
    const adjustment = {
      reservationId: rows[0]!.id,
      failed: true,
      units: 0,
      reason: "confirmed provider failure",
    };
    reconcileReservation(db, "a", adjustment);
    reconcileReservation(db, "a", adjustment);
    expect(balance(db, "u")).toBe(80);
    expect(pendingReservations(db)).toEqual([]);
  });
  it.each(["text", "video", "tts"] as const)("meters %s with the configured unit", async (kind) => {
    const db = fixture();
    await withCreditCharge(db, { ...input, kind, maxUnits: 10 }, async () => "ok");
    expect(balance(db, "u")).toBe(kind === "video" ? 80 : 99);
  });
  it("freezes quotation version and settles recovered media only once", () => {
    const db = fixture();
    const quote = reserveCredits(db, { ...input, taskId: "task" });
    saveCommerceConfig(db, { ...DEFAULT_COMMERCE_CONFIG, version: 3 });
    settleRecoveredMedia(db, "task", "result", 1);
    settleRecoveredMedia(db, "task", "result", 1);
    expect(balance(db, "u")).toBe(90);
    expect(() => settleCredits(db, quote, 2)).toThrow("idempotency_conflict");
  });
  it("adjustments are idempotent, auditable and expire without deleting balance", () => {
    const db = fixture();
    const change = {
      userId: "u",
      tier: "pro",
      targetBalance: 50,
      expiresAt: Date.now() - 1,
      reason: "correction",
      requestId: "adjustment-1",
    };
    adjustAccount(db, "a", change);
    adjustAccount(db, "a", change);
    expect(accountCommerce(db, "u")).toMatchObject({ balance: 50, tier: "free" });
    expect(() => adjustAccount(db, "a", { ...change, targetBalance: 60 })).toThrow(
      "idempotency_conflict",
    );
    expect(() => db.$client.exec("DELETE FROM credit_ledger")).toThrow("immutable_credit_ledger");
    expect(
      db.$client.prepare("SELECT SUM(delta) AS value FROM credit_ledger WHERE user_id='u'").get(),
    ).toEqual({ value: 50 });
  });
  it("rejects stale versions, duplicate tariffs and mismatched service units", () => {
    const db = fixture();
    expect(() => saveCommerceConfig(db, { ...DEFAULT_COMMERCE_CONFIG, version: 2 })).toThrow(
      "version_conflict",
    );
    expect(() =>
      saveCommerceConfig(db, {
        ...DEFAULT_COMMERCE_CONFIG,
        version: 3,
        tariffs: [
          { providerId: "api", model: "m", kind: "video", unit: "image", creditsPerUnit: 1 },
        ],
      }),
    ).toThrow();
  });
});
