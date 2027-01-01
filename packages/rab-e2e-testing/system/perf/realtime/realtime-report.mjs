// Phase D-2: renders realtime-experiment.mjs's JSON as Markdown (the job summary and the artifact).
//   node realtime-report.mjs <results.json> [<out.md>]
import { readFileSync, writeFileSync } from 'node:fs';

const [inFile, outFile] = process.argv.slice(2);
const r = JSON.parse(readFileSync(inFile, 'utf8'));
const P = ['web', 'android', 'iphone'];
const q = (x) => (x && x.n ? `${x.p50} / ${x.p95} / ${x.p99} / ${x.max} (n=${x.n})` : 'none');
const lines = [];
const out = (s = '') => lines.push(s);

out('# D-2 realtime experiment');
out();
out(`Commit \`${r.meta?.commit ?? '?'}\`, ${r.meta?.startedAt ?? ''} to ${r.meta?.finishedAt ?? '(unfinished)'}; runner ${r.meta?.runner?.cpus} CPUs, ${r.meta?.runner?.memGb} GB.`);
out(`Clients: web ${r.meta?.clients?.web}, Android ${r.meta?.clients?.android}, iPhone ${r.meta?.clients?.iphone}; events ${r.meta?.eventRatePerS}/s staff + ${r.meta?.adminEventRatePerS}/s console (each console event fans out to every web stream). API boot ${JSON.stringify(r.meta?.apiBootMs)} ms.`);
if (r.error) out(`\n**The run FAILED:** ${r.error}`);
out();
out('## Delivery delay by publish interval (ms: p50 / p95 / p99 / max)');
out();
out('`wake` = the production path: an outbox row plus the after-commit wake (console events: a real `PUT /navigation-layout`; staff events: the row plus the wake job built by the API\'s own compiled code). `sweep` = an outbox row with no wake (what a lost wake leaves to the interval). Delay = client receive time minus the outbox row\'s created_at.');
out();
out('| interval | path | web | Android | iPhone | delivered | publish status |');
out('|---|---|---|---|---|---|---|');
for (const i of r.intervals ?? []) {
  for (const k of ['wake', 'sweep']) {
    const d = i[k];
    if (!d) continue;
    out(`| ${i.interval} s | ${k} | ${q(d.deliveryDelayMs?.web)} | ${q(d.deliveryDelayMs?.android)} | ${q(d.deliveryDelayMs?.iphone)} | ${d.delivered}/${d.expectedDeliveries} (${d.deliveredPct ?? '-'} %) | ${JSON.stringify(d.publishStatuses)} |`);
  }
}
out();
out('Publish runs seen during the sweep phase (the Worker\'s lastRealtimeOutboxPublishAt stamp, sampled every 250 ms):');
out();
for (const i of r.intervals ?? []) if (i.sweep?.publishRuns) out(`- ${i.interval} s: ${i.sweep.publishRuns.runsSeen} runs, gap between runs ms ${q(i.sweep.publishRuns.gapMs)}`);
out();
out('Save-to-receive (wake path, from the moment the PUT was sent):');
out();
out('| interval | web | Android | iPhone | PUT latency |');
out('|---|---|---|---|---|');
for (const i of r.intervals ?? []) if (i.wake?.saveToReceiveMs) out(`| ${i.interval} s | ${q(i.wake.saveToReceiveMs.web)} | ${q(i.wake.saveToReceiveMs.android)} | ${q(i.wake.saveToReceiveMs.iphone)} | ${q(i.wake.publishMs)} |`);
out();
out('## Load by interval');
out();
out('| interval | phase | DB xact/s | DB rows read/s | Redis cmd/s | API A CPU % / RSS MB | API B CPU % / RSS MB | Worker CPU % / RSS MB | harness loop p99 ms |');
out('|---|---|---|---|---|---|---|---|---|');
const pc = (x) => (x ? `${x.cpuPct} / ${x.rssMb}` : '-');
for (const i of r.intervals ?? []) {
  for (const [k, v] of [['no streams', i.baselineNoStreams], ['connect burst', i.connectBurst], ['streams idle', i.idleWithStreams], ['wake', i.wake?.load], ['sweep', i.sweep?.load]]) {
    if (!v) continue;
    const loop = k === 'streams idle' ? i.idleWithStreams?.harnessLoopDelayMs : k === 'wake' ? i.wake?.harnessLoopDelayMs : k === 'sweep' ? i.sweep?.harnessLoopDelayMs : null;
    out(`| ${i.interval} s | ${k} | ${v.dbXactPerS ?? '-'} | ${v.dbRowsReadPerS ?? '-'} | ${v.redisCmdPerS ?? '-'} | ${pc(v.proc?.['api-a'])} | ${pc(v.proc?.['api-b'])} | ${pc(v.proc?.worker)} | ${loop?.p99 ?? '-'} |`);
  }
  if (i.connectBurst) out(`| ${i.interval} s | (all connected in ${i.connectBurst.allConnectedMs} ms; statuses ${JSON.stringify(i.connectBurst.statuses)}) | | | | | | | |`);
}
out();
out('## Reconnect storms');
for (const s of r.storms ?? []) {
  out();
  out(`### ${s.storm}`);
  out();
  out(`Marks (s after the trigger): ${JSON.stringify(s.marks)}. Peak ${s.peakAttemptsPerS} stream attempts/s (all clients).`);
  out();
  out('| client | dropped | drop causes | attempts (per client) | peak attempts/s | responses | back after trigger ms p50/p95/p99/max | back after ready ms p50/p95/p99/max | not back | reconciles (peak/s) |');
  out('|---|---|---|---|---|---|---|---|---|---|');
  for (const p of P) {
    const x = s.perPlatform?.[p];
    if (!x) continue;
    out(`| ${p} | ${x.dropped}/${x.clients} | ${JSON.stringify(x.dropCauses)} | ${x.attempts} (${x.attemptsPerClient}) | ${x.peakAttemptsPerS} | ${JSON.stringify(x.statuses)} | ${q(x.reconnectedMsFromT0)} | ${q(x.reconnectedMsFromReady)} | ${x.notReconnected} | ${x.reconciles} (${x.peakReconcilesPerS}) |`);
  }
  out();
  out(`Attempts per second from the trigger: ${(s.attemptsPerSecond ?? []).join(' ')}`);
  if (s.delivery) out(`\nDelivery during the storm window: ${s.delivery.delivered}/${s.delivery.expectedDeliveries} to streams that stayed up; delay ${q(s.delivery.deliveryDelayAllMs)}.`);
  if (s.load) out(`Load: DB ${s.load.dbXactPerS} xact/s, Redis ${s.load.redisCmdPerS} cmd/s, API A ${pc(s.load.proc?.['api-a'])}, API B ${pc(s.load.proc?.['api-b'])}.`);
}
if (r.tokenExpiry) {
  const t = r.tokenExpiry;
  out();
  out('## Access-token expiry (R2 / F9 make-before-break on the staff-app streams)');
  out();
  out(`Window ${Math.round((t.attemptsPerSecond ?? []).length)} s. Counters in the window: ${JSON.stringify(t.counters)}.`);
  out();
  out('| client | dropped | drop causes | attempts | responses |');
  out('|---|---|---|---|---|');
  for (const p of P) {
    const x = t.perPlatform?.[p];
    if (x) out(`| ${p} | ${x.dropped}/${x.clients} | ${JSON.stringify(x.dropCauses)} | ${x.attempts} | ${JSON.stringify(x.statuses)} |`);
  }
  if (t.delivery) out(`\nDelivery in the window: ${t.delivery.delivered}/${t.delivery.expectedDeliveries} (${t.delivery.deliveredPct} %); delay ${q(t.delivery.deliveryDelayAllMs)}.`);
}
out();
out(`Counters: ${JSON.stringify(r.counters)}`);
out(`Non-200 stream answers (samples): ${JSON.stringify(r.statusSamples ?? {})}`);
out(`Proxy: ${JSON.stringify(r.proxy)}`);
if (r.notes?.length) out(`Notes: ${r.notes.join('; ')}`);
const md = lines.join('\n') + '\n';
if (outFile) writeFileSync(outFile, md);
process.stdout.write(md);
