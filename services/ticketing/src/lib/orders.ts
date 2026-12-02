import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  TransactWriteCommand,
  UpdateCommand,
  type TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";

export const CHECKOUT_SECONDS = 10 * 60; // holds are extended to this deadline; the workflow times out well before

export type OrderStatus = "PENDING" | "CONFIRMED" | "FAILED";

// Which hold the order covers: the holdId pins THIS hold, not just the seat
export interface OrderSeat {
  seatId: string;
  holdId: string;
}

export interface OrderItem {
  orderId: string;
  eventId: string;
  buyerId: string;
  seats: OrderSeat[];
  amountCents: number;
  status: OrderStatus;
  failureReason?: string;
  receiptKey?: string; // set once the receipt is in S3
  checkoutDeadline: number; // epoch seconds
  createdAt: number;
  updatedAt: number;
}

export interface CheckoutRepo {
  getOrder(orderId: string): Promise<OrderItem | undefined>;
  // All-or-nothing: extend every hold to the deadline, only if all are still this order's and unexpired
  extendHolds(order: OrderItem, nowSeconds: number): Promise<boolean>;
  // All-or-nothing: every seat held -> sold AND order PENDING -> CONFIRMED
  confirmOrder(order: OrderItem, nowSeconds: number): Promise<boolean>;
  // One seat back to available, only if it is still held under this order's holdId
  releaseSeat(order: OrderItem, seat: OrderSeat): Promise<boolean>;
  // Drop these seats from the buyer's active holds (so they stop counting against the 4-seat limit)
  removeBuyerHolds(order: OrderItem): Promise<void>;
  // PENDING -> FAILED; returns the order's final status (it may already be CONFIRMED or FAILED)
  markFailed(order: OrderItem, reason: string, nowSeconds: number): Promise<OrderStatus>;
  // Record where the order's receipt lives
  setReceiptKey(order: OrderItem, key: string): Promise<void>;
}

export interface CheckoutTables {
  seats: string;
  buyers: string;
  orders: string;
}

type TransactItems = NonNullable<TransactWriteCommandInput["TransactItems"]>;

const isConditionFailure = (err: unknown): boolean =>
  (err as { name?: string }).name === "ConditionalCheckFailedException";

// A transaction cancelled because a CONDITION failed (as opposed to a conflict, which is worth retrying)
const conditionFailedIn = (err: unknown): boolean => {
  const e = err as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return e.name === "TransactionCanceledException" && (e.CancellationReasons ?? []).some((r) => r.Code === "ConditionalCheckFailed");
};

export class DynamoCheckoutRepo implements CheckoutRepo {
  private readonly doc: DynamoDBDocumentClient;
  private readonly tables: CheckoutTables;

  constructor(tables: CheckoutTables, client: DynamoDBClient = new DynamoDBClient({})) {
    this.tables = tables;
    this.doc = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  }

  async getOrder(orderId: string): Promise<OrderItem | undefined> {
    const res = await this.doc.send(new GetCommand({ TableName: this.tables.orders, Key: { orderId }, ConsistentRead: true }));
    return res.Item as OrderItem | undefined;
  }

  async extendHolds(order: OrderItem, nowSeconds: number): Promise<boolean> {
    const items: TransactItems = order.seats.map((s) => ({
      Update: {
        TableName: this.tables.seats,
        Key: { eventId: order.eventId, seatId: s.seatId },
        UpdateExpression: "SET holdExpiresAt = :deadline",
        ConditionExpression: "#status = :held AND holderId = :buyer AND holdId = :hold AND holdExpiresAt > :now",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: {
          ":deadline": order.checkoutDeadline,
          ":held": "held",
          ":buyer": order.buyerId,
          ":hold": s.holdId,
          ":now": nowSeconds,
        },
      },
    }));
    return this.transact(items);
  }

  async confirmOrder(order: OrderItem, nowSeconds: number): Promise<boolean> {
    const items: TransactItems = [
      ...order.seats.map((s) => ({
        Update: {
          TableName: this.tables.seats,
          Key: { eventId: order.eventId, seatId: s.seatId },
          UpdateExpression: "SET #status = :sold, soldAt = :now, orderId = :order REMOVE holdExpiresAt ADD version :one",
          ConditionExpression: "#status = :held AND holderId = :buyer AND holdId = :hold",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":sold": "sold",
            ":now": nowSeconds,
            ":order": order.orderId,
            ":one": 1,
            ":held": "held",
            ":buyer": order.buyerId,
            ":hold": s.holdId,
          },
        },
      })),
      {
        Update: {
          TableName: this.tables.orders,
          Key: { orderId: order.orderId },
          UpdateExpression: "SET #status = :confirmed, updatedAt = :now",
          ConditionExpression: "#status = :pending",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":confirmed": "CONFIRMED", ":pending": "PENDING", ":now": nowSeconds },
        },
      },
    ];
    return this.transact(items);
  }

  async releaseSeat(order: OrderItem, seat: OrderSeat): Promise<boolean> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tables.seats,
          Key: { eventId: order.eventId, seatId: seat.seatId },
          UpdateExpression: "SET #status = :available REMOVE holderId, holdId, holdExpiresAt ADD version :one",
          ConditionExpression: "#status = :held AND holderId = :buyer AND holdId = :hold",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":available": "available", ":one": 1, ":held": "held", ":buyer": order.buyerId, ":hold": seat.holdId },
        }),
      );
      return true;
    } catch (err) {
      if (isConditionFailure(err)) return false; // already released, expired and taken, or sold: not ours to touch
      throw err;
    }
  }

  async removeBuyerHolds(order: OrderItem): Promise<void> {
    if (order.seats.length === 0) return;
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tables.buyers,
          Key: { eventId: order.eventId, buyerId: order.buyerId },
          UpdateExpression: `REMOVE ${order.seats.map((_, i) => `holds.#s${i}`).join(", ")}`,
          ConditionExpression: "attribute_exists(buyerId)",
          ExpressionAttributeNames: Object.fromEntries(order.seats.map((s, i) => [`#s${i}`, s.seatId])),
        }),
      );
    } catch (err) {
      if (!isConditionFailure(err)) throw err; // no buyer row: nothing to remove
    }
  }

  async markFailed(order: OrderItem, reason: string, nowSeconds: number): Promise<OrderStatus> {
    try {
      await this.doc.send(
        new UpdateCommand({
          TableName: this.tables.orders,
          Key: { orderId: order.orderId },
          UpdateExpression: "SET #status = :failed, failureReason = :reason, updatedAt = :now",
          ConditionExpression: "#status = :pending",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":failed": "FAILED", ":pending": "PENDING", ":reason": reason, ":now": nowSeconds },
        }),
      );
      return "FAILED";
    } catch (err) {
      if (!isConditionFailure(err)) throw err;
      return (await this.getOrder(order.orderId))?.status ?? "FAILED"; // already decided earlier
    }
  }

  async setReceiptKey(order: OrderItem, key: string): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.tables.orders,
        Key: { orderId: order.orderId },
        UpdateExpression: "SET receiptKey = :key",
        ConditionExpression: "attribute_exists(orderId)",
        ExpressionAttributeValues: { ":key": key },
      }),
    );
  }

  // true = committed; false = a condition failed (the answer is "no"); anything else is thrown so the workflow retries
  private async transact(items: TransactItems): Promise<boolean> {
    try {
      await this.doc.send(new TransactWriteCommand({ TransactItems: items }));
      return true;
    } catch (err) {
      if (conditionFailedIn(err)) return false;
      throw err;
    }
  }
}