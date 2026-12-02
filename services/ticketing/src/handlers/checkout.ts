import { makeCheckoutSteps, type CheckoutSteps, type StepResult } from "../lib/checkout.ts";
import { DynamoCheckoutRepo } from "../lib/orders.ts";
import { S3ReceiptStore } from "../lib/receipts.ts";

export type CheckoutStepEvent = { action: "reserve" | "confirm" | "release" | "receipt"; orderId: string; reason?: string };

export class InvalidCheckoutStep extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidCheckoutStep";
  }
}

export function makeCheckoutHandler(steps: CheckoutSteps) {
  return async (event: CheckoutStepEvent): Promise<StepResult> => {
    if (typeof event?.orderId !== "string" || event.orderId.length === 0) throw new InvalidCheckoutStep("orderId is required");
    let result: StepResult;
    switch (event.action) {
      case "reserve":
        result = await steps.reserve(event.orderId);
        break;
      case "confirm":
        result = await steps.confirm(event.orderId);
        break;
      case "release":
        result = await steps.release(event.orderId, event.reason ?? "checkout_failed");
        break;
      case "receipt":
        result = await steps.receipt(event.orderId);
        break;
      default:
        throw new InvalidCheckoutStep(`Unknown action: ${String((event as { action?: unknown }).action)}`);
    }
    console.log(JSON.stringify({ msg: "checkout", action: event.action, ...result }));
    return result;
  };
}

export const handler = makeCheckoutHandler(
  makeCheckoutSteps(
    new DynamoCheckoutRepo({
      seats: process.env.SEATS_TABLE ?? "",
      buyers: process.env.BUYERS_TABLE ?? "",
      orders: process.env.ORDERS_TABLE ?? "",
    }),
    undefined,
    new S3ReceiptStore(process.env.RECEIPTS_BUCKET ?? ""),
  ),
);