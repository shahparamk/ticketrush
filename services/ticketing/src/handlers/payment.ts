import {
  DynamoPaymentLedger,
  InvalidPaymentRequest,
  makeMockPaymentProvider,
  type ChargeRequest,
  type MockPaymentProvider,
  type PaymentResult,
} from "../lib/payment.ts";

export type PaymentEvent = ({ action: "charge" } & ChargeRequest) | { action: "refund"; orderId: string };

export function makePaymentHandler(provider: MockPaymentProvider) {
  return async (event: PaymentEvent): Promise<PaymentResult> => {
    let result: PaymentResult;
    switch (event?.action) {
      case "charge":
        result = await provider.charge(event);
        break;
      case "refund":
        result = await provider.refund(event);
        break;
      default:
        throw new InvalidPaymentRequest(`Unknown action: ${String((event as { action?: unknown })?.action)}`);
    }
    console.log(JSON.stringify({ msg: "payment", action: event.action, orderId: result.orderId, outcome: result.status }));
    return result;
  };
}

export const handler = makePaymentHandler(
  makeMockPaymentProvider({
    ledger: new DynamoPaymentLedger(process.env.PAYMENTS_TABLE ?? ""),
    failureRate: Number(process.env.PAYMENT_FAILURE_RATE ?? "0.2"),
    slowMs: Number(process.env.PAYMENT_SLOW_MS ?? "15000"),
  }),
);