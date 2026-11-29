import type { CheckoutRepo, OrderItem } from "./orders.ts";

// Not worth retrying: the order doesn't exist
export class OrderNotFound extends Error {
  constructor(orderId: string) {
    super(`No order ${orderId}`);
    this.name = "OrderNotFound";
  }
}

export type StepOutcome = "RESERVED" | "HOLD_LOST" | "CONFIRMED" | "RELEASED" | "ALREADY_FAILED";

export interface StepResult {
  orderId: string;
  outcome: StepOutcome;
  released?: number;
}

// The saga steps the Step Functions workflow calls. Each step re-reads the order (the table is the
// source of truth) and is safe to run twice: a retry never sells, releases or charges anything extra.
export function makeCheckoutSteps(repo: CheckoutRepo, now: () => number = () => Math.floor(Date.now() / 1000)) {
  async function load(orderId: string): Promise<OrderItem> {
    const order = await repo.getOrder(orderId);
    if (!order) throw new OrderNotFound(orderId);
    return order;
  }

  // Step 1: make sure the holds can't expire while the payment is running
  async function reserve(orderId: string): Promise<StepResult> {
    const order = await load(orderId);
    if (order.status === "CONFIRMED") return { orderId, outcome: "CONFIRMED" };
    if (order.status === "FAILED") return { orderId, outcome: "ALREADY_FAILED" };
    if (order.checkoutDeadline <= now()) return { orderId, outcome: "HOLD_LOST" }; // the checkout window is over
    return { orderId, outcome: (await repo.extendHolds(order, now())) ? "RESERVED" : "HOLD_LOST" };
  }

  // Step 3 (after a successful charge): sell every seat, or none
  async function confirm(orderId: string): Promise<StepResult> {
    const order = await load(orderId);
    if (order.status === "CONFIRMED") return { orderId, outcome: "CONFIRMED" }; // a retry after success
    if (order.status === "FAILED") return { orderId, outcome: "ALREADY_FAILED" };
    if (await repo.confirmOrder(order, now())) return { orderId, outcome: "CONFIRMED" };
    // The transaction said no: did an earlier attempt already succeed, or were the seats really lost?
    const after = await load(orderId);
    return { orderId, outcome: after.status === "CONFIRMED" ? "CONFIRMED" : "HOLD_LOST" };
  }

  // Compensation: give back whatever this order still holds, and mark it FAILED. Never undoes a sale.
  async function release(orderId: string, reason: string): Promise<StepResult> {
    const order = await load(orderId);
    if (order.status === "CONFIRMED") return { orderId, outcome: "CONFIRMED" };
    let released = 0;
    for (const seat of order.seats) {
      if (await repo.releaseSeat(order, seat)) released++;
    }
    await repo.removeBuyerHolds(order);
    const final = await repo.markFailed(order, reason, now());
    return { orderId, outcome: final === "CONFIRMED" ? "CONFIRMED" : "RELEASED", released };
  }

  return { reserve, confirm, release };
}

export type CheckoutSteps = ReturnType<typeof makeCheckoutSteps>;