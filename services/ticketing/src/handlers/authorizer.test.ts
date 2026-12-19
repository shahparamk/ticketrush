import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { makeAuthorizer } from "./authorizer.ts";
import { ADMISSION_AUDIENCE, issueAdmissionPass } from "../lib/admission.ts";
import { AUDIENCE, ISSUER, issueToken, type DerSigner } from "../lib/token.ts";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const derSigner: DerSigner = async (data) => cryptoSign("sha256", data, privateKey);
const authorize = makeAuthorizer(async () => publicKey, () => 1_500);
const withAdmission = makeAuthorizer(async () => publicKey, () => 1_500, () => true);

const HOLD = "POST /events/{eventId}/seats/{seatId}/hold";
const event = (authorization?: string, routeKey = "GET /me", pass?: string) =>
  ({
    routeKey,
    headers: { ...(authorization ? { authorization } : {}), ...(pass ? { "x-admission-pass": pass } : {}) },
  }) as unknown as Parameters<typeof authorize>[0];
const token = (exp = 2_800, sub = "buyer-7") => issueToken(derSigner, { iss: ISSUER, aud: AUDIENCE, sub, iat: 1_000, exp, jti: "tok-7" });
const pass = (over: { sub?: string; exp?: number } = {}) =>
  issueAdmissionPass(derSigner, {
    iss: ISSUER,
    aud: ADMISSION_AUDIENCE,
    sub: over.sub ?? "buyer-7",
    evt: "demo-night",
    pos: 12,
    iat: 1_000,
    exp: over.exp ?? 1_600,
    jti: "pass-7",
  });
const contextOf = (res: Awaited<ReturnType<typeof authorize>>) => ("context" in res ? res.context : undefined);

test("a valid bearer token is authorized, with the buyer in the context", async () => {
  const res = await authorize(event(`Bearer ${await token()}`));
  assert.equal(res.isAuthorized, true);
  assert.deepEqual(contextOf(res), { buyerId: "buyer-7", tokenId: "tok-7" });
});

test("missing, non-bearer, expired, or garbage tokens are denied", async () => {
  assert.equal((await authorize(event())).isAuthorized, false);
  assert.equal((await authorize(event(`Basic ${await token()}`))).isAuthorized, false);
  assert.equal((await authorize(event(`Bearer ${await token(1_000)}`))).isAuthorized, false);
  assert.equal((await authorize(event("Bearer not.a.token"))).isAuthorized, false);
});

test("if the public key can't be loaded, the authorizer fails closed", async () => {
  const broken = makeAuthorizer(async () => {
    throw new Error("KMS unreachable");
  });
  assert.equal((await broken(event(`Bearer ${await token()}`))).isAuthorized, false);
});

test("with admission off, a hold needs no pass (today's behaviour)", async () => {
  assert.equal((await authorize(event(`Bearer ${await token()}`, HOLD))).isAuthorized, true);
});

test("with admission on, a hold without a pass is denied", async () => {
  assert.equal((await withAdmission(event(`Bearer ${await token()}`, HOLD))).isAuthorized, false);
});

test("with admission on, a valid pass for this buyer is authorized and names its event", async () => {
  const res = await withAdmission(event(`Bearer ${await token()}`, HOLD, await pass()));
  assert.equal(res.isAuthorized, true);
  assert.deepEqual(contextOf(res), { buyerId: "buyer-7", tokenId: "tok-7", admittedEventId: "demo-night" });
});

test("a pass issued to another buyer, an expired pass, or a buyer token as the pass is denied", async () => {
  const bearer = `Bearer ${await token()}`;
  assert.equal((await withAdmission(event(bearer, HOLD, await pass({ sub: "buyer-8" })))).isAuthorized, false);
  assert.equal((await withAdmission(event(bearer, HOLD, await pass({ exp: 1_000 })))).isAuthorized, false);
  assert.equal((await withAdmission(event(bearer, HOLD, await token()))).isAuthorized, false);
});

test("with admission on, routes that don't need a pass still work without one", async () => {
  const res = await withAdmission(event(`Bearer ${await token()}`, "GET /me"));
  assert.equal(res.isAuthorized, true);
  assert.deepEqual(contextOf(res), { buyerId: "buyer-7", tokenId: "tok-7" });
});