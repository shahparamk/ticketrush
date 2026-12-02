// End-to-end check of the deployed checkout saga: three orders with test cards, verified in the tables
// (and, for the sale, the receipt in S3).
// Usage: npm run saga-smoke -- <apiBaseUrl> <stateMachineArn> [eventId=saga-test] [receiptsBucket]
import { randomUUID } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { DescribeExecutionCommand, SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";

interface ApiBody {
  token?: string;
  buyerId?: string;
  holdId?: string;
  seats?: Array<{ seatId: string; status: string }>;
}
interface Expectation {
  card: string;
  order: "CONFIRMED" | "FAILED";
  payment: string[]; // acceptable ledger statuses
  seats: "sold" | "available";
  reason?: string;
  receipt?: boolean; // a receipt must exist in S3
}

const [apiArg, stateMachineArn, eventId = "saga-test", receiptsBucket] = process.argv.slice(2);
if (!apiArg?.startsWith("https://") || !stateMachineArn?.startsWith("arn:aws:states:")) {
  console.error("Usage: npm run saga-smoke -- <apiBaseUrl> <stateMachineArn> [eventId] [receiptsBucket]");
  process.exit(1);
}
const api = apiArg.replace(/\/$/, "");
const REGION = "us-east-1";
const PRICE_CENTS = 7500;
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));
const sfn = new SFNClient({ region: REGION });
const s3 = new S3Client({ region: REGION });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const cases: Expectation[] = [
  { card: "tok_approve", order: "CONFIRMED", payment: ["CHARGED"], seats: "sold", receipt: true },
  { card: "tok_decline", order: "FAILED", payment: ["DECLINED"], seats: "available", reason: "payment_declined" },
  // The workflow gives up after 10 s; the slow bank answers at 15 s and must NOT end up charging
  { card: "tok_slow", order: "FAILED", payment: ["VOIDED", "REFUNDED"], seats: "available", reason: "payment_error_or_timeout" },
];

async function call(path: string, init: RequestInit = {}): Promise<{ status: number; body: ApiBody }> {
  const res = await fetch(`${api}${path}`, init);
  return { status: res.status, body: (await res.json().catch(() => ({}))) as ApiBody };
}

async function getItem(table: string, key: Record<string, string>): Promise<Record<string, unknown> | undefined> {
  return (await doc.send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }))).Item;
}

async function readReceipt(key: string): Promise<Record<string, unknown> | undefined> {
  if (!receiptsBucket) return undefined;
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: receiptsBucket, Key: key }));
    return JSON.parse((await res.Body?.transformToString()) ?? "{}") as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

const usedSeats = new Set<string>();
let allPassed = true;

for (const c of cases) {
  // 1. A buyer with a token, holding two real seats (through the API, like a real buyer)
  const session = await call("/session", { method: "POST" });
  const { token, buyerId } = session.body;
  if (!token || !buyerId) throw new Error(`Session failed: HTTP ${session.status}`);

  const map = await call(`/events/${eventId}/seats`);
  const free = (map.body.seats ?? []).filter((s) => s.status === "available" && !usedSeats.has(s.seatId)).slice(0, 2);
  if (free.length < 2) throw new Error(`Not enough free seats in ${eventId}: npm run seed -- ${eventId} 2 10`);

  const seats: Array<{ seatId: string; holdId: string }> = [];
  for (const s of free) {
    usedSeats.add(s.seatId);
    const hold = await call(`/events/${eventId}/seats/${s.seatId}/hold`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "idempotency-key": `saga-${randomUUID().slice(0, 12)}` },
    });
    if (hold.status !== 201 || !hold.body.holdId) throw new Error(`Hold ${s.seatId} failed: HTTP ${hold.status}`);
    seats.push({ seatId: s.seatId, holdId: hold.body.holdId });
  }

  // 2. The order (written directly here, to test the saga on its own; the API path is tested by Jenkins)
  const orderId = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const amountCents = PRICE_CENTS * seats.length;
  await doc.send(
    new PutCommand({
      TableName: "ticketrush-dev-orders",
      Item: { orderId, eventId, buyerId, seats, amountCents, status: "PENDING", checkoutDeadline: now + 600, createdAt: now, updatedAt: now },
    }),
  );

  // 3. Start the saga (execution name = order ID: starting it twice can't create two executions) and wait
  const started = Date.now();
  const { executionArn } = await sfn.send(
    new StartExecutionCommand({ stateMachineArn, name: orderId, input: JSON.stringify({ orderId, amountCents, cardToken: c.card }) }),
  );
  let execution = "RUNNING";
  while (execution === "RUNNING" && Date.now() - started < 90_000) {
    await sleep(1000);
    execution = (await sfn.send(new DescribeExecutionCommand({ executionArn }))).status ?? "UNKNOWN";
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (c.card === "tok_slow") await sleep(8000); // let the slow bank finish: its late charge must NOT be recorded

  // 4. Check all three tables (and the receipt)
  const order = await getItem("ticketrush-dev-orders", { orderId });
  const payment = await getItem("ticketrush-dev-payments", { paymentId: orderId });
  const seatStatuses: unknown[] = [];
  for (const s of seats) seatStatuses.push((await getItem("ticketrush-dev-seats", { eventId, seatId: s.seatId }))?.status);

  const checks: Array<[string, boolean, unknown]> = [
    ["execution SUCCEEDED", execution === "SUCCEEDED", execution],
    [`order ${c.order}`, order?.status === c.order, order?.status],
    [`payment ${c.payment.join("/")}`, c.payment.includes(String(payment?.status)), payment?.status],
    [`seats ${c.seats}`, seatStatuses.every((s) => s === c.seats), seatStatuses.join(",")],
  ];
  if (c.reason) checks.push([`reason ${c.reason}`, order?.failureReason === c.reason, order?.failureReason]);
  if (c.receipt && receiptsBucket) {
    const key = String(order?.receiptKey ?? "");
    const receipt = key ? await readReceipt(key) : undefined;
    const sameSeats = JSON.stringify(receipt?.seats) === JSON.stringify(seats.map((s) => s.seatId).sort());
    checks.push(["receipt recorded on the order", key === `receipts/${eventId}/${orderId}.json`, key || "none"]);
    checks.push([
      "receipt in S3 (PAID, right seats and amount)",
      receipt?.status === "PAID" && receipt.amountCents === amountCents && sameSeats,
      receipt ? `${String(receipt.status)}, ${JSON.stringify(receipt.seats)}, ${String(receipt.amountCents)}` : "not found",
    ]);
  }

  const passed = checks.every(([, ok]) => ok);
  allPassed &&= passed;
  console.log(`\n${passed ? "PASS" : "FAIL"}  ${c.card}  (workflow ${seconds} s)  order ${orderId}`);
  for (const [label, ok, actual] of checks) console.log(`   ${ok ? "ok  " : "FAIL"} ${label}  (got: ${String(actual)})`);
}

if (!receiptsBucket) console.log("\n(no receipts bucket given: receipt checks skipped)");
console.log(`\nVERDICT: ${allPassed ? "PASS: every order ended in a correct state" : "FAIL"}`);
process.exit(allPassed ? 0 : 1);