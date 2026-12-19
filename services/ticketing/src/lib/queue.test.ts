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

// Stands in for token verification: "token-B1" is a valid token for buyer B1 at times up to 2,000 s
const seenAt: number[] = [];
const verify = (token: string, atSeconds: number): string | null => {
  seenAt.push(atSeconds);
  if (token === "token-B1" && atSeconds <= 2_000) return B1;
  if (token === "token-not-uuid") return "not-a-uuid";
  return null;
};

test("a join with a valid token parses, timed by SQS (the token is checked at that time)", () => {
  seenAt.length = 0;
  assert.deepEqual(parseJoinMessage("m1", body({ eventId: "demo-night", token: "token-B1" }), 1_500_250, verify), {
    messageId: "m1",
    eventId: "demo-night",
    buyerId: B1,
    joinedAt: 1_500_250,
  });
  assert.deepEqual(seenAt, [1_500]); // whole seconds of the SQS timestamp
});

test("malformed joins, bad tokens and tokens not valid when sent are rejected, not crashed on", () => {
  const bad: Array<[string, number]> = [
    ["", 1_000_000],
    ["not json", 1_000_000],
    ["null", 1_000_000],
    ["[]", 1_000_000],
    [body({ eventId: "Bad Event", token: "token-B1" }), 1_000_000],
    [body({ eventId: "demo-night" }), 1_000_000], // no token
    [body({ eventId: "demo-night", token: "forged" }), 1_000_000],
    [body({ eventId: "demo-night", token: "token-B1" }), 2_500_000], // expired by the time it was sent
    [body({ eventId: "demo-night", token: "token-B1" }), Number.NaN], // no SQS timestamp
    [body({ eventId: "demo-night", token: "token-not-uuid" }), 1_000_000], // a buyer ID we never issue
    [body({ eventId: "demo-night", token: "x".repeat(5_000) }), 1_000_000],
  ];
  for (const [b, sent] of bad) assert.equal(parseJoinMessage("m", b, sent, verify), null, b.slice(0, 60));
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