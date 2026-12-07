import { useEffect, useRef, useState } from "react";
import type { SeatStatus } from "./api";

export type LiveStatus = "connecting" | "live" | "reconnecting" | "off";

export interface SeatChange {
  seatId: string;
  status: SeatStatus;
  holdExpiresAt?: number;
}

// Keeps a WebSocket open for one event: reconnects with backoff, sends a keep-alive ping, and calls
// onConnected after EVERY (re)connect, so the caller can re-read the map and catch changes it missed.
export function useLiveSeats(
  wsUrl: string | undefined,
  eventId: string,
  onChanges: (changes: SeatChange[]) => void,
  onConnected: () => void,
): LiveStatus {
  const [status, setStatus] = useState<LiveStatus>(wsUrl ? "connecting" : "off");
  const handlers = useRef({ onChanges, onConnected });
  handlers.current = { onChanges, onConnected };

  useEffect(() => {
    if (!wsUrl) return;
    let ws: WebSocket | undefined;
    let stopped = false;
    let attempt = 0;
    let ping: number | undefined;
    let retry: number | undefined;

    const connect = () => {
      ws = new WebSocket(`${wsUrl}?eventId=${encodeURIComponent(eventId)}`);
      ws.onopen = () => {
        attempt = 0;
        setStatus("live");
        handlers.current.onConnected();
        // API Gateway closes WebSockets idle for 10 minutes
        ping = window.setInterval(() => ws?.send(JSON.stringify({ action: "ping" })), 5 * 60_000);
      };
      ws.onmessage = (e) => {
        try {
          const msg = JSON.parse(String(e.data)) as { type?: string; changes?: SeatChange[] };
          if (msg.type === "seats" && msg.changes) handlers.current.onChanges(msg.changes);
        } catch {
          // ignore anything that isn't a seat update
        }
      };
      ws.onclose = () => {
        window.clearInterval(ping);
        if (stopped) return;
        setStatus("reconnecting");
        retry = window.setTimeout(connect, Math.min(10_000, 1000 * 2 ** attempt++));
      };
    };

    connect();
    return () => {
      stopped = true;
      window.clearInterval(ping);
      window.clearTimeout(retry);
      ws?.close();
    };
  }, [wsUrl, eventId]);

  return status;
}