// Phase D-2 (owner Q34/Q36): the reconnect policies of the three real-time clients, for the simulated stream clients of
// realtime-experiment.mjs. The numbers are READ FROM THE CLIENTS' OWN SOURCE at start-up, never restated here:
//
//   web      packages/rab-front/src/shared/lib/realtime-client.ts (+ RealtimeProvider.tsx for the reconcile delay)
//   android  packages/rab-mobile/lib/core/realtime/realtime_connection_service.dart (+ core/api/api_client.dart)
//   iphone   packages/rab-iphone/Crewflow/Core/Realtime/RealtimeClient.swift
//
// Fails closed: a constant that is missing, or a jitter formula that no longer reads as this module simulates it, throws,
// so a client change can never leave the experiment silently simulating an older policy.
//
// What is simulated (the same on the three clients unless noted; each client's file header has the full contract):
//   - backoff: attempt n waits min(max, base * 2^(n-1)) * U(0.5, 1);
//   - the FIRST retry after a server-side end (clean end of stream, `: reconnect`, any 5xx, a reset mid-stream) is
//     U(0, firstRetrySpread); a request that fails before any response, or a watchdog drop, keeps the backoff (0.5-1 s);
//   - `: reconnect` on a stream that was open >= plannedCloseMin is planned: the backoff starts over;
//   - 429: Retry-After (default 30 s) clamped to [min, max], plus U(0, 20 %); 503 with a readable Retry-After: the same,
//     never shorter than the backoff already reached; 503 without one: an ordinary 5xx;
//   - the backoff resets after a connection held `stable` (web: a timer while connected, 30 s; mobile: checked at the
//     drop, 60 s);
//   - reconcile after a reconnect: web 750 ms debounce + U(0, 2 s); mobile U(0, 2 s);
//   - mobile only (F9, R2): a make-before-break handover U(60, 120) s before the access token's exp, never sooner than
//     30 s after the stream opened. The web stream is cookie-authenticated and has no handover.
// Not simulated: hidden-tab release (web), app backgrounding (mobile), connectivity listeners: see the D-2 report.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DEFAULT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

function read(root, rel) {
  return readFileSync(path.join(root, rel), 'utf8');
}

function need(cond, what) {
  if (!cond) throw new Error(`client-policies: ${what} not found in the client source (refusing to simulate a stale policy)`);
}

/** Evaluates a TS constant initialiser made only of numbers, * + - ( ) and already-known constant names. */
function tsNumber(expr, known) {
  const replaced = expr
    .replace(/\b[A-Z][A-Z0-9_]*\b/g, (name) => {
      need(name in known, `constant ${name}`);
      return `(${known[name]})`;
    })
    .replace(/(\d)_(?=\d)/g, '$1');
  need(/^[\d.\s*+()-]+$/.test(replaced), `a plain numeric initialiser (${expr})`);
  return Function(`"use strict"; return (${replaced});`)();
}

function tsConstants(source, names, known = {}) {
  const out = { ...known };
  for (const name of names) {
    const m = source.match(new RegExp(`(?:export\\s+)?const\\s+${name}(?:\\s*:\\s*\\w+)?\\s*=\\s*([^;]+);`));
    need(m, `const ${name}`);
    out[name] = tsNumber(m[1].trim(), out);
  }
  return out;
}

function swiftSeconds(source, name) {
  const m = source.match(new RegExp(`var\\s+${name}\\s*:\\s*TimeInterval\\s*=\\s*([\\d.]+)`));
  need(m, `Swift Configuration.${name}`);
  return Number(m[1]) * 1000;
}

function dartDuration(source, name) {
  const m = source.match(new RegExp(`this\\.${name}\\s*=\\s*const\\s+Duration\\((milliseconds|seconds|minutes)\\s*:\\s*(\\d+)\\)`));
  need(m, `Dart RealtimeTimings.${name}`);
  const unit = { milliseconds: 1, seconds: 1000, minutes: 60_000 }[m[1]];
  return Number(m[2]) * unit;
}

/** Reads the three policies from the client source under `root` (the repository root). */
export function loadPolicies(root = ROOT_DEFAULT) {
  // ------------------------------------------------------------------ web
  const webSrc = read(root, 'packages/rab-front/src/shared/lib/realtime-client.ts');
  const webProvider = read(root, 'packages/rab-front/src/shared/lib/RealtimeProvider.tsx');
  const w = tsConstants(webSrc, [
    'MAX_BACKOFF_MS',
    'BASE_BACKOFF_MS',
    'STABLE_CONNECTION_MS',
    'KEEPALIVE_MS',
    'WATCHDOG_MS',
    'DEFAULT_RETRY_AFTER_MS',
    'RETRY_AFTER_JITTER',
    'FIRST_RETRY_SPREAD_MS',
    'PLANNED_CLOSE_MIN_CONNECTED_MS',
    'MIN_RETRY_AFTER_MS',
    'MAX_RETRY_AFTER_MS',
  ]);
  const wp = tsConstants(webProvider, ['RECONCILE_DEBOUNCE_MS', 'RECONCILE_JITTER_MS']);
  need(/backoff \* \(0\.5 \+ random\(\) \* 0\.5\)/.test(webSrc), 'web 50-100 % backoff jitter');
  need(/attempt === 1 && cause !== 'network' \? random\(\) \* FIRST_RETRY_SPREAD_MS : backoffDelay\(\)/.test(webSrc), 'web first-retry rule');
  need(/wait \+ wait \* RETRY_AFTER_JITTER \* random\(\)/.test(webSrc), 'web Retry-After jitter');
  const web = {
    platform: 'web',
    baseBackoffMs: w.BASE_BACKOFF_MS,
    maxBackoffMs: w.MAX_BACKOFF_MS,
    stableMs: w.STABLE_CONNECTION_MS,
    stableMode: 'timer',
    keepaliveMs: w.KEEPALIVE_MS,
    watchdogMs: w.WATCHDOG_MS,
    defaultRetryAfterMs: w.DEFAULT_RETRY_AFTER_MS,
    retryAfterJitter: w.RETRY_AFTER_JITTER,
    firstRetrySpreadMs: w.FIRST_RETRY_SPREAD_MS,
    plannedCloseMinMs: w.PLANNED_CLOSE_MIN_CONNECTED_MS,
    minRetryAfterMs: w.MIN_RETRY_AFTER_MS,
    maxRetryAfterMs: w.MAX_RETRY_AFTER_MS,
    reconcileFixedMs: wp.RECONCILE_DEBOUNCE_MS,
    reconcileSpreadMs: wp.RECONCILE_JITTER_MS,
    handover: null,
    disabledStatuses: [204],
  };

  // ------------------------------------------------------------------ android (Flutter)
  const dartSrc = read(root, 'packages/rab-mobile/lib/core/realtime/realtime_connection_service.dart');
  const dartApi = read(root, 'packages/rab-mobile/lib/core/api/api_client.dart');
  const dMin = dartApi.match(/const\s+minRetryAfter\s*=\s*Duration\(seconds:\s*(\d+)\)/);
  need(dMin, 'Dart minRetryAfter');
  need(/_scale\(base, 0\.5 \+ _random\.nextDouble\(\) \* 0\.5\)/.test(dartSrc), 'Flutter 50-100 % backoff jitter');
  need(/wait \+ _scale\(wait, _random\.nextDouble\(\) \* 0\.2\)/.test(dartSrc), 'Flutter Retry-After jitter (0.2)');
  need(/Duration get plannedCloseMinimumUptime => keepalive;/.test(dartSrc), 'Flutter plannedCloseMinimumUptime = keepalive');
  const dk = dartDuration(dartSrc, 'keepalive');
  const android = {
    platform: 'android',
    baseBackoffMs: dartDuration(dartSrc, 'baseBackoff'),
    maxBackoffMs: dartDuration(dartSrc, 'maxBackoff'),
    stableMs: dartDuration(dartSrc, 'sustainedConnection'),
    stableMode: 'at-drop',
    keepaliveMs: dk,
    watchdogMs: dk * 2,
    defaultRetryAfterMs: dartDuration(dartSrc, 'defaultRetryAfter'),
    retryAfterJitter: 0.2,
    firstRetrySpreadMs: dartDuration(dartSrc, 'firstRetrySpread'),
    plannedCloseMinMs: dk,
    minRetryAfterMs: Number(dMin[1]) * 1000,
    maxRetryAfterMs: dartDuration(dartSrc, 'maxRetryAfter'),
    reconcileFixedMs: 0,
    reconcileSpreadMs: dartDuration(dartSrc, 'reconcileSpread'),
    handover: {
      leadMinMs: dartDuration(dartSrc, 'handoverLeadMin'),
      leadMaxMs: dartDuration(dartSrc, 'handoverLeadMax'),
      minimumDelayMs: dartDuration(dartSrc, 'minimumHandoverDelay'),
    },
    disabledStatuses: [204, 404],
  };

  // ------------------------------------------------------------------ iphone (Swift)
  const swiftSrc = read(root, 'packages/rab-iphone/Crewflow/Core/Realtime/RealtimeClient.swift');
  need(/base \* \(0\.5 \+ random\(\) \* 0\.5\)/.test(swiftSrc), 'iPhone 50-100 % backoff jitter');
  const sj = swiftSrc.match(/wait \+ wait \* random\(\) \* ([\d.]+)/);
  need(sj, 'iPhone Retry-After jitter');
  need(/var watchdog: TimeInterval \{ keepalive \* 2 \}/.test(swiftSrc), 'iPhone watchdog = 2 x keepalive');
  const sk = swiftSeconds(swiftSrc, 'keepalive');
  const iphone = {
    platform: 'iphone',
    baseBackoffMs: swiftSeconds(swiftSrc, 'baseBackoff'),
    maxBackoffMs: swiftSeconds(swiftSrc, 'maxBackoff'),
    stableMs: swiftSeconds(swiftSrc, 'sustainedConnection'),
    stableMode: 'at-drop',
    keepaliveMs: sk,
    watchdogMs: sk * 2,
    defaultRetryAfterMs: swiftSeconds(swiftSrc, 'defaultRetryAfter'),
    retryAfterJitter: Number(sj[1]),
    firstRetrySpreadMs: swiftSeconds(swiftSrc, 'firstRetrySpread'),
    plannedCloseMinMs: swiftSeconds(swiftSrc, 'plannedCloseMinimumUptime'),
    minRetryAfterMs: swiftSeconds(swiftSrc, 'minRetryAfter'),
    maxRetryAfterMs: swiftSeconds(swiftSrc, 'maxRetryAfter'),
    reconcileFixedMs: 0,
    reconcileSpreadMs: swiftSeconds(swiftSrc, 'reconcileSpread'),
    handover: {
      leadMinMs: swiftSeconds(swiftSrc, 'handoverLeadMin'),
      leadMaxMs: swiftSeconds(swiftSrc, 'handoverLeadMax'),
      minimumDelayMs: swiftSeconds(swiftSrc, 'minimumHandoverDelay'),
    },
    disabledStatuses: [204, 404],
  };
  return { web, android, iphone };
}

/**
 * Retry-After (delta-seconds or an HTTP date) in ms, clamped to the policy's [min, max]; null when absent/unreadable.
 */
export function readRetryAfter(policy, value, now = Date.now()) {
  const text = String(value ?? '').trim();
  let ms = null;
  if (/^\d+$/.test(text)) ms = Number(text) * 1000;
  else if (text) {
    const at = Date.parse(text);
    if (!Number.isNaN(at)) ms = at - now;
  }
  return ms === null ? null : Math.min(policy.maxRetryAfterMs, Math.max(policy.minRetryAfterMs, ms));
}

/**
 * The reconnect decision state of ONE client, the same arithmetic as the real clients. `random` is injectable (tests).
 * Causes: 'network' (failed before any response, or the watchdog), 'reset' (read failed after connect), 'server' (clean
 * end, any 5xx), 'planned' (`: reconnect` on a stream open >= plannedCloseMin).
 */
export class ReconnectState {
  constructor(policy, random = Math.random) {
    this.policy = policy;
    this.random = random;
    this.attempt = 0;
  }

  backoffStep() {
    const p = this.policy;
    const base = Math.min(p.maxBackoffMs, p.baseBackoffMs * 2 ** Math.min(Math.max(this.attempt - 1, 0), 20));
    return base * (0.5 + this.random() * 0.5);
  }

  /** The connection held this long before it dropped (mobile checks `stable` at the drop). */
  noteDropAfter(connectedForMs) {
    if (this.policy.stableMode === 'at-drop' && connectedForMs >= this.policy.stableMs) this.attempt = 0;
  }

  /** Web: the stable timer fired while connected. */
  noteStable() {
    if (this.policy.stableMode === 'timer') this.attempt = 0;
  }

  afterDrop(cause) {
    if (cause === 'planned') this.attempt = 0;
    if (this.attempt === 0 && cause !== 'network') {
      this.attempt = 1;
      return this.random() * this.policy.firstRetrySpreadMs;
    }
    this.attempt += 1;
    return this.backoffStep();
  }

  /** 429: Retry-After (default when absent) + 0-20 %. The attempt counter is unchanged. */
  after429(retryAfterHeader, now = Date.now()) {
    const wait = readRetryAfter(this.policy, retryAfterHeader, now) ?? this.policy.defaultRetryAfterMs;
    return wait + wait * this.policy.retryAfterJitter * this.random();
  }

  /** 503: with a readable Retry-After, waited like a 429 but never below the backoff reached; else an ordinary 5xx. */
  after503(retryAfterHeader, now = Date.now()) {
    const wait = readRetryAfter(this.policy, retryAfterHeader, now);
    if (wait === null) return this.afterDrop('server');
    this.attempt += 1;
    const floor = this.attempt > 1 ? this.backoffStep() : 0;
    return Math.max(wait + wait * this.policy.retryAfterJitter * this.random(), floor);
  }

  reconcileDelay() {
    return this.policy.reconcileFixedMs + this.random() * this.policy.reconcileSpreadMs;
  }

  /** Mobile F9: ms from now to start the handover, or null (web, or no usable exp). */
  handoverDelay(expMs, openedAtMs, now = Date.now()) {
    const h = this.policy.handover;
    if (!h || !Number.isFinite(expMs)) return null;
    const lead = h.leadMinMs + this.random() * (h.leadMaxMs - h.leadMinMs);
    const at = Math.max(expMs - lead, openedAtMs + h.minimumDelayMs);
    return Math.max(0, at - now);
  }
}
