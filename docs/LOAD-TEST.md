# Load test results (D1)

Measured on 27 December 2026 with `scripts/load-test.mjs` and a test harness that signs up, makes
a brand, imports contacts and sends a campaign through the real web app.

**The machine:** one 4-CPU, 15 GB container running everything at once: Postgres 16, the web
app, ingress, the worker, fake Meta and the load generator itself. A production server with
Postgres on its own disk will do at least as well. Treat these numbers as a floor.

**Run it yourself:** `node scripts/load-test.mjs <scenario> --rate N --seconds S`, scenarios
`webhook`, `links`, `api`, `health` and `page`. The top of the script lists the settings each
one needs.
Run it against staging, never against production during business hours.

## Results against the plan's targets

| What                                         | Target (doc 02)                           | Measured                                                   | Result       |
| -------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------- | ------------ |
| Webhook acknowledgement, 50/s for 60 s       | p99 < 500 ms (NFR-PERF-004)               | p99 13 ms, 0 errors, 3,000 stored                          | ✅           |
| Webhook acknowledgement, 200/s for 30 s      | p99 < 500 ms                              | p99 15 ms, 0 errors, 6,000 stored                          | ✅           |
| Webhook acknowledgement, 500/s for 20 s      | 500/s sustained (NFR-THR-004)             | p99 1.1 s, 0 errors, 9,939 of 10,000 sent (load cap)       | ⚠️ see below |
| Inbound processed (reply in inbox, journeys) | p95 < 30 s (NFR-PERF-005)                 | p95 2.9 s at 5/s and 50/s, 3.8 s at 200/s, 21.6 s at 500/s | ✅           |
| Contact import                               | (none)                                    | 5,000 contacts from CSV in 10.5 s                          | ✅           |
| Campaign to 5,000 on the test number         | test number allows 20 messages/s          | 4,999 sent + 1 planned failure in 287 s = 17.4/s           | ✅ (capped)  |
| API reads (`GET /v1/contacts`)               | p95 < 300 ms, p99 < 800 ms (NFR-PERF-002) | p95 16 ms, p99 50 ms at the plan limit (60/minute)         | ✅           |
| Inbox page, signed in, 5/s                   | p75 LCP < 2.5 s (NFR-PERF-001)            | server time p95 73 ms, p99 83 ms                           | ✅           |
| Health checks, 200/s                         | (none)                                    | p99 18 ms, 0 errors                                        | ✅           |

The page test measures server time only. Browser paint time (LCP) needs a Lighthouse run on
staging over a 4G profile.

## What the test found and what was fixed

1. **Customer replies waited up to a minute.** Webhooks were stored at once, but the worker only
   looked for them once a minute, so a reply could take up to 60 s to reach the inbox, journeys
   and the assistant. The worker now checks every 3 seconds (`pollEverySeconds` on the
   `whatsapp-events-sweep` schedule; one indexed query). Before: drained 19 s after a 50/s burst
   and 38 s after a 200/s burst. After: p95 under 4 s at 200/s.
2. **Campaign sends ran one at a time inside a batch.** On the test number this hides behind its
   20/s limit. Against real Meta (about 150–250 ms per call from India) one campaign would have
   managed only about 5 messages a second, far below a number's 80/s (or 1,000/s at the high
   tier). Sends now run in parallel, up to a quarter of the number's speed in calls in flight (at
   most 32), and a batch is about one second of sending. The pacing that keeps a campaign at or
   under the number's limit is unchanged.
3. **The load test called the wrong API path** (`/api/v1` instead of `/v1`); fixed.

## Still to check on staging

- **Ingress at 500/s and the 2,000/s sale-day burst (NFR-THR-004).** One ingress process on this
  shared box held 0 errors at 500/s, but 99% of acknowledgements took up to 1.1 s. Meta retries
  slow webhooks, and nothing was lost, but the target is 500 ms. On the production server, first
  measure with Postgres on its own disk. If it is still slow, run two ingress processes (PM2
  `instances: 2` with `exec_mode: 'cluster'` on `nudgely-ingress` in
  `deploy/ecosystem.config.cjs`) and measure again before sale days.
- **Campaign speed on a real number (NFR-THR-002 and NFR-THR-003).** One lakh messages in 60
  minutes needs 28/s for one brand, and 200/s across the platform. With parallel sends this
  should depend only on each number's Meta limit, but it needs one real run on a connected
  number, starting with a small list.
- **Page paint time:** Lighthouse on the inbox and campaign pages over a 4G profile.
- **A soak test:** 50/s inbound plus one campaign for an hour, watching memory, database
  connections and the `/api/health/status` backlog numbers.
