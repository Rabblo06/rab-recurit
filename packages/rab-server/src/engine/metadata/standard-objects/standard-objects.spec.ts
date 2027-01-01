import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { CORE_REFERENCE_OBJECTS, CREWFLOW_STANDARD_OBJECT_DEFINITIONS, CREWFLOW_STANDARD_OBJECTS } from '../../../database/typeorm/workspace-schema/standard-objects/standard-object-definitions';
import { WORKSPACE_TABLES } from '../../../database/typeorm/workspace-schema/workspace-tables';
import type { StandardObjectDefinition } from './standard-object-definition';
import {
  desiredStandardMetadata,
  FieldRow,
  isEmptyPlan,
  NO_CUSTOM_FIELD_TABLES,
  ObjectRow,
  OptionRow,
  PAYROLL_ATTENDANCE_SYSTEM_TABLES,
  planStandardObjectSync,
  StandardObjectSyncError,
  StoredField,
  StoredObject,
  StoredOption,
  validateStandardDefinitions,
} from './standard-object-plan';
import { newStandardMetadataRowId } from './standard-metadata-row-id';
import { catalogProblems, CatalogColumn } from './standard-object-sync';
import { standardUniversalIdentifier } from './standard-universal-identifier';

/** Metadata engine M1 / E2: the standard-object definitions and the pure sync planner (no database). */
const D = CREWFLOW_STANDARD_OBJECT_DEFINITIONS;
const desired = desiredStandardMetadata(D.standard, D.coreReferences);
let n = 0;
const ids = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const empty = { objects: [] as StoredObject[], fields: [] as StoredField[], options: [] as StoredOption[] };

/** What the database holds after a plan was applied (the sync's INSERT defaults included). */
function storedAfter(plan: { insertObjects: ObjectRow[]; insertFields: FieldRow[]; insertOptions: OptionRow[] }) {
  return {
    objects: plan.insertObjects.map((o) => ({ ...o, is_custom: false }) as StoredObject),
    fields: plan.insertFields.map((f) => ({ ...f, is_custom: false, is_locked: true, description: null, settings: { ...f.settings } }) as StoredField),
    options: plan.insertOptions.map((o) => ({ ...o })),
  };
}

describe('M1 / E2: the standard-object definitions', () => {
  it('are valid: exactly the 23 workspace tables, unique names, locks per §0.3 and owner decisions D1–D4', () => {
    expect(() => validateStandardDefinitions(D.standard, D.coreReferences, WORKSPACE_TABLES)).not.toThrow();
    expect(CREWFLOW_STANDARD_OBJECTS.map((o) => o.table)).toEqual([...WORKSPACE_TABLES]);
    expect(CORE_REFERENCE_OBJECTS.map((o) => o.nameSingular)).toEqual(['workspaceMember', 'managerProfile', 'storedFile', 'payrollCalendarPeriod']);
  });

  it('the seven §0.3 objects are system objects: no custom fields, every field read-only; the junctions likewise (S1)', () => {
    const system = CREWFLOW_STANDARD_OBJECTS.filter((o) => o.kind === 'system').map((o) => o.table).sort();
    expect(system).toEqual([...PAYROLL_ATTENDANCE_SYSTEM_TABLES].sort());
    for (const o of CREWFLOW_STANDARD_OBJECTS.filter((x) => x.kind !== 'standard')) {
      expect(o.allowsCustomFields).toBe(false);
      for (const f of o.fields) expect([o.table, f.column, f.isUIReadOnly]).toEqual([o.table, f.column, true]);
    }
    const objects = new Map(desired.objects.map((o) => [o.physical_table, o]));
    for (const t of PAYROLL_ATTENDANCE_SYSTEM_TABLES) expect(objects.get(t)).toMatchObject({ is_system: true, allows_custom_fields: false });
    expect(CREWFLOW_STANDARD_OBJECTS.filter((o) => o.kind === 'junction').map((o) => o.table).sort()).toEqual(['manager_venue', 'shift_request_staff', 'venue_manager_staff']);
  });

  it('custom fields exactly on the six objects the owner allowed (D1–D4)', () => {
    expect(CREWFLOW_STANDARD_OBJECTS.filter((o) => o.allowsCustomFields).map((o) => o.table).sort()).toEqual(
      ['job_offer', 'job_role', 'shift', 'shift_staff_review', 'staff_profile', 'venue'],
    );
    for (const t of NO_CUSTOM_FIELD_TABLES) expect(CREWFLOW_STANDARD_OBJECTS.find((o) => o.table === t)?.allowsCustomFields).toBe(false);
  });

  it('every status column is read-only (S13); every pence column is NUMBER bigint money, read-only, sensitive (payroll.view), never CURRENCY', () => {
    const fields = CREWFLOW_STANDARD_OBJECTS.flatMap((o) => o.fields.map((f) => ({ t: o.table, ...f })));
    const status = fields.filter((f) => f.type === 'SELECT' && (f.column === 'status' || f.column.endsWith('_status')));
    expect(status).toHaveLength(11);
    for (const f of status) expect([f.t, f.column, f.isUIReadOnly]).toEqual([f.t, f.column, true]);
    const money = fields.filter((f) => f.column.endsWith('_pence'));
    expect(money).toHaveLength(14);
    for (const f of money) expect({ type: f.type, pg: f.pgType, money: f.settings?.money, ro: f.isUIReadOnly, auth: f.sensitive?.authority }).toEqual({ type: 'NUMBER', pg: 'bigint', money: true, ro: true, auth: 'payroll.view' });
    expect(fields.some((f) => (f.type as string) === 'CURRENCY')).toBe(false);
  });

  it('tenant columns are never fields; every built-in field the sync writes is locked (the INSERT hard-codes is_locked = true)', () => {
    for (const o of CREWFLOW_STANDARD_OBJECTS) for (const f of o.fields) expect(['organisation_id', 'workspace_id']).not.toContain(f.column);
    expect(desired.fields.every((f) => f.universal_identifier)).toBe(true);
  });

  it('every workspace relation has exactly one inverse and the pair points both ways (Twenty relation pairs)', () => {
    const byUid = new Map(desired.fields.map((f) => [f.universal_identifier, f]));
    const manyToOne = desired.fields.filter((f) => f.type === 'RELATION' && f.settings.relationType === 'MANY_TO_ONE');
    const withInverse = manyToOne.filter((f) => f.relation_target_field_uid);
    expect(withInverse).toHaveLength(40);
    for (const f of withInverse) {
      const inv = byUid.get(f.relation_target_field_uid!)!;
      expect(inv.settings.relationType).toBe('ONE_TO_MANY');
      expect(inv.physical_column).toBeNull();
      expect(inv.relation_target_field_uid).toBe(f.universal_identifier);
      expect(inv.object_uid).toBe(f.relation_target_object_uid);
      expect(inv.relation_target_object_uid).toBe(f.object_uid);
    }
    // #166 Info-2: every inverse that lists rows of a system (payroll / attendance) object is sensitive (payroll.view).
    const systemUids = new Set(desired.objects.filter((o) => PAYROLL_ATTENDANCE_SYSTEM_TABLES.includes(o.physical_table)).map((o) => o.universal_identifier));
    const inverses = desired.fields.filter((f) => f.settings.relationType === 'ONE_TO_MANY');
    for (const f of inverses) expect([f.name, f.is_sensitive, f.settings.sensitiveAuthority ?? null]).toEqual(systemUids.has(f.relation_target_object_uid!) ? [f.name, true, 'payroll.view'] : [f.name, false, null]);
    expect(inverses.filter((f) => f.is_sensitive).length).toBe(13);
    // Relations into core have no inverse and target a core reference object.
    const core = new Set(desired.objects.filter((o) => CORE_REFERENCE_OBJECTS.some((c) => c.table === o.physical_table)).map((o) => o.universal_identifier));
    for (const f of manyToOne.filter((x) => !x.relation_target_field_uid)) expect(core.has(f.relation_target_object_uid!)).toBe(true);
  });

  it('universal identifiers are stable: pinned digest (a renamed key or a changed derivation fails here)', () => {
    expect(standardUniversalIdentifier('object:staff_profile')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const all = [...desired.objects.map((o) => `o ${o.physical_table} ${o.universal_identifier}`), ...desired.fields.map((f) => `f ${f.name} ${f.universal_identifier}`)].sort();
    expect(new Set(all.map((l) => l.split(' ')[2])).size).toBe(all.length);
    expect({ objects: desired.objects.length, fields: desired.fields.length }).toEqual({ objects: 27, fields: 353 + 40 });
    expect(createHash('sha256').update(all.join('\n')).digest('hex')).toBe(UID_DIGEST);
  });
});

/** sha256 of the sorted (kind, name, universal identifier) lines; regenerate ONLY for a reviewed, deliberate change. */
const UID_DIGEST = '129178e894f8f488e723a91ebb11fdcc4cdcf4578d6f14420505b91fc7b7e336';

describe('M1 / E2: the sync planner', () => {
  it('empty workspace → inserts every object, field and option; ids are fresh and each row is written once', () => {
    const plan = planStandardObjectSync(desired, empty, ids);
    expect(plan.insertObjects).toHaveLength(27);
    expect(plan.insertFields).toHaveLength(desired.fields.length);
    expect(plan.insertOptions.length).toBe(desired.fields.reduce((k, f) => k + f.options.length, 0));
    expect(plan.updateObjects.length + plan.updateFields.length + plan.updateOptions.length).toBe(0);
    const staff = plan.insertObjects.find((o) => o.physical_table === 'staff_profile')!;
    expect(plan.insertFields.find((f) => f.id === staff.label_identifier_field_id)?.physical_column).toBe('staff_ref');
  });

  it('a re-run plans nothing (idempotent)', () => {
    const first = planStandardObjectSync(desired, empty, ids);
    expect(isEmptyPlan(planStandardObjectSync(desired, storedAfter(first), ids))).toBe(true);
  });

  it('MT-26: a stored lock that was removed is restored; a changed label is put back; nothing else is touched', () => {
    const stored = storedAfter(planStandardObjectSync(desired, empty, ids));
    const status = stored.fields.find((f) => f.physical_column === 'status' && f.name === 'status')!;
    status.is_locked = false;
    status.is_ui_read_only = false;
    const venue = stored.objects.find((o) => o.physical_table === 'venue')!;
    venue.label_plural = 'Sites';
    const plan = planStandardObjectSync(desired, stored, ids);
    expect(plan.updateFields.map((f) => f.id)).toEqual([status.id]);
    expect(plan.updateFields[0]!.is_ui_read_only).toBe(true);
    expect(plan.updateObjects.map((o) => [o.id, o.label_plural])).toEqual([[venue.id, 'Venues']]);
    expect(plan.insertObjects.length + plan.insertFields.length + plan.insertOptions.length).toBe(0);
  });

  it('custom objects and custom fields are left untouched; a name clash with one is refused', () => {
    const stored = storedAfter(planStandardObjectSync(desired, empty, ids));
    const staff = stored.objects.find((o) => o.physical_table === 'staff_profile')!;
    stored.objects.push({ ...staff, id: ids(), universal_identifier: null, is_custom: true, name_singular: 'shoe', name_plural: 'shoes', physical_table: 'c_abc', is_system: false });
    stored.fields.push({ ...stored.fields[0]!, id: ids(), object_metadata_id: staff.id, universal_identifier: null, is_custom: true, name: 'shoeSize', physical_column: 'cf_abc', is_locked: false });
    expect(isEmptyPlan(planStandardObjectSync(desired, stored, ids))).toBe(true);

    const fresh = { ...empty, objects: [{ ...staff, id: ids(), universal_identifier: null, is_custom: true, name_singular: 'venue', name_plural: 'venueThings', physical_table: 'c_x' }] };
    expect(() => planStandardObjectSync(desired, fresh, ids)).toThrow(StandardObjectSyncError);
  });

  it('fails closed: unknown stored standard rows, changed immutable properties and removed options are refused, never deleted', () => {
    const base = () => storedAfter(planStandardObjectSync(desired, empty, ids));
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return (e as StandardObjectSyncError).code;
      }
      return 'no error';
    };
    const a = base();
    a.fields.push({ ...a.fields[1]!, id: ids(), universal_identifier: standardUniversalIdentifier('field:venue.gone'), name: 'gone', physical_column: 'gone' });
    expect(code(() => planStandardObjectSync(desired, a, ids))).toBe('UNKNOWN_STANDARD_FIELD');
    const b = base();
    b.fields.find((f) => f.physical_column === 'earned_pence')!.type = 'CURRENCY';
    expect(code(() => planStandardObjectSync(desired, b, ids))).toBe('IMMUTABLE_DIVERGENCE');
    const c = base();
    c.objects.find((o) => o.physical_table === 'payroll_record')!.is_system = false;
    expect(code(() => planStandardObjectSync(desired, c, ids))).toBe('IMMUTABLE_DIVERGENCE');
    const d = base();
    d.options.push({ ...d.options[0]!, id: ids(), value: 'retired' });
    expect(code(() => planStandardObjectSync(desired, d, ids))).toBe('UNKNOWN_STANDARD_OPTION');
    const e = base();
    e.objects.push({ ...e.objects[0]!, id: ids(), universal_identifier: standardUniversalIdentifier('object:retired') });
    expect(code(() => planStandardObjectSync(desired, e, ids))).toBe('UNKNOWN_STANDARD_OBJECT');
  });

  it('is_active is workspace-owned for standard objects, always true for system objects', () => {
    const stored = storedAfter(planStandardObjectSync(desired, empty, ids));
    stored.objects.find((o) => o.physical_table === 'venue')!.is_active = false;
    stored.objects.find((o) => o.physical_table === 'payslip')!.is_active = false;
    const plan = planStandardObjectSync(desired, stored, ids);
    expect(plan.updateObjects.map((o) => [o.physical_table, o.is_active])).toEqual([['payslip', true]]);
  });

  it('the definition validator refuses an unlocked payroll object, custom fields where the owner said no, and a writable status', () => {
    const tweak = (table: string, change: (o: StandardObjectDefinition) => StandardObjectDefinition) =>
      D.standard.map((o) => (o.table === table ? change(o) : o));
    const v = (s: readonly StandardObjectDefinition[]) => () => validateStandardDefinitions(s, D.coreReferences, WORKSPACE_TABLES);
    expect(v(tweak('payroll_record', (o) => ({ ...o, kind: 'standard' })))).toThrow(/system object/);
    expect(v(tweak('venue_role_rate', (o) => ({ ...o, allowsCustomFields: true })))).toThrow(/custom fields/);
    expect(v(tweak('shift', (o) => ({ ...o, fields: o.fields.map((f) => (f.column === 'status' ? { ...f, isUIReadOnly: false } : f)) })))).toThrow(/S13/);
    expect(v(tweak('job_role', (o) => ({ ...o, fields: o.fields.map((f) => (f.column === 'default_rate_pence' ? { ...f, settings: { dataType: 'bigint' as const } } : f)) })))).toThrow(/money/);
    expect(v(D.standard.slice(1))).toThrow(/exactly the 23/);
    // Level 22: a workspaceMember relation is enforced by exactly service:CoreReferenceService (not any service:*), no onDelete.
    const member = (change: (r: NonNullable<StandardObjectDefinition['fields'][number]['relation']>) => object) =>
      tweak('venue', (o) => ({ ...o, fields: o.fields.map((f) => (f.column === 'created_by' ? { ...f, relation: { ...f.relation!, ...change(f.relation!) } } : f)) }));
    expect(v(member(() => ({ enforcedBy: 'service:SomethingElse' })))).toThrow(/CoreReferenceService/);
    expect(v(member(() => ({ onDelete: 'CASCADE' as const })))).toThrow(/CoreReferenceService/);
    expect(D.standard.flatMap((o) => o.fields).filter((f) => f.relation?.target === 'workspaceMember').every((f) => f.relation!.enforcedBy === 'service:CoreReferenceService')).toBe(true);
  });
});

describe('M1 / E2: catalog comparison (metadata matches the 23 tables exactly)', () => {
  const catalog = (): CatalogColumn[] =>
    D.standard.flatMap((o) => [
      { t: o.table, c: 'organisation_id', ty: 'uuid', nn: true },
      { t: o.table, c: 'workspace_id', ty: 'uuid', nn: true },
      ...o.fields.map((f) => ({ t: o.table, c: f.column, ty: f.pgType, nn: !f.nullable })),
    ]);
  it('the definitions themselves match', () => expect(catalogProblems(D, catalog())).toEqual([]));
  it('a column without a field, a changed type or nullability, a missing column or table, an unknown table: each reported', () => {
    const c = catalog();
    c.push({ t: 'attendance', c: 'bonus_pence', ty: 'bigint', nn: false });
    c.find((x) => x.t === 'shift' && x.c === 'notes')!.ty = 'character varying';
    c.find((x) => x.t === 'venue' && x.c === 'name')!.nn = false;
    const withoutPhoto = c.filter((x) => !(x.t === 'venue' && x.c === 'photo_file_id'));
    withoutPhoto.push({ t: 'mystery', c: 'id', ty: 'uuid', nn: true });
    expect(catalogProblems(D, withoutPhoto.filter((x) => x.t !== 'user_note')).sort()).toEqual([
      'attendance.bonus_pence has no standard field',
      'missing table user_note',
      'shift.notes is character varying, declared text',
      'unexpected table mystery',
      'venue.name nullability differs',
      'venue.photo_file_id is declared but not in the table',
    ]);
  });
  it('custom tables (c_*) are ignored; custom columns (cf_*) only on objects that allow custom fields', () => {
    const c = [...catalog(), { t: 'c_abc', c: 'id', ty: 'uuid', nn: true }, { t: 'venue', c: 'cf_x1', ty: 'text', nn: false }];
    expect(catalogProblems(D, c)).toEqual([]);
    expect(catalogProblems(D, [...catalog(), { t: 'payroll_record', c: 'cf_x1', ty: 'text', nn: false }])).toEqual(['payroll_record.cf_x1 has no standard field']);
  });
});

describe('D-5: new metadata rows get UUID v7 ids made in the app; stored rows keep theirs', () => {
  // Version nibble 7 and the RFC 9562 variant (10xx). Test-only pattern: production code never checks an id's version.
  const V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const V8 = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it('the default id factory makes distinct version-7, RFC-variant UUIDs', () => {
    const made = Array.from({ length: 5_000 }, () => newStandardMetadataRowId());
    for (const id of made) expect(id).toMatch(V7);
    expect(new Set(made).size).toBe(made.length);
  });

  it('an empty workspace: every inserted object, field and option id is v7; universal identifiers stay the v8 derivation', () => {
    const plan = planStandardObjectSync(desired, empty, newStandardMetadataRowId);
    const rowIds = [...plan.insertObjects.map((o) => o.id), ...plan.insertFields.map((f) => f.id), ...plan.insertOptions.map((o) => o.id)];
    expect(rowIds.length).toBeGreaterThan(400);
    for (const id of rowIds) expect(id).toMatch(V7);
    for (const uid of [...plan.insertObjects, ...plan.insertFields].map((r) => r.universal_identifier)) expect(uid).toMatch(V8);
    // References inside the plan point at the new ids (label identifier, field → object, option → field).
    const objectIds = new Set(plan.insertObjects.map((o) => o.id));
    const fieldIds = new Set(plan.insertFields.map((f) => f.id));
    for (const f of plan.insertFields) expect(objectIds.has(f.object_metadata_id)).toBe(true);
    for (const o of plan.insertOptions) expect(fieldIds.has(o.field_metadata_id)).toBe(true);
    const labelIds = plan.insertObjects.map((o) => o.label_identifier_field_id).filter((v): v is string => v !== null);
    expect(labelIds.filter((v) => !fieldIds.has(v))).toEqual([]);
  });

  it('existing rows keep their (v4) ids: only a row the sync inserts gets a v7 id', () => {
    const stored = storedAfter(planStandardObjectSync(desired, empty, ids)); // v4-shaped ids, as rows made before D-5
    // A plain field nothing else points at (not a label identifier, not a relation end, no options): as if an upgrade added it.
    const referenced = new Set([
      ...stored.objects.map((o) => o.label_identifier_field_id),
      ...stored.fields.map((f) => f.relation_target_field_metadata_id),
      ...stored.options.map((o) => o.field_metadata_id),
    ]);
    const missing = stored.fields.find((f) => !referenced.has(f.id) && f.relation_target_field_metadata_id === null && f.relation_target_object_metadata_id === null)!;
    expect(missing).toBeDefined();
    stored.fields = stored.fields.filter((f) => f !== missing);
    const before = new Set([...stored.objects.map((o) => o.id), ...stored.fields.map((f) => f.id), ...stored.options.map((o) => o.id)]);
    const plan = planStandardObjectSync(desired, stored, newStandardMetadataRowId);
    expect(plan.insertObjects).toHaveLength(0);
    expect(plan.insertFields).toHaveLength(1);
    expect(plan.insertFields[0]!.universal_identifier).toBe(missing.universal_identifier);
    expect(plan.insertFields[0]!.id).toMatch(V7);
    expect(before.has(plan.insertFields[0]!.id)).toBe(false);
    for (const u of [...plan.updateObjects, ...plan.updateFields, ...plan.updateOptions]) expect(before.has(u.id)).toBe(true);
  });

  it('workspace creation hands the v7 factory to the sync; the pure sync module itself stays on node:crypto', () => {
    const creation = readFileSync(join(__dirname, 'standard-objects-new-workspace.ts'), 'utf8');
    expect(creation).toMatch(/newId: newStandardMetadataRowId,/);
    const sync = readFileSync(join(__dirname, 'standard-object-sync.ts'), 'utf8');
    expect(sync).not.toMatch(/from ['"]uuid['"]/);
    expect(sync).toMatch(/import \{ randomUUID \} from 'node:crypto';/);
  });
});
