# Phase 4: The live seat map and the public buyer site

**Goal:** buyers see seats change the moment someone else holds, buys or releases them, in a real booking site anyone can open.

**Result:** **https://tickets.paramshah.tech** is live. A hold made in the primary region reaches viewers **in-region in about 0.5–0.7 s** and viewers connected to **the standby region in about 0.65–1.8 s** (through Global Tables replication), measured on every deploy. Booking runs in three steps and ends in a printed ticket.

![Two buyers: a seat held in one window shows as held in the other within about a second](images/phase-4-live-seat-map.png)

---

## How a seat change reaches every viewer

```
 hold / sale / release ──► seats table (each region's Global Table replica has its own stream)
                               │  stream filter: inserts and updates only
                               ▼
                     broadcaster Lambda (per region)
                        keeps only what a viewer can see change (status, or a hold's new expiry)
                        groups changes per event, looks up who is watching (keys-only index)
                        sends each viewer ONE message per batch; 410 Gone -> forget that viewer
                               ▼
                     API Gateway WebSocket API (per region)  ◄── browsers: wss://…/dev?eventId=demo-boston
                               ▼
                     the buyer site (React) on CloudFront at tickets.paramshah.tech
```

| Step | What | Key idea |
|---|---|---|
| **4a** | WebSocket API + per-region connections table | `$connect` validates the event and records the viewer with a 2-hour TTL; a connection only exists in its own region, so the table is not global |
| **4b** | The broadcaster | change data capture: any write to a seat flows out without the API knowing anyone watches |
| **4c** | CORS + the buyer site | exact origins only; runtime config; retries reuse the same Idempotency-Key |
| **4d** | Public hosting | private S3 + CloudFront with Origin Access Control + ACM + Route 53, deployed and checked by Jenkins |
| **4e** | Dashboard and alarms | stream lag, pushes, connections, site errors, checkouts that need a human |

---

## Design decisions

| Decision | Why |
|---|---|
| **WebSockets, not polling** | one open connection per viewer instead of a request per viewer every second |
| **Messages carry only `{ seatId, status, holdExpiresAt? }`** | never who holds a seat; `holdExpiresAt` lets the browser free an expired hold itself, because a hold that simply runs out never writes to the table |
| **One message per viewer per batch** | a rush that changes many seats sends few, larger messages |
| **A failed push to one viewer never fails the batch** | otherwise one closed tab would make the stream resend the batch to everyone |
| **Broadcast in both regions from each replica's own stream** | viewers on the standby already get live updates, which matters at failover (Phase 6) |
| **Stream link: no extra batching wait, 2 retries with batch splitting, records older than 60 s dropped** | a stale seat update is worse than none; browsers re-read the map after every reconnect |
| **Runtime `config.json`** | build once, deploy anywhere; Jenkins writes it from the Terraform outputs |
| **Bucket never public** | only this CloudFront distribution may read it (Origin Access Control, `AWS:SourceArn` condition) |
| **Content-Security-Policy built from the Terraform outputs** | the page may only run its own code and connect to our two APIs and two WebSocket hosts |
| **HSTS without `includeSubDomains` or `preload`** | `paramshah.tech` is shared; one site must not bind every other subdomain permanently |
| **Hashed assets cached for a year; `index.html` and `config.json` never cached** | deploys show up immediately; returning visitors load fast |

---

## Results

### Live updates, end to end (`live-check.ts`, run on every deploy)
Hold seat J07 in the primary, measure when each viewer socket receives it; then release.

| Run | Hold, primary | Hold, standby | Release, primary | Release, standby |
|---|---|---|---|---|
| Laptop | 707 ms | 1,764 ms | 502 ms | 1,123 ms |
| Jenkins (in AWS) | 599 ms | 663 ms | 529 ms | 1,138 ms |
| Jenkins (in AWS) | 702 ms | 1,300 ms | 534 ms | 647 ms |

The path measured: API hold, DynamoDB, the stream, the broadcaster, the viewer lookup, the push. In-region is steady at about 0.5–0.7 s; cross-region varies with replication time. These are small samples, not benchmarks.

### Checks that run on every deploy
- `WS CHECK` in both regions: a valid event connects, an invalid one is refused
- `LIVE CHECK`: a hold reaches viewers in both regions
- `SITE CHECK`: the live site answers 200, serves the buyer site and the right `config.json`, and sends its four security headers

### CORS, verified with real preflights
- Origin `http://localhost:5173`: `204` with `access-control-allow-origin: http://localhost:5173`, the four methods, the three headers, cached 1 h
- Origin `https://evil.example`: `204` with **no** `access-control-allow-origin`, so a browser on that site refuses the call
- API Gateway answers preflights itself; they never reach a Lambda or the authorizer

### Going public
| Step | Time |
|---|---|
| Certificate requested and validated through DNS | about 37 s |
| CloudFront distribution created | 3 min 7 s |
| Upload, invalidation and the live site check | 18 s |

The site build is 234 kB of JavaScript (74 kB gzipped) and 9 kB of CSS, from 25 npm packages with 0 known vulnerabilities.

![The confirmation step: a ticket stub with the seats, the amount paid and the order](images/phase-4-ticket.png)

---

## Security notes

- **The broadcaster** may push only to our two WebSocket APIs (exact ARNs), read the seats stream, and query and delete rows in the connections table. The permissions boundary caps it at `@connections` on the dev stage in this account.
- **Jenkins** may link streams only to `ticketrush-dev-*` functions, request a certificate only for `tickets.paramshah.tech`, and change only that name and its validation records in the shared zone. Simulated: changing `shipyard.paramshah.tech` and a certificate for the apex are both denied.
- **The site**: TLS 1.2+, CSP, HSTS (1 year), `X-Frame-Options: DENY`, `nosniff`, strict referrer. The buyer token lives in `sessionStorage`, never a cookie.

---

## Honest limits

- **Fan-out at scale is untested.** One broadcaster looks up viewers and pushes at concurrency 10; the waiting room and the large load test (Phase 5) are where thousands of viewers get measured.
- **WebSocket access logs are not enabled** (they need an account-wide API Gateway CloudWatch role); the Lambdas log every connect, refusal, disconnect and push.
- **No WAF yet** (Phase 5), **no second origin** for the site (Phase 6), CloudFront access logs not enabled.
- **Fonts load from Google Fonts**; a privacy-strict site would self-host them.
- **New domains can be blocked by network filters.** On the university network, `tickets.paramshah.tech` was reset during the TLS handshake while the same distribution's `cloudfront.net` name loaded fine: SNI-based filtering of a brand-new, uncategorised name, confirmed with `curl -v`. It loads normally on other networks.

---

## Run it yourself

```powershell
cd web
npm ci
npm run config -- <ticketing_url_primary> <live_url_primary> demo-boston
npm run dev                                               # http://localhost:5173 against the live APIs
cd ../services/ticketing
node scripts/ws-check.ts <live_url_primary> demo-boston
node scripts/live-check.ts <ticketing_url_primary> <live_url_primary> <live_url_secondary> demo-boston J07
```