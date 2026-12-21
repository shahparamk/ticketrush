import { nextNowServing } from "../lib/queue.ts";
import { DynamoQueueRepo, type QueueRepo } from "../lib/queue-repository.ts";

// Invoked once a minute (EventBridge rule). While a queue has people WAITING it raises "now serving" every
// TICK_SECONDS and stops before the next run starts. When no queue has anyone waiting (closed, or open but
// empty) it returns at once (a few ms), so an always-open waiting room costs almost nothing while quiet.
// A lone buyer at the front of a quiet line doesn't wait for the next run: the queue Lambda's fast lane
// lets them in.
export const TICK_SECONDS = 2;
export const RUN_SECONDS = 55;
// After a quiet spell (nobody waiting), let in at most 5 seconds' worth of buyers at once, so a sudden
// crowd still lines up instead of walking straight in
export const MAX_STEP_SECONDS = 5;

export interface TickerDeps {
  repo: QueueRepo;
  eventIds: string[];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  tickSeconds?: number;
  runSeconds?: number;
}

export interface TickSummary {
  ticks: number;
  advanced: Record<string, { from: number; to: number }>;
}

export function makeTicker(deps: TickerDeps) {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const tickSeconds = deps.tickSeconds ?? TICK_SECONDS;
  const runSeconds = deps.runSeconds ?? RUN_SECONDS;
  const { repo, eventIds } = deps;

  // One step for one event. Returns whether anyone is waiting in an open queue (so it's worth ticking on).
  async function step(eventId: string, summary: TickSummary): Promise<boolean> {
    const head = await repo.getHead(eventId);
    if (!head?.open) return false;
    const t = now();
    const tail = await repo.getTail(eventId);
    if (tail <= head.nowServing) return false; // open, but nobody waiting
    const elapsed = Math.min(t - head.updatedAt, MAX_STEP_SECONDS);
    const next = nextNowServing(head.nowServing, tail, head.ratePerSecond, elapsed);
    // Conditional on now serving still being what we read: two tickers can never double-advance
    if (next > head.nowServing && (await repo.advanceHead(eventId, head.nowServing, next, t))) {
      summary.advanced[eventId] = { from: summary.advanced[eventId]?.from ?? head.nowServing, to: next };
    }
    return true;
  }

  return async (): Promise<TickSummary> => {
    const started = now();
    const summary: TickSummary = { ticks: 0, advanced: {} };
    for (;;) {
      summary.ticks++;
      let anyWaiting = false;
      for (const eventId of eventIds) {
        try {
          if (await step(eventId, summary)) anyWaiting = true;
        } catch (err) {
          anyWaiting = true; // keep ticking: one failed read shouldn't freeze the line for a minute
          console.error(JSON.stringify({ msg: "queue tick failed", eventId, error: String(err) }));
        }
      }
      if (!anyWaiting || now() - started + tickSeconds > runSeconds) break;
      await sleep(tickSeconds * 1000);
    }
    console.log(JSON.stringify({ msg: "queue ticker", ...summary }));
    return summary;
  };
}

const eventIdsFromEnv = (process.env.QUEUE_EVENT_IDS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

export const handler = makeTicker({ repo: new DynamoQueueRepo(process.env.QUEUE_TABLE ?? ""), eventIds: eventIdsFromEnv });