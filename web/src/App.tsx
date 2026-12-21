import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Api, ApiError, type OrderView, type SeatDto } from "./api";
import type { AppConfig } from "./config";
import { useLiveSeats, type LiveStatus, type SeatChange } from "./live";
import { Queue } from "./Queue";
import { Legend, SeatMap, type SeatView } from "./SeatMap";

type Step = "queue" | "seats" | "pay" | "ticket";

const MAX_SEATS = 4;
const PRICE_CENTS = 7500; // the price the server charges per seat
const HOLD_SECONDS = 300;

const CARDS = [
  { token: "tok_approve", name: "Approved card", detail: "Always goes through." },
  { token: "tok_visa", name: "Everyday card", detail: "Goes through about 4 times in 5, like a real bank." },
  { token: "tok_decline", name: "Declined card", detail: "Always declined. Your seats go back on sale." },
  { token: "tok_slow", name: "Slow bank", detail: "Takes too long, so the payment is voided and nothing is charged." },
];

const ERRORS: Record<string, string> = {
  SEAT_TAKEN: "Someone just took that seat. Pick another one.",
  SOLD_OUT: "Every seat is taken right now. Held seats come back if they aren't bought within 5 minutes.",
  HOLD_LIMIT_REACHED: `You can hold up to ${MAX_SEATS} seats at a time.`,
  READ_ONLY_STANDBY: "Booking is paused in this region. Try again in a moment.",
  HOLD_EXPIRING: "One of your holds is about to run out. Release it and select it again.",
  SEAT_NOT_HELD_BY_YOU: "One of your holds ran out. Pick your seats again.",
  HTTP_429: "Lots of people are booking right now. Try again in a moment.",
  ADMISSION_EXPIRED: "Your 10-minute shopping window has ended.",
  ADMISSION_REQUIRED: "Please wait in line first.",
  PASS_FOR_ANOTHER_EVENT: "Your place in line is for a different event.",
};

const REASONS: Record<string, string> = {
  payment_declined: "Your card was declined. Nothing was charged, and your seats went back on sale.",
  payment_error_or_timeout: "The bank didn't answer in time, so the payment was voided. Nothing was charged, and your seats went back on sale.",
  hold_lost: "One of your holds ran out before payment. Nothing was charged.",
  seat_lost_after_charge: "A seat was lost during payment, so the charge was refunded.",
};

const LIVE_LABEL: Record<LiveStatus, string> = {
  live: "Seats update live",
  connecting: "Connecting to live updates",
  reconnecting: "Reconnecting to live updates",
  off: "Live updates are off",
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const countdown = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const friendly = (e: unknown) => (e instanceof ApiError ? (ERRORS[e.code] ?? e.message) : "Something went wrong. Try again.");

export function App({ config }: { config: AppConfig }) {
  const api = useMemo(() => new Api(config.apiUrl), [config.apiUrl]);
  const eventName = config.eventName ?? "Demo night";
  const venue = config.venue ?? "Harbor Hall, Boston";
  const date = config.date ?? "";

  const waitingRoom = config.waitingRoom === true;
  const [step, setStep] = useState<Step>(waitingRoom ? "queue" : "seats");
  const [passUntil, setPassUntil] = useState<number | null>(null); // when this buyer's shopping window ends
  const [seats, setSeats] = useState<Map<string, SeatDto>>(new Map());
  const [region, setRegion] = useState("");
  const [mine, setMine] = useState<Map<string, number>>(new Map()); // seatId -> when my hold ends
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [flash, setFlash] = useState<Set<string>>(new Set()); // seats someone else just changed
  const [notice, setNotice] = useState("");
  const [card, setCard] = useState(CARDS[0]!.token);
  const [order, setOrder] = useState<OrderView | null>(null);
  const [checkingOut, setCheckingOut] = useState(false);
  const [now, setNow] = useState(() => Date.now() / 1000);
  const checkoutKey = useRef<string | null>(null); // the same key for every retry of ONE checkout

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => window.clearInterval(t);
  }, []);

  const loadSeats = useCallback(async () => {
    try {
      const map = await api.seats(config.eventId);
      setRegion(map.region);
      setSeats(new Map(map.seats.map((s) => [s.seatId, s])));
    } catch (e) {
      setNotice(friendly(e));
    }
  }, [api, config.eventId]);

  // Buyers waiting in line don't load the map (or open a WebSocket) until it's their turn:
  // 50,000 people in line must not mean 50,000 seat-map readers
  const inQueue = step === "queue";
  useEffect(() => {
    if (!inQueue) void loadSeats();
  }, [loadSeats, inQueue]);

  const applyChanges = useCallback((changes: SeatChange[]) => {
    setSeats((prev) => {
      const next = new Map(prev);
      for (const c of changes) {
        const seat = next.get(c.seatId);
        if (seat) next.set(c.seatId, { ...seat, status: c.status, holdExpiresAt: c.holdExpiresAt });
      }
      return next;
    });
    const ids = changes.map((c) => c.seatId);
    setFlash((prev) => new Set([...prev, ...ids]));
    window.setTimeout(
      () =>
        setFlash((prev) => {
          const next = new Set(prev);
          for (const id of ids) next.delete(id);
          return next;
        }),
      1200,
    );
  }, []);

  const live = useLiveSeats(inQueue ? undefined : config.wsUrl, config.eventId, applyChanges, loadSeats);

  // Forget my holds once they run out
  useEffect(() => {
    setMine((prev) => {
      const expired = [...prev].filter(([, until]) => until <= now);
      if (expired.length === 0) return prev;
      const next = new Map(prev);
      for (const [seatId] of expired) next.delete(seatId);
      return next;
    });
  }, [now]);

  // The shopping window ended (and no payment is running): back to the line, which explains what happened
  useEffect(() => {
    if (waitingRoom && passUntil !== null && now >= passUntil && (step === "seats" || step === "pay") && !checkingOut) {
      setPassUntil(null);
      setMine(new Map());
      setStep("queue");
    }
  }, [waitingRoom, passUntil, now, step, checkingOut]);

  // Holds ran out while choosing how to pay: back to the seat map
  useEffect(() => {
    if (step === "pay" && mine.size === 0 && !checkingOut) {
      setStep("seats");
      setNotice("Your holds ran out before payment. Pick your seats again.");
    }
  }, [step, mine.size, checkingOut]);

  const view: SeatView[] = useMemo(
    () =>
      [...seats.values()].map((s) => ({
        seatId: s.seatId,
        row: s.row,
        number: s.number,
        // A hold that ran out never writes to the table, so the browser frees it on time by itself
        display: mine.has(s.seatId)
          ? "mine"
          : s.status === "held" && s.holdExpiresAt !== undefined && s.holdExpiresAt <= now
            ? "available"
            : s.status,
      })),
    [seats, mine, now],
  );

  const setBusySeat = (seatId: string, on: boolean) =>
    setBusy((prev) => {
      const next = new Set(prev);
      if (on) next.add(seatId);
      else next.delete(seatId);
      return next;
    });

  async function toggle(seatId: string, display: SeatView["display"]) {
    if (busy.has(seatId) || checkingOut) return;
    setNotice("");
    if (display === "available" && mine.size >= MAX_SEATS) {
      setNotice(ERRORS.HOLD_LIMIT_REACHED!);
      return;
    }
    setBusySeat(seatId, true);
    try {
      await api.ensureSession();
      if (display === "mine") {
        await api.release(config.eventId, seatId);
        setMine((prev) => {
          const next = new Map(prev);
          next.delete(seatId);
          return next;
        });
      } else if (display === "available") {
        const hold = await api.hold(config.eventId, seatId);
        setMine((prev) => new Map(prev).set(seatId, hold.expiresAt));
      }
      checkoutKey.current = null; // the seats changed, so the next payment is a new checkout
    } catch (e) {
      setNotice(friendly(e));
    } finally {
      setBusySeat(seatId, false);
    }
  }

  async function pay() {
    if (mine.size === 0 || checkingOut) return;
    setCheckingOut(true);
    setNotice("");
    setOrder(null);
    checkoutKey.current ??= crypto.randomUUID();
    try {
      let current = await api.createOrder(config.eventId, [...mine.keys()], card, checkoutKey.current);
      setOrder(current);
      const started = Date.now();
      while (current.status === "PENDING" && Date.now() - started < 90_000) {
        await sleep(1000);
        current = await api.getOrder(current.orderId);
        setOrder(current);
      }
      if (current.status !== "PENDING") {
        setStep("ticket");
        setMine(new Map()); // sold to me, or released by the checkout
        checkoutKey.current = null;
      }
    } catch (e) {
      setNotice(friendly(e)); // paying again repeats the SAME checkout (same key)
    } finally {
      setCheckingOut(false);
    }
  }

  function startOver() {
    setOrder(null);
    setNotice("");
    // Still inside the shopping window: book more right away; otherwise, back to the line
    setStep(waitingRoom && (passUntil === null || passUntil <= now) ? "queue" : "seats");
  }

  function admitted(expiresAt: number) {
    setPassUntil(expiresAt);
    setNotice("");
    setStep("seats");
  }

  const myList = [...mine].sort(([a], [b]) => a.localeCompare(b));
  const totalCents = mine.size * PRICE_CENTS;
  const earliest = myList.length ? Math.min(...myList.map(([, until]) => until)) : 0;
  const left = earliest - now;
  const windowLeft = passUntil === null ? null : passUntil - now;

  return (
    <div className="page">
      <header className="poster">
        <div className="brand">TicketRush</div>
        <div>
          <h1>{eventName}</h1>
          <p className="when">
            {venue}
            {date && (
              <>
                <br />
                {date}
              </>
            )}
          </p>
        </div>
        <p className={`live ${live === "live" ? "on" : live === "off" ? "" : "wait"}`}>{LIVE_LABEL[live]}</p>
      </header>

      <Steps step={step} waitingRoom={waitingRoom} />

      {step === "queue" && <Queue api={api} eventId={config.eventId} onAdmitted={admitted} />}

      {windowLeft !== null && (step === "seats" || step === "pay") && (
        <p className={`window${windowLeft < 120 ? " low" : ""}`} role="status">
          Your shopping window: {countdown(windowLeft)} left to choose and pay
        </p>
      )}

      {step === "seats" && (
        <main className="seats-step">
          <section className="house" aria-label="Seat map">
            <div className="stage">Stage</div>
            <SeatMap seats={view} busy={busy} flash={flash} onSeat={(s) => void toggle(s.seatId, s.display)} />
            <Legend />
          </section>

          <aside className="basket" aria-live="polite">
            <h2>Your seats</h2>
            {myList.length === 0 ? (
              <p className="hint">Select any open seat to hold it for 5 minutes. You can hold up to {MAX_SEATS}.</p>
            ) : (
              <>
                <ul className="chips">
                  {myList.map(([seatId]) => (
                    <li key={seatId}>
                      <button className="chip" onClick={() => void toggle(seatId, "mine")} aria-label={`Release seat ${seatId}`}>
                        {seatId}
                        <span aria-hidden="true">×</span>
                      </button>
                    </li>
                  ))}
                </ul>
                <div className={`timer${left < 60 ? " low" : ""}`}>
                  Held for {countdown(left)}
                  <div className="bar">
                    <div style={{ width: `${Math.max(0, Math.min(100, (left / HOLD_SECONDS) * 100))}%` }} />
                  </div>
                </div>
              </>
            )}
            <dl className="total">
              <dt>
                {mine.size} {mine.size === 1 ? "seat" : "seats"} at {money(PRICE_CENTS)}
              </dt>
              <dd>{money(totalCents)}</dd>
            </dl>
            <button className="cta" disabled={mine.size === 0} onClick={() => setStep("pay")}>
              Continue to payment
            </button>
            {notice && (
              <p className="notice" role="alert">
                {notice}
              </p>
            )}
          </aside>
        </main>
      )}

      {step === "pay" && (
        <main className="pay-step">
          <section className="pay-panel">
            <h2>How do you want to pay?</h2>
            <p className="hint">This is a demo, so pick a test card to see each outcome. Nothing is ever charged.</p>
            <fieldset className="cards" disabled={checkingOut}>
              <legend className="sr-only">Test card</legend>
              {CARDS.map((c) => (
                <label key={c.token} className={`card-option${card === c.token ? " chosen" : ""}`}>
                  <input type="radio" name="card" value={c.token} checked={card === c.token} onChange={() => setCard(c.token)} />
                  <span className="card-name">{c.name}</span>
                  <span className="card-detail">{c.detail}</span>
                </label>
              ))}
            </fieldset>
            {checkingOut && (
              <p className="processing" role="status">
                {order ? "Waiting for the bank…" : "Placing your order…"}
              </p>
            )}
            {notice && (
              <p className="notice" role="alert">
                {notice}
              </p>
            )}
            <div className="pay-actions">
              <button className="ghost" disabled={checkingOut} onClick={() => setStep("seats")}>
                Back to seats
              </button>
              <button className="cta" disabled={checkingOut || mine.size === 0} onClick={() => void pay()}>
                {checkingOut ? "Paying…" : `Pay ${money(totalCents)}`}
              </button>
            </div>
          </section>

          <aside className="summary">
            <h2>Your order</h2>
            <ul className="lines">
              {myList.map(([seatId]) => (
                <li key={seatId}>
                  <span>Seat {seatId}</span>
                  <span>{money(PRICE_CENTS)}</span>
                </li>
              ))}
            </ul>
            <dl className="total">
              <dt>Total</dt>
              <dd>{money(totalCents)}</dd>
            </dl>
            <p className={`hint${left < 60 ? " urgent" : ""}`}>Your seats are held for {countdown(left)}.</p>
          </aside>
        </main>
      )}

      {step === "ticket" && order && (
        <main className="ticket-step">
          {order.status === "CONFIRMED" ? (
            <>
              <div className="ticket" role="status">
                <div className="stub-main">
                  <p className="ticket-brand">TicketRush</p>
                  <h2 className="ticket-event">{eventName}</h2>
                  <p className="ticket-when">
                    {venue}
                    {date && (
                      <>
                        <br />
                        {date}
                      </>
                    )}
                  </p>
                  <div className="ticket-seats">
                    {order.seats.map((s) => (
                      <div key={s} className="seat-tag">
                        <span className="seat-row">Row {s.slice(0, 1)}</span>
                        <span className="seat-num">{Number(s.slice(1))}</span>
                      </div>
                    ))}
                  </div>
                </div>
                <div className="stub-tear">
                  <p className="paid">Paid {money(order.amountCents)}</p>
                  <p className="order-id">{order.orderId}</p>
                  <p className="fine">Demo ticket. Not valid for entry.</p>
                </div>
              </div>
              <p className="ticket-note">You're going. A receipt for this order has been saved.</p>
              <button className="cta" onClick={startOver}>
                Book more seats
              </button>
            </>
          ) : (
            <div className="failed" role="status">
              <h2>Your payment didn't go through</h2>
              <p>{REASONS[order.failureReason ?? ""] ?? "The checkout didn't complete. Nothing was charged."}</p>
              <p className="order-id">Order {order.orderId}</p>
              <button className="cta" onClick={startOver}>
                Pick seats again
              </button>
            </div>
          )}
        </main>
      )}

      <footer>
        Demo booking site: test cards only, nothing is ever charged. Seat changes arrive live over WebSockets
        {region ? `, served from ${region}` : ""}.
      </footer>
    </div>
  );
}

function Steps({ step, waitingRoom }: { step: Step; waitingRoom: boolean }) {
  const steps: Array<[Step, string]> = [
    ...(waitingRoom ? ([["queue", "Wait in line"]] as Array<[Step, string]>) : []),
    ["seats", "Choose seats"],
    ["pay", "Pay"],
    ["ticket", "Your ticket"],
  ];
  const at = steps.findIndex(([s]) => s === step);
  return (
    <ol className="steps">
      {steps.map(([s, label], i) => (
        <li key={s} className={i === at ? "current" : i < at ? "done" : ""} aria-current={i === at ? "step" : undefined}>
          <span className="step-num">{i + 1}</span>
          {label}
        </li>
      ))}
    </ol>
  );
}