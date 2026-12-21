// A small client for the TicketRush API. Retries busy/throttled answers with the SAME Idempotency-Key,
// so a retry can never hold a seat twice or create a second order.
export type SeatStatus = "available" | "held" | "sold";

export interface SeatDto {
  seatId: string;
  row: string;
  number: number;
  status: SeatStatus;
  holdExpiresAt?: number;
}

export interface OrderView {
  orderId: string;
  eventId: string;
  seats: string[];
  amountCents: number;
  status: "PENDING" | "CONFIRMED" | "FAILED";
  failureReason?: string;
  region: string;
}

// The waiting room (Phase 5): the public status, this buyer's place in line, and an admission pass
export interface QueueStatus {
  open: boolean;
  nowServing: number;
  lastPosition: number;
  waiting: number;
  ratePerSecond: number;
}

export interface QueuePlace {
  position: number;
  nowServing: number;
  ahead: number;
  estimatedWaitSeconds: number | null;
  yourTurn: boolean;
}

interface SavedPass {
  eventId: string;
  pass: string;
  expiresAt: number;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface RequestOptions {
  key?: string; // Idempotency-Key
  body?: unknown;
  retry?: boolean; // retry 429 / 5xx / network errors (only for requests that are safe to repeat)
  auth?: boolean; // needs the buyer token
  pass?: string; // an admission pass (holds and checkout, when the waiting room is on)
}

const SESSION_KEY = "ticketrush.session";
const PASS_KEY = "ticketrush.pass";
const JOINED_KEY = "ticketrush.joined"; // the event this buyer already joined the line for
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const nowSeconds = () => Date.now() / 1000;

export class Api {
  private readonly base: string;
  private token: string | null = null;
  private tokenExpiresAt = 0;
  private pass: SavedPass | null = null;
  // Shared while in flight: two callers asking at once get ONE session (one buyer), and one join
  private sessionInFlight: Promise<void> | null = null;
  private joinInFlight: Promise<void> | null = null;

  constructor(base: string) {
    this.base = base.replace(/\/$/, "");
    // One buyer per tab: the token survives a reload, and disappears when the tab is closed
    try {
      const saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "null") as { token: string; expiresAt: number } | null;
      if (saved && saved.expiresAt > nowSeconds() + 60) {
        this.token = saved.token;
        this.tokenExpiresAt = saved.expiresAt;
      }
    } catch {
      sessionStorage.removeItem(SESSION_KEY);
    }
    try {
      const saved = JSON.parse(sessionStorage.getItem(PASS_KEY) ?? "null") as SavedPass | null;
      if (saved && saved.expiresAt > nowSeconds()) this.pass = saved;
    } catch {
      sessionStorage.removeItem(PASS_KEY);
    }
  }

  private saveToken(token: string, expiresAt: number) {
    this.token = token;
    this.tokenExpiresAt = expiresAt;
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token, expiresAt }));
  }

  // A pass for this event that is still valid (a few seconds of margin), or null
  passFor(eventId: string): SavedPass | null {
    return this.pass && this.pass.eventId === eventId && this.pass.expiresAt > nowSeconds() + 5 ? this.pass : null;
  }

  hasJoined(eventId: string): boolean {
    return sessionStorage.getItem(JOINED_KEY) === eventId;
  }

  // Start again as a NEW buyer (e.g. after the shopping window ended): a new token, no pass, not in line
  clearSession() {
    this.token = null;
    this.tokenExpiresAt = 0;
    this.pass = null;
    for (const k of [SESSION_KEY, PASS_KEY, JOINED_KEY]) sessionStorage.removeItem(k);
  }

  async ensureSession(): Promise<void> {
    if (this.token && this.tokenExpiresAt > nowSeconds() + 60) return;
    this.sessionInFlight ??= this.request<{ token: string; expiresAt: number }>("POST", "/session", { retry: true })
      .then((s) => this.saveToken(s.token, s.expiresAt))
      .finally(() => {
        this.sessionInFlight = null;
      });
    return this.sessionInFlight;
  }

  // Joining goes straight to SQS. API Gateway can only pass the body through, so the body carries this
  // buyer's own token too; the assigner verifies it, so nobody can join as someone else.
  joinQueue(eventId: string): Promise<void> {
    this.joinInFlight ??= (async () => {
      await this.ensureSession();
      await this.request<unknown>("POST", `/events/${encodeURIComponent(eventId)}/queue`, {
        body: { eventId, token: this.token },
        retry: true,
        auth: true,
      });
      sessionStorage.setItem(JOINED_KEY, eventId);
    })().finally(() => {
      this.joinInFlight = null;
    });
    return this.joinInFlight;
  }

  queueStatus(eventId: string) {
    return this.request<QueueStatus>("GET", `/events/${encodeURIComponent(eventId)}/queue`, { retry: true });
  }

  // While waiting, the API renews a token that is about to expire, for the SAME buyer: keep it
  async queuePlace(eventId: string): Promise<QueuePlace> {
    const place = await this.request<QueuePlace & { token?: string; tokenExpiresAt?: number }>(
      "GET",
      `/events/${encodeURIComponent(eventId)}/queue/me`,
      { retry: true, auth: true },
    );
    if (place.token && place.tokenExpiresAt) this.saveToken(place.token, place.tokenExpiresAt);
    return place;
  }

  async admit(eventId: string): Promise<SavedPass> {
    const a = await this.request<{ pass: string; expiresAt: number }>("POST", `/events/${encodeURIComponent(eventId)}/queue/admit`, {
      retry: true,
      auth: true,
    });
    this.pass = { eventId, pass: a.pass, expiresAt: a.expiresAt };
    sessionStorage.setItem(PASS_KEY, JSON.stringify(this.pass));
    return this.pass;
  }

  seats(eventId: string) {
    return this.request<{ region: string; seats: SeatDto[] }>("GET", `/events/${encodeURIComponent(eventId)}/seats`, { retry: true });
  }

  hold(eventId: string, seatId: string) {
    return this.request<{ holdId: string; expiresAt: number }>("POST", `/events/${encodeURIComponent(eventId)}/seats/${encodeURIComponent(seatId)}/hold`, {
      key: crypto.randomUUID(),
      retry: true,
      auth: true,
      pass: this.passFor(eventId)?.pass,
    });
  }

  release(eventId: string, seatId: string) {
    return this.request<unknown>("DELETE", `/events/${encodeURIComponent(eventId)}/seats/${encodeURIComponent(seatId)}/hold`, { auth: true });
  }

  createOrder(eventId: string, seatIds: string[], cardToken: string, key: string) {
    return this.request<OrderView>("POST", "/orders", {
      key,
      body: { eventId, seatIds, cardToken },
      retry: true,
      auth: true,
      pass: this.passFor(eventId)?.pass,
    });
  }

  getOrder(orderId: string) {
    return this.request<OrderView>("GET", `/orders/${encodeURIComponent(orderId)}`, { retry: true, auth: true });
  }

  private async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    let renewed = false;
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = {};
      if (opts.auth && this.token) headers.authorization = `Bearer ${this.token}`;
      if (opts.key) headers["idempotency-key"] = opts.key;
      if (opts.pass) headers["x-admission-pass"] = opts.pass;
      if (opts.body !== undefined) headers["content-type"] = "application/json";

      let res: Response;
      try {
        res = await fetch(this.base + path, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
      } catch {
        if (opts.retry && attempt < 3) {
          await sleep(300 * 2 ** attempt);
          continue;
        }
        throw new ApiError(0, "NETWORK", "Can't reach TicketRush right now. Check your connection and try again.");
      }

      const data = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
      if (res.ok) return data as T;

      // With a pass, a 401/403 means the pass ran out or doesn't fit: a new token would be a NEW buyer
      // (who has no pass and no place in line), so don't renew; say the shopping window is over instead
      if (opts.pass && (res.status === 401 || res.status === 403)) {
        throw new ApiError(res.status, data.error?.code ?? "ADMISSION_EXPIRED", data.error?.message ?? "Your shopping window has ended");
      }
      // An expired or rejected token: get a new one once, then repeat the request
      if (opts.auth && (res.status === 401 || res.status === 403) && !renewed) {
        renewed = true;
        this.token = null;
        sessionStorage.removeItem(SESSION_KEY);
        sessionStorage.removeItem(JOINED_KEY); // a new token is a new buyer, who isn't in line yet
        await this.ensureSession();
        continue;
      }
      if (opts.retry && (res.status === 429 || res.status >= 500) && attempt < 3) {
        await sleep(300 * 2 ** attempt + Math.random() * 200);
        continue;
      }
      throw new ApiError(res.status, data.error?.code ?? `HTTP_${res.status}`, data.error?.message ?? res.statusText);
    }
  }
}