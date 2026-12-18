/**
 * rush.js: the shift-start rush. Everyone on the early shift opens the staff app at the same minute (08:00): the owner's
 * staircase failed at 600 when 200 people joined within 10 s, each opening the app with 4 requests at once, while the
 * steady limit was ~900. This scenario reproduces that burst on purpose:
 *
 *   wave 1: RUSH_FIRST (400) staff open the app at the SAME instant, then stay on screen polling (journey.js staff polls);
 *   wave 2: RUSH_GAP seconds later, RUSH_SECOND - RUSH_FIRST (200) more open it at the same instant (600 on screen).
 *
 * Judged like a hold (p95 / p99 / errors over the whole run, zero correctness failures); the opening burst of each wave is
 * also reported on its own (tag wave:1 / wave:2 on the four opening requests).
 *
 * Env: BASE_URL, ACCOUNTS_FILE, TOKENS_FILE (optional aged sessions), RUSH_FIRST (400), RUSH_SECOND (600),
 *      RUSH_GAP (seconds, 60), RUSH_STAY (seconds on screen after opening, 120), LABEL (rush), RESULTS_DIR.
 */
import * as journey from './journey.js';
import {
  env,
  envNum,
  holdThresholds,
  summary,
  SUMMARY_TREND_STATS,
  SYSTEM_TAGS,
  vuIp,
  randBetween,
  targetUrl,
} from './lib.js';

const FIRST = envNum('RUSH_FIRST', 400);
const SECOND = envNum('RUSH_SECOND', 600);
const GAP = envNum('RUSH_GAP', 60);
const STAY = envNum('RUSH_STAY', 120);
if (!(SECOND > FIRST && FIRST > 0))
  throw new Error('RUSH_SECOND must be greater than RUSH_FIRST > 0');
const BASE = targetUrl('BASE_URL', 'http://127.0.0.1:3490/rest/v1');

const OPEN = [
  'GET /auth/me',
  'GET /offers/mine',
  'GET /attendance/me/active',
  'GET /notifications/unread-count',
];
const thresholds = holdThresholds(journey.ENDPOINTS);
for (const w of ['1', '2']) {
  thresholds[`http_req_duration{wave:${w}}`] = ['max>=0'];
  thresholds[`http_req_failed{wave:${w}}`] = ['rate>=0'];
}

export const options = {
  scenarios: {
    wave1: {
      executor: 'per-vu-iterations',
      vus: FIRST,
      iterations: 1,
      startTime: '0s',
      maxDuration: `${GAP + STAY + 60}s`,
      env: { WAVE: '1' },
    },
    wave2: {
      executor: 'per-vu-iterations',
      vus: SECOND - FIRST,
      iterations: 1,
      startTime: `${GAP}s`,
      maxDuration: `${STAY + 60}s`,
      env: { WAVE: '2' },
    },
  },
  thresholds,
  summaryTrendStats: SUMMARY_TREND_STATS,
  systemTags: SYSTEM_TAGS,
  userAgent: env('USER_AGENT', 'crewflow-k6-load-harness'),
};

export function setup() {
  return journey.setup();
}

export default function (data) {
  const wave = __ENV.WAVE;
  const s = data.staff[(__VU - 1) % data.staff.length];
  const ip = vuIp();
  journey.staffOpenApp(BASE, s, ip, { wave });
  // Wave 1 stays until wave 2 has opened and settled; wave 2 for STAY.
  const stay = wave === '1' ? GAP + STAY : STAY;
  journey.onScreen(
    randBetween(stay * 0.9, stay),
    journey.staffPolls(BASE, s, ip),
  );
}

export function handleSummary(data) {
  const m = data.metrics;
  const waves = {};
  for (const w of ['1', '2']) {
    const d = m[`http_req_duration{wave:${w}}`],
      e = m[`http_req_failed{wave:${w}}`];
    waves[`wave${w}_open`] = d
      ? {
          p50_ms: d.values.med,
          p95_ms: d.values['p(95)'],
          p99_ms: d.values['p(99)'],
          max_ms: d.values.max,
          error_rate: e ? e.values.rate : 0,
        }
      : null;
  }
  const out = summary(
    data,
    {
      label: env('LABEL', 'rush'),
      script: 'rush.js',
      vus: SECOND,
      shape: `${FIRST} open at once, +${SECOND - FIRST} at once after ${GAP}s, on screen ${STAY}s`,
      open_requests: OPEN,
      waves,
    },
    journey.ENDPOINTS,
  );
  return out;
}
