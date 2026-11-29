# Phase 2: The buy flow

**Goal:** many buyers, few seats, and **never sell a seat twice**, served from two AWS regions.

**Result:** 1,000 buyers rushing 100 seats at the same moment → **exactly 100 holds, every "you got it" answer matching the table, 0 seats oversold**, reproduced on four runs (verified against the seats table itself, not just API responses).

---

## What was built

| Step | What | Key idea |
|---|---|---|
| **2a** | Data model, seed script, read API in both regions | DynamoDB Global Tables; lazy hold expiry (no cleanup job); the public seat map never exposes holders |
| **2b** | Buyer tokens + Lambda authorizer | ES256 JWTs signed by a **KMS multi-Region key**: the private key never leaves KMS, and a token issued in us-east-1 is valid in us-west-2 |
| **2c** | Hold / release seats | **One atomic DynamoDB transaction** per hold; idempotency; 4-seat limit; the standby region refuses writes |
| **2d** | Contention test (`npm run rush`) | 1,000 concurrent buyers, results verified against the table |
| **2e** | Observability + tuning | Root-caused every 5xx from metrics; `SOLD_OUT`; dashboard + alarms as code |

### API (both regions)

| Route | Auth | Purpose |
|---|---|---|
| `GET /events/{eventId}` | public | event details |
| `GET /events/{eventId}/seats` | public | seat map + summary (available / held / sold) |
| `POST /session` | public | anonymous buyer token (30 min) |
| `GET /me` | token | proves a token works (in either region) |
| `POST /events/{eventId}/seats/{seatId}/hold` | token + `Idempotency-Key` | hold a seat for 5 minutes |
| `DELETE /events/{eventId}/seats/{seatId}/hold` | token | release your hold |

The **standby region (us-west-2)** answers every write with `503 READ_ONLY_STANDBY` (active-passive; failover flips it in Phase 6).

---

## How a hold works

```
POST /events/demo-boston/seats/A12/hold   (Authorization: Bearer <token>, Idempotency-Key: abc12345)

 1. Seen this key from this buyer before?     -> return the SAME answer (a double click never holds twice)
 2. Buyer already holds 4 active seats?       -> 409 HOLD_LIMIT_REACHED
 3. ONE DynamoDB transaction, all-or-nothing:
      a) seat:        held by me until now+5 min   ONLY IF available, or its hold expired
      b) buyer row:   my holds                     ONLY IF unchanged since step 2 (version check)
      c) idempotency: this answer                  ONLY IF the key is new
 4. (a) failed -> 409 SEAT_TAKEN, or SOLD_OUT if no seat is left
    (b) failed or TransactionConflict -> retry with jitter (max 6)
```

| Guarantee | Enforced by |
|---|---|
| Two buyers can never hold the same seat | the seat's condition expression (a) |
| One buyer firing parallel requests gets at most 4 seats | optimistic lock on the buyer row (b) |
| A retry or double click never creates a second hold | the idempotency record (c), in the same transaction |
| No half-done state | all three writes commit together or not at all |

Tested with 37 unit tests, including **50 buyers racing for one seat (exactly 1 wins)** and **one buyer firing 6 parallel holds (exactly 4 succeed)**, using an in-memory repository whose transactions are atomic like DynamoDB's.

---

## The contention test: four runs, and what each taught

Each run: 1,000 buyers, 100 seats, all starting at once. Buyers retry 429 / 5xx with the **same Idempotency-Key**; on `409 SEAT_TAKEN` they try another seat.

| | Rush 1 | Rush 2 | Rush 3 | **Rush 4** |
|---|---|---|---|---|
| Change before the run | baseline (hold route 500/s, burst 1,000; hold + authorizer concurrency 200) | `SOLD_OUT`; hold route 300/s, burst 200 | none (same settings as rush 2) | **authorizer concurrency 400, hold 300** |
| Verdict | PASS | PASS | PASS | **PASS** |
| Oversold | 0 | 0 | 0 | **0** |
| Hold requests | 19,516 | 8,223 | 7,868 | **2,560** |
| 409 `SOLD_OUT` | n/a | 890 | 899 | **900** |
| 429 (edge throttle) | 8,538 | 3,065 | 4,061 | **966** |
| **5xx** | 2,102 | 3,359 | 1,978 | **152** |
| Rush duration | 25.4 s | 14.9 s | 16.4 s | **8.4 s** |
| Latency p95 / p99 | 4,267 / 4,792 ms | 601 / 1,487 ms | 1,546 / 2,206 ms | **1,247 / 1,310 ms** |

### What the measurements showed

- **Rush 1: every 5xx was a Lambda throttle.** CloudWatch showed exactly **2,102 hold-function throttles** for the 2,102 errors, with **0 function errors** and **0 "contended" outcomes**: the transactions never failed, the function ran out of concurrency. The authorizer ran only **1,009 times for ~19,500 requests**: its 60-second cache worked.
- **The wasted traffic was losers retrying after the sell-out.** Adding `SOLD_OUT` (the hold function counts the seats left, cached 2 s per container) cut requests by more than half in rush 2. In rush 4, **all 900 losing buyers** stopped on `SOLD_OUT`.
- **My first fix was wrong.** Matching the API burst to the concurrency (rush 2) did **not** reduce 5xx. A token bucket limits requests *per second*; concurrency is requests *in flight* (= rate × duration), and cold containers take up to ~1 s.
- **Rush 2's 3,359 5xx = 2,127 authorizer throttles + 1,232 hold throttles**, both at their 200 ceiling. In a rush every buyer brings a *new* token, so the authorizer cache can't help, and a throttled authorizer caches nothing, so each retry invokes it again.
- **Identical settings vary a lot run to run** (rush 2 vs 3: 3,359 vs 1,978 5xx). One run can't prove a small improvement.
- **Raising the ceilings (authorizer 400, hold 300) cut 5xx to 152**, far outside the 1,978–3,359 range of identical runs. Reserved concurrency is a ceiling, not a cost: Lambda bills per use.

### Honest limits of these numbers

- **The claim is correctness, not throughput.** Latency includes client backoff and cold starts of hundreds of containers; it is not a performance benchmark.
- **Rush 4's p50 (208 ms) is higher than earlier runs' (27–135 ms)** because far fewer requests were cheap 429s answered at the edge in a few milliseconds; earlier p50 values were flattered by them.
- **One unexplained detail:** in rush 1, API Gateway's access-log query counted ~2,706 throttle 503s vs Lambda's 2,102 throttles. It doesn't change the conclusion.
- **The real fix for 1,000 people arriving in the same second is a waiting room** that admits buyers at a pace the backend can serve (Phase 5), not ever-larger concurrency ceilings.

---

## Observability (as code)

- **Dashboard** `ticketrush-dev-ticketing` (us-east-1): hold outcomes, API requests / 4xx / 5xx / latency, Lambda invocations / throttles / errors / concurrency, DynamoDB transaction conflicts, alarm states.
- **Hold outcomes come from the handler's own structured logs via Logs Insights.** Lambda's JSON log format wraps our JSON inside a `message` string, which metric filters can't parse.
- **Alarms** on built-in metrics: hold throttles, hold errors, authorizer errors, API 5xx (> 10/min). No notification target yet (SNS in Phase 8).

---

## Security notes

- Every function has its **own least-privilege role** (e.g. the token issuer can only call `kms:Sign`; the authorizer can only read the public key), all capped by a **permissions boundary** that Jenkins cannot modify.
- The authorizer **fails closed**: if the public key can't be loaded, every request is denied.
- Tokens are **anonymous by design** (like joining a queue); abuse is limited by throttling, the 4-seat limit, and WAF later (Phase 5).
- Jenkins can create KMS keys, dashboards and alarms **only** for `ticketrush` resources (tag- and name-scoped), verified with `iam simulate-principal-policy`.

---

## Run it yourself

```powershell
cd services/ticketing
npm ci
npm test                                   # 37 tests
npm run seed -- rush-test 10 10            # reset 100 seats (holds expire after 5 minutes)
$api = terraform -chdir=../../infra/envs/dev output -raw ticketing_url_primary
npm run rush -- $api rush-test 1000        # 1,000 buyers; verdict checked against the table
```