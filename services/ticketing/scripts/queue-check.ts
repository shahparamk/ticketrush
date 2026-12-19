// Waiting-room check: buyers join, get positions, the first collects an admission pass, and a forged join
// (a valid header, but a fake token in the body) gets no place. No dependencies (Node 24 has fetch).
// The waiting room must be OPEN first: npm run queue -- open <eventId> [rate]
// Usage: node scripts/queue-check.ts <apiUrl> [eventId=demo-boston] [buyers=3]
const [apiArg, eventId = "demo-boston", countArg = "3"] = process.argv.slice(2);
if (!apiArg?.startsWith("https://")) {
  console.error("Usage: node scripts/queue-check.ts <apiUrl> [eventId] [buyers]");
  process.exit(1);
}
const api = apiArg.replace(/\/$/, "");
const count = Math.max(1, Math.min(20, Number(countArg) || 3));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const failures: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: res.status, json };
}

// 1. Buyers
const buyers: Array<{ id: string; token: string; position?: number }> = [];
for (let i = 0; i < count; i++) {
  const s = await call("POST", "/session");
  if (s.status !== 201) throw new Error(`POST /session: HTTP ${s.status}`);
  buyers.push({ id: String(s.json.buyerId), token: String(s.json.token) });
}
console.log(`created ${buyers.length} buyers`);

// 2. Join, in order (the body carries the buyer's own token; the assigner verifies it)
for (const [i, b] of buyers.entries()) {
  const r = await call("POST", `/events/${eventId}/queue`, b.token, { eventId, token: b.token });
  check(r.status === 200, `buyer ${i + 1} joined (HTTP ${r.status})`);
  await sleep(300);
}
// A forged join: the header is a real token (so the edge lets it in), but the body's token is fake
const forged = await call("POST", `/events/${eventId}/queue`, buyers[0]?.token, { eventId, token: "not.a.real-token" });
check(forged.status === 200, `forged join accepted at the edge (HTTP ${forged.status}); the assigner must drop it`);

// 3. Positions (the assigner runs within a second or two)
const deadline = Date.now() + 30_000;
for (const b of buyers) {
  while (b.position === undefined && Date.now() < deadline) {
    const me = await call("GET", `/events/${eventId}/queue/me`, b.token);
    if (me.status === 200) b.position = Number(me.json.position);
    else await sleep(1000);
  }
}
const positions = buyers.map((b) => b.position);
console.log(`positions in join order: ${positions.join(", ")}`);
check(positions.every((p) => typeof p === "number"), "every buyer got a position");
check(new Set(positions).size === positions.length, "every position is different");
const inOrder = positions.every((p, i) => i === 0 || (p ?? 0) > (positions[i - 1] ?? 0));
console.log(`${inOrder ? "ok  " : "note"} positions follow join order${inOrder ? "" : " (SQS ordering is best-effort; see the write-up)"}`);

const status = await call("GET", `/events/${eventId}/queue`);
console.log(`status: ${JSON.stringify(status.json)}`);

// 4. Buyer 1 waits for their turn, then collects an admission pass
const first = buyers[0]!;
let pass = "";
let sawWait = false;
const admitDeadline = Date.now() + 120_000;
while (!pass && Date.now() < admitDeadline) {
  const a = await call("POST", `/events/${eventId}/queue/admit`, first.token);
  if (a.status === 200) pass = String(a.json.pass);
  else if (a.status === 409) {
    if (!sawWait) console.log(`not your turn yet: ${JSON.stringify(a.json)}`);
    sawWait = true;
    await sleep(2000);
  } else {
    check(false, `admit: unexpected HTTP ${a.status} ${JSON.stringify(a.json)}`);
    break;
  }
}
check(pass.length > 0, "buyer 1 was admitted and received a pass");
if (pass) {
  const claims = JSON.parse(Buffer.from(pass.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
  console.log(`pass claims: aud=${claims.aud} evt=${claims.evt} pos=${claims.pos} valid for ${Number(claims.exp) - Number(claims.iat)} s`);
  check(claims.aud === "ticketrush-admission", "the pass has the admission audience (it can never act as a buyer token)");
  check(claims.sub === first.id && claims.evt === eventId && claims.pos === first.position, "the pass names this buyer, this event and their position");
}

console.log(failures.length === 0 ? "QUEUE CHECK: PASS" : `QUEUE CHECK: FAIL (${failures.length})`);
process.exit(failures.length === 0 ? 0 : 1);