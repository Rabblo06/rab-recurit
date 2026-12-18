/**
 * hold.js: N users for a fixed time, judged on the whole run (the owner's hold, on this harness). Used for the 900-user
 * hold (fresh and aged sessions), smoke tests and the optional PR cost check.
 *
 *   harness/run.mjs runs it in the pinned grafana/k6 container; by hand:
 *   k6 run -e BASE_URL=http://127.0.0.1:3490/rest/v1 -e ACCOUNTS_FILE=/work/accounts.json -e VUS=50 hold.js
 *
 * Env: BASE_URL (the harness API only, see lib.js targetUrl), ACCOUNTS_FILE, TOKENS_FILE (aged sessions, optional),
 *      VUS (default 50), RAMP_UP (60s), DURATION (5m), RAMP_DOWN (30s), P95_MS / P99_MS / MAX_ERROR_RATE
 *      (500 / 1000 / 0.01), LABEL (hold), RESULTS_DIR (/work/out).
 * k6 exits 99 when a threshold fails (latency, errors or any correctness counter), 0 when all pass.
 */
import * as journey from './journey.js';
import {
  env,
  envNum,
  seconds,
  holdThresholds,
  summary,
  SUMMARY_TREND_STATS,
  SYSTEM_TAGS,
} from './lib.js';

const VUS = envNum('VUS', 50);
const RAMP_UP = env('RAMP_UP', '60s'),
  DURATION = env('DURATION', '5m'),
  RAMP_DOWN = env('RAMP_DOWN', '30s');

export const options = {
  scenarios: {
    users: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: RAMP_UP, target: VUS },
        { duration: DURATION, target: VUS },
        { duration: RAMP_DOWN, target: 0 },
      ],
      gracefulRampDown: '10s',
      gracefulStop: '10s',
    },
  },
  thresholds: holdThresholds(journey.ENDPOINTS),
  summaryTrendStats: SUMMARY_TREND_STATS,
  systemTags: SYSTEM_TAGS,
  userAgent: env('USER_AGENT', 'crewflow-k6-load-harness'),
};

export function setup() {
  return journey.setup();
}

export default function (data) {
  journey.default(data);
}

export function handleSummary(data) {
  return summary(
    data,
    {
      label: env('LABEL', 'hold'),
      script: 'hold.js',
      vus: VUS,
      sessions: env('TOKENS_FILE', '') ? 'aged' : 'fresh',
      shape: `${RAMP_UP} ramp + ${DURATION} hold + ${RAMP_DOWN} ramp-down`,
      vu_seconds:
        VUS *
        (seconds(RAMP_UP) / 2 + seconds(DURATION) + seconds(RAMP_DOWN) / 2),
    },
    journey.ENDPOINTS,
  );
}
