import { test } from "node:test";
import assert from "node:assert/strict";
import { makeCheckoutSteps } from "./checkout.ts";
import type { CheckoutRepo, OrderItem, OrderSeat, OrderStatus } from "./orders.ts";
import type { PutResult, ReceiptStore } from "./receipts.ts";
import type { SeatItem } from "./seats.ts";
import { makeCheckoutHandler } from "../handlers/checkout.ts";

// In-memory stand-in: every all-or-nothing operation checks ALL its conditions before changing anything
class FakeCheckoutRepo implements CheckoutRepo {
  seats = new Map<string, SeatItem>();
  orders = new Map<string, OrderItem>();
  buyerHolds = new Map<string, Record<string, number>>();

  private ours(order: OrderItem, s: OrderSeat): boolean {
    const seat = this.seats.get(s.seatId);
    return !!seat && seat.status === "held" && seat.holderId === order.buyerId && seat.holdId === s.holdId;
  }
  async getOrder(id: string) {
    const o = this.orders.get(id);
    return o ? structuredClone(o) : undefined;
  }
  async extendHolds(order: OrderItem, now: number) {
    if (!order.seats.every((s) => this.ours(order, s) && (this.seats.get(s.seatId)?.holdExpiresAt ?? 0) > now)) return false;
    for (const s of order.seats) this.seats.get(s.seatId)!.holdExpiresAt = order.checkoutDeadline;
    return true;
  }
  async confirmOrder(order: OrderItem, now: number) {
    const o = this.orders.get(order.orderId);
    if (!o || o.status !== "PENDING" || !order.seats.every((s) => this.ours(order, s))) return false;
    for (const s of order.seats) {
      const seat = this.seats.get(s.seatId)!;
      seat.status = "sold";
      delete seat.holdExpiresAt;
      seat.version += 1;
    }
    o.status = "CONFIRMED";
    o.updatedAt = now;
    return true;
  }
  async releaseSeat(order: OrderItem, s: OrderSeat) {
    if (!this.ours(order, s)) return false;
    const seat = this.seats.get(s.seatId)!;
    seat.status = "available";
    delete seat.holderId;
    delete seat.holdId;
    delete seat.holdExpiresAt;
    seat.version += 1;
    return true;
  }
  async removeBuyerHolds(order: OrderItem) {
    const holds = this.buyerHolds.get(order.buyerId);
    if (holds) for (const s of order.seats) delete holds[s.seatId];
  }
  async markFailed(order: OrderItem, reason: string, now: number): Promise<OrderStatus> {
    const o = this.orders.get(order.orderId)!;
    if (o.status !== "PENDING") return o.status;
    o.status = "FAILED";
    o.failureReason = reason;
    o.updatedAt = now;
    return "FAILED";
  }
  async setReceiptKey(order: OrderItem, key: string) {
    this.orders.get(order.orderId)!.receiptKey = key;
  }
}

// Behaves like an S3 conditional write (If-None-Match: *): the first write wins, later ones are refused
class FakeReceiptStore implements ReceiptStore {
  objects = new Map<string, string>();
  async putIfAbsent(key: string, body: string): Promise<PutResult> {
    if (this.objects.has(key)) return "ALREADY_EXISTS";
    this.objects.set(key, body);
    return "WRITTEN";
  }
}

const NOW = 1_000;
const DEADLINE = NOW + 600;

// buyer-1 holds A01 + A02 (hold expires at 1300); the order covers exactly those two holds
function setup() {
  const repo = new FakeCheckoutRepo();
  for (const [seatId, holdId] of [["A01", "h1"], ["A02", "h2"]] as const) {
    repo.seats.set(seatId, {
      eventId: "demo",
      seatId,
      row: "A",
      number: Number(seatId.slice(1)),
      status: "held",
      holderId: "buyer-1",
      holdId,
      holdExpiresAt: NOW + 300,
      version: 1,
    });
  }
  repo.buyerHolds.set("buyer-1", { A01: NOW + 300, A02: NOW + 300 });
  repo.orders.set("order-1", {
    orderId: "order-1",
    eventId: "demo",
    buyerId: "buyer-1",
    seats: [
      { seatId: "A01", holdId: "h1" },
      { seatId: "A02", holdId: "h2" },
    ],
    amountCents: 15_000,
    status: "PENDING",
    checkoutDeadline: DEADLINE,
    createdAt: NOW,
    updatedAt: NOW,
  });
  let clock = NOW;
  const receipts = new FakeReceiptStore();
  const steps = makeCheckoutSteps(repo, () => clock, receipts);
  return { repo, steps, receipts, setClock: (t: number) => (clock = t) };
}

// Someone else now holds A02 (e.g. the buyer's hold expired and another buyer grabbed it)
function stealA02(repo: FakeCheckoutRepo) {
  Object.assign(repo.seats.get("A02")!, { holderId: "buyer-2", holdId: "other-hold", holdExpiresAt: NOW + 300 });
}

test("reserve extends the holds to the checkout deadline", async () => {
  const { repo, steps } = setup();
  assert.equal((await steps.reserve("order-1")).outcome, "RESERVED");
  assert.equal(repo.seats.get("A01")?.holdExpiresAt, DEADLINE);
  assert.equal(repo.seats.get("A02")?.holdExpiresAt, DEADLINE);
});

test("reserve is all-or-nothing: if ONE hold was lost, nothing is extended", async () => {
  const { repo, steps } = setup();
  stealA02(repo);
  assert.equal((await steps.reserve("order-1")).outcome, "HOLD_LOST");
  assert.equal(repo.seats.get("A01")?.holdExpiresAt, NOW + 300); // untouched
});

test("reserve refuses holds that already expired", async () => {
  const { steps, setClock } = setup();
  setClock(NOW + 301);
  assert.equal((await steps.reserve("order-1")).outcome, "HOLD_LOST");
});

test("confirm sells every seat and confirms the order in one step", async () => {
  const { repo, steps } = setup();
  await steps.reserve("order-1");
  assert.equal((await steps.confirm("order-1")).outcome, "CONFIRMED");
  assert.equal(repo.seats.get("A01")?.status, "sold");
  assert.equal(repo.seats.get("A02")?.status, "sold");
  assert.equal(repo.orders.get("order-1")?.status, "CONFIRMED");
});

test("confirm is all-or-nothing: one lost seat -> no seat sold, order stays PENDING", async () => {
  const { repo, steps } = setup();
  stealA02(repo);
  assert.equal((await steps.confirm("order-1")).outcome, "HOLD_LOST");
  assert.equal(repo.seats.get("A01")?.status, "held");
  assert.equal(repo.orders.get("order-1")?.status, "PENDING");
});

test("a retried confirm after success changes nothing and still reports CONFIRMED", async () => {
  const { repo, steps } = setup();
  await steps.confirm("order-1");
  const versionAfterFirst = repo.seats.get("A01")?.version;
  assert.equal((await steps.confirm("order-1")).outcome, "CONFIRMED");
  assert.equal(repo.seats.get("A01")?.version, versionAfterFirst);
});

test("release gives the seats back, clears the buyer's holds, and marks the order FAILED", async () => {
  const { repo, steps } = setup();
  const res = await steps.release("order-1", "payment_declined");
  assert.deepEqual(res, { orderId: "order-1", outcome: "RELEASED", released: 2 });
  assert.equal(repo.seats.get("A01")?.status, "available");
  assert.equal(repo.seats.get("A01")?.holderId, undefined);
  assert.deepEqual(repo.buyerHolds.get("buyer-1"), {});
  assert.equal(repo.orders.get("order-1")?.status, "FAILED");
  assert.equal(repo.orders.get("order-1")?.failureReason, "payment_declined");
});

test("release never steals: a seat someone else now holds is left alone; repeating release is harmless", async () => {
  const { repo, steps } = setup();
  stealA02(repo);
  assert.equal((await steps.release("order-1", "payment_declined")).released, 1);
  assert.equal(repo.seats.get("A02")?.holderId, "buyer-2"); // still theirs
  const again = await steps.release("order-1", "payment_declined");
  assert.equal(again.outcome, "RELEASED");
  assert.equal(again.released, 0);
});

test("release never undoes a sale", async () => {
  const { repo, steps } = setup();
  await steps.confirm("order-1");
  assert.equal((await steps.release("order-1", "late_compensation")).outcome, "CONFIRMED");
  assert.equal(repo.seats.get("A01")?.status, "sold");
  assert.equal(repo.orders.get("order-1")?.status, "CONFIRMED");
});

test("after a sale, the receipt is written to S3 once, and the order points to it", async () => {
  const { repo, steps, receipts } = setup();
  await steps.confirm("order-1");
  assert.equal((await steps.receipt("order-1")).outcome, "RECEIPT_WRITTEN");
  const key = "receipts/demo/order-1.json";
  assert.equal(repo.orders.get("order-1")?.receiptKey, key);
  const receipt = JSON.parse(receipts.objects.get(key) ?? "{}");
  assert.deepEqual(receipt.seats, ["A01", "A02"]);
  assert.equal(receipt.amountCents, 15_000);
  assert.equal(receipt.status, "PAID");
  // Nothing private in a receipt
  for (const field of ["buyerId", "cardToken", "holdId"]) assert.equal(JSON.stringify(receipt).includes(field), false, field);
});

test("a retried receipt step neither overwrites nor fails", async () => {
  const { steps, receipts, setClock } = setup();
  await steps.confirm("order-1");
  await steps.receipt("order-1");
  const first = receipts.objects.get("receipts/demo/order-1.json");
  setClock(NOW + 60); // a later retry would produce a different issuedAt
  assert.equal((await steps.receipt("order-1")).outcome, "RECEIPT_EXISTS");
  assert.equal(receipts.objects.get("receipts/demo/order-1.json"), first); // the original is untouched
  assert.equal(receipts.objects.size, 1);
});

test("no receipt for an order that isn't confirmed", async () => {
  const { steps, receipts } = setup();
  assert.equal((await steps.receipt("order-1")).outcome, "NOT_CONFIRMED");
  assert.equal(receipts.objects.size, 0);
});

test("an unknown order is OrderNotFound (not worth retrying)", async () => {
  const { steps } = setup();
  await assert.rejects(steps.reserve("nope"), { name: "OrderNotFound" });
});

test("the Lambda handler routes the four steps and rejects anything else", async () => {
  const { steps } = setup();
  const handler = makeCheckoutHandler(steps);
  assert.equal((await handler({ action: "reserve", orderId: "order-1" })).outcome, "RESERVED");
  assert.equal((await handler({ action: "confirm", orderId: "order-1" })).outcome, "CONFIRMED");
  assert.equal((await handler({ action: "receipt", orderId: "order-1" })).outcome, "RECEIPT_WRITTEN");
  await assert.rejects(handler({ action: "refund", orderId: "order-1" } as never), { name: "InvalidCheckoutStep" });
  await assert.rejects(handler({ action: "reserve" } as never), { name: "InvalidCheckoutStep" });
});