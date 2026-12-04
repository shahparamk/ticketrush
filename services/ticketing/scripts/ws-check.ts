// Checks a live seat-map WebSocket: a valid event connects (and accepts a ping), an invalid one is refused.
// No dependencies: Node 24 has a built-in WebSocket client.
// Usage: node scripts/ws-check.ts <wssUrl> [eventId=demo-boston]
const [url, eventId = "demo-boston"] = process.argv.slice(2);
if (!url?.startsWith("wss://")) {
  console.error("Usage: node scripts/ws-check.ts <wssUrl> [eventId]");
  process.exit(1);
}

function tryConnect(target: string, timeoutMs = 10_000): Promise<"open" | "refused"> {
  return new Promise((resolve) => {
    const ws = new WebSocket(target);
    const timer = setTimeout(() => {
      ws.close();
      resolve("refused");
    }, timeoutMs);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      ws.send(JSON.stringify({ action: "ping" })); // the keep-alive a browser will send
      setTimeout(() => {
        ws.close();
        resolve("open");
      }, 500);
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      resolve("refused");
    });
  });
}

const good = await tryConnect(`${url}?eventId=${encodeURIComponent(eventId)}`);
const bad = await tryConnect(`${url}?eventId=${encodeURIComponent("../not-an-event")}`);
console.log(`connect with eventId=${eventId}: ${good}`);
console.log(`connect with an invalid eventId: ${bad}`);
const ok = good === "open" && bad === "refused";
console.log(ok ? "WS CHECK: PASS" : "WS CHECK: FAIL");
process.exit(ok ? 0 : 1);
