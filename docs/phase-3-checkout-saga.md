# Phase 3: The checkout saga

**Goal:** a buyer who holds seats can pay, and whatever goes wrong (a declined card, a slow bank, a lost hold, an AWS hiccup), every order ends in exactly one correct state: **paid AND sold AND receipted**, or **released with no money kept**. Never half of each.

**Result:** 50 buyers checking out through the real API at the same moment, with random declines, always-declined cards, too-slow banks and double-clicked submits: **35 confirmed, 15 failed, 0 stuck; charged $5,250.00 = confirmed $5,250.00; 70 seats sold = the confirmed orders' seats; 35/35 receipts; 0 problems**, verified in the tables and S3 rather than from API responses.

---

## What was built

| Step | What | Key idea |
|---|---|---|
| **3a** | Mock payment provider | Its **own ledger**, one decision per order; refunds repeat-safe; **refund before any charge writes VOIDED**, so a late charge can never be recorded |
| **3b** | Saga steps + Step Functions workflow | Reserve, Charge, Confirm; compensation on every failure path; **release before refund** |
| **3c** | Checkout API | `POST /orders` validates the buyer's **own** holds from the table, sets the price server-side, derives the order ID from buyer + Idempotency-Key, starts the saga with **execution name = order ID** |
| **3d** | Receipts in S3 | Written **once** (S3 conditional write), **never compensated**; private, KMS-encrypted, TLS-only bucket with lifecycle rules |
| **3e** | Checkout rush | 50 concurrent checkouts with failures switched on, verified against every invariant |

### API

| Route | Auth | Purpose |
|---|---|---|
| `POST /orders` | token + `Idempotency-Key` | check out your own holds; returns **202** + `statusUrl` |
| `GET /orders/{orderId}` | token | `PENDING` / `CONFIRMED` / `FAILED` (+ reason); **your own orders only** (others → 404, not 403) |

The standby region (us-west-2) refuses checkouts with `503 READ_ONLY_STANDBY` but still answers order status.

---

## The workflow

```
Reserve ──► Reserved? ──no──► (hold_lost) ─────────────────────────────┐
                │yes                                                    │
             Charge ──timeout/error──► (payment_error_or_timeout) ──┐   │
                │                                                   │   │
             Charged? ──DECLINED──► (payment_declined) ─────────────────┤
                │CHARGED                                            │   │
             Confirm ──error──► (confirm_error) ────────────────────┤   │
                │                                                   │   │
             Confirmed? ──no──► (seat_lost_after_charge) ───────────┤   │
                │yes                                                ▼   ▼
           WriteReceipt ──fails after 6 retries──► ReceiptFailed   ReleaseThenRefund   ReleaseSeats
                │                                  (order stays        │ sold after all? ──yes──► WriteReceipt
                ▼                                   CONFIRMED)          ▼                           │
         ✅ OrderConfirmed                                            Refund ──────────► ✅ OrderFailedCleanly
                                   any compensation fails after retries ──► ❌ CompensationFailed
```

### Design decisions

| Decision | Why |
|---|---|
| **Standard workflow** (not Express) | each step runs exactly once, executions can last minutes, and every order keeps a visual history; ~$0.00015 per order |
| **A timeout is not a decline** | the bank may still charge, so a timed-out charge goes to the money path (refund/void), not the "nothing happened" path |
| **Release before refund** | if Confirm succeeded but its reply was lost, Release sees CONFIRMED and refuses, so the workflow ends OrderConfirmed instead of refunding a buyer who owns the seats |
| **Receipts are retried, never compensated** | the buyer has paid and owns the seats; a missing receipt must not undo a correct sale |
| **Normal failures end SUCCEEDED** | a decline is the workflow working; only `CompensationFailed` / `ReceiptFailed` end FAILED, so "failed executions" means a human should look |
| **Each step re-reads the order** | the table is the source of truth; the workflow passes only the order ID |
| **The order pins `holdId`s** | if a hold expired and someone else took the seat, its holdId differs and no step touches it |
| **Deterministic order ID** (sha256 of buyer + key) | a retried or double-clicked checkout maps to the same order, written only-if-new; a crash between "order saved" and "workflow started" is healed by the retry |

### Guarantees

| Guarantee | Enforced by |
|---|---|
| No double charge | one payment decision per order ID, written only-if-new; retries return the recorded decision |
| No charge after giving up | refund-before-charge writes VOIDED; the late charge's only-if-new write fails |
| Sold = all seats or none | Confirm is one DynamoDB transaction (every seat + the order) |
| Compensation never steals or unsells | per-seat release conditioned on this order's holdId; release refuses a CONFIRMED order |
| One receipt per sale | S3 `If-None-Match: *`; a retry gets 412 and is treated as already written |
| Client can't choose seats or price | the server reads the holds from the table and sets the amount |

---

## Results

### Unit tests: 70
Including the timeout race with a controllable slow bank, all-or-nothing reserve and confirm, "release never steals / never undoes a sale", the no-stranded-order retry, and the receipt written once and never overwritten.

### Live end-to-end test (`npm run saga-smoke`)

| Card | Workflow | Order | Payment ledger | Seats | Receipt |
|---|---|---|---|---|---|
| `tok_approve` | 3.2 s | CONFIRMED | CHARGED | sold, sold | in S3: PAID, `["A01","A02"]`, 15,000¢ |
| `tok_decline` | 1.1 s | FAILED (`payment_declined`) | DECLINED | available, available | none |
| `tok_slow` | 11.8 s | FAILED (`payment_error_or_timeout`) | **VOIDED** | available, available | none |

The `tok_slow` row is the timeout race in production AWS: the workflow gave up at 10 s and compensated; the bank answered at 15 s; the ledger stayed VOIDED.

### Checkout rush (`npm run checkout-rush`): 50 buyers at once

Card mix: 40 real cards (random ~20% decline), 5 always declined, 5 too slow; 10 buyers double-clicked.

| | Result |
|---|---|
| Checkouts accepted | 50 / 50 (every double-click returned the same order ID) |
| All sagas finished | 15.5 s, 0 still PENDING |
| CONFIRMED | 35 → 35 CHARGED, 70 seats sold to exactly those orders, 35/35 receipts |
| FAILED | 15 → 10 declined (5 always + 5 random), 5 timeouts **all VOIDED** |
| **Money** | **charged $5,250.00 = confirmed $5,250.00** |
| Problems | **0** |

Honest note: 5 of 40 random declines (12.5%) is below the configured 20%: ordinary variation for 40 tries. The invariants don't depend on how many declines occur.

### Deployed checks on every release
The Jenkins smoke test checks out through the API with an always-declined card on every deploy: accepted → FAILED (`payment_declined`) → seats released → another buyer gets 404 → the standby refuses checkouts.

![The tok_slow execution: Charge timed out, then ReleaseThenRefund, Refund, OrderFailedCleanly](images/phase-3-tok-slow.png)

---

## Security notes

- **Least privilege per function:** the payment provider touches only its ledger; the saga steps touch seats/buyers/orders and may only **PutObject under `receipts/`**; the workflow may only invoke the two saga functions; the orders API may only start the two checkout state machines.
- **Permissions boundary** on every workload role; Jenkins can pass roles only to Lambda and Step Functions (never EC2), create only `ticketrush-dev-*` state machines and `ticketrush-dev-receipts-*` buckets, and still can't touch the protected state layers (all verified with `iam simulate-principal-policy`).
- **Receipts bucket:** all public access blocked, ACLs disabled, SSE-KMS with the data key + bucket key, TLS-only bucket policy, versioned; receipts contain no card token, buyer ID or hold IDs.
- **Logs:** KMS-encrypted; workflow logs at level ALL **without execution data** (payment details stay out of logs; full step I/O remains in each execution's history).

---

## Honest limits

- **The payment provider is a mock.** The patterns (idempotent decisions, void-before-charge, release-before-refund) are what a real integration needs; the provider itself is simulated.
- **Receipts are per region, without replication**, and the standby's state machine is idle until failover (Phase 6).
- **The orders Lambda has a concurrency ceiling of 20**; under the rush, throttled checkouts were retried safely with the same Idempotency-Key. A real sale would put the waiting room (Phase 5) in front.
- **Lifecycle:** receipts stay in S3 Standard and expire after 365 days. Standard-IA was rejected: ~300-byte receipts would be billed as 128 KB each.

---

## Run it yourself

```powershell
cd services/ticketing
npm ci
npm test                                                  # 70 tests
$api    = terraform -chdir=../../infra/envs/dev output -raw ticketing_url_primary
$sm     = terraform -chdir=../../infra/envs/dev output -raw checkout_state_machine_primary
$bucket = terraform -chdir=../../infra/envs/dev output -raw receipts_bucket_primary
npm run seed -- saga-test 2 10
npm run saga-smoke -- $api $sm saga-test $bucket          # approve / decline / slow, verified in tables + S3
npm run seed -- checkout-test 10 10
npm run checkout-rush -- $api $bucket checkout-test 50    # 50 concurrent checkouts, every invariant checked
```