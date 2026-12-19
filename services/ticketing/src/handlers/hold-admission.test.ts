import { test } from "node:test";
import assert from "node:assert/strict";
import { makeHoldHandler } from "./hold.ts";
import type { HoldRepo } from "../lib/hold-repository.ts";

// The admission check runs BEFORE any database call: a repo that fails on every call proves it
const untouchable = new Proxy(
  {},
  {
    get: () => async () => {
      throw new Error("the database should not be reached");
    },
  },
) as HoldRepo;

function call(admissionRequired: boolean, admittedEventId?: string, method: "POST" | "DELETE" = "POST") {
  const handler = makeHoldHandler({ repo: untouchable, regionRole: () => "primary", admissionRequired: () => admissionRequired });
  const lambda = admittedEventId ? { buyerId: "buyer-1", tokenId: "t", admittedEventId } : { buyerId: "buyer-1", tokenId: "t" };
  return handler({
    routeKey: `${method} /events/{eventId}/seats/{seatId}/hold`,
    pathParameters: { eventId: "demo", seatId: "A01" },
    headers: {},
    requestContext: { authorizer: { lambda } },
  } as unknown as Parameters<typeof handler>[0]);
}
const code = (res: { body?: string }) => JSON.parse(res.body ?? "{}").error?.code;

test("with admission on, a hold without a pass for this event is refused before touching the database", async () => {
  const missing = await call(true);
  assert.equal(missing.statusCode, 403);
  assert.equal(code(missing), "ADMISSION_REQUIRED");
  assert.equal(code(await call(true, "other-event")), "PASS_FOR_ANOTHER_EVENT");
});

test("with a pass for this event, the hold goes ahead (on to the Idempotency-Key check)", async () => {
  assert.equal(code(await call(true, "demo")), "IDEMPOTENCY_KEY_REQUIRED");
});

test("with admission off (until the queue screen ships), no pass is needed", async () => {
  assert.equal(code(await call(false)), "IDEMPOTENCY_KEY_REQUIRED");
});

test("giving a seat back never needs a pass", async () => {
  // It goes straight to the database (which this stub refuses), so the answer is INTERNAL, not an admission error
  assert.equal(code(await call(true, undefined, "DELETE")), "INTERNAL");
});