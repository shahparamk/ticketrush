import type { KeyObject } from "node:crypto";
import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import { cachedKmsPublicKey } from "../lib/kms.ts";
import {
  parseJoinMessage,
  planBatch,
  positionsFromTail,
  type BuyerVerifier,
  type EventBatch,
  type JoinRequest,
} from "../lib/queue.ts";
import { DynamoQueueRepo, type QueueRepo } from "../lib/queue-repository.ts";
import { verifyToken } from "../lib/token.ts";

type Placed = JoinRequest & { position: number };

// Invoked by the join queue (SQS) in batches. Each join carries the buyer's own token, verified here with the
// public key (fetched once per container, so no KMS call per buyer). Each event in a batch costs ONE counter
// update, however many buyers it holds. Bad messages, bad tokens and joins for events without a waiting room
// are dropped (and logged), never retried forever; a failed write is reported, so SQS retries just that message.
export function makeAssignerHandler(repo: QueueRepo, getPublicKey: () => Promise<KeyObject>) {
  async function reserve(batch: EventBatch): Promise<Placed[] | "unknown" | "failed"> {
    try {
      if (!(await repo.getHead(batch.eventId))) return "unknown";
      return positionsFromTail(await repo.reservePositions(batch.eventId, batch.joins.length), batch.joins);
    } catch (err) {
      console.error(JSON.stringify({ msg: "queue reserve failed", eventId: batch.eventId, error: String(err) }));
      return "failed";
    }
  }

  return async (event: SQSEvent): Promise<SQSBatchResponse> => {
    const records = event.Records ?? [];
    // If the public key can't be loaded, this throws and SQS retries the whole batch (nothing is dropped)
    const key = await getPublicKey();
    const verifyBuyer: BuyerVerifier = (token, atSeconds) => {
      const result = verifyToken(token, key, atSeconds);
      return result.ok ? result.claims.sub : null;
    };

    const valid: JoinRequest[] = [];
    for (const record of records) {
      const join = parseJoinMessage(record.messageId, record.body, Number(record.attributes?.SentTimestamp), verifyBuyer);
      if (join) valid.push(join);
    }

    const { batches, duplicates } = planBatch(valid);
    const failed: string[] = [];
    const summary = {
      received: records.length,
      invalid: records.length - valid.length,
      duplicates: duplicates.length,
      unknownEvent: 0,
      assigned: 0,
      alreadyInLine: 0,
      failed: 0,
    };

    for (const batch of batches) {
      const placed = await reserve(batch);
      if (placed === "unknown") {
        summary.unknownEvent += batch.joins.length;
        continue;
      }
      if (placed === "failed") {
        failed.push(...batch.joins.map((j) => j.messageId));
        continue;
      }
      const outcomes = await Promise.all(
        placed.map(async (p) => {
          try {
            return await repo.addEntry(p.eventId, p.buyerId, p.position, p.joinedAt);
          } catch (err) {
            console.error(JSON.stringify({ msg: "queue entry failed", eventId: p.eventId, error: String(err) }));
            failed.push(p.messageId);
            return "failed" as const;
          }
        }),
      );
      for (const outcome of outcomes) {
        if (outcome === "added") summary.assigned++;
        else if (outcome === "exists") summary.alreadyInLine++; // joined in an earlier batch: keeps that place
      }
    }

    summary.failed = failed.length;
    console.log(JSON.stringify({ msg: "queue assign", ...summary }));
    return { batchItemFailures: failed.map((itemIdentifier) => ({ itemIdentifier })) };
  };
}

export const handler = makeAssignerHandler(
  new DynamoQueueRepo(process.env.QUEUE_TABLE ?? ""),
  cachedKmsPublicKey(process.env.SIGNING_KEY_ID ?? ""),
);
