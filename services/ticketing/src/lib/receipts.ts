import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { OrderItem } from "./orders.ts";

// What a buyer's receipt contains: no card token, no buyer ID, no hold IDs, so it can be shared safely
export interface Receipt {
  receiptVersion: 1;
  orderId: string;
  eventId: string;
  seats: string[];
  amountCents: number;
  currency: "USD";
  status: "PAID";
  issuedAt: string; // ISO 8601
}

export function buildReceipt(order: OrderItem, nowSeconds: number): Receipt {
  return {
    receiptVersion: 1,
    orderId: order.orderId,
    eventId: order.eventId,
    seats: order.seats.map((s) => s.seatId),
    amountCents: order.amountCents,
    currency: "USD",
    status: "PAID",
    issuedAt: new Date(nowSeconds * 1000).toISOString(),
  };
}

export function receiptKey(order: OrderItem): string {
  return `receipts/${order.eventId}/${order.orderId}.json`;
}

export type PutResult = "WRITTEN" | "ALREADY_EXISTS";

export interface ReceiptStore {
  // Writes the object only if nothing exists at this key yet (a retry can never overwrite a receipt)
  putIfAbsent(key: string, body: string): Promise<PutResult>;
}

export class S3ReceiptStore implements ReceiptStore {
  private readonly bucket: string;
  private readonly client: S3Client;

  constructor(bucket: string, client: S3Client = new S3Client({})) {
    this.bucket = bucket;
    this.client = client;
  }

  async putIfAbsent(key: string, body: string): Promise<PutResult> {
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: "application/json",
          IfNoneMatch: "*", // S3 conditional write: fail with 412 if the object already exists
        }),
      );
      return "WRITTEN";
    } catch (err) {
      const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (e.name === "PreconditionFailed" || e.$metadata?.httpStatusCode === 412) return "ALREADY_EXISTS";
      throw err; // anything else (including a 409 conflict with a concurrent write) is retried by the workflow
    }
  }
}