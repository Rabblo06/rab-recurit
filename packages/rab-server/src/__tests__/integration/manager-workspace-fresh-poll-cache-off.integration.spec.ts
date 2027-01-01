// MUST stay the first import: it sets CORE_ENTITY_CACHE_ENABLED=false before AppModule's ConfigModule freezes the env.
import './helpers/core-entity-cache-off-env';
import 'reflect-metadata';

import { EnvironmentService } from '../../engine/core-modules/environment/environment.service';
import { Harness, bootHarness, closeHarness, ctxOf, flipSchemaStatusDirectly } from './helpers/manager-workspace-fresh-poll-harness';

/**
 * The uncached control leg of manager-workspace-fresh-poll.integration.spec.ts (see that file's doc comment), run with
 * `CORE_ENTITY_CACHE_ENABLED=false` — the emergency off since the owner decision of 1 Jan 2027 12:30. Its own file because
 * ConfigModule validates and freezes the environment when AppModule is first loaded in a file.
 */
describe('manager workspace getMine — uncached path (integration, CORE_ENTITY_CACHE_ENABLED=false, the emergency off)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await bootHarness('off');
  }, 120_000);

  afterAll(async () => {
    await closeHarness(h);
  });

  // With the cache switched off, `getOrFetch` takes its `if (!enabled) return fetch();` branch, so an ordinary getMine()
  // reflects a direct DB write immediately (the original live finding's control: the cache was not the "stuck on
  // Preparing" bug while it was off).
  it('an ordinary (uncached) getMine() reflects a direct DB write immediately', async () => {
    expect(h.app.get(EnvironmentService).get('CORE_ENTITY_CACHE_ENABLED')).toBe(false);
    await flipSchemaStatusDirectly(h.adminDataSource, h.manager.workspaceId!, 'CREATING');
    const first = await h.service.getMine(ctxOf(h.manager));
    expect(first.schemaStatus).toBe('CREATING');

    await flipSchemaStatusDirectly(h.adminDataSource, h.manager.workspaceId!, 'READY');
    const second = await h.service.getMine(ctxOf(h.manager));
    expect(second.schemaStatus).toBe('READY');
  });
});
