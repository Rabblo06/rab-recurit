/**
 * Idle-quiet (perf/idle-health-readyz): the read-replica probe used to query the primary and the replica every 250 ms-5 s
 * for as long as the API ran, so an idle API kept both databases awake. Its timer tick now probes only while reads are
 * asking for the replica (a routeRead() in the last REPLICA_IDLE_PAUSE_MS). No database: probe() is a spy.
 */
import { DataSource } from 'typeorm';

import { PgReplicaService, REPLICA_IDLE_PAUSE_MS } from './pg-replica.service';
import { DatabaseMetrics } from '../database-metrics';

describe('PgReplicaService: the background probe pauses while no read asks for the replica', () => {
  it('no read yet: a tick sends nothing; a read: the next ticks probe; idle again for 60 s: the ticks stop', async () => {
    let now = 5_000_000;
    const replica = new PgReplicaService({ options: { entities: [] } } as unknown as DataSource, {
      enabled: false,
      startProbe: false,
      metrics: new DatabaseMetrics(),
      now: () => now,
    });
    const probe = jest.spyOn(replica, 'probe').mockResolvedValue(undefined);

    await replica.probeIfInUse();
    expect(probe).not.toHaveBeenCalled();

    expect(replica.routeRead()).toEqual({ dataSource: null, reason: 'not-configured' }); // a replica-eligible read asked
    await replica.probeIfInUse();
    now += REPLICA_IDLE_PAUSE_MS - 1;
    await replica.probeIfInUse();
    expect(probe).toHaveBeenCalledTimes(2);

    now += 1; // a full idle window since that read
    await replica.probeIfInUse();
    now += 10 * 60_000;
    await replica.probeIfInUse();
    expect(probe).toHaveBeenCalledTimes(2);
  });
});
