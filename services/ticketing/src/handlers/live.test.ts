import { test } from "node:test";
import assert from "node:assert/strict";
import { makeLiveHandler } from "./live.ts";
import type { Connection, ConnectionRepo } from "../lib/connections.ts";

class FakeConnectionRepo implements ConnectionRepo {
  rows = new Map<string, Connection>();
  failNext = false;
  async add(c: Connection) {
    if (this.failNext) throw new Error("DynamoDB down");
    this.rows.set(c.connectionId, c);
  }
  async remove(id: string) {
    this.rows.delete(id);
  }
  async listByEvent(eventId: string) {
    return [...this.rows.values()].filter((c) => c.eventId === eventId).map((c) => c.connectionId);
  }
}

const NOW = 1_000;

function setup() {
  const repo = new FakeConnectionRepo();
  const handler = makeLiveHandler(repo, () => NOW);
  const send = (routeKey: string, connectionId: string, query?: Record<string, string>) =>
    handler({ requestContext: { routeKey, connectionId }, queryStringParameters: query ?? null });
  return { repo, send };
}

test("a browser connecting for an event is recorded, with a 2-hour expiry", async () => {
  const { repo, send } = setup();
  assert.equal((await send("$connect", "conn-1", { eventId: "demo-boston" })).statusCode, 200);
  assert.deepEqual(repo.rows.get("conn-1"), { connectionId: "conn-1", eventId: "demo-boston", connectedAt: NOW, expiresAt: NOW + 7200 });
});

test("a connection without a valid event ID is refused, and nothing is stored", async () => {
  const { repo, send } = setup();
  assert.equal((await send("$connect", "conn-2")).statusCode, 400);
  assert.equal((await send("$connect", "conn-3", { eventId: "../../etc" })).statusCode, 400);
  assert.equal(repo.rows.size, 0);
});

test("disconnecting removes the connection", async () => {
  const { repo, send } = setup();
  await send("$connect", "conn-4", { eventId: "demo-boston" });
  assert.equal((await send("$disconnect", "conn-4")).statusCode, 200);
  assert.equal(repo.rows.has("conn-4"), false);
});

test("the broadcaster can list who watches an event", async () => {
  const { repo, send } = setup();
  await send("$connect", "a", { eventId: "demo-boston" });
  await send("$connect", "b", { eventId: "demo-boston" });
  await send("$connect", "c", { eventId: "other-event" });
  assert.deepEqual((await repo.listByEvent("demo-boston")).sort(), ["a", "b"]);
});

test("keep-alive pings are accepted; unknown routes are refused", async () => {
  const { send } = setup();
  assert.equal((await send("$default", "conn-5")).statusCode, 200);
  assert.equal((await send("subscribe", "conn-5")).statusCode, 400);
});

test("a storage failure refuses the connection cleanly (500), never a crash", async () => {
  const { repo, send } = setup();
  repo.failNext = true;
  assert.equal((await send("$connect", "conn-6", { eventId: "demo-boston" })).statusCode, 500);
});