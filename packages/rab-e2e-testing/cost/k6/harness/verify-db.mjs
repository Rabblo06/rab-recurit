// verify-db.mjs: after a write or fault window, re-checks in the database what writes.js checked through the API, so a
// duplicate or a lost effect the API read-back could not see (another replica, the Worker, a retried job) still fails
// the run. READ-ONLY: SELECTs as the disposable cluster superuser on the application database. The statements are listed
// verbatim in k6/README.md.
//
//   duplicate_assignments   two or more shift_assignment rows for one (shift, staff member) on the shifts writes.js
//                           created in the window (a duplicate tap on accept / send produced two seats)
//   duplicate_attendance    two or more attendance rows for one booking (shift_assignment), anywhere
//   outbox                  e-mails the window created, by status; PENDING / QUEUED / PROCESSING / RETRY after the drain
//                           budget are undelivered (a lost notification) when the budget covered the dispatch sweep
//   duplicate_send_attempts LOGGER e-mail lines with the same idempotency key in the Worker log (a re-sent job; a real
//                           provider deduplicates by that key, so this is reported, and gated only through `outbox`)
import { readFileSync, existsSync } from 'node:fs';

const ident = (s) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s))
    throw new Error('unexpected workspace schema name');
  return `"${s}"`;
};

export async function outboxPending(admin, sinceIso) {
  const { rows } = await admin.query(
    `select count(*)::int as n from core.email_outbox where created_at >= $1 and status in ('PENDING', 'QUEUED', 'PROCESSING', 'RETRY')`,
    [sinceIso],
  );
  return rows[0].n;
}

export async function verify(admin, schema, sinceIso, workerLogs) {
  const S = ident(schema);
  const dupAssign = (
    await admin.query(
      `select a.shift_id, a.staff_profile_id, count(*)::int as n
         from ${S}.shift_assignment a
         join ${S}.shift s on s.id = a.shift_id
        where s.notes = 'k6 load harness' and s.created_at >= $1
        group by a.shift_id, a.staff_profile_id
       having count(*) > 1`,
      [sinceIso],
    )
  ).rows;
  const dupAttendance = (
    await admin.query(
      `select shift_assignment_id, count(*)::int as n
         from ${S}.attendance
        group by shift_assignment_id
       having count(*) > 1`,
    )
  ).rows;
  const outbox = Object.fromEntries(
    (
      await admin.query(
        `select status, count(*)::int as n from core.email_outbox where created_at >= $1 group by status`,
        [sinceIso],
      )
    ).rows.map((r) => [r.status, r.n]),
  );
  const keys = new Map();
  for (const f of workerLogs) {
    if (!existsSync(f)) continue;
    for (const m of readFileSync(f, 'utf8').matchAll(
      /Email not sent \(EMAIL_DRIVER=LOGGER\) — idempotencyKey: ([^,\s]+)/g,
    ))
      keys.set(m[1], (keys.get(m[1]) || 0) + 1);
  }
  const dupSends = [...keys.values()].filter((v) => v > 1).length;
  const undelivered = ['PENDING', 'QUEUED', 'PROCESSING', 'RETRY'].reduce(
    (s, k) => s + (outbox[k] || 0),
    0,
  );
  return {
    duplicate_assignments: dupAssign.length,
    duplicate_attendance: dupAttendance.length,
    outbox,
    outbox_undelivered: undelivered,
    outbox_failed: outbox.FAILED || 0,
    logger_sends: [...keys.values()].reduce((a, b) => a + b, 0),
    duplicate_send_attempts: dupSends,
  };
}
