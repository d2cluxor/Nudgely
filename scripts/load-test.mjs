#!/usr/bin/env node
// Load test for Nudgely (docs/LOAD-TEST.md). No dependencies: Node 22's fetch, a steady arrival
// rate (requests start on schedule even when earlier ones are slow, like real traffic), and a
// report of response times. Never point it at production without warning the team: the webhook
// scenario creates real inbound messages for the brand it targets.
//
//   node scripts/load-test.mjs <scenario> [--rate 50] [--seconds 60] [--max-inflight 500]
//
// Scenarios and their settings (environment variables):
//   webhook  WhatsApp inbound messages, signed like Meta.  INGRESS_URL, META_APP_SECRET,
//            WABA_ID, PHONE_NUMBER_ID (a connected number of a test brand)
//   links    Tracked link redirects.                      INGRESS_URL, LINK_CODES=abc,def
//   api      Public API reads (GET /api/v1/contacts).      WEB_URL, API_KEY
//   health   Readiness checks (web and ingress).           WEB_URL, INGRESS_URL
//   page     A signed-in dashboard page.                   WEB_URL, PAGE_PATH, COOKIE
// Exit code 1 when a target in docs/LOAD-TEST.md is missed (p99 or error rate).
import { createHmac, randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    rate: { type: 'string', default: '50' },
    seconds: { type: 'string', default: '60' },
    'max-inflight': { type: 'string', default: '500' },
    'p99-ms': { type: 'string' },
    json: { type: 'boolean', default: false },
  },
});
const scenario = positionals[0];
const rate = Number(values.rate);
const seconds = Number(values.seconds);
const maxInflight = Number(values['max-inflight']);
const env = process.env;

function need(name) {
  const v = env[name];
  if (!v) {
    console.error(`${scenario}: set ${name}`);
    process.exit(2);
  }
  return v;
}

// p99 targets (ms) from docs/plan/02 NFR-PERF and doc 06: webhook acknowledgement under 500 ms.
const TARGETS = { webhook: 500, links: 300, api: 800, health: 300, page: 2000 };

/** Builds the request for the n-th hit of a scenario. */
function makeRequest() {
  switch (scenario) {
    case 'webhook': {
      const url = `${need('INGRESS_URL')}/webhooks/whatsapp`;
      const secret = need('META_APP_SECRET');
      const waba = need('WABA_ID');
      const phoneId = need('PHONE_NUMBER_ID');
      // 2,000 different senders, like a busy store's evening.
      return (n) => {
        const from = `9198${String(10000000 + (n % 2000)).padStart(8, '0')}`;
        const body = JSON.stringify({
          object: 'whatsapp_business_account',
          entry: [
            {
              id: waba,
              changes: [
                {
                  field: 'messages',
                  value: {
                    messaging_product: 'whatsapp',
                    metadata: { phone_number_id: phoneId, display_phone_number: '910000000000' },
                    contacts: [{ wa_id: from, profile: { name: `Load ${n % 2000}` } }],
                    messages: [
                      {
                        id: `wamid.LOAD${Date.now()}${randomBytes(6).toString('hex')}`,
                        from,
                        timestamp: String(Math.floor(Date.now() / 1000)),
                        type: 'text',
                        text: { body: `load test message ${n}` },
                      },
                    ],
                  },
                },
              ],
            },
          ],
        });
        const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
        return [
          url,
          {
            method: 'POST',
            body,
            headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig },
          },
        ];
      };
    }
    case 'links': {
      const base = need('INGRESS_URL');
      const codes = need('LINK_CODES').split(',').filter(Boolean);
      return (n) => [`${base}/l/${codes[n % codes.length]}`, { redirect: 'manual' }];
    }
    case 'api': {
      const base = need('WEB_URL');
      const key = need('API_KEY');
      return () => [
        `${base}/api/v1/contacts?limit=50`,
        { headers: { authorization: `Bearer ${key}` } },
      ];
    }
    case 'health': {
      const web = need('WEB_URL');
      const ingress = need('INGRESS_URL');
      return (n) => [n % 2 ? `${ingress}/healthz?ready=1` : `${web}/api/health/ready`, {}];
    }
    case 'page': {
      const base = need('WEB_URL');
      const path = need('PAGE_PATH');
      const cookie = need('COOKIE');
      return () => [`${base}${path}`, { headers: { cookie }, redirect: 'manual' }];
    }
    default:
      console.error('scenario: webhook | links | api | health | page');
      process.exit(2);
  }
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

const build = makeRequest();
const latencies = [];
const statuses = new Map();
let skipped = 0;
let inflight = 0;
let sent = 0;
const total = Math.round(rate * seconds);
const started = performance.now();

async function fire(n) {
  if (inflight >= maxInflight) {
    skipped++;
    return;
  }
  inflight++;
  const [url, init] = build(n);
  const t0 = performance.now();
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
    await res.arrayBuffer();
    latencies.push(performance.now() - t0);
    statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
  } catch (err) {
    const k = `error:${err?.cause?.code ?? err?.name ?? 'unknown'}`;
    statuses.set(k, (statuses.get(k) ?? 0) + 1);
  } finally {
    inflight--;
  }
}

const pending = [];
await new Promise((resolve) => {
  const tick = () => {
    const due = Math.min(total, Math.floor(((performance.now() - started) / 1000) * rate));
    while (sent < due) pending.push(fire(sent++));
    if (sent >= total) return resolve();
    setTimeout(tick, 5);
  };
  tick();
});
await Promise.all(pending);
const elapsed = (performance.now() - started) / 1000;

latencies.sort((a, b) => a - b);
const ok = [...statuses]
  .filter(([s]) => typeof s === 'number' && s < 400)
  .reduce((a, [, n]) => a + n, 0);
const bad = total - skipped - ok;
const target = values['p99-ms'] ? Number(values['p99-ms']) : TARGETS[scenario];
const report = {
  scenario,
  rate_per_s: rate,
  seconds,
  requests: total,
  achieved_per_s: Number((latencies.length / elapsed).toFixed(1)),
  ok,
  failed: bad,
  skipped_over_inflight_cap: skipped,
  error_rate_pct: Number(((100 * (bad + skipped)) / total).toFixed(2)),
  statuses: Object.fromEntries(statuses),
  ms: {
    p50: Math.round(pct(latencies, 50)),
    p95: Math.round(pct(latencies, 95)),
    p99: Math.round(pct(latencies, 99)),
    max: Math.round(latencies.at(-1) ?? 0),
  },
  target_p99_ms: target,
};
const pass = report.ms.p99 <= target && report.error_rate_pct <= 0.5;
if (values.json) console.log(JSON.stringify({ ...report, pass }));
else {
  console.log(
    `${scenario}: ${total} requests at ${rate}/s for ${seconds}s (achieved ${report.achieved_per_s}/s)`,
  );
  console.log(
    `  ok ${ok}, failed ${bad}, skipped ${skipped} (error rate ${report.error_rate_pct}%)`,
  );
  console.log(`  statuses ${JSON.stringify(report.statuses)}`);
  console.log(
    `  latency ms: p50 ${report.ms.p50}, p95 ${report.ms.p95}, p99 ${report.ms.p99}, max ${report.ms.max}`,
  );
  console.log(`  ${pass ? 'PASS' : 'FAIL'}: target p99 <= ${target} ms and errors <= 0.5%`);
}
process.exit(pass ? 0 : 1);
