import type { KeyObject } from "node:crypto";
import type {
  APIGatewayRequestAuthorizerEventV2,
  APIGatewaySimpleAuthorizerResult,
  APIGatewaySimpleAuthorizerWithContextResult,
} from "aws-lambda";
import { verifyAdmissionPass } from "../lib/admission.ts";
import { admissionRequiredFromEnv } from "../lib/admission-check.ts";
import { cachedKmsPublicKey } from "../lib/kms.ts";
import { verifyToken } from "../lib/token.ts";
import type { BuyerContext } from "./session.ts";

// The routes that need an admission pass when the switch is on. Terraform puts them behind a SEPARATE
// authorizer whose cache key includes the pass header: API Gateway caches an authorizer's answer across
// every route using it, so an answer cached for GET /me must never be reused for a hold.
export const PASS_ROUTES = ["POST /events/{eventId}/seats/{seatId}/hold", "POST /orders"];
export const PASS_HEADER = "x-admission-pass"; // HTTP APIs pass header names in lower case

export interface AdmittedBuyerContext extends BuyerContext {
  admittedEventId?: string; // the event the pass is for (the hold and orders handlers compare it with the request)
}

type AuthorizerResult = APIGatewaySimpleAuthorizerResult | APIGatewaySimpleAuthorizerWithContextResult<AdmittedBuyerContext>;

const DENY: APIGatewaySimpleAuthorizerResult = { isAuthorized: false };
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

const deny = (msg: string, reason: string): AuthorizerResult => {
  console.log(JSON.stringify({ msg, reason }));
  return DENY;
};

export function makeAuthorizer(
  getPublicKey: () => Promise<KeyObject>,
  now: () => number = nowSeconds,
  admissionRequired: () => boolean = admissionRequiredFromEnv,
) {
  return async (event: APIGatewayRequestAuthorizerEventV2): Promise<AuthorizerResult> => {
    const header = event.headers?.authorization ?? "";
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    if (!match?.[1]) return DENY;

    try {
      const key = await getPublicKey();
      const t = now();
      const result = verifyToken(match[1], key, t);
      if (!result.ok) return deny("token rejected", result.reason);
      const context: AdmittedBuyerContext = { buyerId: result.claims.sub, tokenId: result.claims.jti };

      if (admissionRequired() && PASS_ROUTES.includes(event.routeKey)) {
        const pass = event.headers?.[PASS_HEADER] ?? "";
        if (!pass) return deny("pass rejected", "MISSING");
        const checked = verifyAdmissionPass(pass, key, t);
        if (!checked.ok) return deny("pass rejected", checked.reason);
        // A pass only works with the token of the buyer it was issued to: it can't be shared or resold
        if (checked.claims.sub !== context.buyerId) return deny("pass rejected", "OTHER_BUYER");
        context.admittedEventId = checked.claims.evt;
      }

      return { isAuthorized: true, context };
    } catch (err) {
      // e.g. KMS unreachable: fail CLOSED (deny), never open
      console.error(JSON.stringify({ msg: "authorizer failed", error: String(err) }));
      return DENY;
    }
  };
}

export const handler = makeAuthorizer(cachedKmsPublicKey(process.env.SIGNING_KEY_ID ?? ""));