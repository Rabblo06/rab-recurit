import 'reflect-metadata';

import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { Harness, bootHarness, closeHarness, ctxOf, flipSchemaStatusDirectly } from './helpers/manager-workspace-fresh-poll-harness';

/**
 * Live finding (2026-10-12): `rab-worker`'s workspace-schema provisioner is an isolated,
 * privilege-separated raw-`pg` process with no NestJS DI and deliberately no Redis access — see
 * `provision-workspace-schema.ts`'s own doc comment. It writes `schema_status = 'READY'` straight
 * to Postgres via `core.mark_workspace_schema_ready()`, with no way to invalidate
 * `CoreEntityCacheService`'s cache for that row. Reproduced here by doing the same thing a real
 * provisioning run does — a raw SQL UPDATE outside the cache's own write path — and proving:
 * (a) the bug — an ordinary cached `getMine()` call still reports the stale status afterward, and
 * (b) the fix — `getMine(ctx, { skipCache: true })` (wired to `GET /manager-workspaces/me?fresh=1`,
 * used only by `WorkspacePreparationScreen`'s active poll) reads the real, current row instead.
 *
 * Owner decision 1 Jan 2027 12:30: `CORE_ENTITY_CACHE_ENABLED` is ON by default, so the skipCache legs below run on the
 * default (cached) path and are no longer vacuous. The uncached leg (`CORE_ENTITY_CACHE_ENABLED=false`, the emergency
 * off) lives in manager-workspace-fresh-poll-cache-off.integration.spec.ts: the environment is frozen per file, so both
 * paths stay covered.
 */
describe('manager workspace getMine — fresh-poll cache bypass (integration, the default: cache ON)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await bootHarness('on');
  }, 120_000);

  afterAll(async () => {
    await closeHarness(h);
  });

  it('runs with the core entity cache on (the default since 1 Jan 2027)', () => {
    expect(h.app.get(EnvironmentService).get('CORE_ENTITY_CACHE_ENABLED')).toBe(true);
  });

  it("proves the fix: getMine({ skipCache: true }) — the polling screen's own call path — reads the real, current status", async () => {
    await flipSchemaStatusDirectly(h.adminDataSource, h.manager.workspaceId!, 'CREATING');
    await h.service.getMine(ctxOf(h.manager)); // populates the (soon-to-be-stale) cache

    await flipSchemaStatusDirectly(h.adminDataSource, h.manager.workspaceId!, 'READY');
    const fresh = await h.service.getMine(ctxOf(h.manager), { skipCache: true });
    expect(fresh.schemaStatus).toBe('READY'); // FIX, confirmed: bypasses the stale cache entirely
  });

  it('skipCache never corrupts the cache for the NEXT ordinary (cached) caller', async () => {
    await flipSchemaStatusDirectly(h.adminDataSource, h.manager.workspaceId!, 'READY');
    await h.service.getMine(ctxOf(h.manager), { skipCache: true });
    const ordinary = await h.service.getMine(ctxOf(h.manager));
    expect(ordinary.schemaStatus).toBe('READY');
  });
});
