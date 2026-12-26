import { useState } from 'react';
import type { FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { STAFF_TIME_OFF_TEXT_MAX } from '@rab/shared';
import { api } from '../../shared/api';
import ConfirmDialog from '../../shared/components/ConfirmDialog';
import DateInput from '../../shared/components/DateInput';
import { useFeedbackMutation } from '../../shared/hooks/useFeedbackMutation';
import { getApiErrorMessage, getApiErrorStatus } from '../../shared/lib/apiError';
import './staff-reviews.css';
import './staff-time-off.css';

/** Mirrors `StaffTimeOffView` (server `staff-time-off.service.ts`). Dates are organisation-local calendar days. */
export type TimeOffStatus = 'requested' | 'approved' | 'declined' | 'cancelled';
export interface TimeOffRow {
  id: string;
  staffProfileId: string;
  startsOn: string;
  endsOn: string;
  status: TimeOffStatus;
  note: string | null;
  declineReason: string | null;
  decidedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
}
interface TimeOffPage {
  data: TimeOffRow[];
  total: number;
}

/** What a manager may do next; the server re-checks every one of these (named actions, never a status). */
type Action = { kind: 'approve' } | { kind: 'decline'; reason: string } | { kind: 'cancel' };

const STATUS_LABEL: Record<TimeOffStatus, string> = {
  requested: 'Awaiting approval',
  approved: 'Approved',
  declined: 'Declined',
  cancelled: 'Cancelled',
};
const PAGE_LIMIT = 50;

/** `YYYY-MM-DD` as "3 Mar 2027", formatted in UTC so the calendar day never shifts with the browser's clock. */
const dayLabel = (iso: string) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
export const rangeLabel = (row: Pick<TimeOffRow, 'startsOn' | 'endsOn'>) => {
  if (row.startsOn === row.endsOn) return dayLabel(row.startsOn);
  const n = daysBetween(row.startsOn, row.endsOn);
  return `${dayLabel(row.startsOn)} – ${dayLabel(row.endsOn)} (${n} days)`;
};

/**
 * Staff detail "Time off" tab (owner decisions 42, 48). A manager approves or declines what the staff member requested in
 * the staff app, cancels approved time off, or enters approved time off directly. Approved time off blocks new offers on
 * those days; the block itself is server-side (send and confirmation), never decided here.
 */
export default function StaffTimeOffTab({ staffId, staffName }: { staffId: string; staffName: string }) {
  const qc = useQueryClient();
  const queryKey = ['staff', staffId, 'time-off'];
  const list = useQuery({
    queryKey,
    queryFn: async () => (await api.get<TimeOffPage>(`/staff/${staffId}/time-off`, { params: { page: 1, limit: PAGE_LIMIT } })).data,
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey });
    void qc.invalidateQueries({ queryKey: ['time-off'] });
  };

  const [declining, setDeclining] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [cancelling, setCancelling] = useState<TimeOffRow | null>(null);

  const act = useFeedbackMutation<TimeOffRow, { id: string; action: Action }>({
    mutationFn: async ({ id, action }) =>
      (await api.post<TimeOffRow>(`/time-off/${id}/${action.kind}`, action.kind === 'decline' ? { reason: action.reason } : {})).data,
    successMessage: (_row, { action }) =>
      action.kind === 'approve' ? 'Time off approved.' : action.kind === 'decline' ? 'Time off declined.' : 'Time off cancelled.',
    errorFeedback: { fallback: 'Could not update this time off.' },
    onSuccess: () => {
      setDeclining(null);
      setReason('');
      setCancelling(null);
    },
    onSettled: refresh,
  });

  const rows = list.data?.data ?? [];
  const forbidden = list.isError && getApiErrorStatus(list.error) === 403;
  return (
    <div className="staff-reviews staff-time-off">
      <h2 className="sr-title">Time off</h2>
      <p className="sr-subtitle">
        Approved time off for {staffName} blocks new offers on those days (your organisation&apos;s time zone).
      </p>

      {!forbidden && <AddTimeOff staffId={staffId} onAdded={refresh} />}

      {list.isError ? (
        <div className="sr-card sr-error" role="alert">
          {forbidden ? (
            'You do not have permission to view time off.'
          ) : (
            <>
              Time off could not be loaded.{' '}
              <button type="button" className="sr-link" onClick={() => list.refetch()}>Retry</button>
            </>
          )}
        </div>
      ) : !list.data ? (
        <div className="sr-card sr-loading" role="status">Loading time off…</div>
      ) : rows.length === 0 ? (
        <div className="sr-card sr-empty">No time off yet. Requests from the staff app appear here for approval.</div>
      ) : (
        <ul className="sr-history" aria-label="Time off">
          {rows.map((row) => (
            <li key={row.id} className="sr-card sr-history-item">
              <div className="sr-card-head">
                <strong>{rangeLabel(row)}</strong>
                <span className={`sto-status sto-${row.status}`}>{STATUS_LABEL[row.status]}</span>
              </div>
              {row.note && <p className="sr-quote">“{row.note}”</p>}
              {row.status === 'declined' && row.declineReason && (
                <p className="sr-muted sr-meta">Reason: {row.declineReason}</p>
              )}

              {row.status === 'requested' && declining !== row.id && (
                <div className="sto-actions">
                  <button
                    type="button"
                    className="btn btn-dark btn-sm"
                    disabled={act.busy}
                    onClick={() => act.submit({ id: row.id, action: { kind: 'approve' } })}
                    aria-label={`Approve time off ${rangeLabel(row)}`}
                  >
                    Approve
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    disabled={act.busy}
                    onClick={() => { setDeclining(row.id); setReason(''); }}
                    aria-label={`Decline time off ${rangeLabel(row)}`}
                  >
                    Decline
                  </button>
                </div>
              )}

              {row.status === 'requested' && declining === row.id && (
                <form
                  className="sto-decline"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (reason.trim()) act.submit({ id: row.id, action: { kind: 'decline', reason: reason.trim() } });
                  }}
                >
                  <label className="sto-field">
                    <span>Reason (shown to the staff member)</span>
                    <textarea
                      value={reason}
                      maxLength={STAFF_TIME_OFF_TEXT_MAX}
                      rows={2}
                      required
                      onChange={(e) => setReason(e.target.value)}
                    />
                  </label>
                  <div className="sto-actions">
                    <button type="submit" className="btn btn-danger btn-sm" disabled={act.busy || !reason.trim()}>
                      Decline request
                    </button>
                    <button type="button" className="btn btn-outline btn-sm" disabled={act.busy} onClick={() => setDeclining(null)}>
                      Keep request
                    </button>
                  </div>
                </form>
              )}

              {row.status === 'approved' && (
                <div className="sto-actions">
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    disabled={act.busy}
                    onClick={() => setCancelling(row)}
                    aria-label={`Cancel time off ${rangeLabel(row)}`}
                  >
                    Cancel time off
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {list.data && list.data.total > rows.length && (
        <p className="sr-footnote">Showing the latest {rows.length} of {list.data.total}.</p>
      )}

      <ConfirmDialog
        open={!!cancelling}
        title="Cancel approved time off?"
        description={cancelling ? `${rangeLabel(cancelling)} will no longer block offers. The approval stays on record.` : undefined}
        confirmLabel="Cancel time off"
        cancelLabel="Keep it"
        destructive
        loading={act.busy}
        onConfirm={() => cancelling && act.submit({ id: cancelling.id, action: { kind: 'cancel' } })}
        onCancel={() => setCancelling(null)}
      />
    </div>
  );
}

/** Manager-entered time off: approved at once by the server (POST /staff/:id/time-off). */
function AddTimeOff({ staffId, onAdded }: { staffId: string; onAdded: () => void }) {
  const [open, setOpen] = useState(false);
  const [startsOn, setStartsOn] = useState('');
  const [endsOn, setEndsOn] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const add = useFeedbackMutation<TimeOffRow, { startsOn: string; endsOn: string; note?: string }>({
    mutationFn: async (body) => (await api.post<TimeOffRow>(`/staff/${staffId}/time-off`, body)).data,
    successMessage: 'Time off added.',
    errorFeedback: false,
    onSuccess: () => {
      setOpen(false);
      setStartsOn('');
      setEndsOn('');
      setNote('');
      setError(null);
      onAdded();
    },
    onError: (e) => setError(getApiErrorMessage(e, 'Could not add this time off.')),
  });

  if (!open) {
    return (
      <div className="sto-add-row">
        <button type="button" className="btn btn-outline btn-sm" onClick={() => setOpen(true)}>
          Add time off
        </button>
      </div>
    );
  }
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!startsOn || !endsOn) {
      setError('Choose the first and last day.');
      return;
    }
    if (endsOn < startsOn) {
      setError('The last day cannot be before the first day.');
      return;
    }
    setError(null);
    add.submit({ startsOn, endsOn, ...(note.trim() ? { note: note.trim() } : {}) });
  };
  return (
    <form className="sr-card sto-add" onSubmit={submit} aria-label="Add time off">
      <h3 className="sr-card-title">Add approved time off</h3>
      <div className="sto-dates">
        <label className="sto-field">
          <span>First day</span>
          <DateInput value={startsOn} onChange={setStartsOn} max={endsOn || undefined} />
        </label>
        <label className="sto-field">
          <span>Last day</span>
          <DateInput value={endsOn} onChange={setEndsOn} min={startsOn || undefined} />
        </label>
      </div>
      <label className="sto-field">
        <span>Note (optional)</span>
        <textarea value={note} maxLength={STAFF_TIME_OFF_TEXT_MAX} rows={2} onChange={(e) => setNote(e.target.value)} />
      </label>
      {error && <p className="sto-error" role="alert">{error}</p>}
      <div className="sto-actions">
        <button type="submit" className="btn btn-dark btn-sm" disabled={add.busy}>
          Add time off
        </button>
        <button type="button" className="btn btn-outline btn-sm" disabled={add.busy} onClick={() => { setOpen(false); setError(null); }}>
          Cancel
        </button>
      </div>
    </form>
  );
}
