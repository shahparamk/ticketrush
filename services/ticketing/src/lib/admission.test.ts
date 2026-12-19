import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { ADMISSION_AUDIENCE, issueAdmissionPass, verifyAdmissionPass, type AdmissionClaims } from "./admission.ts";
import { AUDIENCE, ISSUER, issueToken, verifyToken, type DerSigner } from "./token.ts";

// A local P-256 key stands in for KMS, as in token.test.ts
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const derSigner: DerSigner = async (data) => cryptoSign("sha256", data, privateKey);

const pass = (over: Partial<AdmissionClaims> = {}): AdmissionClaims => ({
  iss: ISSUER,
  aud: ADMISSION_AUDIENCE,
  sub: "buyer-1",
  evt: "demo-night",
  pos: 42,
  iat: 1_000,
  exp: 1_600,
  jti: "pass-1",
  ...over,
});

test("an admission pass verifies and carries the buyer, event and position", async () => {
  const result = verifyAdmissionPass(await issueAdmissionPass(derSigner, pass()), publicKey, 1_200);
  assert.deepEqual(result, { ok: true, claims: pass() });
});

test("a buyer token can't be used as an admission pass", async () => {
  const buyerToken = await issueToken(derSigner, { iss: ISSUER, aud: AUDIENCE, sub: "buyer-1", iat: 1_000, exp: 2_800, jti: "tok-1" });
  assert.deepEqual(verifyAdmissionPass(buyerToken, publicKey, 1_200), { ok: false, reason: "BAD_CLAIMS" });
});

test("an admission pass can't be used as a buyer token", async () => {
  const p = await issueAdmissionPass(derSigner, pass());
  assert.deepEqual(verifyToken(p, publicKey, 1_200), { ok: false, reason: "BAD_CLAIMS" });
});

test("a pass with its event changed fails the signature check", async () => {
  const [h, , s] = (await issueAdmissionPass(derSigner, pass())).split(".");
  const forged = Buffer.from(JSON.stringify(pass({ evt: "other-event" }))).toString("base64url");
  assert.deepEqual(verifyAdmissionPass(`${h}.${forged}.${s}`, publicKey, 1_200), { ok: false, reason: "BAD_SIGNATURE" });
});

test("a pass signed by a different key is rejected", async () => {
  const other = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const p = await issueAdmissionPass(async (d) => cryptoSign("sha256", d, other.privateKey), pass());
  assert.deepEqual(verifyAdmissionPass(p, publicKey, 1_200), { ok: false, reason: "BAD_SIGNATURE" });
});

test("expired passes are rejected (with 30 s clock skew)", async () => {
  const p = await issueAdmissionPass(derSigner, pass({ exp: 1_600 }));
  assert.equal(verifyAdmissionPass(p, publicKey, 1_620).ok, true); // within skew
  assert.deepEqual(verifyAdmissionPass(p, publicKey, 1_700), { ok: false, reason: "EXPIRED" });
});

test("a pass missing its event or position is rejected", async () => {
  const { evt: _evt, ...noEvent } = pass();
  const { pos: _pos, ...noPosition } = pass();
  assert.deepEqual(verifyAdmissionPass(await issueToken(derSigner, noEvent), publicKey, 1_200), { ok: false, reason: "BAD_CLAIMS" });
  assert.deepEqual(verifyAdmissionPass(await issueToken(derSigner, noPosition), publicKey, 1_200), { ok: false, reason: "BAD_CLAIMS" });
});

test("garbage is MALFORMED, not a crash", () => {
  for (const bad of ["", "abc", "a.b", "a..c", "!!!.???.###"]) {
    assert.deepEqual(verifyAdmissionPass(bad, publicKey, 1_200), { ok: false, reason: "MALFORMED" }, bad);
  }
});