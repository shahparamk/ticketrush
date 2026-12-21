import { test } from "node:test";
import assert from "node:assert/strict";
import { makeTicker } from "./queue-ticker.ts";
import { FakeQueueRepo } from "../lib/queue-repository.fake.ts";

// A fake clock: sleeping moves time forward instead of waiting
function clock(start: number) {
  let t = start;
  let sleeps = 0;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps++;
      t += ms / 1000;
    },
    sleeps: () => sleeps,
  };
}

test("now serving rises at the set rate, stops at the end of the line, and the ticker stops with it", async () => {
  const repo = new FakeQueueRepo();
  repo.heads.set("demo-night", { nowServing: 0, open: true, ratePerSecond: 10, updatedAt: 1_000 });
  repo.tails.set("demo-night", 50);
  const c = clock(1_000);
  const summary = await makeTicker({ repo, eventIds: ["demo-night"], now: c.now, sleep: c.sleep })();
  assert.equal((await repo.getHead("demo-night"))?.nowServing, 50); // 20, 40, then clamped to 50
  assert.deepEqual(summary.advanced, { "demo-night": { from: 0, to: 50 } });
  assert.equal(summary.ticks, 5); // 0, 2, 4, 6 s (now at the end of the line), then 8 s: nobody waiting, so it stops
});

test("after a quiet spell, at most 5 seconds' worth of buyers are let in at once", async () => {
  const repo = new FakeQueueRepo();
  repo.heads.set("demo-night", { nowServing: 100, open: true, ratePerSecond: 10, updatedAt: 0 }); // idle for ages
  repo.tails.set("demo-night", 10_000); // a crowd just arrived
  const c = clock(1_000);
  await makeTicker({ repo, eventIds: ["demo-night"], now: c.now, sleep: c.sleep, runSeconds: 1 })();
  assert.equal((await repo.getHead("demo-night"))?.nowServing, 150); // 100 + 10/s x 5 s, not everyone
});

test("with no open queue, the ticker returns at once", async () => {
  const repo = new FakeQueueRepo();
  repo.heads.set("demo-night", { nowServing: 0, open: false, ratePerSecond: 10, updatedAt: 0 });
  repo.tails.set("demo-night", 500);
  const c = clock(1_000);
  const summary = await makeTicker({ repo, eventIds: ["demo-night"], now: c.now, sleep: c.sleep })();
  assert.equal(summary.ticks, 1);
  assert.equal(c.sleeps(), 0);
  assert.equal((await repo.getHead("demo-night"))?.nowServing, 0);
});

test("an open queue with nobody waiting returns at once (an always-open waiting room is cheap while quiet)", async () => {
  const repo = new FakeQueueRepo();
  repo.heads.set("demo-night", { nowServing: 8, open: true, ratePerSecond: 50, updatedAt: 0 });
  repo.tails.set("demo-night", 8);
  const c = clock(1_000);
  const summary = await makeTicker({ repo, eventIds: ["demo-night"], now: c.now, sleep: c.sleep })();
  assert.equal(summary.ticks, 1);
  assert.equal(c.sleeps(), 0);
});

test("an unknown event or a failing read doesn't stop the other queues", async () => {
  const repo = new FakeQueueRepo();
  repo.heads.set("demo-night", { nowServing: 0, open: true, ratePerSecond: 10, updatedAt: 998 });
  repo.tails.set("demo-night", 100);
  repo.failHeadFor.add("boom");
  const c = clock(1_000);
  const summary = await makeTicker({ repo, eventIds: ["ghost", "boom", "demo-night"], now: c.now, sleep: c.sleep, runSeconds: 1 })();
  assert.deepEqual(summary.advanced, { "demo-night": { from: 0, to: 20 } });
});