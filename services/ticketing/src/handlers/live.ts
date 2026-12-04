import { DynamoConnectionRepo, CONNECTION_TTL_SECONDS, type ConnectionRepo } from "../lib/connections.ts";
import { EVENT_ID } from "../lib/validate.ts";

// What API Gateway sends a WebSocket route's Lambda (only the fields we use)
export interface WebSocketEvent {
  requestContext: { connectionId: string; routeKey: string };
  queryStringParameters?: Record<string, string | undefined> | null;
  body?: string | null;
}

export interface WebSocketResult {
  statusCode: number;
  body?: string;
}

const log = (fields: Record<string, unknown>) => console.log(JSON.stringify({ msg: "live", ...fields }));

export function makeLiveHandler(repo: ConnectionRepo, now: () => number = () => Math.floor(Date.now() / 1000)) {
  return async (event: WebSocketEvent): Promise<WebSocketResult> => {
    const { connectionId, routeKey } = event.requestContext;
    try {
      switch (routeKey) {
        // A browser opens the live seat map for ONE event; anything but a valid event ID is refused right here
        case "$connect": {
          const eventId = event.queryStringParameters?.eventId ?? "";
          if (!EVENT_ID.test(eventId)) {
            log({ outcome: "refused", reason: "bad_event_id" });
            return { statusCode: 400, body: "eventId query parameter is required" };
          }
          const t = now();
          await repo.add({ connectionId, eventId, connectedAt: t, expiresAt: t + CONNECTION_TTL_SECONDS });
          log({ outcome: "connected", eventId });
          return { statusCode: 200 };
        }

        case "$disconnect":
          await repo.remove(connectionId);
          log({ outcome: "disconnected" });
          return { statusCode: 200 };

        // Keep-alive pings (and any other message): nothing to do; the server only pushes, it never listens
        case "$default":
          return { statusCode: 200 };

        default:
          return { statusCode: 400, body: `No route ${routeKey}` };
      }
    } catch (err) {
      console.error(JSON.stringify({ msg: "live failed", routeKey, error: String(err) }));
      return { statusCode: 500 };
    }
  };
}

export const handler = makeLiveHandler(new DynamoConnectionRepo(process.env.CONNECTIONS_TABLE ?? ""));
