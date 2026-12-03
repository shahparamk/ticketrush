// Checkout under load: N buyers check out through the real API at the same moment, with random card
// declines, always-declined cards, too-slow cards (timeouts) and double-clicked submits. Then every order,
// payment, seat and receipt is checked against the saga's invariants: in the tables and S3, not the API.
// Usage: npm run checkout-rush -- <apiBaseUrl> <receiptsBucket> [eventId=checkout-test] [buyers=50]
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";

interface ApiBody {
  token?: string;
  buyerId?: string;
  holdId?: string;
  orderId?: string;
  status?: string;
  failureReason?: string;
  seats?: Array<{ seatId: string; status: string }>;
}
interface Buyer {
  index: number;
  token: string;
  seats: string[];
  card: string;
  doubleClick: boolean;
  orderId?: string;
  duplicateOrderId?: string;
}
type Row = Record<string, unknown>;

const [apiArg, bucket, eventId = "checkout-test", buyersArg = "50"] = process.argv.slice(2);
if (!apiArg?.startsWith("https://") || !bucket) {
  console.error("Usage: npm run checkout-rush -- <apiBaseUrl> <receiptsBucket> [eventId] [buyers]");
  process.exit(1);
}
const api = apiArg.replace(/\/$/, "");
const BUYERS = Number(buyersArg);
const REGION = "us-east-1";
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));
const s3 = new S3Client({ region: REGION });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// The card mix: 1 in 10 always declined, 1 in 10 too slow, the rest real cards with the random ~20% decline
const cardFor = (i: number) => (i % 10 === 0 ? "tok_decline" : i % 10 === 1 ? "tok_slow" : "tok_visa");
const doubleClicks = (i: number) => i % 5 === 2; // 1 in 5 buyers submit the same checkout twice at once

// Retries 429 / 5xx / network errors (status 0), like a real client would
async function call(path: string, init: RequestInit = {}, retries = 6): Promise<{ status: number; body: ApiBody }> {
  for (let attempt = 0; ; attempt++) {
    let status = 0;
    let body: ApiBody = {};
    try {
      const res = await fetch(`${api}${path}`, init);
      status = res.status;
      body = (await res.json().catch(() => ({}))) as ApiBody;
    } catch {
      status = 0;
    }
    const retryable = status === 0 || status === 429 || status >= 500;
    if (!retryable || attempt >= retries) return { status, body };
    await sleep(200 * 2 ** attempt + Math.random() * 200);
  }
}

// 1. The seats on sale
const map = await call(`/events/${eventId}/seats`);
const free = (map.body.seats ?? []).filter((s) => s.status === "available").map((s) => s.seatId);
if (free.length < BUYERS * 2) {
  console.error(`Need ${BUYERS * 2} free seats in ${eventId}, found ${free.length}. Seed it: npm run seed -- ${eventId} 10 10`);
  process.exit(1);
}
console.log(`Event ${eventId}: ${free.length} free seats. Buyers: ${BUYERS} (2 seats each)`);

// 2. Every buyer gets a token and holds their own two seats
console.log("Creating buyers and holding seats...");
const buyers: Buyer[] = [];
for (let i = 0; i < BUYERS; i += 10) {
  const batch = await Promise.all(
    Array.from({ length: Math.min(10, BUYERS - i) }, async (_, j): Promise<Buyer> => {
      const index = i + j;
      const session = await call("/session", { method: "POST" });
      if (!session.body.token) throw new Error(`Session failed: HTTP ${session.status}`);
      const seats = [free[index * 2]!, free[index * 2 + 1]!];
      for (const seatId of seats) {
        const hold = await call(`/events/${eventId}/seats/${seatId}/hold`, {
          method: "POST",
          headers: { authorization: `Bearer ${session.body.token}`, "idempotency-key": `rush-hold-${randomUUID().slice(0, 12)}` },
        });
        if (hold.status !== 201) throw new Error(`Hold ${seatId} failed: HTTP ${hold.status}`);
      }
      return { index, token: session.body.token, seats, card: cardFor(index), doubleClick: doubleClicks(index) };
    }),
  );
  buyers.push(...batch);
}

// 3. Everyone checks out at the same moment (and the double-clickers send it twice)
console.log("GO: everyone checks out at once...");
const t0 = performance.now();
let accepted = 0;
let rejected = 0;
await Promise.all(
  buyers.map(async (b) => {
    const key = `rush-co-${randomUUID().slice(0, 16)}`;
    const submit = () =>
      call("/orders", {
        method: "POST",
        headers: { authorization: `Bearer ${b.token}`, "idempotency-key": key, "content-type": "application/json" },
        body: JSON.stringify({ eventId, seatIds: b.seats, cardToken: b.card }),
      });
    const [first, second] = await Promise.all(b.doubleClick ? [submit(), submit()] : [submit()]);
    if (first && (first.status === 202 || first.status === 200) && first.body.orderId) {
      accepted++;
      b.orderId = first.body.orderId;
      if (second) b.duplicateOrderId = second.body.orderId;
    } else {
      rejected++;
      console.error(`Checkout not accepted for buyer ${b.index}: HTTP ${first?.status}`);
    }
  }),
);

// 4. Wait for every saga to finish (slow cards take ~12 s)
const pending = new Set(buyers.filter((b) => b.orderId).map((b) => b.index));
while (pending.size > 0 && performance.now() - t0 < 120_000) {
  await sleep(2000);
  await Promise.all(
    [...pending].map(async (i) => {
      const b = buyers[i]!;
      const r = await call(`/orders/${b.orderId}`, { headers: { authorization: `Bearer ${b.token}` } });
      if (r.body.status && r.body.status !== "PENDING") pending.delete(i);
    }),
  );
}
const seconds = (performance.now() - t0) / 1000;

// 5. Verify against the tables and S3 (the source of truth), not the API's answers
const getRow = async (table: string, key: Row) =>
  (await doc.send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }))).Item as Row | undefined;

const seatRows = new Map<string, Row>();
let start: Record<string, unknown> | undefined;
do {
  const page = await doc.send(
    new QueryCommand({
      TableName: "ticketrush-dev-seats",
      KeyConditionExpression: "eventId = :e",
      ExpressionAttributeValues: { ":e": eventId },
      ConsistentRead: true,
      ExclusiveStartKey: start,
    }),
  );
  for (const item of (page.Items ?? []) as Row[]) seatRows.set(String(item.seatId), item);
  start = page.LastEvaluatedKey;
} while (start);

const problems: string[] = [];
const count = { confirmed: 0, failed: 0, pending: 0, receipts: 0 };
const ledger: Record<string, number> = {};
const reasons: Record<string, number> = {};
let chargedCents = 0;
let confirmedCents = 0;
let confirmedSeats = 0;

for (const b of buyers.filter((x) => x.orderId)) {
  const order = await getRow("ticketrush-dev-orders", { orderId: b.orderId });
  const payment = await getRow("ticketrush-dev-payments", { paymentId: b.orderId });
  const payStatus = String(payment?.status ?? "NONE");
  ledger[payStatus] = (ledger[payStatus] ?? 0) + 1;
  if (payStatus === "CHARGED") chargedCents += Number(payment?.amountCents ?? 0);
  if (b.doubleClick && b.duplicateOrderId !== b.orderId) problems.push(`buyer ${b.index}: double click returned ${b.duplicateOrderId} vs ${b.orderId}`);

  const status = String(order?.status);
  const soldToThisOrder = b.seats.filter((s) => seatRows.get(s)?.status === "sold" && seatRows.get(s)?.orderId === b.orderId);

  if (status === "CONFIRMED") {
    count.confirmed++;
    confirmedCents += Number(order?.amountCents ?? 0);
    confirmedSeats += b.seats.length;
    if (payStatus !== "CHARGED") problems.push(`${b.orderId}: CONFIRMED but payment ${payStatus}`);
    if (soldToThisOrder.length !== b.seats.length) problems.push(`${b.orderId}: CONFIRMED but only ${soldToThisOrder.length} seats sold to it`);
    try {
      const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: String(order?.receiptKey ?? "missing") }));
      const receipt = JSON.parse((await obj.Body?.transformToString()) ?? "{}") as Row;
      if (receipt.status === "PAID" && receipt.amountCents === order?.amountCents) count.receipts++;
      else problems.push(`${b.orderId}: receipt content mismatch`);
    } catch {
      problems.push(`${b.orderId}: CONFIRMED but no receipt in S3`);
    }
  } else if (status === "FAILED") {
    count.failed++;
    const reason = String(order?.failureReason);
    reasons[reason] = (reasons[reason] ?? 0) + 1;
    if (payStatus === "CHARGED") problems.push(`${b.orderId}: FAILED but still CHARGED (money kept for no seats!)`);
    if (soldToThisOrder.length > 0) problems.push(`${b.orderId}: FAILED but ${soldToThisOrder.length} seats sold to it`);
  } else {
    count.pending++;
    problems.push(`${b.orderId}: still ${status}`);
  }
}

const soldInTable = [...seatRows.values()].filter((s) => s.status === "sold").length;
if (soldInTable !== confirmedSeats) problems.push(`sold seats in the table (${soldInTable}) != confirmed orders' seats (${confirmedSeats})`);
if (chargedCents !== confirmedCents) problems.push(`charged $${chargedCents / 100} != confirmed $${confirmedCents / 100}`);

const pass = problems.length === 0 && count.pending === 0 && rejected === 0;
const fmt = (o: Record<string, number>) => Object.entries(o).map(([k, v]) => `${k} ${v}`).join(" | ");

console.log(`
=== CHECKOUT RUSH: ${eventId} ===
Buyers ${BUYERS} | checkouts accepted ${accepted} | not accepted ${rejected} | double-clicked ${buyers.filter((b) => b.doubleClick).length}
All sagas finished in ${seconds.toFixed(1)} s
Orders: CONFIRMED ${count.confirmed} | FAILED ${count.failed} | still PENDING ${count.pending}
Failure reasons: ${fmt(reasons) || "none"}
Payment ledger: ${fmt(ledger)}

=== INVARIANTS (checked in the tables and S3) ===
Money: charged $${(chargedCents / 100).toFixed(2)} = confirmed $${(confirmedCents / 100).toFixed(2)} ...... ${chargedCents === confirmedCents ? "ok" : "FAIL"}
Sold seats in the table ${soldInTable} = confirmed orders' seats ${confirmedSeats} ......... ${soldInTable === confirmedSeats ? "ok" : "FAIL"}
Receipts in S3 for confirmed orders ............................ ${count.receipts} / ${count.confirmed}
Problems found ................................................. ${problems.length}
${problems.slice(0, 10).map((p) => `  - ${p}`).join("\n")}
VERDICT: ${pass ? "PASS: every order is either paid AND sold AND receipted, or released with no money kept" : "FAIL"}
`);
process.exit(pass ? 0 : 1);