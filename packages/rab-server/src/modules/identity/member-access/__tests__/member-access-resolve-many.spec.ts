import { ResourceScope } from '../../../../engine/core-modules/resource-scope/resource-scope.service';
import { AuthContext } from '../../../../engine/core-modules/tenant/auth-context.interface';
import { MemberAccessPolicyService, ObjectAccessPolicy } from '../member-access-policy.service';
import { MemberObjectKey, MEMBER_OBJECTS } from '../member-object-registry';

/**
 * Step 9 (security review of PR 9a1): `resolveManyTx` (one read per table for several objects) must give every object
 * exactly the policy the previous one-object-at-a-time `resolveTx` gave. The oracle below is the pre-Step-9 algorithm,
 * copied verbatim in behaviour, run against the same stored rules.
 */
type RoleRow = { id: string; can_read_all_objects: boolean };
type ObjectRow = { role_id: string; object_key: string; can_read: boolean | null; record_filter: unknown };
type FieldRow = { role_id: string; object_key: string; field_key: string; can_read: boolean };
interface Rules { roles: RoleRow[]; objects: ObjectRow[]; fields: FieldRow[] }

const ctx = { organisationId: 'org-1', workspaceId: 'ws-1', userId: 'member-1', role: '' } as AuthContext;
const delegated: ResourceScope = { kind: 'owner', ownerUserId: 'owner-1', delegated: true };
const KEYS: MemberObjectKey[] = ['staff', 'venue', 'shift'];

function fakeManager(rules: Rules) {
  const query = jest.fn(async (sql: string, params: unknown[]) => {
    if (sql.includes('core.user_role')) return rules.roles;
    const roleIds = params[0] as string[];
    const keys = Array.isArray(params[1]) ? (params[1] as string[]) : [params[1] as string];
    const pick = <T extends { role_id: string; object_key: string }>(rows: T[]) => rows.filter((r) => roleIds.includes(r.role_id) && keys.includes(r.object_key));
    if (sql.includes('core.role_object_permission')) return pick(rules.objects);
    if (sql.includes('core.role_field_permission')) return pick(rules.fields);
    throw new Error(`unexpected SQL: ${sql}`);
  });
  return { query };
}

/** The pre-Step-9 `resolveTx` for one object, given the same stored rules. */
function oracle(scope: ResourceScope, context: AuthContext, rules: Rules, objectKey: MemberObjectKey): ObjectAccessPolicy {
  const object = MEMBER_OBJECTS[objectKey];
  if (!(scope.kind === 'owner' && scope.delegated)) {
    return { object: objectKey, restricted: false, canRead: true, visibleFields: new Set(), visibleProperties: new Set(), filters: [] };
  }
  const deny: ObjectAccessPolicy = { object: objectKey, restricted: true, canRead: false, visibleFields: new Set(), visibleProperties: new Set(), filters: [] };
  if (!context.workspaceId) return deny;
  const roles = rules.roles;
  if (roles.length === 0) return deny;
  const objectRows = rules.objects.filter((o) => o.object_key === objectKey && roles.some((r) => r.id === o.role_id));
  const fieldRows = rules.fields.filter((f) => f.object_key === objectKey && roles.some((r) => r.id === f.role_id));
  const canRead = roles.every((role) => (objectRows.find((o) => o.role_id === role.id)?.can_read ?? role.can_read_all_objects) === true);
  if (!canRead) return deny;
  const visibleFields = new Set<string>();
  for (const field of object.fields) {
    const visible = field.locked ? true : roles.every((role) => fieldRows.find((f) => f.role_id === role.id && f.field_key === field.key)?.can_read ?? field.defaultVisible);
    if (visible) visibleFields.add(field.key);
  }
  const visibleProperties = new Set<string>(object.baseProperties);
  for (const field of object.fields) if (visibleFields.has(field.key)) field.properties.forEach((p) => visibleProperties.add(p));
  const filters = objectRows.map((o) => o.record_filter).filter((f) => f !== null && f !== undefined);
  return { object: objectKey, restricted: true, canRead: true, visibleFields, visibleProperties, filters };
}

const cases: Array<[string, Rules]> = [
  ['no custom role: deny all', { roles: [], objects: [], fields: [] }],
  ['one role, All Objects on, no overrides', { roles: [{ id: 'r1', can_read_all_objects: true }], objects: [], fields: [] }],
  ['one role, All Objects off, staff granted only', { roles: [{ id: 'r1', can_read_all_objects: false }], objects: [{ role_id: 'r1', object_key: 'staff', can_read: true, record_filter: null }], fields: [] }],
  [
    'two roles with conflicting object overrides (every role must allow)',
    {
      roles: [{ id: 'r1', can_read_all_objects: true }, { id: 'r2', can_read_all_objects: true }],
      objects: [
        { role_id: 'r1', object_key: 'venue', can_read: false, record_filter: null },
        { role_id: 'r2', object_key: 'venue', can_read: true, record_filter: null },
        { role_id: 'r2', object_key: 'shift', can_read: null, record_filter: { field: 'status', op: 'eq', value: 'published' } },
      ],
      fields: [],
    },
  ],
  [
    'field override on one role only; a hidden default shown by both; a record filter per role',
    {
      roles: [{ id: 'r1', can_read_all_objects: true }, { id: 'r2', can_read_all_objects: true }],
      objects: [
        { role_id: 'r1', object_key: 'staff', can_read: true, record_filter: { field: 'employmentStatus', op: 'eq', value: 'active' } },
        { role_id: 'r2', object_key: 'staff', can_read: true, record_filter: { field: 'city', op: 'eq', value: 'Leeds' } },
      ],
      fields: [
        { role_id: 'r1', object_key: 'staff', field_key: 'city', can_read: false },
        { role_id: 'r1', object_key: 'staff', field_key: 'email', can_read: true },
        { role_id: 'r2', object_key: 'staff', field_key: 'email', can_read: true },
        { role_id: 'r2', object_key: 'staff', field_key: 'phone', can_read: true },
        { role_id: 'r1', object_key: 'venue', field_key: 'type', can_read: false },
      ],
    },
  ],
  [
    'rules for an object nobody asked about are never mixed in',
    {
      roles: [{ id: 'r1', can_read_all_objects: false }],
      objects: [{ role_id: 'r1', object_key: 'unrelated', can_read: true, record_filter: { anything: true } }],
      fields: [{ role_id: 'r1', object_key: 'unrelated', field_key: 'email', can_read: true }],
    },
  ],
];

describe('MemberAccessPolicyService.resolveManyTx equals the per-object resolveTx it replaced', () => {
  it.each(cases)('%s', async (_label, rules) => {
    const resourceScope = { resolveTx: jest.fn(async () => delegated) };
    const service = new MemberAccessPolicyService(resourceScope as never);
    const manager = fakeManager(rules);
    const many = await service.resolveManyTx(manager as never, ctx, KEYS);
    for (const key of KEYS) {
      expect(many[key]).toEqual(oracle(delegated, ctx, rules, key));
      expect(await service.resolveTx(manager as never, ctx, key)).toEqual(oracle(delegated, ctx, rules, key));
    }
    // One scope resolution and at most one read per table for all three objects.
    expect(resourceScope.resolveTx).toHaveBeenCalledTimes(1 + KEYS.length);
  });

  it('a caller that is not a delegated member is unrestricted for every object, with no rules read', async () => {
    for (const scope of [{ kind: 'owner', ownerUserId: 'owner-1', delegated: false }, { kind: 'venue', venueIds: ['v1'] }] as ResourceScope[]) {
      const manager = fakeManager({ roles: [{ id: 'r1', can_read_all_objects: false }], objects: [], fields: [] });
      const service = new MemberAccessPolicyService({ resolveTx: jest.fn(async () => scope) } as never);
      const many = await service.resolveManyTx(manager as never, ctx, KEYS);
      for (const key of KEYS) expect(many[key]).toEqual(oracle(scope, ctx, { roles: [], objects: [], fields: [] }, key));
      expect(manager.query).not.toHaveBeenCalled();
    }
  });

  it('no workspace in the session denies every object (fail closed)', async () => {
    const manager = fakeManager({ roles: [{ id: 'r1', can_read_all_objects: true }], objects: [], fields: [] });
    const service = new MemberAccessPolicyService({ resolveTx: jest.fn(async () => delegated) } as never);
    const noWorkspace = { ...ctx, workspaceId: null } as unknown as AuthContext;
    const many = await service.resolveManyTx(manager as never, noWorkspace, KEYS);
    for (const key of KEYS) expect(many[key]).toEqual(oracle(delegated, noWorkspace, { roles: [], objects: [], fields: [] }, key));
    expect(manager.query).not.toHaveBeenCalled();
  });

  it('duplicate keys resolve once; an empty key list reads nothing', async () => {
    const rules: Rules = { roles: [{ id: 'r1', can_read_all_objects: true }], objects: [], fields: [] };
    const service = new MemberAccessPolicyService({ resolveTx: jest.fn(async () => delegated) } as never);
    const manager = fakeManager(rules);
    const many = await service.resolveManyTx(manager as never, ctx, ['staff', 'staff', 'venue']);
    expect(Object.keys(many).sort()).toEqual(['staff', 'venue']);
    expect(many.staff).toEqual(oracle(delegated, ctx, rules, 'staff'));
    const objectReads = manager.query.mock.calls.filter(([sql]) => String(sql).includes('role_object_permission'));
    expect(objectReads).toHaveLength(1);
    expect(objectReads[0]![1]![1]).toEqual(['staff', 'venue']);
  });

  it('a scope passed in by the caller is used instead of resolving it again', async () => {
    const resourceScope = { resolveTx: jest.fn(async () => delegated) };
    const service = new MemberAccessPolicyService(resourceScope as never);
    const notDelegated: ResourceScope = { kind: 'owner', ownerUserId: 'owner-1', delegated: false };
    const many = await service.resolveManyTx(fakeManager({ roles: [], objects: [], fields: [] }) as never, ctx, KEYS, notDelegated);
    expect(resourceScope.resolveTx).not.toHaveBeenCalled();
    expect(many.staff.restricted).toBe(false);
  });
});
