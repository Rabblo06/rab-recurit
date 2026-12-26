#!/usr/bin/env node
// W1 (web speed, measure): Lighthouse performance on the five pages the owner named, against a PRODUCTION build.
//
//   node perf/lighthouse.mjs --base http://127.0.0.1:4173 --pages /login --out <dir> --lighthouse <lighthouse/cli/index.js>
//   node perf/lighthouse.mjs --base http://issac.localhost:5175 --sign-in --out <dir> --lighthouse <...>   (CI, live stack)
//
// One Chromium (Playwright's, a persistent profile so Lighthouse's tab shares its cookies) is started with a debugging
// port; Lighthouse attaches to it (--port), so a signed-in page is measured with a real session. Each run starts with an
// empty HTTP cache (CDP Network.clearBrowserCache) but keeps the cookies (--disable-storage-reset): a cold load of the
// page by a signed-in user. /login is measured first, signed out.
//
// Sign-in uses E2E_SEED_EMAIL / E2E_SEED_PASSWORD (the live seed's synthetic account; never a real one) and is paced like
// the live specs: the API's real 5-per-minute limits on /auth/login and /auth/refresh are never relaxed, so this waits.
//
// Writes <out>/<preset>/<page>-<run>.report.{json,html}, <out>/summary.json and <out>/summary.md (the median run per page
// and preset, by performance score). Lighthouse itself is NOT a dependency of the repo: the caller installs a pinned copy
// outside the workspace (see .github/workflows/perf-web-lighthouse.yaml) and passes its CLI path.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ALL_PAGES = ['/login', '/', '/shifts', '/offers', '/payroll'];
const PRESETS = ['mobile', 'desktop'];
const WINDOW_MS = 61_000;
const REFRESH_BUDGET = 4; // of the server's 5 per window, one in reserve (web/support/live-pacing.ts)

function parseArgs(argv) {
  const out = { pages: ALL_PAGES, runs: 5, presets: PRESETS, signIn: false, port: 9333 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--base') out.base = next().replace(/\/$/, '');
    else if (a === '--pages') out.pages = next().split(',').map((p) => p.trim()).filter(Boolean);
    else if (a === '--runs') out.runs = Number(next());
    else if (a === '--presets') out.presets = next().split(',');
    else if (a === '--out') out.out = path.resolve(next());
    else if (a === '--lighthouse') out.lighthouse = path.resolve(next());
    else if (a === '--port') out.port = Number(next());
    else if (a === '--sign-in') out.signIn = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!out.base || !out.out || !out.lighthouse) throw new Error('--base, --out and --lighthouse are required');
  if (!Number.isInteger(out.runs) || out.runs < 1) throw new Error('--runs must be a positive integer');
  return out;
}

const slug = (page) => (page === '/' ? 'dashboard' : page.replace(/^\//, '').replace(/[^a-z0-9]+/gi, '-'));
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];

function runLighthouse(cli, url, port, preset, outBase) {
  const args = [
    cli, url, `--port=${port}`, '--only-categories=performance', '--disable-storage-reset',
    '--output=json', '--output=html', `--output-path=${outBase}`, '--quiet',
    ...(preset === 'desktop' ? ['--preset=desktop'] : []),
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`lighthouse exited ${code} for ${url} (${preset})`))));
  });
}

function readResult(file) {
  const lhr = JSON.parse(readFileSync(file, 'utf8'));
  const audit = (id) => lhr.audits[id]?.numericValue ?? null;
  return {
    finalUrl: lhr.finalDisplayedUrl ?? lhr.finalUrl,
    score: Math.round((lhr.categories.performance.score ?? 0) * 100),
    fcpMs: audit('first-contentful-paint'),
    lcpMs: audit('largest-contentful-paint'),
    tbtMs: audit('total-blocking-time'),
    cls: audit('cumulative-layout-shift'),
    speedIndexMs: audit('speed-index'),
    runtimeError: lhr.runtimeError?.code ?? null,
    warnings: lhr.runWarnings ?? [],
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { chromium } = await import('playwright-core');
  mkdirSync(opts.out, { recursive: true });
  const profile = mkdtempSync(path.join(tmpdir(), 'crewflow-lh-'));
  const context = await chromium.launchPersistentContext(profile, {
    headless: true,
    args: [`--remote-debugging-port=${opts.port}`],
    viewport: null,
  });
  const refreshCalls = [];
  context.on('request', (request) => {
    if (request.method() === 'POST' && /\/rest\/v1\/auth\/refresh$/.test(new URL(request.url()).pathname)) refreshCalls.push(Date.now());
  });
  // A full page load bootstraps through /auth/refresh (once in a production build; count two to be safe).
  const paceRefresh = async (upcoming = 2) => {
    for (;;) {
      const now = Date.now();
      while (refreshCalls.length && now - refreshCalls[0] >= WINDOW_MS) refreshCalls.shift();
      if (refreshCalls.length + upcoming <= REFRESH_BUDGET) return;
      await new Promise((r) => setTimeout(r, WINDOW_MS - (now - refreshCalls[0]) + 250));
    }
  };
  const page = context.pages()[0] ?? (await context.newPage());
  const cdp = await context.newCDPSession(page);
  const results = [];
  let signedIn = false;
  try {
    for (const target of opts.pages) {
      if (target !== '/login' && opts.signIn && !signedIn) {
        const email = process.env.E2E_SEED_EMAIL;
        const password = process.env.E2E_SEED_PASSWORD;
        if (!email || !password) throw new Error('--sign-in needs E2E_SEED_EMAIL and E2E_SEED_PASSWORD');
        await paceRefresh();
        await page.goto(`${opts.base}/login`);
        await page.getByRole('button', { name: 'Continue with email' }).click();
        await page.getByLabel('Email').fill(email);
        await page.getByRole('button', { name: 'Continue', exact: true }).click();
        await page.getByLabel('Password', { exact: true }).fill(password);
        await page.getByRole('button', { name: 'Sign in', exact: true }).click();
        await page.waitForURL(`${opts.base}/`, { timeout: 30_000 });
        await page.locator('.sidebar-nav').first().waitFor({ state: 'visible', timeout: 30_000 });
        await page.goto('about:blank');
        signedIn = true;
      }
      for (const preset of opts.presets) {
        const dir = path.join(opts.out, preset);
        mkdirSync(dir, { recursive: true });
        const runs = [];
        for (let run = 1; run <= opts.runs; run++) {
          await cdp.send('Network.clearBrowserCache');
          await paceRefresh();
          const base = path.join(dir, `${slug(target)}-${run}`);
          await runLighthouse(opts.lighthouse, `${opts.base}${target}`, opts.port, preset, base);
          runs.push({ run, ...readResult(`${base}.report.json`) });
        }
        const valid = runs.filter((r) => !r.runtimeError);
        const scores = valid.map((r) => r.score);
        const pick = valid.find((r) => r.score === median(scores)) ?? runs[0];
        // A signed-in page that landed on /login measured the sign-in page, not the page: say so instead of reporting it.
        const redirectedToLogin = target !== '/login' && new URL(pick.finalUrl).pathname === '/login';
        results.push({ page: target, preset, median: pick, runs, redirectedToLogin });
        console.log(`[lighthouse] ${preset} ${target}: score ${pick.score}, LCP ${Math.round(pick.lcpMs)} ms, TBT ${Math.round(pick.tbtMs)} ms, CLS ${pick.cls?.toFixed(3)}${redirectedToLogin ? ' (REDIRECTED TO /login)' : ''}`);
      }
    }
  } finally {
    await context.close();
  }

  const lighthouseVersion = JSON.parse(readFileSync(path.join(path.dirname(opts.lighthouse), '..', 'package.json'), 'utf8')).version;
  const summary = { base: opts.base, lighthouseVersion, runsPerPage: opts.runs, measuredAt: new Date().toISOString(), results };
  writeFileSync(path.join(opts.out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  const lines = [
    `Lighthouse ${lighthouseVersion}, performance only, median of ${opts.runs} runs (by score), empty HTTP cache each run.`,
    '',
    '| page | preset | score | LCP ms | TBT ms | CLS | FCP ms | Speed Index ms |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...results.map(({ page: p, preset, median: m, redirectedToLogin }) =>
      `| ${p}${redirectedToLogin ? ' (landed on /login!)' : ''} | ${preset} | ${m.score} | ${Math.round(m.lcpMs)} | ${Math.round(m.tbtMs)} | ${m.cls?.toFixed(3)} | ${Math.round(m.fcpMs)} | ${Math.round(m.speedIndexMs)} |`),
  ];
  writeFileSync(path.join(opts.out, 'summary.md'), `${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
  if (results.some((r) => r.redirectedToLogin)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
