import { BUYER_ID, EVENT_ID } from "./validate.ts";

// The waiting room's rules, kept free of AWS so they can be unit tested:
//   join (API Gateway -> SQS) -> positions assigned per batch -> the ticker raises "now serving"
//   -> a buyer whose position <= now serving can collect an admission pass.

// After a buyer is first admitted, they can collect a fresh pass (e.g. after a reload) for this long
export const ADMISSION_WINDOW_SECONDS = 10 * 60;

export interface JoinRequest {
  messageId: string; // the SQS message it came from (for partial batch failures)
  eventId: string;
  buyerId: string;
  joinedAt: number; // epoch milliseconds, when SQS received the join
}

export interface EventBatch {
  eventId: string;
  joins: JoinRequest[];
}

export interface QueueEntry {
  position: number;
  admittedAt?: number; // epoch seconds of the FIRST admission
}

export type AdmitDecision = "ADMIT" | "WAIT" | "NOT_IN_LINE" | "WINDOW_CLOSED";

// The join message is the browser's request body, passed through by API Gateway unchanged:
//   {"eventId":"demo-boston","token":"<the buyer's own signed token>"}
// API Gateway only accepts single values for a message (it rejects templates mixing text and values), so it
// can't stamp the buyer ID in. Instead the browser includes its token and the assigner verifies it: signature,
// issuer, audience, and that it was valid when SQS received the message. A token can't be forged without the
// KMS key, so nobody can join as another buyer. The arrival time is SQS's own timestamp, not the browser's.
export type BuyerVerifier = (token: string, atSeconds: number) => string | null; // the buyer ID, or null

export function parseJoinMessage(
  messageId: string,
  body: string,
  sentAtMs: number,
  verifyBuyer: BuyerVerifier,
): JoinRequest | null {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const { eventId, token } = data as Record<string, unknown>;
  if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) return null;
  if (typeof token !== "string" || token.length === 0 || token.length > 4096) return null;
  if (!Number.isFinite(sentAtMs) || sentAtMs <= 0) return null;
  const buyerId = verifyBuyer(token, Math.floor(sentAtMs / 1000));
  if (!buyerId || !BUYER_ID.test(buyerId)) return null;
  return { messageId, eventId, buyerId, joinedAt: sentAtMs };
}

// Groups a batch by event, keeps each buyer's EARLIEST join (a double click is one place in line),
// and orders each event's joins by arrival. Dropped repeats are not failures; they're just not queued twice.
export function planBatch(joins: JoinRequest[]): { batches: EventBatch[]; duplicates: string[] } {
  const byEvent = new Map<string, Map<string, JoinRequest>>();
  const duplicates: string[] = [];

  for (const join of joins) {
    let buyers = byEvent.get(join.eventId);
    if (!buyers) {
      buyers = new Map();
      byEvent.set(join.eventId, buyers);
    }
    const seen = buyers.get(join.buyerId);
    if (!seen) {
      buyers.set(join.buyerId, join);
    } else if (join.joinedAt < seen.joinedAt) {
      duplicates.push(seen.messageId);
      buyers.set(join.buyerId, join);
    } else {
      duplicates.push(join.messageId);
    }
  }

  const batches = [...byEvent].map(([eventId, buyers]) => ({
    eventId,
    joins: [...buyers.values()].sort((a, b) => a.joinedAt - b.joinedAt),
  }));
  return { batches, duplicates };
}

// One counter update reserves a block of numbers for a whole batch (one write per batch, not per buyer,
// so the counter never becomes a hot key). The counter returns the NEW tail; this batch owns (tail - n, tail].
export function positionsFromTail(newTail: number, joins: JoinRequest[]): Array<JoinRequest & { position: number }> {
  const first = newTail - joins.length + 1;
  return joins.map((join, i) => ({ ...join, position: first + i }));
}

// The ticker lets in `ratePerSecond` buyers per second, but never past the last assigned position:
// if "now serving" ran ahead of the line, the next burst of arrivals would walk straight in.
export function nextNowServing(current: number, tail: number, ratePerSecond: number, elapsedSeconds: number): number {
  if (tail <= current) return current; // nobody new is waiting
  const step = Math.max(0, Math.floor(ratePerSecond * elapsedSeconds));
  return Math.min(tail, current + step);
}

// "About N seconds": an estimate from the admission rate, shown on the queue screen
export function estimateWaitSeconds(position: number, nowServing: number, ratePerSecond: number): number {
  if (position <= nowServing || ratePerSecond <= 0) return 0;
  return Math.ceil((position - nowServing) / ratePerSecond);
}

export function admitDecision(
  entry: QueueEntry | undefined,
  nowServing: number,
  nowSeconds: number,
  windowSeconds = ADMISSION_WINDOW_SECONDS,
): AdmitDecision {
  if (!entry) return "NOT_IN_LINE";
  if (entry.position > nowServing) return "WAIT";
  if (entry.admittedAt !== undefined && nowSeconds - entry.admittedAt > windowSeconds) return "WINDOW_CLOSED";
  return "ADMIT";
}