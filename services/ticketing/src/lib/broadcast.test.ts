import { test } from "node:test";
import assert from "node:assert/strict";
import { broadcast, seatChanges, type Pusher, type PushResult, type SeatStreamRecord } from "./broadcast.ts";
import type { Connection, ConnectionRepo } from "./connections.ts";

// Builds a stream record the way DynamoDB delivers it (strings as {S}, numbers as {N})
const image = (fields: Record<string, string | number>) =>
  Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === "number" ? { N: String(v) } : { S: v }]));
const record = (eventName: string, before?: Record<string, string | number>, after?: Record<string, string | number>): SeatStreamRecord => ({
  eventName,
  dynamodb: { ...(before ? { OldImage: image(before) } : {}), ...(after ? { NewImage: image(after) } : {}) },
});
const seat = (seatId: string, status: string, extra: Record<string, string | number> = {}) => ({ eventId: "demo", seatId, status, version: 1, ...extra });

class FakeConnectionRepo implements ConnectionRepo {
  rows = new Map<string, Connection>();
  async add(c: Connection) {
    this.rows.set(c.connectionId, c);
  }
  async remove(id: string) {
    this.rows.delete(id);
  }
  async listByEvent(eventId: string) {
    return [...this.rows.values()].filter((c) => c.eventId === eventId).map((c) => c.connectionId);
  }
}

class FakePusher implements Pusher {
  sent: Array<{ connectionId: string; data: string }> = [];
  gone = new Set<string>();
  broken = new Set<string>();
  async send(connectionId: string, data: string): Promise<PushResult> {
    if (this.broken.has(connectionId)) throw new Error("network error");
    if (this.gone.has(connectionId)) return "gone";
    this.sent.push({ connectionId, data });
    return "sent";
  }
}

function viewers(...list: Array<[string, string]>) {
  const repo = new FakeConnectionRepo();
  for (const [connectionId, eventId] of list) repo.rows.set(connectionId, { connectionId, eventId, connectedAt: 0, expiresAt: 7200 });
  return repo;
}

test("a status change becomes a public seat change, never the holder", () => {
  const changes = seatChanges([
    record("MODIFY", seat("A01", "available"), seat("A01", "held", { holderId: "buyer-1", holdId: "h1", holdExpiresAt: 1300 })),
  ]);
  assert.deepEqual(changes.get("demo"), [{ seatId: "A01", status: "held", holdExpiresAt: 1300 }]);
  const text = JSON.stringify([...changes]);
  for (const secret of ["buyer-1", "h1", "holderId", "holdId"]) assert.equal(text.includes(secret), false, secret);
});

test("a hold extended by checkout is sent with its new expiry; a version-only change and a delete are not", () => {
  const changes = seatChanges([
    record("MODIFY", seat("A01", "held", { holdExpiresAt: 1300 }), seat("A01", "held", { holdExpiresAt: 1600 })),
    record("MODIFY", seat("A02", "sold"), seat("A02", "sold", { version: 2 })),
    record("REMOVE", seat("A03", "available")),
  ]);
  assert.deepEqual(changes.get("demo"), [{ seatId: "A01", status: "held", holdExpiresAt: 1600 }]);
});

test("a seat changing twice in one batch is sent once, with its latest status", () => {
  const changes = seatChanges([
    record("MODIFY", seat("A01", "available"), seat("A01", "held", { holdExpiresAt: 1300 })),
    record("MODIFY", seat("A01", "held", { holdExpiresAt: 1300 }), seat("A01", "sold")),
  ]);
  assert.deepEqual(changes.get("demo"), [{ seatId: "A01", status: "sold" }]);
});

test("each viewer of an event gets ONE message with all its changes; other events' viewers get nothing", async () => {
  const repo = viewers(["c1", "demo"], ["c2", "demo"], ["c3", "other"]);
  const pusher = new FakePusher();
  const summary = await broadcast(
    [
      record("MODIFY", seat("A01", "available"), seat("A01", "held", { holdExpiresAt: 1300 })),
      record("MODIFY", seat("A02", "held", { holdExpiresAt: 1300 }), seat("A02", "available")),
    ],
    repo,
    pusher,
  );
  assert.deepEqual(summary, { events: 1, changes: 2, sent: 2, gone: 0, failed: 0 });
  assert.deepEqual(pusher.sent.map((s) => s.connectionId).sort(), ["c1", "c2"]);
  assert.deepEqual(JSON.parse(pusher.sent[0]!.data), {
    type: "seats",
    eventId: "demo",
    changes: [
      { seatId: "A01", status: "held", holdExpiresAt: 1300 },
      { seatId: "A02", status: "available" },
    ],
  });
});

test("a viewer that left (410 Gone) is removed; the others still get the message", async () => {
  const repo = viewers(["c1", "demo"], ["c2", "demo"]);
  const pusher = new FakePusher();
  pusher.gone.add("c1");
  const summary = await broadcast([record("MODIFY", seat("A01", "available"), seat("A01", "sold"))], repo, pusher);
  assert.equal(summary.gone, 1);
  assert.equal(summary.sent, 1);
  assert.equal(repo.rows.has("c1"), false);
  assert.equal(repo.rows.has("c2"), true);
});

test("a failed push to one viewer doesn't fail the batch", async () => {
  const repo = viewers(["c1", "demo"], ["c2", "demo"]);
  const pusher = new FakePusher();
  pusher.broken.add("c1");
  const summary = await broadcast([record("MODIFY", seat("A01", "available"), seat("A01", "sold"))], repo, pusher);
  assert.deepEqual(summary, { events: 1, changes: 1, sent: 1, gone: 0, failed: 1 });
  assert.equal(repo.rows.has("c1"), true); // not removed: it might work next time
});