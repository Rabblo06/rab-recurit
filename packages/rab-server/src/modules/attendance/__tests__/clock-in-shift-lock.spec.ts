import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EntityManager } from 'typeorm';

import { bindBusinessSchema, unbindBusinessSchema } from '../../../engine/core-modules/tenant/business-tables';
import { workspaceSchemaName } from '../../../database/typeorm/workspace-schema/provision-workspace-schema';
import {
  closeShiftGate,
  keyShareShiftRow,
  lockShiftRow,
  passShiftGate,
  shiftGateExclusiveSql,
  shiftGateSharedSql,
  shiftKeyShareSql,
} from '../../scheduling/utils/complete-shift-if-settled';

/**
 * Q4 (SQL-REVIEW §138, owner H154): the staff clock-in holds the shift row FOR KEY SHARE (it used to be FOR UPDATE), and
 * the shift cancel takes the row FOR UPDATE before its claim, so the two still serialise. The statement texts are pinned
 * here exactly as §138 shows them; any change goes back to the owner. The lock behaviour itself (clock-ins do not queue,
 * a cancel waits for an in-flight clock-in, a clock-in waits for a cancel and is refused) is in
 * attendance-abuse-cases.integration.spec.ts ("Q4 shift-row lock").
 */
const WS = 'deadbeef-dead-beef-dead-beefdeadbeef';
const SCHEMA = workspaceSchemaName(WS);
const SHIFT = `"${SCHEMA}"."shift"`;

function boundManager(query: jest.Mock = jest.fn()): EntityManager {
  const m = { queryRunner: { isReleased: false, isTransactionActive: true }, query } as unknown as EntityManager;
  bindBusinessSchema(m, SCHEMA, WS);
  return m;
}

const src = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

/** The body of `async <name>(` up to the next class member at the same indentation. */
function methodBody(source: string, name: string): string {
  const start = source.indexOf(`  async ${name}(`);
  if (start < 0) throw new Error(`method ${name} not found`);
  const next = source.slice(start + 1).search(/\n  (?:async |private |public |protected |get |set |\/\*\*)/);
  return next < 0 ? source.slice(start) : source.slice(start, start + 1 + next);
}

describe('Q4 clock-in shift-row lock (§138, H154)', () => {
  it('the clock-in statement is exactly the approved FOR KEY SHARE text, on the schema-qualified shift', () => {
    const m = boundManager();
    try {
      expect(shiftKeyShareSql(m)).toBe(`SELECT 1 FROM ${SHIFT} WHERE id = $1 FOR KEY SHARE`);
    } finally {
      unbindBusinessSchema(m);
    }
  });

  it('keyShareShiftRow sends that statement with only the shift id', async () => {
    const query = jest.fn().mockResolvedValue([{ '?column?': 1 }]);
    const m = boundManager(query);
    try {
      await expect(keyShareShiftRow(m, 'shift-1')).resolves.toBe(true);
      expect(query).toHaveBeenCalledWith(`SELECT 1 FROM ${SHIFT} WHERE id = $1 FOR KEY SHARE`, ['shift-1']);
      query.mockResolvedValueOnce([]);
      await expect(keyShareShiftRow(m, 'shift-2')).resolves.toBe(false);
    } finally {
      unbindBusinessSchema(m);
    }
  });

  it("the cancel's lock is the existing lockShiftRow text, byte for byte (reused, not new SQL)", async () => {
    const query = jest.fn().mockResolvedValue([{ status: 'in_progress' }]);
    const m = boundManager(query);
    try {
      await expect(lockShiftRow(m, 'org-1', 'shift-1')).resolves.toBe('in_progress');
      expect(query).toHaveBeenCalledWith(`SELECT status FROM ${SHIFT} WHERE id = $1 AND organisation_id = $2 FOR UPDATE`, ['shift-1', 'org-1']);
    } finally {
      unbindBusinessSchema(m);
    }
  });

  describe('H154 B1 shift gate (SQL-REVIEW §157, §159 as approved 2026-12-29 15:15): exact texts and call order', () => {
    const SHARED = `SELECT pg_advisory_xact_lock_shared(hashtextextended('shift-gate:' || id::text, 0)) FROM ${SHIFT} WHERE id = $1 AND organisation_id = $2`;
    const EXCLUSIVE = `SELECT pg_advisory_xact_lock(hashtextextended('shift-gate:' || id::text, 0)) FROM ${SHIFT} WHERE id = $1 AND organisation_id = $2`;

    it('both statements are exactly the §159 texts, on the schema-qualified shift, with only the listed parameters', async () => {
      const query = jest.fn().mockResolvedValue([{ pg_advisory_xact_lock_shared: '' }]);
      const m = boundManager(query);
      try {
        expect(shiftGateSharedSql(m)).toBe(SHARED);
        expect(shiftGateExclusiveSql(m)).toBe(EXCLUSIVE);
        await passShiftGate(m, 'org-1', 'shift-1');
        expect(query).toHaveBeenLastCalledWith(SHARED, ['shift-1', 'org-1']);
        await closeShiftGate(m, 'org-1', 'shift-1');
        expect(query).toHaveBeenLastCalledWith(EXCLUSIVE, ['shift-1', 'org-1']);
      } finally {
        unbindBusinessSchema(m);
      }
    });

    const attendanceSrc = src('../services/attendance.service.ts');
    const schedulingSrc = src('../../scheduling/services/scheduling.service.ts');

    it('staff clockIn passes the gate before its FOR KEY SHARE (the reverse order would deadlock against a cancel)', () => {
      const body = methodBody(attendanceSrc, 'clockIn');
      const gate = body.indexOf('passShiftGate(manager, ctx.organisationId!, dto.shiftId)');
      expect(gate).toBeGreaterThan(-1);
      expect(gate).toBeLessThan(body.indexOf('keyShareShiftRow(manager, dto.shiftId)'));
      expect(body.indexOf('passShiftGate(')).toBe(body.lastIndexOf('passShiftGate('));
    });

    it('clockInOnBehalf passes the gate (through openOnBehalf) after the permission check and before the shift read, the report lock and the shift FOR UPDATE; clockOutOnBehalf takes no gate', () => {
      const open = attendanceSrc.slice(attendanceSrc.indexOf('  private async openOnBehalf('));
      const openBody = open.slice(0, open.indexOf('\n  }\n') + 4);
      const gate = openBody.indexOf('if (opts.passGate) await passShiftGate(manager, ctx.organisationId!, shiftId)');
      expect(gate).toBeGreaterThan(openBody.indexOf('PermissionFlag.ATTENDANCE_EDIT'));
      expect(gate).toBeLessThan(openBody.indexOf('manager.findOne(Shift, { where: { id: shiftId } })'));
      expect(gate).toBeLessThan(openBody.indexOf('this.lockOpenReport(manager, shiftId)'));
      const onBehalf = methodBody(attendanceSrc, 'clockInOnBehalf');
      const opened = onBehalf.indexOf('this.openOnBehalf(manager, ctx, shiftId, staffProfileId, { passGate: true })');
      expect(opened).toBeGreaterThan(-1);
      expect(opened).toBeLessThan(onBehalf.indexOf("findOneOrFail(Shift, { where: { id: shiftId }, lock: { mode: 'pessimistic_write' } })"));
      expect(methodBody(attendanceSrc, 'clockOutOnBehalf')).toContain('this.openOnBehalf(manager, ctx, shiftId, staffProfileId);');
    });

    it('recordAttendance passes the gate after the permission check and before the shift read (so the cancelled check reads the status after a waiting cancel), the report lock and the shift FOR UPDATE', () => {
      const body = methodBody(attendanceSrc, 'recordAttendance');
      const gate = body.indexOf('passShiftGate(manager, ctx.organisationId!, shiftId)');
      expect(gate).toBeGreaterThan(body.indexOf('PermissionFlag.ATTENDANCE_EDIT'));
      expect(gate).toBeLessThan(body.indexOf('manager.findOne(Shift, { where: { id: shiftId } })'));
      expect(gate).toBeLessThan(body.indexOf('this.lockOpenReport(manager, shiftId)'));
      expect(gate).toBeLessThan(body.indexOf("findOne(Shift, { where: { id: shiftId }, lock: { mode: 'pessimistic_write' } })"));
      expect(body.indexOf('passShiftGate(')).toBe(body.lastIndexOf('passShiftGate('));
    });

    it('the gate runs only at the three clock-in paths (no other caller of passShiftGate)', () => {
      expect(attendanceSrc.split('passShiftGate(manager, ctx.organisationId!, ').length - 1).toBe(3);
    });

    it('cancel closes the gate after the ownership check and before lockShiftRow; rotation closes it before its row lock; both through lockOrShiftBusy', () => {
      const cancel = methodBody(schedulingSrc, 'cancel');
      const gate = cancel.indexOf('lockOrShiftBusy(() => closeShiftGate(manager, ctx.organisationId!, id))');
      expect(gate).toBeGreaterThan(cancel.indexOf('assertShiftOwned(manager, ctx, shift)'));
      expect(gate).toBeLessThan(cancel.indexOf('lockShiftRow(manager, ctx.organisationId!, id)'));
      const rotate = methodBody(schedulingSrc, 'rotateShiftQr');
      const rgate = rotate.indexOf('lockOrShiftBusy(() => closeShiftGate(manager, ctx.organisationId!, id))');
      expect(rgate).toBeGreaterThan(rotate.indexOf('assertShiftOwned(manager, ctx, shift)'));
      expect(rgate).toBeLessThan(rotate.indexOf('rotateShiftQrLockSql(manager)'));
    });
  });

  describe('source pins', () => {
    const attendance = src('../services/attendance.service.ts');
    const scheduling = src('../../scheduling/services/scheduling.service.ts');

    it('staff clockIn takes the shift FOR KEY SHARE before the seat FOR UPDATE, and no shift FOR UPDATE', () => {
      const body = methodBody(attendance, 'clockIn');
      const keyShare = body.indexOf('keyShareShiftRow(manager, dto.shiftId)');
      const seat = body.indexOf('findOne(ShiftAssignment');
      expect(keyShare).toBeGreaterThan(-1);
      expect(seat).toBeGreaterThan(keyShare); // parent-first lock order unchanged
      expect(body.slice(seat, seat + 200)).toContain("lock: { mode: 'pessimistic_write' }"); // the seat stays FOR UPDATE
      expect(body).not.toMatch(/findOne(?:OrFail)?\(Shift,[^)]*pessimistic/);
      expect(body).not.toMatch(/lockShiftRow\(/);
    });

    it('the manager clock-in paths keep the shift FOR UPDATE (stricter, unchanged)', () => {
      expect(methodBody(attendance, 'clockInOnBehalf')).toMatch(/findOneOrFail\(Shift, \{ where: \{ id: shiftId \}, lock: \{ mode: 'pessimistic_write' \} \}\)/);
      expect(methodBody(attendance, 'recordAttendance')).toMatch(/findOne\(Shift, \{ where: \{ id: shiftId \}, lock: \{ mode: 'pessimistic_write' \} \}\)/);
    });

    it('shift cancel takes lockShiftRow before its claim, and the claim uses the status read under the lock', () => {
      const body = methodBody(scheduling, 'cancel');
      const owned = body.indexOf('assertShiftOwned(manager, ctx, shift)');
      const lock = body.indexOf('lockShiftRow(manager, ctx.organisationId!, id)');
      const transition = body.indexOf('assertTransition(SHIFT_TRANSITIONS, shift.status, ShiftStatus.CANCELLED)');
      const claim = body.indexOf('UPDATE ${t.shift}');
      expect(owned).toBeGreaterThan(-1);
      expect(lock).toBeGreaterThan(owned); // ownership (404) first, as before
      expect(transition).toBeGreaterThan(lock);
      expect(claim).toBeGreaterThan(transition);
      expect(body).toContain('shift.status = lockedStatus as Shift[\'status\']');
      expect(body).toMatch(/if \(lockedStatus === null\) throw new NotFoundException\('Shift not found\.'\)/);
      // The claim itself is unchanged (the CAS stays as defence in depth).
      expect(body).toContain(
        'SET status = $1, cancelled_reason = $2, cancelled_by = $3, cancelled_at = now(), updated_at = now()\n           WHERE id = $4 AND status = $5\n           RETURNING id',
      );
    });

    it('H154 A0: the cancel and the QR rotation run their shift-row lock through lockOrShiftBusy (statement timeout -> 409 SHIFT_BUSY)', () => {
      expect(methodBody(scheduling, 'cancel')).toContain('lockOrShiftBusy(() => lockShiftRow(manager, ctx.organisationId!, id))');
      expect(methodBody(scheduling, 'rotateShiftQr')).toContain('lockOrShiftBusy(() => manager.query(rotateShiftQrLockSql(manager), [id]))');
    });

    it('every other status / QR / time writer of a non-draft shift still locks the row FOR UPDATE first (the §138 table)', () => {
      const offer = src('../../offer/services/offer.service.ts');
      const confirm = src('../../offer/services/apply-offer-confirmation.ts');
      const complete = src('../../scheduling/utils/complete-shift-if-settled.ts');
      // Completion: the lock, then the in_progress -> completed claim.
      const completion = complete.slice(complete.indexOf('export async function completeShiftIfSettled'));
      expect(completion.indexOf('lockShiftRow(manager, organisationId, shiftId)')).toBeGreaterThan(-1);
      expect(completion.indexOf('lockShiftRow(')).toBeLessThan(completion.indexOf('UPDATE ${t.shift}'));
      // QR rotation: its own FOR UPDATE statement before the compare-and-set.
      const rotate = methodBody(scheduling, 'rotateShiftQr');
      expect(rotate.indexOf('rotateShiftQrLockSql(manager)')).toBeLessThan(rotate.indexOf('rotateShiftQrUpdateSql(manager)'));
      // Offer confirmation and the sendable / replacement shift loaders: FOR UPDATE on the shift.
      expect(confirm).toMatch(/findOne\(Shift, \{ where: \{ id: assignment\.shiftId \}, lock: \{ mode: 'pessimistic_write' \} \}\)/);
      const loader = offer.slice(offer.indexOf('private async loadSendableShift'));
      expect(loader.slice(0, loader.indexOf(';'))).toMatch(/findOne\(Shift, \{ where: \{ id: shiftId \}, lock: \{ mode: 'pessimistic_write' \} \}\)/);
      // Draft-only writers (no confirmed seat can exist) are the reviewed exceptions: publish, updateDraftTx, archive, restore.
      for (const name of ['publish', 'archiveShift', 'restoreShift']) expect(methodBody(scheduling, name)).not.toMatch(/lockShiftRow\(/);
    });
  });
});
