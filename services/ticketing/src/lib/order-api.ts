import { createHash } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import type { OrderItem } from "./orders.ts";
import type { SeatItem } from "./seats.ts";

export const MAX_SEATS_PER_ORDER = 4;
export const MIN_HOLD_LEFT_SECONDS = 15; // don't start a checkout on a hold that's about to expire
export const ORDER_ID = /^ord-[0-9a-f]{32}$/;
export const CARD_TOKEN = /^tok_[A-Za-z0-9_]{1,40}$/;

// What the orders table stores beyond what the saga steps need
export interface StoredOrder extends OrderItem {
  cardToken: string; // a payment-method token (never a card number), kept so a retry restarts the SAME workflow input
  requestHash: string; // fingerprint of the request, so a reused Idempotency-Key can't change the order
}

// The same buyer + the same Idempotency-Key always map to the same order ID: a retried checkout finds its order
export function orderIdFor(buyerId: string, idempotencyKey: string): string {
  return `ord-${createHash("sha256").update(`${buyerId}|${idempotencyKey}`).digest("hex").slice(0, 32)}`;
}

export interface OrderApiRepo {
  getOrder(orderId: string): Promise<StoredOrder | undefined>;
  // Writes the order only if no order with this ID exists; otherwise returns the existing one
  createOrder(order: StoredOrder): Promise<{ ok: true } | { ok: false; existing: StoredOrder }>;
  getSeat(eventId: string, seatId: string): Promise<SeatItem | undefined>;
}

export interface CheckoutInput {
  orderId: string;
  amountCents: number;
  cardToken: string;
}

export type CheckoutStarter = (input: CheckoutInput) => Promise<void>;

export class DynamoOrderApiRepo implements OrderApiRepo {
  private readonly doc: DynamoDBDocumentClient;
  private readonly tables: { orders: string; seats: string };

  constructor(tables: { orders: string; seats: string }, client: DynamoDBClient = new DynamoDBClient({})) {
    this.tables = tables;
    this.doc = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  }

  async getOrder(orderId: string): Promise<StoredOrder | undefined> {
    const res = await this.doc.send(new GetCommand({ TableName: this.tables.orders, Key: { orderId }, ConsistentRead: true }));
    return res.Item as StoredOrder | undefined;
  }

  async createOrder(order: StoredOrder): Promise<{ ok: true } | { ok: false; existing: StoredOrder }> {
    try {
      await this.doc.send(
        new PutCommand({ TableName: this.tables.orders, Item: order, ConditionExpression: "attribute_not_exists(orderId)" }),
      );
      return { ok: true };
    } catch (err) {
      if ((err as { name?: string }).name !== "ConditionalCheckFailedException") throw err;
      const existing = await this.getOrder(order.orderId);
      if (!existing) throw new Error("Order vanished during a conditional write");
      return { ok: false, existing };
    }
  }

  async getSeat(eventId: string, seatId: string): Promise<SeatItem | undefined> {
    const res = await this.doc.send(new GetCommand({ TableName: this.tables.seats, Key: { eventId, seatId }, ConsistentRead: true }));
    return res.Item as SeatItem | undefined;
  }
}

// Starts the checkout workflow with execution name = order ID. Starting it again with the same input is
// harmless: Standard workflows treat the same name + same input as the same execution.
export function sfnCheckoutStarter(stateMachineArn: string, client: SFNClient = new SFNClient({})): CheckoutStarter {
  return async (input) => {
    // Always build the input in the same key order, so a retry sends byte-identical input
    const payload = JSON.stringify({ orderId: input.orderId, amountCents: input.amountCents, cardToken: input.cardToken });
    try {
      await client.send(new StartExecutionCommand({ stateMachineArn, name: input.orderId, input: payload }));
    } catch (err) {
      if ((err as { name?: string }).name === "ExecutionAlreadyExists") return; // it's already running: that's the goal
      throw err;
    }
  };
}