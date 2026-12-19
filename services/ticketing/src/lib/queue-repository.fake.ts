import type { QueueEntry } from "./queue.ts";
import type { AddResult, QueueHead, QueueRepo } from "./queue-repository.ts";

// An in-memory QueueRepo for unit tests, following the same rules as the DynamoDB one
export class FakeQueueRepo implements QueueRepo {
  readonly heads = new Map<string, QueueHead>();
  readonly tails = new Map<string, number>();
  readonly entries = new Map<string, QueueEntry>();
  readonly failAddFor = new Set<string>(); // buyer IDs whose addEntry throws
  readonly failHeadFor = new Set<string>(); // event IDs whose getHead throws
  failReserve = false;

  private key(eventId: string, buyerId: string): string {
    return `${eventId}#${buyerId}`;
  }

  async getHead(eventId: string): Promise<QueueHead | undefined> {
    if (this.failHeadFor.has(eventId)) throw new Error("simulated DynamoDB failure");
    const head = this.heads.get(eventId);
    return head ? { ...head } : undefined;
  }

  async getTail(eventId: string): Promise<number> {
    return this.tails.get(eventId) ?? 0;
  }

  async reservePositions(eventId: string, count: number): Promise<number> {
    if (this.failReserve) throw new Error("simulated DynamoDB failure");
    const tail = (this.tails.get(eventId) ?? 0) + count;
    this.tails.set(eventId, tail);
    return tail;
  }

  async addEntry(eventId: string, buyerId: string, position: number, _joinedAtMs: number): Promise<AddResult> {
    if (this.failAddFor.has(buyerId)) throw new Error("simulated DynamoDB failure");
    const k = this.key(eventId, buyerId);
    if (this.entries.has(k)) return "exists";
    this.entries.set(k, { position });
    return "added";
  }

  async getEntry(eventId: string, buyerId: string): Promise<QueueEntry | undefined> {
    const entry = this.entries.get(this.key(eventId, buyerId));
    if (!entry) return undefined;
    return entry.admittedAt === undefined ? { position: entry.position } : { position: entry.position, admittedAt: entry.admittedAt };
  }

  async advanceHead(eventId: string, from: number, to: number, nowSeconds: number): Promise<boolean> {
    const head = this.heads.get(eventId);
    if (!head || !head.open || head.nowServing !== from) return false;
    this.heads.set(eventId, { ...head, nowServing: to, updatedAt: nowSeconds });
    return true;
  }

  async markAdmitted(eventId: string, buyerId: string, nowSeconds: number): Promise<number> {
    const entry = this.entries.get(this.key(eventId, buyerId));
    if (!entry) throw new Error("ConditionalCheckFailedException: not in line");
    entry.admittedAt ??= nowSeconds;
    return entry.admittedAt;
  }

  async setHead(eventId: string, open: boolean, ratePerSecond: number, nowSeconds: number): Promise<void> {
    const nowServing = this.heads.get(eventId)?.nowServing ?? 0;
    this.heads.set(eventId, { nowServing, open, ratePerSecond, updatedAt: nowSeconds });
  }
}