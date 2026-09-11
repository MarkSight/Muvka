import { type MarkArtLandDb, eq, projects, settings, users } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { z } from "zod";
import { isLocalEdition } from "./deployment";

export const Tier = z.enum(["free", "plus", "pro", "ultra"]);
export const Service = z.enum(["text", "image", "video", "tts"]);
const Amount = z.number().int().min(0).max(1_000_000_000);
const Plan = z.object({ priceCents: Amount, credits: Amount }).strict();
export const SERVICE_UNITS = {
  text: "token",
  image: "image",
  video: "second",
  tts: "character",
} as const;
export const CommerceConfig = z
  .object({
    version: z.number().int().positive(),
    plans: z.object({ free: Plan, plus: Plan, pro: Plan, ultra: Plan }).strict(),
    tariffs: z
      .array(
        z
          .object({
            providerId: z.string().trim().min(1).max(128),
            model: z.string().trim().min(1).max(256),
            kind: Service,
            unit: z.enum(["token", "image", "second", "character"]),
            creditsPerUnit: z.number().finite().positive().max(1_000_000),
          })
          .strict(),
      )
      .max(2000),
  })
  .strict()
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    config.tariffs.forEach((row, index) => {
      const key = JSON.stringify([row.providerId, row.model, row.kind]);
      if (seen.has(key) || row.unit !== SERVICE_UNITS[row.kind])
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "invalid_tariff",
          path: ["tariffs", index],
        });
      seen.add(key);
    });
  });
export type CommerceConfiguration = z.infer<typeof CommerceConfig>;
export const DEFAULT_COMMERCE_CONFIG: CommerceConfiguration = {
  version: 1,
  plans: {
    free: { priceCents: 0, credits: 0 },
    plus: { priceCents: 2000, credits: 2000 },
    pro: { priceCents: 10000, credits: 10000 },
    ultra: { priceCents: 20000, credits: 20000 },
  },
  tariffs: [],
};
export const COMMERCE_INTEGRATIONS = {
  payments: "not_configured",
  serverConfigSync: "reserved",
  officialProxy: "reserved",
} as const;
/** Bump when the public contract gains fields clients may rely on. */
export const PUBLIC_CONTRACT_VERSION = 1;

/**
 * The versioned PUBLIC catalog contract (D-009): integration status only.
 * serverConfigSync stays "reserved" until a trusted remote config server
 * exists; startup reads the persisted local config and NEVER fetches an
 * unconfigured endpoint. If a future remote refresh fails, the last validated
 * config stays in force — startup must never fail because sync failed.
 */
export function publicCommerceContract() {
  return { contractVersion: PUBLIC_CONTRACT_VERSION, integrations: { ...COMMERCE_INTEGRATIONS } };
}

/**
 * Planned payment integration (D-005/D-009): an order's idempotency key
 * REUSES the credit-ledger unique reference owner, so a future trusted
 * webhook grants credits by appending one row with this reference — replaying
 * the same order can never double-grant. No payment code runs today: no
 * buttons, no webhooks, no key downloads until a payment provider is
 * configured (see design doc settlement conditions).
 */
export function paymentOrderReference(orderId: string): string {
  return `payment_order:${orderId}`;
}
const CONFIG_KEY = "commerce.config.v1";
export function commerceConfig(db: MarkArtLandDb): CommerceConfiguration {
  const row = db.select().from(settings).where(eq(settings.key, CONFIG_KEY)).get();
  return CommerceConfig.parse(row ? JSON.parse(row.value) : DEFAULT_COMMERCE_CONFIG);
}
export function saveCommerceConfig(db: MarkArtLandDb, raw: unknown) {
  const value = CommerceConfig.parse(raw);
  return db.$client
    .transaction(() => {
      if (value.version !== commerceConfig(db).version + 1) throw new Error("version_conflict");
      db.insert(settings)
        .values({ key: CONFIG_KEY, value: JSON.stringify(value) })
        .onConflictDoUpdate({ target: settings.key, set: { value: JSON.stringify(value) } })
        .run();
      return value;
    })
    .immediate();
}
export interface LedgerRow {
  id: string;
  user_id: string;
  delta: number;
  kind: string;
  reference: string;
  actor_id: string | null;
  reason: string;
  metadata: string;
  created_at: number;
}
function receipt(db: MarkArtLandDb, reference: string): LedgerRow | undefined {
  return db.$client.prepare("SELECT * FROM credit_ledger WHERE reference=?").get(reference) as
    | LedgerRow
    | undefined;
}
function append(db: MarkArtLandDb, row: Omit<LedgerRow, "id" | "created_at">) {
  db.$client
    .prepare(
      "INSERT INTO credit_ledger (id,user_id,delta,kind,reference,actor_id,reason,metadata,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .run(
      newId("crd"),
      row.user_id,
      row.delta,
      row.kind,
      row.reference,
      row.actor_id,
      row.reason,
      row.metadata,
      now(),
    );
}
export function balance(db: MarkArtLandDb, userId: string): number {
  return (
    db.$client
      .prepare("SELECT COALESCE(SUM(delta),0) AS total FROM credit_ledger WHERE user_id=?")
      .get(userId) as { total: number }
  ).total;
}
export function accountCommerce(db: MarkArtLandDb, userId: string) {
  const user = db.select().from(users).where(eq(users.id, userId)).get();
  if (!user) throw new Error("not_found");
  const plan = db.$client
    .prepare("SELECT tier,expires_at FROM account_plans WHERE user_id=?")
    .get(userId) as { tier: z.infer<typeof Tier>; expires_at: number | null } | undefined;
  return {
    balance: balance(db, userId),
    unlimited: user.role === "admin" && !isLocalEdition(),
    tier: plan && (plan.expires_at === null || plan.expires_at > now()) ? plan.tier : "free",
    expiresAt: plan?.expires_at ?? null,
  };
}
export function accountLedger(db: MarkArtLandDb, userId: string, offset = 0) {
  return db.$client
    .prepare(
      "SELECT * FROM credit_ledger WHERE user_id=? ORDER BY created_at DESC,id DESC LIMIT 50 OFFSET ?",
    )
    .all(userId, offset) as LedgerRow[];
}
export const AccountAdjustment = z
  .object({
    userId: z.string().min(1).max(128),
    tier: Tier,
    targetBalance: Amount,
    expiresAt: z.number().int().positive().nullable(),
    reason: z.string().trim().min(1).max(500),
    requestId: z.string().min(8).max(128),
  })
  .strict();
export function adjustAccount(db: MarkArtLandDb, actorId: string, raw: unknown) {
  const input = AccountAdjustment.parse(raw);
  return db.$client
    .transaction(() => {
      const reference = `admin:${actorId}:${input.requestId}`;
      const previous = receipt(db, reference);
      const metadata = JSON.stringify(input);
      if (previous) {
        if (previous.metadata !== metadata) throw new Error("idempotency_conflict");
        return accountCommerce(db, input.userId);
      }
      accountCommerce(db, input.userId);
      append(db, {
        user_id: input.userId,
        delta: input.targetBalance - balance(db, input.userId),
        kind: "admin_adjustment",
        reference,
        actor_id: actorId,
        reason: input.reason,
        metadata,
      });
      db.$client
        .prepare(
          "INSERT INTO account_plans (user_id,tier,expires_at,updated_at) VALUES (?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET tier=excluded.tier,expires_at=excluded.expires_at,updated_at=excluded.updated_at",
        )
        .run(input.userId, input.tier, input.expiresAt, now());
      return accountCommerce(db, input.userId);
    })
    .immediate();
}

const BillingRequest = z
  .object({
    projectId: z.string().min(1),
    providerId: z.string().min(1),
    model: z.string().min(1),
    kind: Service,
    personal: z.boolean(),
    requestId: z.string().min(1).max(256),
    maxUnits: z.number().finite().positive().max(1_000_000_000),
    taskId: z.string().optional(),
    configFingerprint: z.string().optional(),
  })
  .strict();
export type BillingInput = z.infer<typeof BillingRequest>;
export interface Reservation {
  userId: string;
  credits: number;
  rate: number;
  version: number;
  input: BillingInput;
}
export function reserveCredits(db: MarkArtLandDb, raw: BillingInput): Reservation | null {
  const input = BillingRequest.parse(raw);
  const userId = db.select().from(projects).where(eq(projects.id, input.projectId)).get()?.userId;
  if (!userId) throw new Error("billing_owner_missing");
  if (input.personal || accountCommerce(db, userId).unlimited) return null;
  if (isLocalEdition()) throw new Error("official_server_required");
  return db.$client
    .transaction(() => {
      const config = commerceConfig(db);
      const tariff = config.tariffs.find(
        (row) =>
          row.providerId === input.providerId &&
          row.model === input.model &&
          row.kind === input.kind,
      );
      if (!tariff) throw new Error("price_unavailable");
      const credits = Math.ceil(input.maxUnits * tariff.creditsPerUnit);
      if (!Number.isSafeInteger(credits) || credits > 1_000_000_000)
        throw new Error("quote_too_large");
      if (receipt(db, `${input.requestId}:reserve`)) throw new Error("billing_request_pending");
      if (balance(db, userId) < credits) throw new Error("insufficient_credits");
      const reservation = {
        userId,
        credits,
        rate: tariff.creditsPerUnit,
        version: config.version,
        input,
      };
      append(db, {
        user_id: userId,
        delta: -credits,
        kind: "reserve",
        reference: `${input.requestId}:reserve`,
        actor_id: userId,
        reason: input.kind,
        metadata: JSON.stringify(reservation),
      });
      return reservation;
    })
    .immediate();
}
export function settleCredits(
  db: MarkArtLandDb,
  reservation: Reservation | null,
  units: number,
  failed = false,
  result?: string,
  reconciliation?: { actorId: string; reason: string },
) {
  if (!reservation) return;
  z.number().finite().nonnegative().parse(units);
  const actual = failed ? 0 : Math.min(reservation.credits, Math.ceil(units * reservation.rate));
  db.$client
    .transaction(() => {
      const reference = `${reservation.input.requestId}:settle`;
      const metadata = JSON.stringify({
        actual,
        units,
        failed,
        version: reservation.version,
        ...(result ? { result } : {}),
        ...(reconciliation ? { reconciliation } : {}),
      });
      const previous = receipt(db, reference);
      if (previous) {
        if (previous.metadata !== metadata) throw new Error("idempotency_conflict");
        return;
      }
      const original = receipt(db, `${reservation.input.requestId}:reserve`);
      if (!original || original.metadata !== JSON.stringify(reservation))
        throw new Error("reservation_mismatch");
      append(db, {
        user_id: reservation.userId,
        delta: reservation.credits - actual,
        kind: failed ? "release" : "settle",
        reference,
        actor_id: reconciliation?.actorId ?? reservation.userId,
        reason: reconciliation?.reason ?? reservation.input.kind,
        metadata,
      });
    })
    .immediate();
}
function confirmedRejection(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const value = current as { name?: string; statusCode?: number; cause?: unknown };
    if (value.name === "AsyncJobSubmissionUnknownError") return false;
    if (value.name === "AsyncJobRejectedError") return true;
    if (
      value.name === "AI_APICallError" &&
      value.statusCode &&
      value.statusCode >= 400 &&
      value.statusCode < 500 &&
      value.statusCode !== 408
    )
      return true;
    current = value.cause;
  }
  return false;
}
/** Call sites supply trusted resolved credentials, never a client's billing flag. */
export async function withCreditCharge<T>(
  db: MarkArtLandDb,
  raw: BillingInput,
  operation: () => Promise<T>,
  actualUnits: (value: T) => number | null = () => raw.maxUnits,
): Promise<T> {
  let input = BillingRequest.parse(raw);
  for (let attempt = 0; attempt < 20; attempt++) {
    const previous = receipt(db, `${input.requestId}:reserve`);
    if (!previous) break;
    const reservation = JSON.parse(previous.metadata) as Reservation;
    if (JSON.stringify(reservation.input) !== JSON.stringify(input))
      throw new Error("idempotency_conflict");
    const settled = receipt(db, `${input.requestId}:settle`);
    if (!settled) throw new Error("billing_request_pending");
    const result = JSON.parse(settled.metadata) as { failed: boolean; result?: string };
    if (!result.failed) {
      if (result.result) return result.result as T;
      throw new Error("billing_request_completed");
    }
    input = { ...input, requestId: `${input.requestId}:retry` };
    if (attempt === 19) throw new Error("billing_retry_limit");
  }
  const reservation = reserveCredits(db, input);
  try {
    const result = await operation();
    const units = actualUnits(result);
    if (units === null) {
      if (!reservation) return result;
      // Success with unknown usage: never fabricate a zero-consumption settle.
      // Keep the reservation pending and flag it for admin reconciliation.
      append(db, {
        user_id: reservation.userId,
        delta: 0,
        kind: "uncertain",
        reference: `${input.requestId}:uncertain`,
        actor_id: reservation.userId,
        reason: "usage_unknown",
        metadata: "{}",
      });
      return result;
    }
    settleCredits(db, reservation, units, false, typeof result === "string" ? result : undefined);
    return result;
  } catch (error) {
    if (reservation && !receipt(db, `${input.requestId}:settle`)) {
      if (confirmedRejection(error)) settleCredits(db, reservation, 0, true);
      else
        append(db, {
          user_id: reservation.userId,
          delta: 0,
          kind: "uncertain",
          reference: `${input.requestId}:uncertain`,
          actor_id: reservation.userId,
          reason: "provider_outcome_unknown",
          metadata: "{}",
        });
    }
    throw error;
  }
}
function canReconcile(db: MarkArtLandDb, row: LedgerRow): boolean {
  const reservation = JSON.parse(row.metadata) as Reservation;
  const task = reservation.input.taskId
    ? (db.$client.prepare("SELECT state FROM tasks WHERE id=?").get(reservation.input.taskId) as
        | { state: string }
        | undefined)
    : undefined;
  if (task && ["pending", "running", "queued"].includes(task.state)) return false;
  return (
    Boolean(receipt(db, `${reservation.input.requestId}:uncertain`)) ||
    (task && ["failed", "cancelled"].includes(task.state)) ||
    row.created_at < now() - 24 * 60 * 60 * 1000
  );
}
export function pendingReservations(db: MarkArtLandDb): LedgerRow[] {
  const rows = db.$client
    .prepare(
      "SELECT r.* FROM credit_ledger r LEFT JOIN credit_ledger s ON s.reference=substr(r.reference,1,length(r.reference)-8)||':settle' WHERE r.kind='reserve' AND s.id IS NULL ORDER BY r.created_at LIMIT 500",
    )
    .all() as LedgerRow[];
  return rows.filter((row) => canReconcile(db, row));
}
export const Reconciliation = z
  .object({
    reservationId: z.string().min(1).max(128),
    failed: z.boolean(),
    units: z.number().finite().nonnegative().max(1_000_000_000),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
export function reconcileReservation(db: MarkArtLandDb, actorId: string, raw: unknown) {
  const input = Reconciliation.parse(raw);
  return db.$client
    .transaction(() => {
      const row = db.$client
        .prepare("SELECT * FROM credit_ledger WHERE id=? AND kind='reserve'")
        .get(input.reservationId) as LedgerRow | undefined;
      if (!row) throw new Error("not_found");
      if (!canReconcile(db, row)) throw new Error("billing_request_active");
      settleCredits(
        db,
        JSON.parse(row.metadata) as Reservation,
        input.units,
        input.failed,
        undefined,
        { actorId, reason: input.reason },
      );
    })
    .immediate();
}
/** Recovery finds the original task reservation rather than re-quoting current prices. */
export function settleRecoveredMedia(
  db: MarkArtLandDb,
  taskId: string,
  result: string,
  units: number,
) {
  const rows = db.$client
    .prepare(
      "SELECT r.* FROM credit_ledger r LEFT JOIN credit_ledger s ON s.reference=substr(r.reference,1,length(r.reference)-8)||':settle' WHERE r.kind='reserve' AND s.id IS NULL AND json_extract(r.metadata,'$.input.taskId')=?",
    )
    .all(taskId) as LedgerRow[];
  if (rows.length > 1) throw new Error("ambiguous_recovery_charge");
  if (rows[0]) settleCredits(db, JSON.parse(rows[0].metadata) as Reservation, units, false, result);
}

/**
 * Recovery settlement for one idempotent billing reference (per shot/request):
 * settles the ORIGINAL reservation at its ORIGINAL rate — never a fresh quote.
 * No-op when the request never reserved (personal/unlimited) or already settled.
 */
export function settleRecoveredRequest(
  db: MarkArtLandDb,
  requestId: string,
  result: string,
  units: number,
) {
  const row = receipt(db, `${requestId}:reserve`);
  if (!row || receipt(db, `${requestId}:settle`)) return;
  settleCredits(db, JSON.parse(row.metadata) as Reservation, units, false, result);
}
