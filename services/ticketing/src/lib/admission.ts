import type { KeyObject } from "node:crypto";
import { ISSUER, checkTimes, issueToken, verifySignature, type DerSigner, type VerifyFailure } from "./token.ts";

// A different audience from buyer tokens, signed by the same KMS key: verifyToken rejects a pass,
// and verifyAdmissionPass rejects a buyer token, so neither can stand in for the other.
export const ADMISSION_AUDIENCE = "ticketrush-admission";
// Long enough to hold seats (5 min) and check out; the API Gateway authorizer cache can add up to 60 s
export const ADMISSION_TTL_SECONDS = 10 * 60;

export interface AdmissionClaims {
  iss: string;
  aud: string;
  sub: string; // the buyer ID: the pass only works together with that buyer's own token
  evt: string; // the event the buyer queued for
  pos: number; // their place in line (for logs and support)
  iat: number;
  exp: number;
  jti: string;
}

export type AdmissionResult = { ok: true; claims: AdmissionClaims } | { ok: false; reason: VerifyFailure };

export function issueAdmissionPass(sign: DerSigner, claims: AdmissionClaims): Promise<string> {
  return issueToken(sign, claims);
}

export function verifyAdmissionPass(pass: string, publicKey: KeyObject, nowSeconds: number, clockSkewSeconds = 30): AdmissionResult {
  const signed = verifySignature(pass, publicKey);
  if (!signed.ok) return signed;

  const { iss, aud, sub, evt, pos, iat, exp, jti } = signed.claims;
  if (
    iss !== ISSUER ||
    aud !== ADMISSION_AUDIENCE || // a buyer token (audience ticketrush-api) is rejected here
    typeof sub !== "string" ||
    typeof evt !== "string" ||
    typeof pos !== "number" ||
    typeof jti !== "string" ||
    typeof iat !== "number" ||
    typeof exp !== "number"
  ) {
    return { ok: false, reason: "BAD_CLAIMS" };
  }
  const timing = checkTimes(iat, exp, nowSeconds, clockSkewSeconds);
  if (timing) return { ok: false, reason: timing };

  return { ok: true, claims: { iss, aud, sub, evt, pos, iat, exp, jti } };
}