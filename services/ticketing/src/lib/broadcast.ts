import type { ConnectionRepo } from "./connections.ts";

// The parts of a DynamoDB stream record we read (images arrive in DynamoDB's attribute format)
type Attr = { S?: string; N?: string };
type Image = Record<string, Attr>;
export interface SeatStreamRecord {
  eventName?: string; // INSERT | MODIFY | REMOVE
  dynamodb?: { NewImage?: Image; OldImage?: Image };
}

export type PublicStatus = "available" | "held" | "sold";

// What viewers receive: the seat and its public status. Never the holder, the hold ID or the order.
export interface SeatChange {
  seatId: string;
  status: PublicStatus;
  holdExpiresAt?: number; // for held seats: when the hold ends, so the browser can free it on time by itself
}

export type PushResult = "sent" | "gone";
export interface Pusher {
  send(connectionId: string, data: string): Promise<PushResult>;
}

export interface BroadcastSummary {
  events: number;
  changes: number;
  sent: number;
  gone: number;
  failed: number;
}

const str = (img: Image | undefined, key: string) => img?.[key]?.S;
const num = (img: Image | undefined, key: string) => (img?.[key]?.N === undefined ? undefined : Number(img[key]!.N));
const isPublic = (s: string | undefined): s is PublicStatus => s === "available" || s === "held" || s === "sold";

// Turns a batch of stream records into public seat changes, per event. Keeps only what a viewer can see change:
// a new status, or a held seat's hold being extended. Version bumps and other internal updates are dropped.
export function seatChanges(records: SeatStreamRecord[]): Map<string, SeatChange[]> {
  const byEvent = new Map<string, Map<string, SeatChange>>(); // the last change to a seat in the batch wins
  for (const r of records) {
    if (r.eventName !== "INSERT" && r.eventName !== "MODIFY") continue;
    const next = r.dynamodb?.NewImage;
    const prev = r.dynamodb?.OldImage;
    const eventId = str(next, "eventId");
    const seatId = str(next, "seatId");
    const status = str(next, "status");
    if (!eventId || !seatId || !isPublic(status)) continue;

    const until = status === "held" ? num(next, "holdExpiresAt") : undefined;
    const changed =
      r.eventName === "INSERT" || status !== str(prev, "status") || (status === "held" && until !== num(prev, "holdExpiresAt"));
    if (!changed) continue;

    const seats = byEvent.get(eventId) ?? new Map<string, SeatChange>();
    seats.set(seatId, until === undefined ? { seatId, status } : { seatId, status, holdExpiresAt: until });
    byEvent.set(eventId, seats);
  }
  return new Map([...byEvent].map(([eventId, seats]) => [eventId, [...seats.values()]]));
}

// Sends each viewer of each event ONE message with all of that event's changes. A viewer that has left
// (410 Gone) is removed; any other failed push is counted and logged, never thrown: one broken connection
// must not make the stream retry the whole batch for everyone.
export async function broadcast(
  records: SeatStreamRecord[],
  repo: ConnectionRepo,
  pusher: Pusher,
  concurrency = 10,
): Promise<BroadcastSummary> {
  const changes = seatChanges(records);
  const summary: BroadcastSummary = { events: changes.size, changes: 0, sent: 0, gone: 0, failed: 0 };

  for (const [eventId, list] of changes) {
    summary.changes += list.length;
    const message = JSON.stringify({ type: "seats", eventId, changes: list });
    const viewers = await repo.listByEvent(eventId);

    for (let i = 0; i < viewers.length; i += concurrency) {
      await Promise.all(
        viewers.slice(i, i + concurrency).map(async (connectionId) => {
          try {
            if ((await pusher.send(connectionId, message)) === "gone") {
              summary.gone++;
              await repo.remove(connectionId);
            } else {
              summary.sent++;
            }
          } catch (err) {
            summary.failed++;
            console.error(JSON.stringify({ msg: "push failed", connectionId, error: String(err) }));
          }
        }),
      );
    }
  }
  return summary;
}