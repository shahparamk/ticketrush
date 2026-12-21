import { randomUUID } from "node:crypto";
import type { APIGatewayProxyEventV2WithLambdaAuthorizer, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { ADMISSION_AUDIENCE, ADMISSION_TTL_SECONDS, issueAdmissionPass } from "../lib/admission.ts";
import { error, json } from "../lib/http.ts";
import { kmsSigner } from "../lib/kms.ts";
import { ADMISSION_WINDOW_SECONDS, admitDecision, estimateWaitSeconds, type QueueEntry } from "../lib/queue.ts";
import { DynamoQueueRepo, type QueueHead, type QueueRepo } from "../lib/queue-repository.ts";
import { AUDIENCE, ISSUER, TOKEN_TTL_SECONDS, issueToken, type DerSigner } from "../lib/token.ts";
import { EVENT_ID } from "../lib/validate.ts";
import type { BuyerContext } from "./session.ts";

type QueueEvent = APIGatewayProxyEventV2WithLambdaAuthorizer<BuyerContext>;
type Result = APIGatewayProxyStructuredResultV2;

// Browsers read the status every ~2 s. CloudFront (5c) caches it for 1 s, so however many people are in line,
// the API sees about one status request per second per edge location.
const STATUS_CACHE = { "cache-control": "public, max-age=1" };
// A wait can outlast a 30-minute buyer token, and a new token from POST /session is a NEW buyer (who would
// lose their place). So while a buyer checks their place, a token with less than this left is renewed for
// the SAME buyer. The authorizer has already verified the token; here we only read its expiry.
export const RENEW_TOKEN_WITHIN_SECONDS = 10 * 60;

export interface QueueDeps {
  repo: QueueRepo;
  sign: DerSigner;
  now?: () => number;
  newId?: () => string;
  regionRole?: () => string;
}

const log = (fields: Record<string, unknown>) => console.log(JSON.stringify({ msg: "queue", ...fields }));

export function makeQueueHandler(deps: QueueDeps) {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const newId = deps.newId ?? randomUUID;
  const regionRole = deps.regionRole ?? (() => process.env.REGION_ROLE ?? "primary");
  const { repo, sign } = deps;

  return async (event: QueueEvent): Promise<Result> => {
    const region = process.env.AWS_REGION ?? "unknown";
    const eventId = event.pathParameters?.eventId ?? "";
    if (!EVENT_ID.test(eventId)) return error(400, "BAD_EVENT_ID", "Invalid eventId");

    try {
      switch (event.routeKey) {
        case "GET /events/{eventId}/queue":
          return await status(region, eventId);
        case "GET /events/{eventId}/queue/me":
          return await me(event, region, eventId);
        case "POST /events/{eventId}/queue/admit":
          return await admit(event, region, eventId);
        default:
          return error(404, "ROUTE_NOT_FOUND", `No route ${event.routeKey}`);
      }
    } catch (err) {
      console.error(JSON.stringify({ msg: "queue failed", routeKey: event.routeKey, eventId, error: String(err) }));
      return error(500, "INTERNAL", "Something went wrong");
    }
  };

  // Public: the same answer for everyone, so it can be cached
  async function status(region: string, eventId: string): Promise<Result> {
    const [head, tail] = await Promise.all([repo.getHead(eventId), repo.getTail(eventId)]);
    if (!head) return error(404, "NO_QUEUE", `Event ${eventId} has no waiting room`);
    return json(
      200,
      {
        region,
        eventId,
        open: head.open,
        nowServing: head.nowServing,
        lastPosition: tail,
        waiting: Math.max(0, tail - head.nowServing),
        ratePerSecond: head.ratePerSecond,
      },
      STATUS_CACHE,
    );
  }

  // Protected: this buyer's own place in line
  async function me(event: QueueEvent, region: string, eventId: string): Promise<Result> {
    const buyerId = event.requestContext.authorizer?.lambda?.buyerId;
    if (!buyerId) return error(401, "UNAUTHENTICATED", "No buyer on this request");

    const [read, entry] = await Promise.all([repo.getHead(eventId), repo.getEntry(eventId, buyerId)]);
    if (!read) return error(404, "NO_QUEUE", `Event ${eventId} has no waiting room`);
    if (!entry) return error(404, "NOT_IN_LINE", "Not in line for this event yet. If you just joined, try again in a second.");
    const head = await fastLane(eventId, read, entry);

    const renewed = await renewIfExpiring(event, buyerId);
    return json(200, {
      region,
      eventId,
      position: entry.position,
      nowServing: head.nowServing,
      ahead: Math.max(0, entry.position - head.nowServing - 1),
      estimatedWaitSeconds: head.open ? estimateWaitSeconds(entry.position, head.nowServing, head.ratePerSecond) : null,
      yourTurn: entry.position <= head.nowServing,
      ...(renewed ?? {}),
    });
  }

  // The fast lane: the buyer at the FRONT of an open, quiet line doesn't wait for the ticker's next run.
  // One conditional write (now serving must still be what we read), made only for the person at the front,
  // so a crowd can't turn it into a hot spot; and only when the last admission was at least 1/rate seconds
  // ago, so the admission rate still holds. Primary region only: the line must have exactly one writer.
  async function fastLane(eventId: string, head: QueueHead, entry: QueueEntry): Promise<QueueHead> {
    if (regionRole() !== "primary") return head;
    const t = now();
    const gap = Math.max(1, Math.ceil(1 / Math.max(head.ratePerSecond, 1)));
    if (!head.open || entry.position !== head.nowServing + 1 || t - head.updatedAt < gap) return head;
    if (!(await repo.advanceHead(eventId, head.nowServing, entry.position, t))) return head; // someone else moved it
    log({ outcome: "fast_lane", eventId, position: entry.position });
    return { ...head, nowServing: entry.position, updatedAt: t };
  }

  // A fresh token for the same buyer when theirs is close to expiring (null when it isn't, or can't be read)
  async function renewIfExpiring(event: QueueEvent, buyerId: string): Promise<{ token: string; tokenExpiresAt: number } | null> {
    const bearer = /^Bearer\s+(\S+)$/i.exec(event.headers?.authorization ?? "")?.[1];
    if (!bearer) return null;
    let exp: unknown;
    let sub: unknown;
    try {
      ({ exp, sub } = JSON.parse(Buffer.from(bearer.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>);
    } catch {
      return null;
    }
    const t = now();
    if (sub !== buyerId || typeof exp !== "number" || exp - t > RENEW_TOKEN_WITHIN_SECONDS) return null;
    const tokenExpiresAt = t + TOKEN_TTL_SECONDS;
    const token = await issueToken(sign, { iss: ISSUER, aud: AUDIENCE, sub: buyerId, iat: t, exp: tokenExpiresAt, jti: newId() });
    log({ outcome: "token_renewed", eventId: event.pathParameters?.eventId });
    return { token, tokenExpiresAt };
  }

  // Protected: once it's this buyer's turn, a signed pass for holds and checkout
  async function admit(event: QueueEvent, region: string, eventId: string): Promise<Result> {
    if (regionRole() !== "primary") {
      return error(503, "READ_ONLY_STANDBY", "This region is a read-only standby; join the line in the primary region");
    }
    const buyerId = event.requestContext.authorizer?.lambda?.buyerId;
    if (!buyerId) return error(401, "UNAUTHENTICATED", "No buyer on this request");

    const t = now();
    const [read, entry] = await Promise.all([repo.getHead(eventId), repo.getEntry(eventId, buyerId)]);
    if (!read) return error(404, "NO_QUEUE", `Event ${eventId} has no waiting room`);
    const head = entry ? await fastLane(eventId, read, entry) : read;

    const decision = admitDecision(entry, head.nowServing, t);
    if (decision === "NOT_IN_LINE" || !entry) return error(404, "NOT_IN_LINE", "Not in line for this event");
    if (decision === "WAIT") {
      return error(409, "NOT_YOUR_TURN", `You're #${entry.position} in line; now serving #${head.nowServing}`);
    }
    if (decision === "WINDOW_CLOSED") {
      return error(403, "ADMISSION_WINDOW_CLOSED", "Your turn ended more than 10 minutes ago");
    }

    // The window is measured from the FIRST admission, so reloading the page never adds time
    const admittedAt = await repo.markAdmitted(eventId, buyerId, t);
    const windowEnds = admittedAt + ADMISSION_WINDOW_SECONDS;
    if (t > windowEnds) return error(403, "ADMISSION_WINDOW_CLOSED", "Your turn ended more than 10 minutes ago");

    const expiresAt = Math.min(t + ADMISSION_TTL_SECONDS, windowEnds);
    const pass = await issueAdmissionPass(sign, {
      iss: ISSUER,
      aud: ADMISSION_AUDIENCE,
      sub: buyerId,
      evt: eventId,
      pos: entry.position,
      iat: t,
      exp: expiresAt,
      jti: newId(),
    });
    log({ outcome: "admitted", eventId, position: entry.position, reissued: admittedAt !== t });
    return json(200, { region, eventId, position: entry.position, pass, expiresAt });
  }
}

export const handler = makeQueueHandler({
  repo: new DynamoQueueRepo(process.env.QUEUE_TABLE ?? ""),
  sign: kmsSigner(process.env.SIGNING_KEY_ID ?? ""),
});