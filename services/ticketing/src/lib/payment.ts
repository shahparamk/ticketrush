import { randomUUID } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";

// A stand-in for an external payment company, with its OWN ledger (separate from orders),
// so the saga test can compare two independent records: what was charged vs what was sold.

export type PaymentStatus = "CHARGED" | "DECLINED" | "REFUNDED" | "VOIDED";

export interface PaymentRecord {
  paymentId: string; // = the order ID: exactly one payment decision per order
  status: PaymentStatus;
  amountCents: number;
  chargeId?: string;
  reason?: string;
  createdAt: number;
  updatedAt: number;
}

export interface PaymentResult {
  orderId: string;
  status: PaymentStatus;
  amountCents: number;
  chargeId?: string;
  reason?: string;
}

export interface ChargeRequest {
  orderId: string;
  amountCents: number;
  cardToken: string;
}

export interface PaymentLedger {
  get(paymentId: string): Promise<PaymentRecord | undefined>;
  // Writes the record only if no record exists for this payment; otherwise returns the existing one
  putIfAbsent(record: PaymentRecord): Promise<{ ok: true } | { ok: false; existing: PaymentRecord }>;
  // Changes the status only if it is currently `from`; false if it wasn't
  transition(paymentId: string, from: PaymentStatus, to: PaymentStatus, nowSeconds: number): Promise<boolean>;
}

// Bad input is never worth retrying (Step Functions is told not to retry this error name)
export class InvalidPaymentRequest extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPaymentRequest";
  }
}

export const TEST_TOKENS = {
  approve: "tok_approve", // always charged (deterministic happy path for tests)
  decline: "tok_decline", // always declined
  slow: "tok_slow", // answers after a long delay (to test the workflow's timeout)
} as const;

const ORDER_ID = /^[A-Za-z0-9-]{8,64}$/;
const MAX_AMOUNT_CENTS = 100_000_00;

export interface ProviderOptions {
  ledger: PaymentLedger;
  failureRate?: number; // share of normal cards declined at random (0..1)
  slowMs?: number; // how long tok_slow takes
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export function makeMockPaymentProvider(opts: ProviderOptions) {
  const ledger = opts.ledger;
  const failureRate = opts.failureRate ?? 0.2;
  const slowMs = opts.slowMs ?? 15_000;
  const random = opts.random ?? Math.random;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));

  const toResult = (r: PaymentRecord): PaymentResult => ({
    orderId: r.paymentId,
    status: r.status,
    amountCents: r.amountCents,
    ...(r.chargeId ? { chargeId: r.chargeId } : {}),
    ...(r.reason ? { reason: r.reason } : {}),
  });

  async function charge(req: ChargeRequest): Promise<PaymentResult> {
    if (!ORDER_ID.test(req.orderId ?? "")) throw new InvalidPaymentRequest("Invalid orderId");
    if (!Number.isInteger(req.amountCents) || req.amountCents <= 0 || req.amountCents > MAX_AMOUNT_CENTS) {
      throw new InvalidPaymentRequest("amountCents must be a positive whole number of cents");
    }
    if (typeof req.cardToken !== "string" || req.cardToken.length < 3 || req.cardToken.length > 64) {
      throw new InvalidPaymentRequest("Invalid cardToken");
    }

    // Already decided for this order? Return THAT decision: a retry never charges twice or re-rolls the dice
    const existing = await ledger.get(req.orderId);
    if (existing) return toResult(existing);

    if (req.cardToken === TEST_TOKENS.slow) await sleep(slowMs); // a slow bank: the workflow may give up meanwhile

    const declined =
      req.cardToken === TEST_TOKENS.decline || (req.cardToken !== TEST_TOKENS.approve && random() < failureRate);
    const t = now();
    const record: PaymentRecord = declined
      ? {
          paymentId: req.orderId,
          status: "DECLINED",
          amountCents: req.amountCents,
          reason: req.cardToken === TEST_TOKENS.decline ? "card_declined" : "insufficient_funds",
          createdAt: t,
          updatedAt: t,
        }
      : {
          paymentId: req.orderId,
          status: "CHARGED",
          amountCents: req.amountCents,
          chargeId: `ch_${randomUUID()}`,
          createdAt: t,
          updatedAt: t,
        };

    // "Only if new": if a refund VOIDED this order while we were slow, our charge is NOT recorded
    const put = await ledger.putIfAbsent(record);
    return toResult(put.ok ? record : put.existing);
  }

  async function refund(req: { orderId: string }): Promise<PaymentResult> {
    if (!ORDER_ID.test(req.orderId ?? "")) throw new InvalidPaymentRequest("Invalid orderId");

    for (let attempt = 0; attempt < 3; attempt++) {
      const existing = await ledger.get(req.orderId);

      if (!existing) {
        // No charge recorded (yet): VOID the order, so a late, slow charge can never succeed afterwards
        const t = now();
        const voided: PaymentRecord = {
          paymentId: req.orderId,
          status: "VOIDED",
          amountCents: 0,
          reason: "voided_before_charge",
          createdAt: t,
          updatedAt: t,
        };
        const put = await ledger.putIfAbsent(voided);
        if (put.ok) return toResult(voided);
        continue; // a charge landed in between: look again
      }

      // DECLINED, VOIDED or already REFUNDED: there's nothing to give back
      if (existing.status !== "CHARGED") return toResult(existing);

      if (await ledger.transition(req.orderId, "CHARGED", "REFUNDED", now())) {
        return toResult({ ...existing, status: "REFUNDED" });
      }
      // the status changed under us: look again
    }
    throw new Error("Refund kept racing with another update; safe to retry");
  }

  return { charge, refund };
}

export type MockPaymentProvider = ReturnType<typeof makeMockPaymentProvider>;

export class DynamoPaymentLedger implements PaymentLedger {
  private readonly doc: DynamoDBDocumentClient;
  private readonly table: string;

  constructor(table: string, client: DynamoDBClient = new DynamoDBClient({})) {
    this.table = table;
    this.doc = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  }

  async get(paymentId: string): Promise<PaymentRecord | undefined> {
    const res = await this.doc.send(new GetCommand({ TableName: this.table, Key: { paymentId }, ConsistentRead: true }));
    return res.Item as PaymentRecord | undefined;
  }

  async putIfAbsent(record: PaymentRecord): Promise<{ ok: true } | { ok: false; existing: PaymentRecord }> {
    try {
      await this.doc.send(
        new PutCommand({ TableName: this.table, Item: record, ConditionExpression: "attribute_not_exists(paymentId)" }),
      );
      return { ok: true };
    } catch (err) {
      if ((err as { name?: string }).name !== "ConditionalCheckFailedException") throw err;
      const existing = await this.get(record.paymentId);
      if (!existing) throw new Error("Payment record vanished during a conditional write");
      return { ok: false, existing };
    }
  }

  async transition(paymentId: string, from: PaymentStatus, to: PaymentStatus, nowSeconds: number): Promise<boolean> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { paymentId },
          UpdateExpression: "SET #status = :to, updatedAt = :now",
          ConditionExpression: "#status = :from",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":to": to, ":from": from, ":now": nowSeconds },
        }),
      );
      return true;
    } catch (err) {
      if ((err as { name?: string }).name === "ConditionalCheckFailedException") return false;
      throw err;
    }
  }
}