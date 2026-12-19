import type { SQSBatchResponse, SQSEvent } from "aws-lambda";
import { parseJoinMessage, planBatch, positionsFromTail, type EventBatch, type JoinRequest } from "../lib/queue.ts";
import { DynamoQueueRepo, type QueueRepo } from "../lib/queue-repository.ts";

type Placed = JoinRequest & { position: number };

// Invoked by the join queue (SQS) in batches. Each event in a batch costs ONE counter update, however many
// buyers it holds. Bad messages and joins for events without a waiting room are dropped (and logged), never
// retried forever; a failed write is reported back, so SQS retries just that message.
export function makeAssignerHandler(repo: QueueRepo) {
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
    const valid: JoinRequest[] = [];
    for (const record of records) {
      const join = parseJoinMessage(record.messageId, record.body);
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

export const handler = makeAssignerHandler(new DynamoQueueRepo(process.env.QUEUE_TABLE ?? ""));