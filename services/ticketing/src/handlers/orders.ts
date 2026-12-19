import type { APIGatewayProxyEventV2WithLambdaAuthorizer, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { admissionError, admissionRequiredFromEnv } from "../lib/admission-check.ts";
import { error, json } from "../lib/http.ts";
import { requestHash } from "../lib/holds.ts";
import {
  CARD_TOKEN,
  DynamoOrderApiRepo,
  MAX_SEATS_PER_ORDER,
  MIN_HOLD_LEFT_SECONDS,
  ORDER_ID,
  orderIdFor,
  sfnCheckoutStarter,
  type CheckoutStarter,
  type OrderApiRepo,
  type StoredOrder,
} from "../lib/order-api.ts";
import { CHECKOUT_SECONDS } from "../lib/orders.ts";
import { EVENT_ID, IDEMPOTENCY_KEY, SEAT_ID } from "../lib/validate.ts";
import type { AdmittedBuyerContext } from "./authorizer.ts";

type OrdersEvent = APIGatewayProxyEventV2WithLambdaAuthorizer<AdmittedBuyerContext>;
type Result = APIGatewayProxyStructuredResultV2;

export interface OrdersDeps {
  repo: OrderApiRepo;
  startCheckout: CheckoutStarter;
  now?: () => number;
  priceCents?: number;
  regionRole?: () => string;
  admissionRequired?: () => boolean;
}

const log = (fields: Record<string, unknown>) => console.log(JSON.stringify({ msg: "orders", ...fields }));

// What the buyer sees: never the card token or the internal hold IDs
function view(order: StoredOrder, region: string) {
  return {
    region,
    orderId: order.orderId,
    eventId: order.eventId,
    seats: order.seats.map((s) => s.seatId),
    amountCents: order.amountCents,
    status: order.status,
    ...(order.failureReason ? { failureReason: order.failureReason } : {}),
    statusUrl: `/orders/${order.orderId}`,
  };
}

export function makeOrdersHandler(deps: OrdersDeps) {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const priceCents = deps.priceCents ?? 7500;
  const regionRole = deps.regionRole ?? (() => process.env.REGION_ROLE ?? "primary");
  const admissionRequired = deps.admissionRequired ?? admissionRequiredFromEnv;
  const { repo, startCheckout } = deps;

  return async (event: OrdersEvent): Promise<Result> => {
    const region = process.env.AWS_REGION ?? "unknown";
    const buyerId = event.requestContext.authorizer?.lambda?.buyerId;
    if (!buyerId) return error(401, "UNAUTHENTICATED", "No buyer on this request");

    try {
      switch (event.routeKey) {
        case "POST /orders":
          return await createOrder(event, region, buyerId);
        case "GET /orders/{orderId}":
          return await getOrder(event, region, buyerId); // checking an order's status never needs a pass
        default:
          return error(404, "ROUTE_NOT_FOUND", `No route ${event.routeKey}`);
      }
    } catch (err) {
      console.error(JSON.stringify({ msg: "orders failed", routeKey: event.routeKey, error: String(err) }));
      return error(500, "INTERNAL", "Something went wrong; retrying with the same Idempotency-Key is safe");
    }
  };

  async function createOrder(event: OrdersEvent, region: string, buyerId: string): Promise<Result> {
    // Active-passive: only the primary starts checkouts
    if (regionRole() !== "primary") {
      return error(503, "READ_ONLY_STANDBY", "This region is a read-only standby; checkouts go to the primary region");
    }

    const key = event.headers?.["idempotency-key"] ?? "";
    if (!IDEMPOTENCY_KEY.test(key)) {
      return error(400, "IDEMPOTENCY_KEY_REQUIRED", "Send an Idempotency-Key header (8-64 letters, digits, - or _)");
    }

    let body: { eventId?: unknown; seatIds?: unknown; cardToken?: unknown };
    try {
      body = JSON.parse(event.body ?? "");
    } catch {
      return error(400, "BAD_JSON", "The request body must be JSON");
    }
    const { eventId, seatIds, cardToken } = body;
    if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) return error(400, "BAD_EVENT_ID", "Invalid eventId");

    // Waiting room: only buyers admitted for THIS event may check out its seats (when the switch is on)
    const denied = admissionError(admissionRequired(), event.requestContext.authorizer?.lambda?.admittedEventId, eventId);
    if (denied) {
      log({ outcome: "no_admission", eventId });
      return denied;
    }

    if (
      !Array.isArray(seatIds) ||
      seatIds.length < 1 ||
      seatIds.length > MAX_SEATS_PER_ORDER ||
      !seatIds.every((s) => typeof s === "string" && SEAT_ID.test(s)) ||
      new Set(seatIds).size !== seatIds.length
    ) {
      return error(400, "BAD_SEATS", `seatIds must be 1-${MAX_SEATS_PER_ORDER} different seats like A01`);
    }
    if (typeof cardToken !== "string" || !CARD_TOKEN.test(cardToken)) return error(400, "BAD_CARD_TOKEN", "Invalid cardToken");

    const sortedSeats = [...(seatIds as string[])].sort();
    const fingerprint = requestHash("order", eventId, sortedSeats.join(","), cardToken);
    const orderId = orderIdFor(buyerId, key);

    // A retry of a checkout we already accepted: answer from the stored order
    const existing = await repo.getOrder(orderId);
    if (existing) return replay(existing, fingerprint, region);

    // Never trust the client: every seat must really be held by THIS buyer, with time left on the hold
    const t = now();
    const seats: StoredOrder["seats"] = [];
    for (const seatId of sortedSeats) {
      const seat = await repo.getSeat(eventId, seatId);
      if (!seat) return error(404, "SEAT_NOT_FOUND", `No seat ${seatId} for event ${eventId}`);
      if (seat.status !== "held" || seat.holderId !== buyerId || !seat.holdId) {
        return error(409, "SEAT_NOT_HELD_BY_YOU", `Hold ${seatId} before checking out`);
      }
      if ((seat.holdExpiresAt ?? 0) - t < MIN_HOLD_LEFT_SECONDS) {
        return error(409, "HOLD_EXPIRING", `Your hold on ${seatId} is about to expire; hold it again first`);
      }
      seats.push({ seatId, holdId: seat.holdId });
    }

    const order: StoredOrder = {
      orderId,
      eventId,
      buyerId,
      seats,
      amountCents: priceCents * seats.length, // the server sets the price, never the client
      status: "PENDING",
      checkoutDeadline: t + CHECKOUT_SECONDS,
      createdAt: t,
      updatedAt: t,
      cardToken,
      requestHash: fingerprint,
    };
    const created = await repo.createOrder(order);
    if (!created.ok) return replay(created.existing, fingerprint, region); // a concurrent retry won the write

    await startCheckout({ orderId, amountCents: order.amountCents, cardToken });
    log({ outcome: "accepted", orderId, seats: seats.length });
    return json(202, view(order, region));
  }

  async function replay(existing: StoredOrder, fingerprint: string, region: string): Promise<Result> {
    if (existing.requestHash !== fingerprint) {
      return error(422, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used for a different checkout");
    }
    // Still PENDING? The first attempt may have crashed before starting the workflow: start it (again, harmlessly)
    if (existing.status === "PENDING") {
      await startCheckout({ orderId: existing.orderId, amountCents: existing.amountCents, cardToken: existing.cardToken });
    }
    log({ outcome: "replayed", orderId: existing.orderId, status: existing.status });
    const res = json(200, view(existing, region));
    return { ...res, headers: { ...res.headers, "idempotent-replayed": "true" } };
  }

  async function getOrder(event: OrdersEvent, region: string, buyerId: string): Promise<Result> {
    const orderId = event.pathParameters?.orderId ?? "";
    // Unknown, malformed, or someone else's: all look the same (a 403 would confirm the order exists)
    const notFound = () => error(404, "ORDER_NOT_FOUND", "No such order");
    if (!ORDER_ID.test(orderId)) return notFound();
    const order = await repo.getOrder(orderId);
    if (!order || order.buyerId !== buyerId) return notFound();
    return json(200, view(order, region));
  }
}

export const handler = makeOrdersHandler({
  repo: new DynamoOrderApiRepo({ orders: process.env.ORDERS_TABLE ?? "", seats: process.env.SEATS_TABLE ?? "" }),
  startCheckout: sfnCheckoutStarter(process.env.STATE_MACHINE_ARN ?? ""),
  priceCents: Number(process.env.PRICE_CENTS ?? "7500"),
});