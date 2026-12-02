import { test } from "node:test";
import assert from "node:assert/strict";
import { makeOrdersHandler } from "./orders.ts";
import { orderIdFor, type CheckoutInput, type OrderApiRepo, type StoredOrder } from "../lib/order-api.ts";
import type { SeatItem } from "../lib/seats.ts";

const NOW = 1_000;

class FakeOrderApiRepo implements OrderApiRepo {
  orders = new Map<string, StoredOrder>();
  seats = new Map<string, SeatItem>();
  async getOrder(id: string) {
    const o = this.orders.get(id);
    return o ? structuredClone(o) : undefined;
  }
  async createOrder(order: StoredOrder) {
    const existing = this.orders.get(order.orderId);
    if (existing) return { ok: false as const, existing: structuredClone(existing) };
    this.orders.set(order.orderId, structuredClone(order));
    return { ok: true as const };
  }
  async getSeat(_eventId: string, seatId: string) {
    return this.seats.get(seatId);
  }
}

function setup(regionRole = "primary") {
  const repo = new FakeOrderApiRepo();
  // buyer-1 holds A01 and A02 (5 minutes left); A03 is held by someone else; A04 is free
  const seat = (seatId: string, fields: Partial<SeatItem>): SeatItem => ({
    eventId: "demo",
    seatId,
    row: "A",
    number: Number(seatId.slice(1)),
    status: "available",
    version: 1,
    ...fields,
  });
  repo.seats.set("A01", seat("A01", { status: "held", holderId: "buyer-1", holdId: "h1", holdExpiresAt: NOW + 300 }));
  repo.seats.set("A02", seat("A02", { status: "held", holderId: "buyer-1", holdId: "h2", holdExpiresAt: NOW + 300 }));
  repo.seats.set("A03", seat("A03", { status: "held", holderId: "buyer-2", holdId: "h3", holdExpiresAt: NOW + 300 }));
  repo.seats.set("A04", seat("A04", {}));

  const started: CheckoutInput[] = [];
  let failStart = false;
  const handler = makeOrdersHandler({
    repo,
    now: () => NOW,
    priceCents: 7500,
    regionRole: () => regionRole,
    startCheckout: async (input) => {
      if (failStart) throw new Error("Step Functions unavailable");
      started.push(input);
    },
  });

  const post = (buyerId: string, body: unknown, key?: string) =>
    handler({
      routeKey: "POST /orders",
      headers: key ? { "idempotency-key": key } : {},
      body: typeof body === "string" ? body : JSON.stringify(body),
      requestContext: { authorizer: { lambda: { buyerId, tokenId: "t" } } },
    } as unknown as Parameters<typeof handler>[0]);
  const get = (buyerId: string, orderId: string) =>
    handler({
      routeKey: "GET /orders/{orderId}",
      pathParameters: { orderId },
      headers: {},
      requestContext: { authorizer: { lambda: { buyerId, tokenId: "t" } } },
    } as unknown as Parameters<typeof handler>[0]);

  return { repo, started, post, get, setFailStart: (v: boolean) => (failStart = v) };
}

const body = (o: { body?: string }) => JSON.parse(o.body ?? "{}");
const code = (o: { body?: string }) => body(o).error?.code;
const checkout = { eventId: "demo", seatIds: ["A02", "A01"], cardToken: "tok_approve" };

test("a buyer checks out their own holds: 202, order PENDING with the real hold IDs, workflow started", async () => {
  const { repo, started, post } = setup();
  const res = await post("buyer-1", checkout, "checkout-key-1");
  assert.equal(res.statusCode, 202);
  const orderId = orderIdFor("buyer-1", "checkout-key-1");
  assert.equal(body(res).orderId, orderId);
  assert.equal(body(res).status, "PENDING");
  assert.equal(body(res).cardToken, undefined); // never shown to the client
  const stored = repo.orders.get(orderId);
  assert.deepEqual(stored?.seats, [
    { seatId: "A01", holdId: "h1" },
    { seatId: "A02", holdId: "h2" },
  ]);
  assert.equal(stored?.amountCents, 15_000); // the server's price, not the client's
  assert.deepEqual(started, [{ orderId, amountCents: 15_000, cardToken: "tok_approve" }]);
});

test("a retried checkout (same key) finds the same order: no second order is created", async () => {
  const { repo, post } = setup();
  await post("buyer-1", checkout, "checkout-key-2");
  const again = await post("buyer-1", checkout, "checkout-key-2");
  assert.equal(again.statusCode, 200);
  assert.equal(again.headers?.["idempotent-replayed"], "true");
  assert.equal(repo.orders.size, 1);
});

test("reusing a key for a DIFFERENT checkout is rejected (422)", async () => {
  const { post } = setup();
  await post("buyer-1", checkout, "checkout-key-3");
  const res = await post("buyer-1", { ...checkout, seatIds: ["A01"] }, "checkout-key-3");
  assert.equal(res.statusCode, 422);
});

test("you can't check out a seat you don't hold, or one held by someone else", async () => {
  const { repo, started, post } = setup();
  assert.equal(code(await post("buyer-1", { ...checkout, seatIds: ["A01", "A03"] }, "steal-key-1")), "SEAT_NOT_HELD_BY_YOU");
  assert.equal(code(await post("buyer-1", { ...checkout, seatIds: ["A04"] }, "free-key-01")), "SEAT_NOT_HELD_BY_YOU");
  assert.equal(repo.orders.size, 0);
  assert.equal(started.length, 0);
});

test("a hold about to expire is refused (hold the seat again first)", async () => {
  const { repo, post } = setup();
  repo.seats.get("A01")!.holdExpiresAt = NOW + 10; // less than 15 s left
  assert.equal(code(await post("buyer-1", checkout, "expiring-key")), "HOLD_EXPIRING");
});

test("bad requests are 400s", async () => {
  const { post } = setup();
  assert.equal(code(await post("buyer-1", checkout)), "IDEMPOTENCY_KEY_REQUIRED");
  assert.equal(code(await post("buyer-1", "{not json", "bad-json-key")), "BAD_JSON");
  assert.equal(code(await post("buyer-1", { ...checkout, seatIds: ["A01", "A01"] }, "dup-seats-1")), "BAD_SEATS");
  assert.equal(code(await post("buyer-1", { ...checkout, seatIds: ["A01", "A02", "A03", "A04", "A05"] }, "too-many-1")), "BAD_SEATS");
  assert.equal(code(await post("buyer-1", { ...checkout, cardToken: "4111111111111111" }, "bad-card-1")), "BAD_CARD_TOKEN");
});

test("if starting the workflow fails, a retry with the same key starts it (no stranded order)", async () => {
  const { repo, started, post, setFailStart } = setup();
  setFailStart(true);
  assert.equal((await post("buyer-1", checkout, "crash-key-01")).statusCode, 500);
  assert.equal(repo.orders.size, 1); // saved, but not started yet
  setFailStart(false);
  const retry = await post("buyer-1", checkout, "crash-key-01");
  assert.equal(retry.statusCode, 200);
  assert.equal(started.length, 1); // started now
});

test("GET shows your own order; someone else's (or an unknown one) is a 404", async () => {
  const { post, get } = setup();
  const orderId = body(await post("buyer-1", checkout, "get-key-001")).orderId;
  const mine = await get("buyer-1", orderId);
  assert.equal(mine.statusCode, 200);
  assert.equal(body(mine).status, "PENDING");
  assert.equal(code(await get("buyer-2", orderId)), "ORDER_NOT_FOUND");
  assert.equal(code(await get("buyer-1", "ord-0000")), "ORDER_NOT_FOUND");
});

test("the standby refuses checkouts but still answers order status", async () => {
  const primary = setup();
  const orderId = body(await primary.post("buyer-1", checkout, "standby-key")).orderId;
  const standby = setup("standby");
  standby.repo.orders = primary.repo.orders; // the orders table is replicated
  assert.equal(code(await standby.post("buyer-1", checkout, "standby-key-2")), "READ_ONLY_STANDBY");
  assert.equal((await standby.get("buyer-1", orderId)).statusCode, 200);
});