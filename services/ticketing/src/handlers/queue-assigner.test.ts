import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import type { SQSEvent } from "aws-lambda";
import { makeAssignerHandler } from "./queue-assigner.ts";
import { FakeQueueRepo } from "../lib/queue-repository.fake.ts";
import { AUDIENCE, ISSUER, issueToken, type DerSigner } from "../lib/token.ts";

// A local P-256 key stands in for KMS; tokens are valid from 1,000 s to 2,800 s
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const other = generateKeyPairSync("ec", { namedCurve: "P-256" });
const signWith =
  (key: typeof privateKey): DerSigner =>
  async (data) =>
    cryptoSign("sha256", data, key);
const B = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
const tokenFor = (buyerId: string, key = privateKey) =>
  issueToken(signWith(key), { iss: ISSUER, aud: AUDIENCE, sub: buyerId, iat: 1_000, exp: 2_800, jti: `tok-${buyerId}` });

// [messageId, body, SQS SentTimestamp in ms]
const sqs = (...records: Array<[string, unknown, number]>): SQSEvent =>
  ({
    Records: records.map(([messageId, body, sent]) => ({
      messageId,
      body: typeof body === "string" ? body : JSON.stringify(body),
      attributes: { SentTimestamp: String(sent) },
    })),
  }) as unknown as SQSEvent;
const join = async (n: number, eventId = "demo-night") => ({ eventId, token: await tokenFor(B(n)) });

function setup() {
  const repo = new FakeQueueRepo();
  repo.heads.set("demo-night", { nowServing: 0, open: true, ratePerSecond: 10, updatedAt: 0 });
  return { repo, assign: makeAssignerHandler(repo, async () => publicKey) };
}

test("a batch gets consecutive positions, in the order SQS received the joins", async () => {
  const { repo, assign } = setup();
  const res = await assign(sqs(["m1", await join(1), 1_500_030], ["m2", await join(2), 1_500_010], ["m3", await join(3), 1_500_020]));
  assert.deepEqual(res.batchItemFailures, []);
  assert.equal((await repo.getEntry("demo-night", B(2)))?.position, 1);
  assert.equal((await repo.getEntry("demo-night", B(3)))?.position, 2);
  assert.equal((await repo.getEntry("demo-night", B(1)))?.position, 3);
  assert.equal(await repo.getTail("demo-night"), 3);
});

test("the next batch continues the line, and a buyer already in line keeps their place", async () => {
  const { repo, assign } = setup();
  await assign(sqs(["m1", await join(1), 1_500_010], ["m2", await join(2), 1_500_020]));
  await assign(sqs(["m3", await join(3), 1_500_030], ["m4", await join(1), 1_500_040])); // B1 joins again
  assert.equal((await repo.getEntry("demo-night", B(1)))?.position, 1); // unchanged
  assert.equal((await repo.getEntry("demo-night", B(3)))?.position, 3);
  assert.equal(await repo.getTail("demo-night"), 4); // position 4 is a harmless gap the ticker passes
});

test("garbage, forged or expired tokens, repeats and events without a waiting room are dropped, not retried", async () => {
  const { repo, assign } = setup();
  const res = await assign(
    sqs(
      ["m1", "not json", 1_500_000],
      ["m2", await join(1), 1_500_010],
      ["m3", await join(1), 1_500_020], // a double click
      ["m4", { eventId: "demo-night", token: await tokenFor(B(5), other.privateKey) }, 1_500_030], // signed by another key
      ["m5", await join(6), 2_900_000], // the token had expired when SQS received it
      ["m6", { eventId: "demo-night", token: "not.a.token" }, 1_500_040],
      ["m7", await join(2, "no-such-event"), 1_500_050],
    ),
  );
  assert.deepEqual(res.batchItemFailures, []);
  assert.equal(await repo.getTail("demo-night"), 1); // only B1, once
  assert.equal(await repo.getEntry("demo-night", B(5)), undefined);
  assert.equal(await repo.getEntry("demo-night", B(6)), undefined);
  assert.equal(await repo.getTail("no-such-event"), 0); // no counter, no rows for unknown events
});

test("a failed write is reported, so SQS retries just that message", async () => {
  const { repo, assign } = setup();
  repo.failAddFor.add(B(2));
  const res = await assign(sqs(["m1", await join(1), 1_500_010], ["m2", await join(2), 1_500_020]));
  assert.deepEqual(res.batchItemFailures, [{ itemIdentifier: "m2" }]);
  assert.equal((await repo.getEntry("demo-night", B(1)))?.position, 1);
});

test("if positions can't be reserved, every message for that event is retried", async () => {
  const { repo, assign } = setup();
  repo.failReserve = true;
  const res = await assign(sqs(["m1", await join(1), 1_500_010], ["m2", await join(2), 1_500_020]));
  assert.deepEqual(res.batchItemFailures.map((f) => f.itemIdentifier).sort(), ["m1", "m2"]);
});

test("if the public key can't be loaded, the whole batch fails (and SQS retries it)", async () => {
  const repo = new FakeQueueRepo();
  const assign = makeAssignerHandler(repo, async () => {
    throw new Error("KMS unreachable");
  });
  await assert.rejects(assign(sqs(["m1", await join(1), 1_500_010])));
  assert.equal(await repo.getTail("demo-night"), 0);
});
