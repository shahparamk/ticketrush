import { test } from "node:test";
import assert from "node:assert/strict";
import type { SQSEvent } from "aws-lambda";
import { makeAssignerHandler } from "./queue-assigner.ts";
import { FakeQueueRepo } from "../lib/queue-repository.fake.ts";

const B = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const joinBody = (buyerId: string, joinedAt: number, eventId = "demo-night") => ({ eventId, buyerId, joinedAt: String(joinedAt) });
const sqs = (...records: Array<[string, unknown]>): SQSEvent =>
  ({
    Records: records.map(([messageId, body]) => ({ messageId, body: typeof body === "string" ? body : JSON.stringify(body) })),
  }) as unknown as SQSEvent;

function setup() {
  const repo = new FakeQueueRepo();
  repo.heads.set("demo-night", { nowServing: 0, open: true, ratePerSecond: 10, updatedAt: 0 });
  return { repo, assign: makeAssignerHandler(repo) };
}

test("a batch gets consecutive positions, in arrival order", async () => {
  const { repo, assign } = setup();
  const res = await assign(sqs(["m1", joinBody(B(1), 30)], ["m2", joinBody(B(2), 10)], ["m3", joinBody(B(3), 20)]));
  assert.deepEqual(res.batchItemFailures, []);
  assert.equal((await repo.getEntry("demo-night", B(2)))?.position, 1);
  assert.equal((await repo.getEntry("demo-night", B(3)))?.position, 2);
  assert.equal((await repo.getEntry("demo-night", B(1)))?.position, 3);
  assert.equal(await repo.getTail("demo-night"), 3);
});

test("the next batch continues the line, and a buyer already in line keeps their place", async () => {
  const { repo, assign } = setup();
  await assign(sqs(["m1", joinBody(B(1), 10)], ["m2", joinBody(B(2), 20)]));
  await assign(sqs(["m3", joinBody(B(3), 30)], ["m4", joinBody(B(1), 40)])); // B1 joins again
  assert.equal((await repo.getEntry("demo-night", B(1)))?.position, 1); // unchanged
  assert.equal((await repo.getEntry("demo-night", B(3)))?.position, 3);
  assert.equal(await repo.getTail("demo-night"), 4); // position 4 is a harmless gap the ticker passes
});

test("bad messages, repeats and events without a waiting room are dropped, not retried", async () => {
  const { repo, assign } = setup();
  const res = await assign(
    sqs(
      ["m1", "not json"],
      ["m2", joinBody(B(1), 10)],
      ["m3", joinBody(B(1), 20)], // a double click
      ["m4", joinBody(B(2), 10, "no-such-event")],
    ),
  );
  assert.deepEqual(res.batchItemFailures, []);
  assert.equal(await repo.getTail("demo-night"), 1);
  assert.equal(await repo.getTail("no-such-event"), 0); // no counter, no rows for unknown events
  assert.equal(await repo.getEntry("no-such-event", B(2)), undefined);
});

test("a failed write is reported, so SQS retries just that message", async () => {
  const { repo, assign } = setup();
  repo.failAddFor.add(B(2));
  const res = await assign(sqs(["m1", joinBody(B(1), 10)], ["m2", joinBody(B(2), 20)]));
  assert.deepEqual(res.batchItemFailures, [{ itemIdentifier: "m2" }]);
  assert.equal((await repo.getEntry("demo-night", B(1)))?.position, 1);
});

test("if positions can't be reserved, every message for that event is retried", async () => {
  const { repo, assign } = setup();
  repo.failReserve = true;
  const res = await assign(sqs(["m1", joinBody(B(1), 10)], ["m2", joinBody(B(2), 20)]));
  assert.deepEqual(res.batchItemFailures.map((f) => f.itemIdentifier).sort(), ["m1", "m2"]);
});