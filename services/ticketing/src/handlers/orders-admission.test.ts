import { test } from "node:test";
import assert from "node:assert/strict";
import { makeOrdersHandler } from "./orders.ts";
import type { OrderApiRepo } from "../lib/order-api.ts";

// The admission check runs BEFORE any database call or workflow start
const untouchable = new Proxy(
  {},
  {
    get: () => async () => {
      throw new Error("the database should not be reached");
    },
  },
) as OrderApiRepo;

function handlerWith(admissionRequired: boolean) {
  return makeOrdersHandler({
    repo: untouchable,
    startCheckout: async () => {
      throw new Error("no checkout should start");
    },
    regionRole: () => "primary",
    admissionRequired: () => admissionRequired,
  });
}

function post(admissionRequired: boolean, admittedEventId?: string) {
  const handler = handlerWith(admissionRequired);
  const lambda = admittedEventId ? { buyerId: "buyer-1", tokenId: "t", admittedEventId } : { buyerId: "buyer-1", tokenId: "t" };
  return handler({
    routeKey: "POST /orders",
    headers: { "idempotency-key": "admission-key-1" },
    // No seats on purpose: a request that gets PAST the admission check stops at BAD_SEATS
    body: JSON.stringify({ eventId: "demo", seatIds: [], cardToken: "tok_approve" }),
    requestContext: { authorizer: { lambda } },
  } as unknown as Parameters<typeof handler>[0]);
}
const code = (res: { body?: string }) => JSON.parse(res.body ?? "{}").error?.code;

test("with admission on, a checkout without a pass for this event is refused", async () => {
  const missing = await post(true);
  assert.equal(missing.statusCode, 403);
  assert.equal(code(missing), "ADMISSION_REQUIRED");
  assert.equal(code(await post(true, "other-event")), "PASS_FOR_ANOTHER_EVENT");
});

test("with a pass for this event, the checkout goes ahead (on to the seat checks)", async () => {
  assert.equal(code(await post(true, "demo")), "BAD_SEATS");
});

test("with admission off, no pass is needed", async () => {
  assert.equal(code(await post(false)), "BAD_SEATS");
});

test("checking an order's status never needs a pass", async () => {
  const handler = handlerWith(true);
  const res = await handler({
    routeKey: "GET /orders/{orderId}",
    pathParameters: { orderId: "not-an-order" },
    headers: {},
    requestContext: { authorizer: { lambda: { buyerId: "buyer-1", tokenId: "t" } } },
  } as unknown as Parameters<typeof handler>[0]);
  assert.equal(code(res), "ORDER_NOT_FOUND"); // a normal answer, not ADMISSION_REQUIRED
});