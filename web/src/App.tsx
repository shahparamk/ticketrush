import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Api, ApiError, type OrderView, type SeatDto } from "./api";
import type { AppConfig } from "./config";
import { useLiveSeats, type SeatChange } from "./live";
import { Legend, SeatMap, type SeatView } from "./SeatMap";

const MAX_SEATS = 4;
const PRICE_DOLLARS = 75;
const CARDS = [
  { token: "tok_visa", label: "Test card: realistic (about 1 in 5 declined)" },
  { token: "tok_approve", label: "Test card: always approved" },
  { token: "tok_decline", label: "Test card: always declined" },
  { token: "tok_slow", label: "Test card: bank too slow (times out)" },
];

const ERRORS: Record<string, string> = {
  SEAT_TAKEN: "Someone just took that seat. Try another one.",
  SOLD_OUT: "Sold out. Held seats come back if they aren't bought within 5 minutes.",
  HOLD_LIMIT_REACHED: `You can hold up to ${MAX_SEATS} seats.`,
  READ_ONLY_STANDBY: "This region is read-only right now. Try again in a moment.",
  HOLD_EXPIRING: "One of your holds is about to expire. Release it and hold it again.",
  SEAT_NOT_HELD_BY_YOU: "One of your holds has expired. Pick your seats again.",
  HTTP_429: "Lots of people are buying right now. Try again in a moment.",
};

const REASONS: Record<string, string> = {
  payment_declined: "Your card was declined. Nothing was charged, and your seats were released.",
  payment_error_or_timeout: "The bank didn't answer in time, so the payment was voided. Nothing was charged, and your seats were released.",
  hold_lost: "One of your holds expired before checkout. Nothing was charged.",
  seat_lost_after_charge: "A seat was lost during checkout, so your payment was refunded.",
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const friendly = (e: unknown) =>
  e instanceof ApiError ? (ERRORS[e.code] ?? e.message) : "Something went wrong. Please try again.";
const countdown = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

export function App({ config }: { config: AppConfig }) {
  const api = useMemo(() => new Api(config.apiUrl), [config.apiUrl]);
  const [seats, setSeats] = useState<Map<string, SeatDto>>(new Map());
  const [region, setRegion] = useState("");
  const [mine, setMine] = useState<Map<string, number>>(new Map()); // seatId -> when my hold ends
  const [busy, setBusy] = useState<Set<string>>(new Set());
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

  useEffect(() => {
    void loadSeats();
  }, [loadSeats]);

  const applyChanges = useCallback((changes: SeatChange[]) => {
    setSeats((prev) => {
      const next = new Map(prev);
      for (const c of changes) {
        const seat = next.get(c.seatId);
        if (seat) next.set(c.seatId, { ...seat, status: c.status, holdExpiresAt: c.holdExpiresAt });
      }
      return next;
    });
  }, []);

  const live = useLiveSeats(config.wsUrl, config.eventId, applyChanges, loadSeats);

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

  async function toggle(seat: SeatView) {
    if (busy.has(seat.seatId) || checkingOut) return;
    setNotice("");
    if (seat.display === "available" && mine.size >= MAX_SEATS) {
      setNotice(ERRORS.HOLD_LIMIT_REACHED!);
      return;
    }
    setBusySeat(seat.seatId, true);
    try {
      await api.ensureSession();
      if (seat.display === "mine") {
        await api.release(config.eventId, seat.seatId);
        setMine((prev) => {
          const next = new Map(prev);
          next.delete(seat.seatId);
          return next;
        });
      } else if (seat.display === "available") {
        const hold = await api.hold(config.eventId, seat.seatId);
        setMine((prev) => new Map(prev).set(seat.seatId, hold.expiresAt));
      }
      checkoutKey.current = null; // the seats changed, so the next checkout is a new one
      setOrder(null);
    } catch (e) {
      setNotice(friendly(e));
    } finally {
      setBusySeat(seat.seatId, false);
    }
  }

  async function checkout() {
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
        setMine(new Map()); // sold to me, or released by the saga
        checkoutKey.current = null;
      }
    } catch (e) {
      setNotice(friendly(e)); // pressing Check out again repeats the SAME checkout (same key)
    } finally {
      setCheckingOut(false);
    }
  }

  const liveLabel = { live: "● Live", connecting: "Connecting…", reconnecting: "Reconnecting…", off: "Live updates off" }[live];
  const myList = [...mine].sort(([a], [b]) => a.localeCompare(b));

  return (
    <div className="app">
      <header>
        <h1>TicketRush</h1>
        <span className="event">{config.eventName ?? config.eventId}</span>
        <span className={`badge live-${live}`}>{liveLabel}</span>
        {region && <span className="badge">Served from {region}</span>}
      </header>

      <main>
        <section className="map">
          <div className="stage">STAGE</div>
          <SeatMap seats={view} busy={busy} onSeat={(s) => void toggle(s)} />
          <Legend />
        </section>

        <aside>
          <h2>Your seats</h2>
          {myList.length === 0 ? (
            <p className="muted">Pick up to {MAX_SEATS} available seats.</p>
          ) : (
            <ul>
              {myList.map(([seatId, until]) => (
                <li key={seatId}>
                  {seatId} <span className="muted">held for {countdown(until - now)}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="total">Total: ${mine.size * PRICE_DOLLARS}.00</p>

          <label>
            Payment (test cards only)
            <select value={card} onChange={(e) => setCard(e.target.value)} disabled={checkingOut}>
              {CARDS.map((c) => (
                <option key={c.token} value={c.token}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
          <button className="primary" disabled={mine.size === 0 || checkingOut} onClick={() => void checkout()}>
            {checkingOut ? "Processing…" : "Check out"}
          </button>

          {notice && (
            <p className="notice" role="alert">
              {notice}
            </p>
          )}
          {order && (
            <div className={`order ${order.status}`} role="status">
              {order.status === "PENDING" && <p>Processing your payment…</p>}
              {order.status === "CONFIRMED" && (
                <p>
                  <strong>You're going!</strong> Seats {order.seats.join(", ")}, ${(order.amountCents / 100).toFixed(2)} charged.
                  A receipt has been stored for this order.
                </p>
              )}
              {order.status === "FAILED" && <p>{REASONS[order.failureReason ?? ""] ?? "The checkout didn't go through. Nothing was charged."}</p>}
              <p className="muted small">Order {order.orderId}</p>
            </div>
          )}
        </aside>
      </main>

      <footer>Demo site: test cards only, no real payments. Seats update live over WebSockets.</footer>
    </div>
  );
}