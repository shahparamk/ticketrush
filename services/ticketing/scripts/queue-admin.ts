// Opens, closes or shows a waiting room. Writes to the PRIMARY region (where the ticker runs).
// Usage:
//   npm run queue -- open   <eventId> [ratePerSecond=50]   let buyers in at this rate
//   npm run queue -- close  <eventId>                      pause: buyers can still join, nobody is let in
//   npm run queue -- status <eventId>                      now serving, line length, open or closed
// Close the queue after every test: while it's open, the ticker runs for most of every minute.
import { DynamoQueueRepo } from "../src/lib/queue-repository.ts";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";

const [command = "", eventId = "", rateArg = "50"] = process.argv.slice(2);
if (!["open", "close", "status"].includes(command) || !/^[a-z0-9-]{1,64}$/.test(eventId)) {
  console.error("Usage: npm run queue -- <open|close|status> <eventId> [ratePerSecond]");
  process.exit(1);
}

const repo = new DynamoQueueRepo("ticketrush-dev-queue", new DynamoDBClient({ region: "us-east-1" }));
const now = Math.floor(Date.now() / 1000);

if (command === "open" || command === "close") {
  const current = await repo.getHead(eventId);
  const rate = command === "open" ? Number(rateArg) : (current?.ratePerSecond ?? 50);
  if (!Number.isInteger(rate) || rate < 1 || rate > 10_000) throw new Error("ratePerSecond must be a whole number from 1 to 10000");
  await repo.setHead(eventId, command === "open", rate, now);
}

const head = await repo.getHead(eventId);
const tail = await repo.getTail(eventId);
if (!head) {
  console.log(`${eventId}: no waiting room (run "open" to create one)`);
} else {
  const state = head.open ? `OPEN, letting in ${head.ratePerSecond}/s` : "CLOSED (joining works, nobody is let in)";
  console.log(`${eventId}: ${state}; now serving #${head.nowServing}; last position #${tail}; waiting ${Math.max(0, tail - head.nowServing)}`);
}
