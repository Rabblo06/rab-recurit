import { HttpException, HttpStatus, MessageEvent } from '@nestjs/common';

import { SecurityVersionVector } from '../auth/services/security-version.service';
import { RealtimeConnectionRegistryService } from './realtime-connection-registry.service';
import {
  REALTIME_CAP_RETRY_AFTER_SECONDS,
  REALTIME_LINK_DOWN_RETRY_AFTER_SECONDS,
  REALTIME_SHUTDOWN_COMMENT,
  REALTIME_SHUTDOWN_RETRY_AFTER_SECONDS,
  RealtimeGatewayController,
  realtimeKeepaliveMs,
} from './realtime-gateway.controller';
import { realtimeUserChannel } from './realtime-envelope';
import { RealtimeLinkDownError, RealtimeLinkLostListener, RealtimeMessageHandler } from './realtime-subscriber';

const VECTOR: SecurityVersionVector = { sessionVersion: 1, userVersion: 1, rolePermissionVersion: 1, workspaceMembershipVersion: 1, platformAdminVersion: 1, organisationVersion: 1, permissionOverrideFingerprint: '0-0', roleWideCatalogueFingerprint: '0-0' };

/** The gateway's view of `RealtimeSubscriber` (R1: link state, generation, once-per-loss listeners), driven by the test. */
function fakeLinkSubscriber() {
  const listeners = new Set<RealtimeLinkLostListener>();
  const handlers = new Map<string, Set<RealtimeMessageHandler>>();
  const fake = {
    linkUp: true,
    linkGeneration: 0,
    listenerCount: () => listeners.size,
    subscribe: jest.fn(async (channel: string, handler: RealtimeMessageHandler): Promise<void> => {
      if (!fake.linkUp) throw new RealtimeLinkDownError();
      handlers.set(channel, (handlers.get(channel) ?? new Set()).add(handler));
    }),
    unsubscribe: jest.fn(async (channel: string, handler: RealtimeMessageHandler): Promise<void> => {
      handlers.get(channel)?.delete(handler);
    }),
    onceLinkLost: jest.fn((listener: RealtimeLinkLostListener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    /** What RealtimeSubscriber does on a loss: down, next generation, every handler dropped, every listener once. */
    loseLink: () => {
      fake.linkUp = false;
      fake.linkGeneration += 1;
      handlers.clear();
      const fired = [...listeners];
      listeners.clear();
      for (const listener of fired) listener('connection_closed');
    },
    restoreLink: () => {
      fake.linkUp = true;
    },
    deliver: (channel: string, envelope: Record<string, unknown>) => {
      for (const handler of handlers.get(channel) ?? []) handler(envelope as never, channel);
    },
  };
  return fake;
}

function controllerWith(env: Record<string, unknown>, registry: Partial<RealtimeConnectionRegistryService> = new RealtimeConnectionRegistryService(), accessTokenService: unknown = {}) {
  const tenantContext = { runInTenantContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => unknown) => fn({})) };
  const securityVersion = { readVector: jest.fn(async () => VECTOR) };
  const sessionValidity = { assertActiveReadOnly: jest.fn(async () => undefined) };
  const subscriber = fakeLinkSubscriber();
  const controller = new RealtimeGatewayController(
    { get: (key: string) => env[key] } as any,
    tenantContext as any,
    securityVersion as any,
    sessionValidity as any,
    accessTokenService as any,
    registry as any,
    { subscriber } as any,
  );
  return { controller, registry, subscriber, sessionValidity };
}

function requestFor(userId = 'u-1', organisationId = 'o-1') {
  const headers: Record<string, string> = {};
  return {
    authContext: { userId, organisationId, workspaceId: null, sessionId: 's-1', role: '' },
    cookies: {},
    headers: {},
    res: { setHeader: (name: string, value: string) => (headers[name.toLowerCase()] = value) },
    sentHeaders: headers,
  } as any;
}

const ENABLED = { REALTIME_ENABLED: true, REALTIME_MAX_CONNECTIONS_PER_USER: 2, NODE_ENV: 'test', REALTIME_HEARTBEAT_INTERVAL_MS: 30_000 };

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe('RealtimeGatewayController.stream', () => {
  afterEach(() => jest.useRealTimers());

  it('answers 204 when real-time is disabled — never a 200 stream that ends immediately (reconnect-loop regression)', () => {
    const registry = { countForUser: jest.fn(() => 0), register: jest.fn(), unregister: jest.fn() };
    const { controller } = controllerWith({ REALTIME_ENABLED: false }, registry as any);
    let thrown: unknown;
    try {
      controller.stream(requestFor());
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HttpException);
    expect((thrown as HttpException).getStatus()).toBe(HttpStatus.NO_CONTENT);
    expect(registry.register).not.toHaveBeenCalled();
  });

  it('still opens a stream when real-time is enabled', () => {
    const { controller } = controllerWith(ENABLED);
    expect(() => controller.stream(requestFor())).not.toThrow();
  });

  it('PR 7 (#509 review L4): a platform admin’s stream ends at the next heartbeat after the identity assertion’s exp, even when the access token lives longer', async () => {
    jest.useFakeTimers({ now: 0 });
    const accessTokens = { verify: jest.fn(() => ({ exp: 3_600 })) }; // the access token is valid for an hour
    const { controller } = controllerWith({ ...ENABLED, REALTIME_HEARTBEAT_INTERVAL_MS: 1_000 }, new RealtimeConnectionRegistryService(), accessTokens);
    const base = requestFor('u-admin');
    const admin = { ...base, headers: { authorization: 'Bearer test-token' }, authContext: { ...base.authContext, adminIdentityAssertion: 'verified', adminIdentityAssertionExpiresAtMs: 2_500 } };
    let completedAt: number | undefined;
    const sub = controller.stream(admin as any).subscribe({ complete: () => (completedAt = Date.now()) });
    await flush();
    await jest.advanceTimersByTimeAsync(2_000); // heartbeats at 1 s and 2 s: the assertion is still valid
    expect(completedAt).toBeUndefined();
    await jest.advanceTimersByTimeAsync(1_000); // the heartbeat at 3 s sees the assertion has expired
    expect(completedAt).toBe(3_000);
    sub.unsubscribe();
  });

  describe('C1b — per-user cap is a 429 + Retry-After BEFORE the stream opens', () => {
    it('refuses the (cap+1)th connection synchronously with 429 and Retry-After — not a 200 stream that completes at once', () => {
      const { controller, registry } = controllerWith(ENABLED);
      const subs = [controller.stream(requestFor()).subscribe(), controller.stream(requestFor()).subscribe()];
      expect((registry as RealtimeConnectionRegistryService).countForUser('u-1')).toBe(2);

      const req = requestFor();
      let thrown: unknown;
      try {
        controller.stream(req);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(HttpException);
      expect((thrown as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect((thrown as HttpException).getResponse()).toMatchObject({ code: 'REALTIME_CONNECTION_LIMIT' });
      expect(req.sentHeaders['retry-after']).toBe(String(REALTIME_CAP_RETRY_AFTER_SECONDS));
      subs.forEach((s) => s.unsubscribe());
    });

    it('the slot is reserved at subscribe time, so two handlers that passed the check in the same tick cannot both stream (the second errors 429)', () => {
      const { controller, registry } = controllerWith({ ...ENABLED, REALTIME_MAX_CONNECTIONS_PER_USER: 1 });
      const a = controller.stream(requestFor());
      const b = controller.stream(requestFor()); // both handlers ran before either stream was subscribed
      const subA = a.subscribe();
      let bError: unknown;
      const subB = b.subscribe({ error: (e) => (bError = e) });
      expect((bError as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect((registry as RealtimeConnectionRegistryService).countForUser('u-1')).toBe(1);
      subA.unsubscribe();
      subB.unsubscribe();
      expect((registry as RealtimeConnectionRegistryService).countForUser('u-1')).toBe(0);
    });

    it('a closed connection frees its slot for the next one', () => {
      const { controller } = controllerWith({ ...ENABLED, REALTIME_MAX_CONNECTIONS_PER_USER: 1 });
      controller.stream(requestFor()).subscribe().unsubscribe();
      expect(() => controller.stream(requestFor()).subscribe().unsubscribe()).not.toThrow();
    });

    it('the cap is per user: another user is unaffected', () => {
      const { controller } = controllerWith({ ...ENABLED, REALTIME_MAX_CONNECTIONS_PER_USER: 1 });
      const sub = controller.stream(requestFor('u-1')).subscribe();
      expect(() => controller.stream(requestFor('u-2'))).not.toThrow();
      sub.unsubscribe();
    });
  });

  describe('C1 review F7 — an instance-wide stream cap, before the per-user cap', () => {
    const INSTANCE = { ...ENABLED, REALTIME_MAX_CONNECTIONS_PER_USER: 3, REALTIME_MAX_CONNECTIONS_PER_INSTANCE: 2 };

    it('many different users cannot open more than the instance cap on one API process: 429 + Retry-After, nothing registered', () => {
      const { controller, registry } = controllerWith(INSTANCE);
      const subs = [controller.stream(requestFor('u-1')).subscribe(), controller.stream(requestFor('u-2')).subscribe()];
      const req = requestFor('u-3'); // a fresh user, far below their own per-user cap
      let thrown: unknown;
      try {
        controller.stream(req);
      } catch (error) {
        thrown = error;
      }
      expect((thrown as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect((thrown as HttpException).getResponse()).toMatchObject({ code: 'REALTIME_INSTANCE_LIMIT' });
      expect(req.sentHeaders['retry-after']).toBe(String(REALTIME_CAP_RETRY_AFTER_SECONDS));
      expect((registry as RealtimeConnectionRegistryService).size).toBe(2);
      expect((registry as RealtimeConnectionRegistryService).countForUser('u-3')).toBe(0);
      subs.forEach((s) => s.unsubscribe());
    });

    it('re-checked at subscribe time: two handlers that passed in the same tick cannot both take the last instance slot', () => {
      const { controller, registry } = controllerWith({ ...INSTANCE, REALTIME_MAX_CONNECTIONS_PER_INSTANCE: 1 });
      const a = controller.stream(requestFor('u-1'));
      const b = controller.stream(requestFor('u-2'));
      const subA = a.subscribe();
      let bError: unknown;
      const subB = b.subscribe({ error: (e) => (bError = e) });
      expect((bError as HttpException).getResponse()).toMatchObject({ code: 'REALTIME_INSTANCE_LIMIT' });
      expect((registry as RealtimeConnectionRegistryService).size).toBe(1);
      subA.unsubscribe();
      subB.unsubscribe();
      expect((registry as RealtimeConnectionRegistryService).size).toBe(0);
    });

    it('a closed stream frees its instance slot; the per-user cap still applies below the instance cap', () => {
      const { controller } = controllerWith({ ...INSTANCE, REALTIME_MAX_CONNECTIONS_PER_USER: 1, REALTIME_MAX_CONNECTIONS_PER_INSTANCE: 5 });
      controller.stream(requestFor('u-1')).subscribe().unsubscribe();
      const sub = controller.stream(requestFor('u-1')).subscribe();
      let thrown: unknown;
      try {
        controller.stream(requestFor('u-1'));
      } catch (error) {
        thrown = error;
      }
      expect((thrown as HttpException).getResponse()).toMatchObject({ code: 'REALTIME_CONNECTION_LIMIT' });
      sub.unsubscribe();
    });
  });

  describe('C1 review F7 — one organisation cannot take the whole instance pool', () => {
    const SHARE = { ...ENABLED, REALTIME_MAX_CONNECTIONS_PER_USER: 3, REALTIME_MAX_CONNECTIONS_PER_INSTANCE: 4, REALTIME_MAX_CONNECTIONS_PER_ORGANISATION: 2 };
    const thrownBy = (fn: () => unknown): unknown => {
      try {
        fn();
      } catch (error) {
        return error;
      }
      return undefined;
    };

    it('organisation A at its share is refused (429 + Retry-After) and cannot block organisation B', () => {
      const { controller, registry } = controllerWith(SHARE);
      const subs = [controller.stream(requestFor('a-1', 'org-a')).subscribe(), controller.stream(requestFor('a-2', 'org-a')).subscribe()];
      const req = requestFor('a-3', 'org-a'); // a fresh account of A, below its own per-user cap, with room left on the instance
      const refused = thrownBy(() => controller.stream(req));
      expect((refused as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect((refused as HttpException).getResponse()).toMatchObject({ code: 'REALTIME_ORGANISATION_LIMIT' });
      expect(req.sentHeaders['retry-after']).toBe(String(REALTIME_CAP_RETRY_AFTER_SECONDS));
      expect((registry as RealtimeConnectionRegistryService).countForOrganisation('org-a')).toBe(2);
      // Organisation B still gets the rest of the pool.
      subs.push(controller.stream(requestFor('b-1', 'org-b')).subscribe(), controller.stream(requestFor('b-2', 'org-b')).subscribe());
      expect((registry as RealtimeConnectionRegistryService).countForOrganisation('org-b')).toBe(2);
      expect((registry as RealtimeConnectionRegistryService).size).toBe(4);
      subs.forEach((s) => s.unsubscribe());
    });

    it('re-checked at subscribe time: two handlers of one organisation in the same tick cannot both take its last slot', () => {
      const { controller, registry } = controllerWith({ ...SHARE, REALTIME_MAX_CONNECTIONS_PER_ORGANISATION: 1 });
      const a = controller.stream(requestFor('a-1', 'org-a'));
      const b = controller.stream(requestFor('a-2', 'org-a'));
      const subA = a.subscribe();
      let bError: unknown;
      const subB = b.subscribe({ error: (e) => (bError = e) });
      expect((bError as HttpException).getResponse()).toMatchObject({ code: 'REALTIME_ORGANISATION_LIMIT' });
      expect((registry as RealtimeConnectionRegistryService).countForOrganisation('org-a')).toBe(1);
      subA.unsubscribe();
      subB.unsubscribe();
    });

    it('an organisation share above the instance cap is clamped to the instance cap', () => {
      const { controller } = controllerWith({ ...SHARE, REALTIME_MAX_CONNECTIONS_PER_INSTANCE: 1, REALTIME_MAX_CONNECTIONS_PER_ORGANISATION: 50 });
      const sub = controller.stream(requestFor('a-1', 'org-a')).subscribe();
      expect((thrownBy(() => controller.stream(requestFor('b-1', 'org-b'))) as HttpException).getResponse()).toMatchObject({ code: 'REALTIME_INSTANCE_LIMIT' });
      sub.unsubscribe();
    });
  });

  describe('C1b — keepalive bytes', () => {
    it('keepalive interval is min(heartbeat, 25 s)', () => {
      expect(realtimeKeepaliveMs(30_000)).toBe(25_000);
      expect(realtimeKeepaliveMs(5_000)).toBe(5_000);
    });

    it('writes a `connected` comment once subscribed, then a `keepalive` comment every interval — comments only, never events', async () => {
      jest.useFakeTimers();
      const { controller } = controllerWith(ENABLED);
      const seen: MessageEvent[] = [];
      const sub = controller.stream(requestFor()).subscribe((m) => seen.push(m));
      await flush();
      expect(seen).toEqual([{ comment: 'connected' }]);

      jest.advanceTimersByTime(25_000);
      await flush();
      expect(seen.filter((m) => m.comment === 'keepalive')).toHaveLength(1);
      jest.advanceTimersByTime(25_000);
      await flush();
      expect(seen.filter((m) => m.comment === 'keepalive')).toHaveLength(2);
      expect(seen.every((m) => m.data === undefined && m.type === undefined)).toBe(true);

      sub.unsubscribe();
      jest.advanceTimersByTime(60_000);
      await flush();
      expect(seen.filter((m) => m.comment === 'keepalive')).toHaveLength(2); // timer cleared on teardown
    });
  });

  describe('R1 — the subscriber loses its Redis link', () => {
    const channel = realtimeUserChannel('test', 'u-1');
    const envelope = (eventId: string) => ({ version: 1, eventId, type: 'offer.sent', organisationId: 'o-1', workspaceId: null, targetUserId: 'u-1', entityId: 'e-1', occurredAt: new Date().toISOString() });
    const thrownBy = (fn: () => unknown): unknown => {
      try {
        fn();
      } catch (error) {
        return error;
      }
      return undefined;
    };

    it('while the link is down a new stream is refused with 503 + Retry-After before it opens; nothing is registered', () => {
      const { controller, registry, subscriber } = controllerWith(ENABLED);
      subscriber.loseLink();
      const req = requestFor();
      const refused = thrownBy(() => controller.stream(req));
      expect(refused).toBeInstanceOf(HttpException);
      expect((refused as HttpException).getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect((refused as HttpException).getResponse()).toMatchObject({ code: 'REALTIME_UNAVAILABLE' });
      expect(req.sentHeaders['retry-after']).toBe(String(REALTIME_LINK_DOWN_RETRY_AFTER_SECONDS));
      expect((registry as RealtimeConnectionRegistryService).size).toBe(0);
      expect(subscriber.subscribe).not.toHaveBeenCalled();
    });

    it('a link lost between the handler and the subscription is a 503 at subscribe time, never an empty 200 stream', () => {
      const { controller, registry, subscriber } = controllerWith(ENABLED);
      const stream = controller.stream(requestFor()); // the handler saw a live link
      subscriber.loseLink();
      let error: unknown;
      stream.subscribe({ error: (e) => (error = e) }).unsubscribe();
      expect((error as HttpException).getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect((registry as RealtimeConnectionRegistryService).size).toBe(0);
    });

    it('every open stream is completed at once on a loss, its slot freed; after recovery only a NEW stream receives events', async () => {
      const { controller, registry, subscriber } = controllerWith(ENABLED);
      const oldSeen: MessageEvent[] = [];
      let oldCompleted = false;
      const oldSub = controller.stream(requestFor()).subscribe({ next: (m) => oldSeen.push(m), complete: () => (oldCompleted = true) });
      const otherSub = controller.stream(requestFor('u-2')).subscribe();
      await flush();
      subscriber.deliver(channel, envelope('before'));
      expect(oldSeen.map((m) => m.id).filter(Boolean)).toEqual(['before']);
      expect((registry as RealtimeConnectionRegistryService).size).toBe(2);

      subscriber.loseLink();
      expect(oldCompleted).toBe(true);
      expect((registry as RealtimeConnectionRegistryService).size).toBe(0);
      expect(subscriber.listenerCount()).toBe(0);

      subscriber.restoreLink();
      const newSeen: MessageEvent[] = [];
      const newSub = controller.stream(requestFor()).subscribe((m) => newSeen.push(m));
      await flush();
      subscriber.deliver(channel, envelope('after'));
      expect(newSeen.map((m) => m.id).filter(Boolean)).toEqual(['after']);
      expect(oldSeen.map((m) => m.id).filter(Boolean)).toEqual(['before']); // the closed stream never hears of it
      [oldSub, otherSub, newSub].forEach((s) => s.unsubscribe());
    });

    it('a keepalive never vouches for a dead subscription: a tick after the link generation changed completes the stream instead', async () => {
      jest.useFakeTimers();
      const { controller, subscriber } = controllerWith(ENABLED);
      const seen: MessageEvent[] = [];
      let completed = false;
      const sub = controller.stream(requestFor()).subscribe({ next: (m) => seen.push(m), complete: () => (completed = true) });
      await flush();
      // A loss whose listener never reached this stream (defence in depth): only the generation moved on.
      subscriber.linkGeneration += 1;
      jest.advanceTimersByTime(25_000);
      await flush();
      expect(completed).toBe(true);
      expect(seen.filter((m) => m.comment === 'keepalive')).toHaveLength(0);
      sub.unsubscribe();
    });

    it('a link lost while the stream is still setting up completes it, with no `connected` comment and no error log', async () => {
      const { controller, subscriber } = controllerWith(ENABLED);
      subscriber.subscribe.mockImplementationOnce(async () => {
        subscriber.loseLink();
        throw new RealtimeLinkDownError();
      });
      const errorLog = jest.spyOn((controller as unknown as { logger: { error: () => void } }).logger, 'error').mockImplementation(() => undefined);
      const seen: MessageEvent[] = [];
      let completed = false;
      controller.stream(requestFor()).subscribe({ next: (m) => seen.push(m), complete: () => (completed = true) });
      await flush();
      expect(completed).toBe(true);
      expect(seen).toEqual([]);
      expect(errorLog).not.toHaveBeenCalled();
    });

    it('after recovery the per-stream security re-check still runs: a session revoked during the outage closes the new stream at its first heartbeat', async () => {
      jest.useFakeTimers();
      const { controller, subscriber, sessionValidity } = controllerWith(ENABLED);
      subscriber.loseLink();
      subscriber.restoreLink();
      const seen: MessageEvent[] = [];
      let completed = false;
      const sub = controller.stream(requestFor()).subscribe({ next: (m) => seen.push(m), complete: () => (completed = true) });
      await flush();
      sessionValidity.assertActiveReadOnly.mockRejectedValue(new Error('session revoked'));
      jest.advanceTimersByTime(30_000);
      await flush();
      expect(completed).toBe(true);
      subscriber.deliver(channel, envelope('late'));
      expect(seen.filter((m) => m.id)).toEqual([]);
      sub.unsubscribe();
    });
  });

  describe('R3 — shutdown drain: streams end in staggered batches, new streams are refused', () => {
    const channel = realtimeUserChannel('test', 'u-1');
    const MANY = { ...ENABLED, REALTIME_MAX_CONNECTIONS_PER_USER: 3, REALTIME_MAX_CONNECTIONS_PER_INSTANCE: 100, REALTIME_MAX_CONNECTIONS_PER_ORGANISATION: 100 };
    const thrownBy = (fn: () => unknown): unknown => {
      try {
        fn();
      } catch (error) {
        return error;
      }
      return undefined;
    };

    it('once the drain has started a new stream is refused with 503 + Retry-After before it opens; nothing is registered', async () => {
      const { controller, registry, subscriber } = controllerWith(ENABLED);
      await (registry as RealtimeConnectionRegistryService).drainStreams(10_000);
      const req = requestFor();
      const refused = thrownBy(() => controller.stream(req));
      expect(refused).toBeInstanceOf(HttpException);
      expect((refused as HttpException).getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect((refused as HttpException).getResponse()).toMatchObject({ code: 'REALTIME_SHUTTING_DOWN' });
      expect(req.sentHeaders['retry-after']).toBe(String(REALTIME_SHUTDOWN_RETRY_AFTER_SECONDS));
      expect((registry as RealtimeConnectionRegistryService).size).toBe(0);
      expect(subscriber.subscribe).not.toHaveBeenCalled();
    });

    it('a drain that starts between the handler and the subscription is a 503 at subscribe time, never a stream opened during the drain', async () => {
      const { controller, registry, subscriber } = controllerWith(ENABLED);
      const stream = controller.stream(requestFor()); // the handler ran before the signal
      await (registry as RealtimeConnectionRegistryService).drainStreams(10_000);
      let error: unknown;
      const seen: MessageEvent[] = [];
      stream.subscribe({ next: (m) => seen.push(m), error: (e) => (error = e) }).unsubscribe();
      await flush();
      expect((error as HttpException).getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      expect((error as HttpException).getResponse()).toMatchObject({ code: 'REALTIME_SHUTTING_DOWN' });
      expect((registry as RealtimeConnectionRegistryService).size).toBe(0);
      expect(subscriber.subscribe).not.toHaveBeenCalled();
      expect(seen).toEqual([]);
    });

    it('a planned close writes the `: reconnect` comment, then completes the stream and runs the usual teardown', async () => {
      const { controller, registry, subscriber } = controllerWith(ENABLED);
      const seen: MessageEvent[] = [];
      let completed = false;
      controller.stream(requestFor()).subscribe({ next: (m) => seen.push(m), complete: () => (completed = true) });
      await flush();
      expect(REALTIME_SHUTDOWN_COMMENT).toBe('reconnect');

      await expect((registry as RealtimeConnectionRegistryService).drainStreams(10_000)).resolves.toEqual({ open: 1, closed: 1, batches: 1 });
      expect(seen).toEqual([{ comment: 'connected' }, { comment: 'reconnect' }]); // the comment is the last thing written
      expect(completed).toBe(true);
      expect((registry as RealtimeConnectionRegistryService).size).toBe(0);
      expect(subscriber.unsubscribe).toHaveBeenCalledWith(channel, expect.any(Function));
      expect(subscriber.listenerCount()).toBe(0); // the link-loss listener went with it
    });

    it('closes ⌈N/10⌉ streams every 500 ms: 25 streams end over 4.5 s, never all in one instant', async () => {
      jest.useFakeTimers({ now: 0 });
      const { controller, registry } = controllerWith(MANY);
      const completedAt: number[] = [];
      const subs = Array.from({ length: 25 }, (_v, i) =>
        controller.stream(requestFor(`u-${i}`)).subscribe({ complete: () => completedAt.push(Date.now()) }),
      );
      await flush();
      expect((registry as RealtimeConnectionRegistryService).size).toBe(25);

      const drained = (registry as RealtimeConnectionRegistryService).drainStreams(14_000);
      expect(completedAt).toHaveLength(3); // ⌈25/10⌉ = 3, at once
      await jest.advanceTimersByTimeAsync(500);
      expect(completedAt).toHaveLength(6);
      await jest.advanceTimersByTimeAsync(3_000);
      expect(completedAt).toHaveLength(24); // t = 3.5 s: eight batches of 3
      await jest.advanceTimersByTimeAsync(500);
      expect(completedAt).toHaveLength(25); // t = 4 s: the ninth batch holds the last one (25 = 8 × 3 + 1)
      await expect(drained).resolves.toEqual({ open: 25, closed: 25, batches: 9 });
      expect(new Set(completedAt).size).toBe(9);
      expect((registry as RealtimeConnectionRegistryService).size).toBe(0);
      subs.forEach((s) => s.unsubscribe());
    });

    it('a stream waiting for its batch is exactly as strict as before: the heartbeat still closes it at the mobile JWT expiry (R2)', async () => {
      jest.useFakeTimers({ now: 0 });
      const accessTokens = { verify: jest.fn(() => ({ exp: 31 })) }; // the mobile access token expires at t = 31 s
      const { controller, registry } = controllerWith({ ...MANY, REALTIME_HEARTBEAT_INTERVAL_MS: 1_000 }, new RealtimeConnectionRegistryService(), accessTokens);
      // 18 older streams first, so the mobile one is the newest: last in line, in the tenth batch (19 streams, 2 per batch).
      const others = Array.from({ length: 18 }, (_v, i) => controller.stream(requestFor(`u-${i}`)).subscribe());
      const mobile = { ...requestFor('u-mobile'), headers: { authorization: 'Bearer test-token' } };
      const seen: MessageEvent[] = [];
      let completedAt: number | undefined;
      controller.stream(mobile as any).subscribe({ next: (m) => seen.push(m), complete: () => (completedAt = Date.now()) });
      await flush();
      expect(accessTokens.verify).toHaveBeenCalledWith('test-token');
      await jest.advanceTimersByTimeAsync(30_000); // still valid: the heartbeat keeps it open
      expect(completedAt).toBeUndefined();

      // The drain starts at t = 30 s; this stream's batch would only come at t = 34.5 s.
      const drained = (registry as RealtimeConnectionRegistryService).drainStreams(14_000);
      await jest.advanceTimersByTimeAsync(1_000); // the heartbeat at t = 31 s sees exp
      expect(completedAt).toBe(31_000);
      expect(seen.some((m) => m.comment === 'reconnect')).toBe(false); // closed by the expiry check, not by the drain
      await jest.advanceTimersByTimeAsync(5_000);
      await drained;
      others.forEach((s) => s.unsubscribe());
    });

    it('a stream that ended on its own before its batch is not closed again (no second comment, no double teardown)', async () => {
      const { controller, registry, subscriber } = controllerWith(ENABLED);
      const seen: MessageEvent[] = [];
      const sub = controller.stream(requestFor()).subscribe((m) => seen.push(m));
      await flush();
      sub.unsubscribe(); // the client went away
      await expect((registry as RealtimeConnectionRegistryService).drainStreams(10_000)).resolves.toEqual({ open: 0, closed: 0, batches: 0 });
      expect(seen).toEqual([{ comment: 'connected' }]);
      expect(subscriber.unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('a Redis link loss during the drain still completes every remaining stream at once (R1 is unchanged)', async () => {
      jest.useFakeTimers({ now: 0 });
      const { controller, registry, subscriber } = controllerWith(MANY);
      const completed: string[] = [];
      const subs = Array.from({ length: 20 }, (_v, i) => controller.stream(requestFor(`u-${i}`)).subscribe({ complete: () => completed.push(`u-${i}`) }));
      await flush();
      const drained = (registry as RealtimeConnectionRegistryService).drainStreams(14_000);
      expect(completed).toHaveLength(2);
      subscriber.loseLink();
      expect(completed).toHaveLength(20);
      expect((registry as RealtimeConnectionRegistryService).size).toBe(0);
      await jest.advanceTimersByTimeAsync(500);
      await expect(drained).resolves.toEqual({ open: 20, closed: 2, batches: 1 });
      subs.forEach((s) => s.unsubscribe());
    });
  });

  describe('A11 — a session.kill frame closes the matching stream at once and is never forwarded', () => {
    const ORG = '11111111-1111-4111-8111-111111111111';
    const USER = '33333333-3333-4333-8333-333333333333';
    const SESSION = '55555555-5555-4555-8555-555555555555';
    const OTHER_SESSION = '66666666-6666-4666-8666-666666666666';
    const channel = realtimeUserChannel('test', USER);
    const kill = (entityId: string, over: Record<string, unknown> = {}) => ({ version: 1, eventId: `k-${entityId}`, type: 'session.kill', organisationId: ORG, workspaceId: null, targetUserId: USER, entityId, occurredAt: new Date().toISOString(), ...over });
    const event = (eventId: string) => ({ version: 1, eventId, type: 'offer.sent', organisationId: ORG, workspaceId: null, targetUserId: USER, entityId: 'e-1', occurredAt: new Date().toISOString() });
    const open = (controller: RealtimeGatewayController, sessionId = SESSION) => {
      const req = requestFor(USER, ORG);
      req.authContext.sessionId = sessionId;
      const seen: MessageEvent[] = [];
      const state = { completed: false };
      const sub = controller.stream(req).subscribe({ next: (m) => seen.push(m), complete: () => (state.completed = true) });
      return { seen, state, sub };
    };
    const forwarded = (seen: MessageEvent[]) => seen.filter((m) => m.comment === undefined);

    for (const selector of ['all', `session:${SESSION}`, `except:${OTHER_SESSION}`, 'garbled']) {
      it(`selector "${selector}": the stream completes, its slot and subscription are freed, nothing of the frame reaches the client`, async () => {
        const { controller, registry, subscriber } = controllerWith(ENABLED);
        const s = open(controller);
        await flush();
        subscriber.deliver(channel, event('before'));
        subscriber.deliver(channel, kill(selector));
        expect(s.state.completed).toBe(true);
        expect(forwarded(s.seen).map((m) => m.id)).toEqual(['before']);
        expect(JSON.stringify(s.seen)).not.toContain('session.kill');
        expect((registry as RealtimeConnectionRegistryService).size).toBe(0);
        expect(subscriber.unsubscribe).toHaveBeenCalledTimes(1);
        subscriber.deliver(channel, event('after'));
        expect(forwarded(s.seen).map((m) => m.id)).toEqual(['before']);
        s.sub.unsubscribe();
      });
    }

    it('another session of the same user, the kept session, another user or another organisation: stays open, frame still never forwarded', async () => {
      const { controller, subscriber } = controllerWith(ENABLED);
      const s = open(controller);
      await flush();
      subscriber.deliver(channel, kill(`session:${OTHER_SESSION}`));
      subscriber.deliver(channel, kill(`except:${SESSION}`));
      subscriber.deliver(channel, kill('all', { targetUserId: '44444444-4444-4444-8444-444444444444' }));
      subscriber.deliver(channel, kill('all', { organisationId: '22222222-2222-4222-8222-222222222222' }));
      subscriber.deliver(channel, event('still-live'));
      expect(s.state.completed).toBe(false);
      expect(forwarded(s.seen).map((m) => m.id)).toEqual(['still-live']);
      expect(JSON.stringify(s.seen)).not.toContain('session.kill');
      s.sub.unsubscribe();
    });

    it('two streams of the same user, different sessions: only the revoked session closes', async () => {
      const { controller, subscriber } = controllerWith({ ...ENABLED, REALTIME_MAX_CONNECTIONS_PER_USER: 3 });
      const revoked = open(controller, SESSION);
      const kept = open(controller, OTHER_SESSION);
      await flush();
      subscriber.deliver(channel, kill(`session:${SESSION}`));
      expect(revoked.state.completed).toBe(true);
      expect(kept.state.completed).toBe(false);
      revoked.sub.unsubscribe();
      kept.sub.unsubscribe();
    });

    it('review L2: a revoke that lands before the subscription is live (its kill unseen) closes the stream before `connected`', async () => {
      const { controller } = controllerWith(ENABLED);
      const readVector = (controller as unknown as { securityVersion: { readVector: jest.Mock } }).securityVersion.readVector;
      readVector.mockResolvedValueOnce(VECTOR).mockResolvedValueOnce({ ...VECTOR, sessionVersion: 2 });
      const s = open(controller);
      await flush();
      expect(s.state.completed).toBe(true);
      expect(s.seen).toEqual([]);
      s.sub.unsubscribe();
    });

    it('review L2: an unreadable vector at that re-check also closes (fail closed)', async () => {
      const { controller } = controllerWith(ENABLED);
      const readVector = (controller as unknown as { securityVersion: { readVector: jest.Mock } }).securityVersion.readVector;
      readVector.mockResolvedValueOnce(VECTOR).mockRejectedValueOnce(new Error('db down'));
      const s = open(controller);
      await flush();
      expect(s.state.completed).toBe(true);
      expect(s.seen).toEqual([]);
      s.sub.unsubscribe();
    });

    it('the heartbeat backstop is unchanged: with no kill frame, a revoked session still closes at the next heartbeat', async () => {
      jest.useFakeTimers();
      const { controller, sessionValidity } = controllerWith(ENABLED);
      const s = open(controller);
      await flush();
      sessionValidity.assertActiveReadOnly.mockRejectedValue(new Error('session revoked'));
      jest.advanceTimersByTime(30_000);
      await flush();
      expect(s.state.completed).toBe(true);
      s.sub.unsubscribe();
    });
  });
});
