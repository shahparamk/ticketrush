import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { makeQueueHandler } from "./queue.ts";
import { verifyAdmissionPass } from "../lib/admission.ts";
import { AUDIENCE, ISSUER, issueToken, verifyToken, type DerSigner } from "../lib/token.ts";
import { FakeQueueRepo } from "../lib/queue-repository.fake.ts";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const sign: DerSigner = async (d) => cryptoSign("sha256", d, privateKey);
const BUYER = "00000001-0000-4000-8000-000000000000";

const STATUS = "GET /events/{eventId}/queue";
const ME = "GET /events/{eventId}/queue/me";
const ADMIT = "POST /events/{eventId}/queue/admit";

type Handler = ReturnType<typeof makeQueueHandler>;
const request = (routeKey: string, buyerId?: string, eventId = "demo-night", authorization?: string) =>
  ({
    routeKey,
    pathParameters: { eventId },
    headers: authorization ? { authorization } : {},
    requestContext: buyerId ? { authorizer: { lambda: { buyerId, tokenId: "tok" } } } : {},
  }) as unknown as Parameters<Handler>[0];
// A buyer token expiring at `exp` (the clock in these tests starts at 10,000)
const tokenUntil = (exp: number, sub = BUYER) => issueToken(sign, { iss: ISSUER, aud: AUDIENCE, sub, iat: 9_000, exp, jti: "old-tok" });
const body = (res: { body?: string }) => JSON.parse(res.body ?? "{}");

function setup(opts: { nowServing?: number; open?: boolean; role?: string } = {}) {
  const repo = new FakeQueueRepo();
  repo.heads.set("demo-night", { nowServing: opts.nowServing ?? 100, open: opts.open ?? true, ratePerSecond: 50, updatedAt: 0 });
  repo.tails.set("demo-night", 1_000);
  let t = 10_000;
  const handler = makeQueueHandler({ repo, sign, now: () => t, newId: () => "pass-id", regionRole: () => opts.role ?? "primary" });
  return {
    repo,
    handler,
    setTime: (s: number) => {
      t = s;
    },
  };
}

test("status: now serving and the length of the line, cacheable for 1 s", async () => {
  const { handler } = setup();
  const res = await handler(request(STATUS));
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers?.["cache-control"], "public, max-age=1");
  const b = body(res);
  assert.deepEqual([b.open, b.nowServing, b.lastPosition, b.waiting], [true, 100, 1_000, 900]);
});

test("status: an event without a waiting room is 404, a bad event ID is 400", async () => {
  const { handler } = setup();
  assert.equal(body(await handler(request(STATUS, undefined, "no-such-event"))).error.code, "NO_QUEUE");
  assert.equal((await handler(request(STATUS, undefined, "Bad Id"))).statusCode, 400);
});

test("me: needs a buyer, and says when they're not in line yet", async () => {
  const { handler } = setup();
  assert.equal((await handler(request(ME))).statusCode, 401);
  const res = await handler(request(ME, BUYER));
  assert.equal(res.statusCode, 404);
  assert.equal(body(res).error.code, "NOT_IN_LINE");
});

test("me: position, people ahead, and an estimated wait", async () => {
  const { repo, handler } = setup({ nowServing: 100 });
  await repo.addEntry("demo-night", BUYER, 351, 0);
  const b = body(await handler(request(ME, BUYER)));
  assert.deepEqual([b.position, b.ahead, b.estimatedWaitSeconds, b.yourTurn], [351, 250, 6, false]); // 251 to go at 50/s
});

test("me: a token with plenty of time left is not renewed", async () => {
  const { repo, handler } = setup();
  await repo.addEntry("demo-night", BUYER, 351, 0);
  const b = body(await handler(request(ME, BUYER, "demo-night", `Bearer ${await tokenUntil(11_000)}`))); // 16 min left
  assert.equal(b.token, undefined);
});

test("me: a token about to expire is renewed for the SAME buyer, so a long wait keeps its place", async () => {
  const { repo, handler } = setup();
  await repo.addEntry("demo-night", BUYER, 351, 0);
  const b = body(await handler(request(ME, BUYER, "demo-night", `Bearer ${await tokenUntil(10_300)}`))); // 5 min left
  assert.equal(b.tokenExpiresAt, 10_000 + 30 * 60);
  const verified = verifyToken(b.token, publicKey, 10_000);
  assert.equal(verified.ok, true);
  if (verified.ok) assert.equal(verified.claims.sub, BUYER);
  assert.equal(b.position, 351); // still the same place in line
});

test("me: a token belonging to someone else is never renewed", async () => {
  const { repo, handler } = setup();
  await repo.addEntry("demo-night", BUYER, 351, 0);
  const other = "00000002-0000-4000-8000-000000000000";
  const b = body(await handler(request(ME, BUYER, "demo-night", `Bearer ${await tokenUntil(10_300, other)}`)));
  assert.equal(b.token, undefined);
});

test("fast lane: the buyer at the front of an open, quiet line is let in without waiting for the ticker", async () => {
  const { repo, handler } = setup({ nowServing: 100 }); // last advance at 0, now 10,000: quiet
  await repo.addEntry("demo-night", BUYER, 101, 0);
  const b = body(await handler(request(ME, BUYER)));
  assert.deepEqual([b.yourTurn, b.nowServing, b.ahead], [true, 101, 0]);
  assert.equal((await repo.getHead("demo-night"))?.nowServing, 101);
  assert.equal((await handler(request(ADMIT, BUYER))).statusCode, 200);
});

test("fast lane: not for the second in line, a closed sale, or right after another admission", async () => {
  const second = setup({ nowServing: 100 });
  await second.repo.addEntry("demo-night", BUYER, 102, 0); // someone (101) is ahead
  assert.equal(body(await second.handler(request(ME, BUYER))).yourTurn, false);

  const closed = setup({ nowServing: 100, open: false });
  await closed.repo.addEntry("demo-night", BUYER, 101, 0);
  assert.equal(body(await closed.handler(request(ME, BUYER))).yourTurn, false);

  const busy = setup({ nowServing: 100 });
  busy.repo.heads.set("demo-night", { nowServing: 100, open: true, ratePerSecond: 1, updatedAt: 10_000 }); // just advanced
  await busy.repo.addEntry("demo-night", BUYER, 101, 0);
  assert.equal(body(await busy.handler(request(ME, BUYER))).yourTurn, false);
  assert.equal((await busy.repo.getHead("demo-night"))?.nowServing, 100); // the rate holds
});

test("fast lane: never in the standby region (the line has exactly one writer)", async () => {
  const standby = setup({ nowServing: 100, role: "standby" });
  await standby.repo.addEntry("demo-night", BUYER, 101, 0);
  assert.equal(body(await standby.handler(request(ME, BUYER))).yourTurn, false);
  assert.equal((await standby.repo.getHead("demo-night"))?.nowServing, 100);
});

test("fast lane: asking to be admitted at the front of a quiet line works too", async () => {
  const { repo, handler } = setup({ nowServing: 100 });
  await repo.addEntry("demo-night", BUYER, 101, 0);
  assert.equal((await handler(request(ADMIT, BUYER))).statusCode, 200);
});

test("admit: before your turn it's 409, and nothing is recorded", async () => {
  const { repo, handler } = setup({ nowServing: 100 });
  await repo.addEntry("demo-night", BUYER, 351, 0);
  const res = await handler(request(ADMIT, BUYER));
  assert.equal(res.statusCode, 409);
  assert.equal(body(res).error.code, "NOT_YOUR_TURN");
  assert.equal((await repo.getEntry("demo-night", BUYER))?.admittedAt, undefined);
});

test("admit: on your turn, a pass for this buyer, this event and this position", async () => {
  const { repo, handler } = setup({ nowServing: 400 });
  await repo.addEntry("demo-night", BUYER, 351, 0);
  const res = await handler(request(ADMIT, BUYER));
  assert.equal(res.statusCode, 200);
  const b = body(res);
  assert.equal(b.expiresAt, 10_600);
  const verified = verifyAdmissionPass(b.pass, publicKey, 10_000);
  assert.equal(verified.ok, true);
  if (verified.ok) assert.deepEqual([verified.claims.sub, verified.claims.evt, verified.claims.pos], [BUYER, "demo-night", 351]);
  assert.equal((await repo.getEntry("demo-night", BUYER))?.admittedAt, 10_000);
});

test("admit: a reload gets a fresh pass, but it still ends when the first admission's window does", async () => {
  const { repo, handler, setTime } = setup({ nowServing: 400 });
  await repo.addEntry("demo-night", BUYER, 351, 0);
  await handler(request(ADMIT, BUYER)); // first admission at 10,000
  setTime(10_500);
  const b = body(await handler(request(ADMIT, BUYER)));
  assert.equal(b.expiresAt, 10_600); // not 11,100
  assert.equal((await repo.getEntry("demo-night", BUYER))?.admittedAt, 10_000);
});

test("admit: after the 10-minute window it's 403", async () => {
  const { repo, handler, setTime } = setup({ nowServing: 400 });
  await repo.addEntry("demo-night", BUYER, 351, 0);
  await handler(request(ADMIT, BUYER));
  setTime(10_601);
  const res = await handler(request(ADMIT, BUYER));
  assert.equal(res.statusCode, 403);
  assert.equal(body(res).error.code, "ADMISSION_WINDOW_CLOSED");
});

test("admit: refused in the standby region, and for buyers not in line", async () => {
  const standby = setup({ nowServing: 400, role: "standby" });
  await standby.repo.addEntry("demo-night", BUYER, 351, 0);
  assert.equal(body(await standby.handler(request(ADMIT, BUYER))).error.code, "READ_ONLY_STANDBY");
  const primary = setup({ nowServing: 400 });
  assert.equal(body(await primary.handler(request(ADMIT, BUYER))).error.code, "NOT_IN_LINE");
});