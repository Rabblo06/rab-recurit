/**
 * R3 (REFERENCES.md topic 2, (a)1), through the whole app: real PostgreSQL, real Redis, the real guard and gateway, a
 * real booted app on an ephemeral port, and the HTTP-first shutdown wired exactly as main.ts wires it
 * (`closeStreams: registry.drainStreams`). Proves:
 *  - on SIGTERM the open realtime streams end one batch at a time, spread over time, not all in one instant;
 *  - every one of them receives the `: reconnect` comment as its last bytes (a planned close, not a cut connection);
 *  - the shutdown then completes as before (the app closes, the signal is re-raised, nothing exits 1);
 *  - a new connection during the shutdown is refused at the listener, never served a stream.
 *
 * `REALTIME_ENABLED` is set BEFORE ANY import (see realtime-gateway.integration.spec.ts for why that is load-bearing).
 */
process.env.REALTIME_ENABLED = 'true';
process.env.REALTIME_HEARTBEAT_INTERVAL_MS = '5000';
process.env.REALTIME_MAX_CONNECTIONS_PER_USER = '2';

import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DataSource } from 'typeorm';

import { AppModule } from '../../app.module';
import { PasswordHashingService } from '../../engine/core-modules/auth/services/password-hashing.service';
import { TenantContextService } from '../../engine/core-modules/tenant/tenant-context.service';
import { RealtimeConnectionRegistryService } from '../../engine/core-modules/realtime/realtime-connection-registry.service';
import { RealtimeGatewaySubscriberProvider } from '../../engine/core-modules/realtime/realtime-gateway-subscriber.provider';
import { HttpFirstShutdown, installHttpFirstShutdown, STREAM_CLOSE_DEADLINE_MARGIN_MS } from '../../engine/utils/http-first-shutdown';
import { STREAM_CLOSE_INTERVAL_MS } from '../../engine/utils/staggered-stream-close';
import { createAdminDataSource } from './helpers/admin-datasource';
import { TestIdentityFactory } from './helpers/test-identities';
import { applyGlobalValidationPipe } from '../../engine/utils/global-validation-pipe';
import { integrationTestDatabaseReady } from '../../database/typeorm/core/integration-test-database-gate';

const RUN = integrationTestDatabaseReady();
const describeIfDb = RUN ? describe : describe.skip;
jest.setTimeout(120_000);

interface SseStream {
  comments: string[];
  /** Everything received, in order, so "the last bytes" can be checked. */
  raw: () => string;
  statusCode: () => number | undefined;
  endedAt: () => number | undefined;
  error: () => string | undefined;
  close: () => void;
}

function connectSse(port: number, headers: Record<string, string>): SseStream {
  const comments: string[] = [];
  let raw = '';
  let statusCode: number | undefined;
  let endedAt: number | undefined;
  let error: string | undefined;
  let buffer = '';
  const req = http.request({ host: '127.0.0.1', port, path: '/rest/v1/realtime/stream', method: 'GET', headers, agent: false }, (res) => {
    statusCode = res.statusCode;
    res.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      raw += text;
      buffer += text;
      let idx: number;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of frame.split('\n')) if (line.startsWith(':')) comments.push(line.slice(1).trim());
      }
    });
    res.on('end', () => (endedAt ??= Date.now()));
    res.on('close', () => (endedAt ??= Date.now()));
  });
  req.on('error', (e: NodeJS.ErrnoException) => {
    error ??= e.code ?? 'error';
    endedAt ??= Date.now();
  });
  req.end();
  return { comments, raw: () => raw, statusCode: () => statusCode, endedAt: () => endedAt, error: () => error, close: () => req.destroy() };
}

async function waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describeIfDb('realtime gateway — R3: streams end in staggered batches on shutdown (integration)', () => {
  let app: INestApplication;
  let port: number;
  let adminDataSource: DataSource;
  let registry: RealtimeConnectionRegistryService;
  let gatewaySubscriber: RealtimeGatewaySubscriberProvider;
  let factory: TestIdentityFactory;
  let handle: HttpFirstShutdown;
  let closed = false;
  const reraise = jest.fn();
  const exit = jest.fn();
  const logLines: string[] = [];
  const streams: SseStream[] = [];
  const DRAIN_MS = 10_000;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = applyGlobalValidationPipe(moduleRef.createNestApplication());
    registry = app.get(RealtimeConnectionRegistryService);
    // Exactly as main.ts: installed before listen(), the realtime registry's drain as the stream closer.
    handle = installHttpFirstShutdown(app, {
      listen: false,
      reraise,
      exit,
      log: (line) => logLines.push(line),
      drainMs: DRAIN_MS,
      closeStreams: (budgetMs) => registry.drainStreams(budgetMs),
    });
    await app.listen(0, '127.0.0.1');
    port = (app.getHttpServer().address() as AddressInfo).port;

    gatewaySubscriber = app.get(RealtimeGatewaySubscriberProvider);
    adminDataSource = createAdminDataSource();
    await adminDataSource.initialize();
    factory = new TestIdentityFactory({
      app,
      dataSource: app.get(DataSource),
      adminDataSource,
      tenantContext: app.get(TenantContextService),
      passwordHashing: app.get(PasswordHashingService),
    });
  });

  afterAll(async () => {
    for (const s of streams) s.close();
    if (app && !closed) await app.close();
    if (adminDataSource?.isInitialized) await adminDataSource.destroy();
  });

  it('SIGTERM ends the open streams one batch at a time, each with a final `: reconnect`, then the app closes as before', async () => {
    const org = await factory.createOrganisation();
    const managers = [await factory.createInternalManager(org, { label: 'rtr3-a' }), await factory.createInternalManager(org, { label: 'rtr3-b' })];
    const tokens = [await factory.login(managers[0]!), await factory.login(managers[1]!)];
    await waitFor(() => gatewaySubscriber.subscriber.linkUp, 10_000, 'the gateway subscriber link');

    // Four streams (two per user, the per-user cap): ⌈4/10⌉ = 1 per batch, so they end about 500 ms apart.
    for (const token of [...tokens, ...tokens]) streams.push(connectSse(port, { Authorization: `Bearer ${token}` }));
    await waitFor(() => streams.every((s) => s.comments.includes('connected')), 10_000, 'all four streams connected');
    expect(registry.size).toBe(4);

    const t0 = Date.now();
    const done = handle.shutdown('SIGTERM');
    expect(registry.draining).toBe(true);

    // A new connection during the shutdown meets the closed listener: no stream can open on a draining instance.
    const late = connectSse(port, { Authorization: `Bearer ${tokens[0]}` });
    await waitFor(() => late.endedAt() !== undefined, 5_000, 'the late connection to be refused');
    expect(late.error()).toBe('ECONNREFUSED');
    expect(late.comments).toEqual([]);

    await done;
    closed = true;
    await waitFor(() => streams.every((s) => s.endedAt() !== undefined), 5_000, 'every stream to end');

    for (const stream of streams) {
      expect(stream.statusCode()).toBe(200);
      expect(stream.comments[stream.comments.length - 1]).toBe('reconnect'); // a planned close, the last thing written
      expect(stream.raw().endsWith(': reconnect\n\n')).toBe(true);
    }
    const ends = streams.map((s) => s.endedAt()! - t0).sort((a, b) => a - b);
    // Spread over time, not one instant: three gaps of 500 ms (timer slack only adds to it).
    expect(ends[3]! - ends[0]!).toBeGreaterThanOrEqual(3 * STREAM_CLOSE_INTERVAL_MS - 100);
    for (let i = 1; i < ends.length; i++) expect(ends[i]! - ends[i - 1]!).toBeGreaterThanOrEqual(STREAM_CLOSE_INTERVAL_MS - 100);
    // ...and well inside the drain budget: the shutdown did not wait for the whole drain.
    expect(ends[3]!).toBeLessThan(DRAIN_MS - STREAM_CLOSE_DEADLINE_MARGIN_MS);

    expect(registry.size).toBe(0);
    expect(logLines.join('\n')).toMatch(/realtime streams: closed in staggered batches/);
    expect(reraise).toHaveBeenCalledWith('SIGTERM');
    expect(exit).not.toHaveBeenCalled();
  });
});
