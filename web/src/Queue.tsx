import { useEffect, useRef, useState } from "react";
import { ApiError, type Api, type QueuePlace, type QueueStatus } from "./api";

// The waiting room screen: join once, then read this buyer's place and the public "now serving" every
// 2 seconds (the status is cacheable, so a big crowd costs the API almost nothing), and collect an
// admission pass as soon as it's this buyer's turn.
type Phase = "joining" | "waiting" | "closed" | "admitting" | "ended" | "error";

const POLL_MS = 2000;
const REJOIN_AFTER_MS = 20_000; // still not in line this long after joining: the join was lost, so join again
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const waitText = (seconds: number | null) => {
  if (seconds === null) return "";
  if (seconds < 60) return "less than a minute";
  const m = Math.round(seconds / 60);
  return m === 1 ? "about 1 minute" : `about ${m} minutes`;
};

export function Queue({ api, eventId, onAdmitted }: { api: Api; eventId: string; onAdmitted: (expiresAt: number) => void }) {
  const [phase, setPhase] = useState<Phase>("joining");
  const [place, setPlace] = useState<QueuePlace | null>(null);
  const [status, setStatus] = useState<QueueStatus | null>(null);
  const [message, setMessage] = useState("");
  const [attempt, setAttempt] = useState(0); // bumped by "Join the line again" to restart everything
  const firstAhead = useRef<number | null>(null); // for the progress bar
  const admitted = useRef(onAdmitted);
  admitted.current = onAdmitted;

  useEffect(() => {
    let stopped = false;
    firstAhead.current = null;

    (async () => {
      await api.ensureSession();
      if (stopped) return; // replaced by a newer run (React starts effects twice in development)
      const existing = api.passFor(eventId);
      if (existing) {
        admitted.current(existing.expiresAt); // a reload during the shopping window: straight back in
        return;
      }
      let joinedAt = Date.now();
      if (!api.hasJoined(eventId)) await api.joinQueue(eventId);
      if (stopped) return;

      while (!stopped) {
        const [s, p] = await Promise.all([api.queueStatus(eventId), api.queuePlace(eventId).catch((e: unknown) => e)]);
        if (stopped) return;
        setStatus(s);

        if (p instanceof ApiError && p.code === "NOT_IN_LINE") {
          // The assigner usually places a join within a second or two
          setPhase("joining");
          if (!api.hasJoined(eventId) || Date.now() - joinedAt > REJOIN_AFTER_MS) {
            await api.joinQueue(eventId);
            joinedAt = Date.now();
          }
        } else if (p instanceof Error) {
          throw p;
        } else {
          const placeNow = p as QueuePlace;
          setPlace(placeNow);
          firstAhead.current ??= Math.max(1, placeNow.ahead);
          if (placeNow.yourTurn) {
            setPhase("admitting");
            const pass = await api.admit(eventId);
            if (!stopped) admitted.current(pass.expiresAt);
            return;
          }
          setPhase(s.open ? "waiting" : "closed");
        }
        await sleep(POLL_MS);
      }
    })().catch((e: unknown) => {
      if (stopped) return;
      if (e instanceof ApiError && e.code === "ADMISSION_WINDOW_CLOSED") {
        setPhase("ended");
      } else {
        setPhase("error");
        setMessage(e instanceof ApiError ? e.message : "We lost touch with the line. Your place is kept; try again.");
      }
    });

    return () => {
      stopped = true;
    };
  }, [api, eventId, attempt]);

  function joinAgain() {
    api.clearSession(); // a new buyer, at the end of the line
    setPlace(null);
    setMessage("");
    setPhase("joining");
    setAttempt((n) => n + 1);
  }

  const progress =
    place && firstAhead.current ? Math.max(4, Math.min(100, 100 - (place.ahead / firstAhead.current) * 100)) : 4;

  return (
    <main className="queue-step">
      <section className="queue-panel" aria-live="polite">
        {phase === "joining" && (
          <>
            <h2>Getting you a place in line</h2>
            <p className="hint">This takes a second or two.</p>
          </>
        )}

        {(phase === "waiting" || phase === "closed" || phase === "admitting") && place && (
          <>
            <p className="queue-label">Your place in line</p>
            <p className="queue-number">#{place.position.toLocaleString()}</p>
            <dl className="queue-facts">
              <div>
                <dt>Ahead of you</dt>
                <dd>{place.ahead.toLocaleString()}</dd>
              </div>
              <div>
                <dt>Now serving</dt>
                <dd>#{place.nowServing.toLocaleString()}</dd>
              </div>
              {phase === "waiting" && place.estimatedWaitSeconds !== null && (
                <div>
                  <dt>Your wait</dt>
                  <dd>{waitText(place.estimatedWaitSeconds)}</dd>
                </div>
              )}
            </dl>
            <div className="queue-bar" aria-hidden="true">
              <div style={{ width: `${progress}%` }} />
            </div>
            <p className="hint">
              {phase === "closed"
                ? "The sale hasn't opened yet. Your place is saved: keep this tab open and you'll be let in as soon as it opens."
                : phase === "admitting"
                  ? "It's your turn. Opening the seat map…"
                  : "Keep this tab open. When it's your turn, you'll go straight to the seat map, with 10 minutes to choose and pay."}
            </p>
          </>
        )}

        {phase === "ended" && (
          <>
            <h2>Your turn has ended</h2>
            <p className="hint">Each buyer gets 10 minutes to choose and pay once they're let in. You can join the line again, at the end.</p>
            <button className="cta" onClick={joinAgain}>
              Join the line again
            </button>
          </>
        )}

        {phase === "error" && (
          <>
            <h2>We lost touch with the line</h2>
            <p className="notice" role="alert">
              {message}
            </p>
            <button className="cta" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </button>
          </>
        )}

        {status && phase !== "ended" && (
          <p className="queue-crowd">
            {status.waiting.toLocaleString()} {status.waiting === 1 ? "person" : "people"} waiting
            {status.open ? ` · letting in ${status.ratePerSecond} per second` : " · the sale opens soon"}
          </p>
        )}
      </section>
    </main>
  );
}