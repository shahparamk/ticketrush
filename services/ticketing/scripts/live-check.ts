// Live seat-map check: watch an event in BOTH regions, hold a seat in the primary, and expect the change to
// arrive on both sockets (the standby's through Global Tables replication); then release it and expect "available".
// No dependencies (Node 24 has fetch and WebSocket built in).
// Usage: node scripts/live-check.ts <apiUrl> <wssPrimary> <wssStandby> [eventId=demo-boston] [seatId=J07]
const [apiArg, wssPrimary, wssStandby, eventId = "demo-boston", seatId = "J07"] = process.argv.slice(2);
if (!apiArg?.startsWith("https://") || !wssPrimary?.startsWith("wss://") || !wssStandby?.startsWith("wss://")) {
  console.error("Usage: node scripts/live-check.ts <apiUrl> <wssPrimary> <wssStandby> [eventId] [seatId]");
  process.exit(1);
}
const api = apiArg.replace(/\/$/, "");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Viewer {
  label: string;
  seen: Array<{ status: string; at: number }>;
  close: () => void;
}

// Opens a viewer socket and records every status it receives for our seat
function watch(url: string, label: string): Promise<Viewer> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${url}?eventId=${encodeURIComponent(eventId)}`);
    const viewer: Viewer = { label, seen: [], close: () => ws.close() };
    const timer = setTimeout(() => reject(new Error(`${label}: could not connect`)), 10_000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(viewer);
    });
    ws.addEventListener("error", () => reject(new Error(`${label}: connection error`)));
    ws.addEventListener("message", (e) => {
      const msg = JSON.parse(String(e.data)) as { changes?: Array<{ seatId: string; status: string }> };
      for (const c of msg.changes ?? []) if (c.seatId === seatId) viewer.seen.push({ status: c.status, at: Date.now() });
    });
  });
}

// How long after `since` the viewer first saw `status` (null if it never did within the timeout)
async function waitFor(v: Viewer, status: string, since: number, timeoutMs: number): Promise<number | null> {
  while (Date.now() - since < timeoutMs) {
    const hit = v.seen.find((s) => s.status === status && s.at >= since);
    if (hit) return hit.at - since;
    await sleep(50);
  }
  return null;
}

const primary = await watch(wssPrimary, "primary (us-east-1)");
const standby = await watch(wssStandby, "standby (us-west-2)");
await sleep(500); // let the connections be recorded

const session = (await (await fetch(`${api}/session`, { method: "POST" })).json()) as { token?: string };
if (!session.token) throw new Error("no token");
const auth = { authorization: `Bearer ${session.token}` };

const t0 = Date.now();
const hold = await fetch(`${api}/events/${eventId}/seats/${seatId}/hold`, {
  method: "POST",
  headers: { ...auth, "idempotency-key": `live-${crypto.randomUUID().slice(0, 12)}` },
});
if (hold.status !== 201) throw new Error(`hold ${seatId} failed: HTTP ${hold.status}`);
const heldPrimary = await waitFor(primary, "held", t0, 8000);
const heldStandby = await waitFor(standby, "held", t0, 12_000);

const t1 = Date.now();
const release = await fetch(`${api}/events/${eventId}/seats/${seatId}/hold`, { method: "DELETE", headers: auth });
if (release.status !== 200) throw new Error(`release ${seatId} failed: HTTP ${release.status}`);
const freePrimary = await waitFor(primary, "available", t1, 8000);
const freeStandby = await waitFor(standby, "available", t1, 12_000);

primary.close();
standby.close();

const show = (ms: number | null) => (ms === null ? "NOT RECEIVED" : `${ms} ms`);
console.log(`hold ${seatId}    -> ${primary.label}: ${show(heldPrimary)} | ${standby.label}: ${show(heldStandby)}`);
console.log(`release ${seatId} -> ${primary.label}: ${show(freePrimary)} | ${standby.label}: ${show(freeStandby)}`);
const ok = [heldPrimary, heldStandby, freePrimary, freeStandby].every((ms) => ms !== null);
console.log(ok ? "LIVE CHECK: PASS" : "LIVE CHECK: FAIL");
process.exit(ok ? 0 : 1);