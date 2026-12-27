import { MemberAccessPolicyService } from '../../identity/member-access/member-access-policy.service';
import { Venue } from '../entities/venue.entity';
import { VenueService } from '../services/venue.service';

/**
 * BUG-035, service layer only: every venue a write returns (create, update, archive, restore) goes through the same
 * member-access projection as get(). A restricted caller (a custom workspace-member) gets only the properties their roles
 * leave visible, whatever path reached the write — a future grant, a job or another service calling the service directly.
 * The HTTP shape and the database precondition are covered by venue-write-projection.integration.spec.ts.
 */
const CTX = { organisationId: 'org-1', workspaceId: 'ws-1', userId: 'user-1', role: '' };
const STORED = {
  id: 'venue-1',
  name: 'Hall',
  status: 'active',
  type: 'hotel',
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
  archivedAt: null,
  createdBy: 'user-1',
  organisationId: 'org-1',
  contact: { name: 'Site Lead', phone: '+447700900456' },
  lat: null,
  lng: null,
  geofenceRadiusM: 200,
  enforceGeofence: false,
};

function build(restricted: boolean, found: Record<string, unknown> = {}) {
  const visible = new Set(['id', 'createdAt', 'updatedAt', 'archivedAt', 'name', 'status', 'type']);
  const policy = { object: 'venue', restricted, canRead: true, visibleFields: new Set(['name', 'status', 'type']), visibleProperties: visible, filters: [] };
  const memberAccess = Object.create(MemberAccessPolicyService.prototype) as MemberAccessPolicyService;
  const resolveTx = jest.fn(async () => policy);
  Object.assign(memberAccess, { resolveTx });
  const manager = {
    findOne: jest.fn(async () => ({ ...STORED, ...found })),
    findOneByOrFail: jest.fn(async () => ({ ...STORED })),
    merge: jest.fn((_e: unknown, target: Record<string, unknown>, patch: Record<string, unknown>) => Object.assign(target, patch)),
    // The saved row as the database returns it (all columns, the DTO's values applied).
    save: jest.fn(async (v: unknown) => ({ ...STORED, ...(v as object) })),
    create: jest.fn((_e: unknown, v: unknown) => v),
    update: jest.fn(async () => undefined),
  };
  const service = Object.create(VenueService.prototype) as VenueService;
  Object.assign(service, {
    tenantContext: { runInWorkspaceContext: jest.fn(async (_ctx: unknown, fn: (m: unknown) => Promise<unknown>) => fn(manager)) },
    resourceScope: { resolveTx: jest.fn(async () => ({ kind: 'owner', ownerUserId: 'user-1', delegated: restricted })), assertHasWorkspace: jest.fn() },
    auditService: { record: jest.fn(async () => undefined) },
    entityCache: { invalidate: jest.fn(async () => undefined) },
    permissions: { userHasPermissionTx: jest.fn(async () => true), assertPermissionTx: jest.fn(async () => undefined) },
    memberAccess,
  });
  return { service, resolveTx };
}

describe('VenueService write responses use the read projection (BUG-035)', () => {
  // restore() starts from an archived venue; the others from an active one.
  const foundFor = (name: string) => (name === 'restore' ? { status: 'archived', archivedAt: new Date('2026-12-02T00:00:00Z') } : {});
  const writes: Array<[string, (s: VenueService) => Promise<Venue>]> = [
    ['create', (s) => s.create(CTX as never, { name: 'Hall', type: 'hotel' } as never)],
    ['update', (s) => s.update(CTX as never, 'venue-1', { name: 'Hall 2' } as never)],
    ['archive', (s) => s.archive(CTX as never, 'venue-1')],
    ['restore', (s) => s.restore(CTX as never, 'venue-1')],
  ];

  it.each(writes)('%s: a restricted caller gets only the visible properties (no contact, no createdBy, no tenant columns)', async (_name, call) => {
    const { service, resolveTx } = build(true, foundFor(_name));
    const out = (await call(service)) as unknown as Record<string, unknown>;
    expect(resolveTx).toHaveBeenCalledWith(expect.anything(), CTX, 'venue');
    expect(Object.keys(out).sort()).toEqual(['archivedAt', 'createdAt', 'id', 'name', 'status', 'type', 'updatedAt']);
  });

  it.each(writes)('%s: an unrestricted caller gets the record unchanged', async (_name, call) => {
    const { service } = build(false, foundFor(_name));
    const out = (await call(service)) as unknown as Record<string, unknown>;
    expect(out).toHaveProperty('contact');
    expect(out).toHaveProperty('createdBy');
  });
});
