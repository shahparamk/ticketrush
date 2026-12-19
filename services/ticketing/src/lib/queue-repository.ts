import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { QueueEntry } from "./queue.ts";

// The waiting room's table, keyed (eventId, buyerId):
//   (eventId, <buyer UUID>)  one row per buyer in line: position, joinedAt, admittedAt
//   (eventId, "#tail")       lastPosition: the counter that hands out positions (one update per batch)
//   (eventId, "#head")       nowServing, open, ratePerSecond, updatedAt (raised by the ticker)
// Buyer IDs are UUIDs, so they can never collide with "#tail" or "#head".
export const TAIL = "#tail";
export const HEAD = "#head";
// Rows of buyers in line are deleted a day after joining (DynamoDB TTL)
export const ENTRY_TTL_SECONDS = 24 * 60 * 60;

export interface QueueHead {
  nowServing: number;
  open: boolean; // false: buyers can still join, but nobody is let in (before the sale, or paused)
  ratePerSecond: number;
  updatedAt: number; // epoch seconds of the last advance (or of opening)
}

export type AddResult = "added" | "exists";

export interface QueueRepo {
  getHead(eventId: string): Promise<QueueHead | undefined>;
  getTail(eventId: string): Promise<number>;
  // Reserves `count` positions in ONE atomic update and returns the new last position
  reservePositions(eventId: string, count: number): Promise<number>;
  // Only-if-new: a buyer already in line keeps their first position
  addEntry(eventId: string, buyerId: string, position: number, joinedAtMs: number): Promise<AddResult>;
  getEntry(eventId: string, buyerId: string): Promise<QueueEntry | undefined>;
  // Raises now serving only if nobody moved it first, and only while the queue is open
  advanceHead(eventId: string, from: number, to: number, nowSeconds: number): Promise<boolean>;
  // Records the FIRST admission time and returns it (later calls keep the first)
  markAdmitted(eventId: string, buyerId: string, nowSeconds: number): Promise<number>;
  // Opens, pauses or re-rates a queue (an admin script); now serving starts at 0 the first time
  setHead(eventId: string, open: boolean, ratePerSecond: number, nowSeconds: number): Promise<void>;
}

const isConditionFailure = (err: unknown): boolean =>
  (err as { name?: string }).name === "ConditionalCheckFailedException";

export class DynamoQueueRepo implements QueueRepo {
  private readonly doc: DynamoDBDocumentClient;
  private readonly table: string;

  constructor(table: string, client: DynamoDBClient = new DynamoDBClient({})) {
    this.table = table;
    this.doc = DynamoDBDocumentClient.from(client);
  }

  async getHead(eventId: string): Promise<QueueHead | undefined> {
    const res = await this.doc.send(new GetCommand({ TableName: this.table, Key: { eventId, buyerId: HEAD } }));
    const item = res.Item;
    if (!item) return undefined;
    return {
      nowServing: Number(item.nowServing ?? 0),
      open: item.open === true,
      ratePerSecond: Number(item.ratePerSecond ?? 0),
      updatedAt: Number(item.updatedAt ?? 0),
    };
  }

  async getTail(eventId: string): Promise<number> {
    const res = await this.doc.send(new GetCommand({ TableName: this.table, Key: { eventId, buyerId: TAIL } }));
    return Number(res.Item?.lastPosition ?? 0);
  }

  async reservePositions(eventId: string, count: number): Promise<number> {
    const res = await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { eventId, buyerId: TAIL },
        UpdateExpression: "ADD lastPosition :n",
        ExpressionAttributeValues: { ":n": count },
        ReturnValues: "UPDATED_NEW",
      }),
    );
    const tail = Number(res.Attributes?.lastPosition);
    if (!Number.isFinite(tail)) throw new Error("The position counter returned no value");
    return tail;
  }

  async addEntry(eventId: string, buyerId: string, position: number, joinedAtMs: number): Promise<AddResult> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: { eventId, buyerId, position, joinedAt: joinedAtMs, expiresAt: Math.floor(joinedAtMs / 1000) + ENTRY_TTL_SECONDS },
          ConditionExpression: "attribute_not_exists(buyerId)",
        }),
      );
      return "added";
    } catch (err) {
      if (isConditionFailure(err)) return "exists";
      throw err;
    }
  }

  async getEntry(eventId: string, buyerId: string): Promise<QueueEntry | undefined> {
    const res = await this.doc.send(new GetCommand({ TableName: this.table, Key: { eventId, buyerId } }));
    const item = res.Item;
    if (!item) return undefined;
    const position = Number(item.position);
    return item.admittedAt === undefined ? { position } : { position, admittedAt: Number(item.admittedAt) };
  }

  async advanceHead(eventId: string, from: number, to: number, nowSeconds: number): Promise<boolean> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { eventId, buyerId: HEAD },
          UpdateExpression: "SET nowServing = :to, updatedAt = :t",
          ConditionExpression: "nowServing = :from AND #open = :yes",
          ExpressionAttributeNames: { "#open": "open" }, // OPEN is a DynamoDB reserved word
          ExpressionAttributeValues: { ":to": to, ":t": nowSeconds, ":from": from, ":yes": true },
        }),
      );
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false;
      throw err;
    }
  }

  async markAdmitted(eventId: string, buyerId: string, nowSeconds: number): Promise<number> {
    const res = await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { eventId, buyerId },
        UpdateExpression: "SET admittedAt = if_not_exists(admittedAt, :t)",
        ConditionExpression: "attribute_exists(buyerId)",
        ExpressionAttributeValues: { ":t": nowSeconds },
        ReturnValues: "ALL_NEW",
      }),
    );
    return Number(res.Attributes?.admittedAt);
  }

  async setHead(eventId: string, open: boolean, ratePerSecond: number, nowSeconds: number): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { eventId, buyerId: HEAD },
        UpdateExpression: "SET #open = :open, ratePerSecond = :rate, updatedAt = :t, nowServing = if_not_exists(nowServing, :zero)",
        ExpressionAttributeNames: { "#open": "open" },
        ExpressionAttributeValues: { ":open": open, ":rate": ratePerSecond, ":t": nowSeconds, ":zero": 0 },
      }),
    );
  }
}