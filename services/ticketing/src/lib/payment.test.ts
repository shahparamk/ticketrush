import { test } from "node:test";
import assert from "node:assert/strict";
import { makeMockPaymentProvider, type PaymentLedger, type PaymentRecord, type PaymentStatus } from "./payment.ts";
import { makePaymentHandler } from "../handlers/payment.ts";

// In-memory ledger: each conditional write is checked and applied in one synchronous step (atomic, like DynamoDB)
class FakeLedger implements PaymentLedger {
  rows = new Map<string, PaymentRecord>();
  async get(id: string) {
    const r = this.rows.get(id);
    return r ? { ...r } : undefined;
  }
  async putIfAbsent(record: PaymentRecord) {
    const existing = this.rows.get(record.paymentId);
    if (existing) return { ok: false as const, existing: { ...existing } };
    this.rows.set(record.paymentId, { ...record });
    return { ok: true as const };
  }
  async transition(id: string, from: PaymentStatus, to: PaymentStatus, now: number) {
    const r = this.rows.get(id);
    if (!r || r.status !== from) return false;
    r.status = to;
    r.updatedAt = now;
    return true;
  }
}

function setup(randomValue = 0.9, sleep: (ms: number) => Promise<void> = async () => {}) {
  const ledger = new FakeLedger();
  let rolls = 0;
  const provider = makeMockPaymentProvider({
    ledger,
    failureRate: 0.2,
    random: () => {
      rolls++;
      return randomValue;
    },
    sleep,
    now: () => 1_000,
  });
  return { ledger, provider, rolls: () => rolls };
}

const ORDER = "order-0001";

test("a normal card is charged (and recorded in the provider's ledger)", async () => {
  const { ledger, provider } = setup(0.9);
  const res = await provider.charge({ orderId: ORDER, amountCents: 7500, cardToken: "tok_visa" });
  assert.equal(res.status, "CHARGED");
  assert.match(res.chargeId ?? "", /^ch_/);
  assert.equal(ledger.rows.get(ORDER)?.status, "CHARGED");
});

test("a random decline happens at the configured rate, and tok_decline always declines", async () => {
  assert.equal((await setup(0.1).provider.charge({ orderId: ORDER, amountCents: 7500, cardToken: "tok_visa" })).status, "DECLINED");
  const res = await setup(0.99).provider.charge({ orderId: ORDER, amountCents: 7500, cardToken: "tok_decline" });
  assert.equal(res.status, "DECLINED");
  assert.equal(res.reason, "card_declined");
});

test("retrying a charge returns the SAME decision: no second charge, no re-rolled dice", async () => {
  const { ledger, provider, rolls } = setup(0.9);
  const first = await provider.charge({ orderId: ORDER, amountCents: 7500, cardToken: "tok_visa" });
  const again = await provider.charge({ orderId: ORDER, amountCents: 7500, cardToken: "tok_visa" });
  assert.deepEqual(again, first);
  assert.equal(rolls(), 1);
  assert.equal(ledger.rows.size, 1);
});

test("refunding a charge works once; repeating it is harmless; a later charge retry can't re-charge", async () => {
  const { ledger, provider } = setup(0.9);
  await provider.charge({ orderId: ORDER, amountCents: 7500, cardToken: "tok_visa" });
  assert.equal((await provider.refund({ orderId: ORDER })).status, "REFUNDED");
  assert.equal((await provider.refund({ orderId: ORDER })).status, "REFUNDED");
  assert.equal((await provider.charge({ orderId: ORDER, amountCents: 7500, cardToken: "tok_visa" })).status, "REFUNDED");
  assert.equal(ledger.rows.get(ORDER)?.status, "REFUNDED");
});

test("refunding a declined payment changes nothing", async () => {
  const { provider } = setup(0.1);
  await provider.charge({ orderId: ORDER, amountCents: 7500, cardToken: "tok_visa" });
  assert.equal((await provider.refund({ orderId: ORDER })).status, "DECLINED");
});

test("refund before any charge VOIDS the order, so a later charge never goes through", async () => {
  const { ledger, provider } = setup(0.9);
  assert.equal((await provider.refund({ orderId: ORDER })).status, "VOIDED");
  assert.equal((await provider.charge({ orderId: ORDER, amountCents: 7500, cardToken: "tok_visa" })).status, "VOIDED");
  assert.equal(ledger.rows.get(ORDER)?.status, "VOIDED");
});

test("THE TIMEOUT RACE: the workflow gives up mid-charge -> the slow charge lands too late and moves no money", async () => {
  let finishSlowBank!: () => void;
  const slowBank = new Promise<void>((resolve) => (finishSlowBank = resolve));
  const { ledger, provider } = setup(0.9, () => slowBank);

  const slowCharge = provider.charge({ orderId: ORDER, amountCents: 7500, cardToken: "tok_slow" }); // the bank is thinking...
  const refund = await provider.refund({ orderId: ORDER }); // ...the workflow times out and compensates
  assert.equal(refund.status, "VOIDED");

  finishSlowBank(); // the bank finally answers
  assert.equal((await slowCharge).status, "VOIDED");
  assert.equal(ledger.rows.get(ORDER)?.status, "VOIDED"); // never CHARGED
});

test("bad requests are rejected as InvalidPaymentRequest (never worth retrying)", async () => {
  const { provider } = setup();
  await assert.rejects(provider.charge({ orderId: "x", amountCents: 7500, cardToken: "tok_visa" }), { name: "InvalidPaymentRequest" });
  await assert.rejects(provider.charge({ orderId: ORDER, amountCents: 0, cardToken: "tok_visa" }), { name: "InvalidPaymentRequest" });
  await assert.rejects(provider.charge({ orderId: ORDER, amountCents: 12.5, cardToken: "tok_visa" }), { name: "InvalidPaymentRequest" });
});

test("the Lambda handler routes charge and refund, and rejects unknown actions", async () => {
  const { provider } = setup(0.9);
  const handler = makePaymentHandler(provider);
  assert.equal((await handler({ action: "charge", orderId: ORDER, amountCents: 7500, cardToken: "tok_visa" })).status, "CHARGED");
  assert.equal((await handler({ action: "refund", orderId: ORDER })).status, "REFUNDED");
  await assert.rejects(handler({ action: "steal" } as never), { name: "InvalidPaymentRequest" });
});


test("tok_approve is never declined, even when the random roll would decline", async () => {
  const { provider, rolls } = setup(0.01); // a roll this low declines a normal card
  const res = await provider.charge({ orderId: ORDER, amountCents: 7500, cardToken: "tok_approve" });
  assert.equal(res.status, "CHARGED");
  assert.equal(rolls(), 0); // no dice rolled at all
});