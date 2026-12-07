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
}

const SESSION_KEY = "ticketrush.session";
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const nowSeconds = () => Date.now() / 1000;

export class Api {
  private readonly base: string;
  private token: string | null = null;
  private tokenExpiresAt = 0;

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
  }

  async ensureSession(): Promise<void> {
    if (this.token && this.tokenExpiresAt > nowSeconds() + 60) return;
    const s = await this.request<{ token: string; expiresAt: number }>("POST", "/session", { retry: true });
    this.token = s.token;
    this.tokenExpiresAt = s.expiresAt;
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({ token: s.token, expiresAt: s.expiresAt }));
  }

  seats(eventId: string) {
    return this.request<{ region: string; seats: SeatDto[] }>("GET", `/events/${encodeURIComponent(eventId)}/seats`, { retry: true });
  }

  hold(eventId: string, seatId: string) {
    return this.request<{ holdId: string; expiresAt: number }>("POST", `/events/${encodeURIComponent(eventId)}/seats/${encodeURIComponent(seatId)}/hold`, {
      key: crypto.randomUUID(),
      retry: true,
      auth: true,
    });
  }

  release(eventId: string, seatId: string) {
    return this.request<unknown>("DELETE", `/events/${encodeURIComponent(eventId)}/seats/${encodeURIComponent(seatId)}/hold`, { auth: true });
  }

  createOrder(eventId: string, seatIds: string[], cardToken: string, key: string) {
    return this.request<OrderView>("POST", "/orders", { key, body: { eventId, seatIds, cardToken }, retry: true, auth: true });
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

      // An expired or rejected token: get a new one once, then repeat the request
      if (opts.auth && (res.status === 401 || res.status === 403) && !renewed) {
        renewed = true;
        this.token = null;
        sessionStorage.removeItem(SESSION_KEY);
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