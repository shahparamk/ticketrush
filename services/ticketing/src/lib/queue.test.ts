import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ADMISSION_WINDOW_SECONDS,
  admitDecision,
  estimateWaitSeconds,
  nextNowServing,
  parseJoinMessage,
  planBatch,
  positionsFromTail,
  type JoinRequest,
} from "./queue.ts";

const B1 = "11111111-1111-4111-8111-111111111111";
const B2 = "22222222-2222-4222-8222-222222222222";
const B3 = "33333333-3333-4333-8333-333333333333";
const body = (o: Record<string, unknown>) => JSON.stringify(o);
const join = (messageId: string, eventId: string, buyerId: string, joinedAt: number): JoinRequest => ({
  messageId,
  eventId,
  buyerId,
  joinedAt,
});

test("a well-formed join message parses (joinedAt may arrive as text)", () => {
  assert.deepEqual(parseJoinMessage("m1", body({ eventId: "demo-night", buyerId: B1, joinedAt: "1766160000000" })), {
    messageId: "m1",
    eventId: "demo-night",
    buyerId: B1,
    joinedAt: 1766160000000,
  });
});

test("malformed join messages are rejected, not crashed on", () => {
  const bad = [
    "",
    "not json",
    "null",
    "[]",
    body({ eventId: "Bad Event", buyerId: B1, joinedAt: 1 }),
    body({ eventId: "demo-night", buyerId: "not-a-uuid", joinedAt: 1 }),
    body({ eventId: "demo-night", buyerId: B1, joinedAt: "soon" }),
    body({ eventId: "demo-night", buyerId: B1 }),
  ];
  for (const b of bad) assert.equal(parseJoinMessage("m", b), null, b);
});

test("a batch is grouped by event, repeats keep the earliest join, and joins are ordered by arrival", () => {
  const { batches, duplicates } = planBatch([
    join("m1", "a", B1, 30),
    join("m2", "a", B2, 10),
    join("m3", "b", B1, 20),
    join("m4", "a", B1, 5), // B1 again for event a, but earlier: replaces m1
    join("m5", "a", B2, 40), // B2 again, later: dropped
  ]);
  assert.deepEqual(duplicates, ["m1", "m5"]);
  assert.deepEqual(batches, [
    { eventId: "a", joins: [join("m4", "a", B1, 5), join("m2", "a", B2, 10)] },
    { eventId: "b", joins: [join("m3", "b", B1, 20)] },
  ]);
});

test("one counter update gives a batch a block of consecutive positions ending at the new tail", () => {
  const joins = [join("m1", "a", B1, 1), join("m2", "a", B2, 2), join("m3", "a", B3, 3)];
  assert.deepEqual(
    positionsFromTail(105, joins).map((j) => [j.buyerId, j.position]),
    [
      [B1, 103],
      [B2, 104],
      [B3, 105],
    ],
  );
});

test("now serving advances at the admission rate", () => {
  assert.equal(nextNowServing(100, 1_000, 50, 2), 200);
});

test("now serving never passes the end of the line, and never goes backwards", () => {
  assert.equal(nextNowServing(100, 150, 50, 2), 150); // clamped to the last assigned position
  assert.equal(nextNowServing(200, 150, 50, 2), 200); // nobody new waiting
  assert.equal(nextNowServing(100, 1_000, 50, 0), 100);
  assert.equal(nextNowServing(100, 1_000, 50, -5), 100); // a clock going backwards changes nothing
});

test("the wait estimate comes from the distance to now serving and the rate", () => {
  assert.equal(estimateWaitSeconds(1_234, 1_000, 50), 5); // 234 ahead at 50/s, rounded up
  assert.equal(estimateWaitSeconds(900, 1_000, 50), 0); // already admitted
  assert.equal(estimateWaitSeconds(1_234, 1_000, 0), 0); // no rate: no estimate
});

test("admission: only buyers in line whose turn has come, within the window", () => {
  assert.equal(admitDecision(undefined, 500, 10_000), "NOT_IN_LINE");
  assert.equal(admitDecision({ position: 501 }, 500, 10_000), "WAIT");
  assert.equal(admitDecision({ position: 500 }, 500, 10_000), "ADMIT"); // exactly their turn
  assert.equal(admitDecision({ position: 10, admittedAt: 10_000 }, 500, 10_000 + 60), "ADMIT"); // reload: fresh pass
  assert.equal(
    admitDecision({ position: 10, admittedAt: 10_000 }, 500, 10_000 + ADMISSION_WINDOW_SECONDS + 1),
    "WINDOW_CLOSED",
  );
});