// Writes public/config.json for local development (a deployment writes its own during the deploy).
// Usage: npm run config -- <apiUrl> <wssUrl> [eventId=demo-boston] [waiting-room]
//   add "waiting-room" to try the queue screen locally (the waiting room must be open: npm run queue -- open)
import { mkdirSync, writeFileSync } from "node:fs";

const [apiUrl, wsUrl, eventId = "demo-boston", mode = ""] = process.argv.slice(2);
if (!apiUrl?.startsWith("https://") || !wsUrl?.startsWith("wss://")) {
  console.error("Usage: npm run config -- <apiUrl> <wssUrl> [eventId] [waiting-room]");
  process.exit(1);
}
mkdirSync(new URL("../public/", import.meta.url), { recursive: true });
const config = {
  apiUrl: apiUrl.replace(/\/$/, ""),
  wsUrl,
  eventId,
  eventName: "Demo night",
  venue: "Harbor Hall, Boston",
  date: "Saturday 19 December 2026, doors at 7 pm",
  waitingRoom: mode === "waiting-room",
};
writeFileSync(new URL("../public/config.json", import.meta.url), JSON.stringify(config, null, 2) + "\n");
console.log("wrote public/config.json:", config);