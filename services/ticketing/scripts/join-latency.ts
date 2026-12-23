// Join latency: how long from "join the line" (POST /events/{id}/queue) until the buyer has a place
// (GET /events/{id}/queue/me answers 200). Each round is a NEW buyer. With --idle, waits between rounds,
// to compare a busy queue (back to back) with a quiet one.
// No dependencies (Node 24 has fetch). The waiting room must be open.
// Usage: node scripts/join-latency.ts <apiUrl> [eventId=demo-boston] [rounds=3] [idleSeconds=0]
const [apiArg, eventId = "demo-boston", roundsArg = "3", idleArg = "0"] = process.argv.slice(2);
if (!apiArg?.startsWith("https://")) {
  console.error("Usage: node scripts/join-latency.ts <apiUrl> [eventId] [rounds] [idleSeconds]");
  process.exit(1);
}
const api = apiArg.replace(/\/$/, "");
const rounds = Math.max(1, Math.min(10, Number(roundsArg) || 3));
const idleSeconds = Math.max(0, Math.min(600, Number(idleArg) || 0));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const results: number[] = [];
for (let round = 1; round <= rounds; round++) {
  if (round > 1 && idleSeconds > 0) {
    console.log(`  (waiting ${idleSeconds} s so the queue goes quiet)`);
    await sleep(idleSeconds * 1000);
  }
  const session = (await (await fetch(`${api}/session`, { method: "POST" })).json()) as { token?: string };
  if (!session.token) throw new Error("no token");
  const auth = { authorization: `Bearer ${session.token}` };

  const t0 = Date.now();
  const join = await fetch(`${api}/events/${eventId}/queue`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ eventId, token: session.token }),
  });
  if (join.status !== 200) throw new Error(`join: HTTP ${join.status}`);
  const joinAccepted = Date.now() - t0;

  let placedAt: number | null = null;
  let position = 0;
  while (Date.now() - t0 < 90_000) {
    const me = await fetch(`${api}/events/${eventId}/queue/me`, { headers: auth });
    if (me.status === 200) {
      placedAt = Date.now();
      position = Number(((await me.json()) as { position?: number }).position);
      break;
    }
    await sleep(250);
  }
  const ms = placedAt === null ? null : placedAt - t0;
  console.log(
    `round ${round}: joined at ${new Date(t0).toISOString()} | edge accepted in ${joinAccepted} ms | ` +
      (ms === null ? "NO PLACE within 90 s" : `place #${position} after ${ms} ms`),
  );
  if (ms !== null) results.push(ms);
}

results.sort((a, b) => a - b);
if (results.length > 0) {
  const median = results[Math.floor(results.length / 2)];
  console.log(`join -> place: min ${results[0]} ms | median ${median} ms | max ${results[results.length - 1]} ms (${results.length}/${rounds} placed)`);
}