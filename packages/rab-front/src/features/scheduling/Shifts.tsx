import { motion as arcMotion } from 'framer-motion';
import { recordAvatarStyle } from '../../shared/lib/recordAvatarColor';
import RecordOpenAction from '../../shared/components/RecordOpenAction';
import { useRecordSelection } from '../../shared/table-toolbar/useRecordSelection';
import { ListViewSelect, RecordFooter, ListError } from '../../shared/table-toolbar/ListPresentation';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  IconClock, IconSend, IconBan, IconRocket, IconPlus, IconArchive, IconArchiveOff, IconTimelineEvent,
} from '@tabler/icons-react';
import { api } from '../../shared/api';
import { fetchAllPages } from '../../shared/table-toolbar/pagination';
import { jobRolesQuery } from '../../shared/queries/navQueries';
import { authMeQuery, venuesWithArchivedQuery } from './schedulingQueries';
import { LIST_PAGE_SIZE } from '../../shared/table-toolbar/pageSize';
import { EmptyState, TableSkeleton } from '../../shared/components/LoadingState';
import PageHeader from '../../shared/components/PageHeader';
import TableViewControls, { TableSearchInput } from '../../shared/table-toolbar/TableToolbar';
import { useTableQueryState } from '../../shared/table-toolbar/useTableQueryState';
import { useColumnVisibility } from '../../shared/table-toolbar/useColumnVisibility';
import type { TableToolbarConfig } from '../../shared/table-toolbar/types';
import { useArchiveRestore } from '../../shared/hooks/useArchiveRestore';
import { useFeedbackMutation } from '../../shared/hooks/useFeedbackMutation';
import ShiftTimelinePanel from './ShiftTimelinePanel';
import MultiShiftOfferDialog from './MultiShiftOfferDialog';

interface Venue { id: string; name: string; status: string }
interface JobRole { id: string; name: string; defaultRatePence: number }
interface Shift {
  id: string;
  venueId: string;
  jobRoleId: string;
  startsAt: string;
  endsAt: string;
  breakMinutes: number;
  requiredCount: number;
  filledCount: number;
  payRatePence: number;
  status: string;
  notes?: string;
  /** Wave 5: set while an archived DRAFT (hidden unless "Show archived"). */
  archivedAt?: string | null;
}

const ACTIVE_STATUSES = ['open', 'offered', 'partially_filled'];

// Real ShiftStatus values (@rab/shared) — never invented.
const SHIFT_STATUS_OPTIONS = [
  { value: 'draft', label: 'Draft' },
  { value: 'pending_manager_approval', label: 'Pending approval' },
  { value: 'declined', label: 'Declined' },
  { value: 'open', label: 'Open' },
  { value: 'offered', label: 'Offered' },
  { value: 'partially_filled', label: 'Partially filled' },
  { value: 'fully_filled', label: 'Fully filled' },
  { value: 'confirmed', label: 'Confirmed' },
  { value: 'in_progress', label: 'In progress' },
  { value: 'completed', label: 'Completed' },
  { value: 'cancelled', label: 'Cancelled' },
];

const SHIFTS_TABLE_CONFIG: TableToolbarConfig = {
  storageKey: 'shifts',
  filters: [
    { key: 'status', label: 'Status', type: 'select', options: SHIFT_STATUS_OPTIONS },
    { key: 'startsAt', label: 'Shift date', type: 'dateRange' },
    // Wave 5: archived drafts are hidden by the server unless this is set.
    { key: 'includeArchived', label: 'Show archived', type: 'select', options: [{ value: 'true', label: 'Include archived drafts' }] },
  ],
  sorts: [
    { key: 'startsAt', label: 'Shift date', directions: ['asc', 'desc'], directionLabels: { asc: 'Earliest first', desc: 'Latest first' } },
    { key: 'venue', label: 'Venue', directions: ['asc', 'desc'] },
    { key: 'jobRole', label: 'Role', directions: ['asc', 'desc'] },
    { key: 'status', label: 'Status', directions: ['asc', 'desc'] },
    { key: 'createdAt', label: 'Created date', directions: ['desc', 'asc'], directionLabels: { desc: 'Newest first', asc: 'Oldest first' } },
  ],
  columns: [
    { key: 'venue', label: 'Venue', hideable: false },
    { key: 'role', label: 'Role', hideable: true },
    { key: 'date', label: 'Date', hideable: false },
    { key: 'time', label: 'Time', hideable: true },
    { key: 'filled', label: 'Filled', hideable: true },
    { key: 'rate', label: 'Rate', hideable: true },
    { key: 'status', label: 'Status', hideable: false },
  ],
  defaultSort: { key: 'startsAt', direction: 'asc' },
};

const fmtMoney = (pence: number) => `£${(pence / 100).toFixed(2)}`;
const fmtDate = (d: string) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const fmtTime = (d: string) => new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

function openSendOffer(shift: Shift) {
  document.dispatchEvent(new CustomEvent('open-send-offer', { detail: { shift } }));
}
function openCancelShift(shiftId: string) {
  document.dispatchEvent(new CustomEvent('open-cancel-shift', { detail: { shiftId } }));
}
function openCreateShift() {
  document.dispatchEvent(new CustomEvent('open-create-placement'));
}
function openShiftApproval(shiftId: string) {
  document.dispatchEvent(new CustomEvent('open-shift-approval', { detail: { shiftId } }));
}
function openShiftRequest() {
  document.dispatchEvent(new CustomEvent('open-shift-request'));
}
const REQUEST_STATUSES = ['pending_manager_approval', 'declined'];

export default function Shifts({ fixedStatus, title = "Shifts" }: { fixedStatus?: string; title?: string } = {}) {
  const qc = useQueryClient();
  const { data: me } = useQuery(authMeQuery);
  const isVenueManager = me?.roles.includes('venue_manager') ?? false;
  // Name resolution for historical shifts: archived venues included (wave 5 excludes them from the plain list).
  const { data: venues = [] } = useQuery(venuesWithArchivedQuery<Venue>());
  const { data: jobRoles = [] } = useQuery(jobRolesQuery<JobRole>());

  const config: TableToolbarConfig = {
    ...SHIFTS_TABLE_CONFIG,
    storageKey: fixedStatus ? `shifts-${fixedStatus}` : SHIFTS_TABLE_CONFIG.storageKey,
    filters: [
      { key: 'venueId', label: 'Venue', type: 'select', options: venues.map((v) => ({ value: v.id, label: v.name })) },
      ...SHIFTS_TABLE_CONFIG.filters.filter(field => !fixedStatus || field.key !== 'status'),
      { key: 'jobRoleId', label: 'Job role', type: 'select', options: jobRoles.map((r) => ({ value: r.id, label: r.name })) },
    ],
  };

  const { search, filters, sort, page, setPage, setSearch, setFilters, setSort, activeFilterCount } = useTableQueryState(config);
  const columnVisibility = useColumnVisibility(config.storageKey, config.columns);

  const params = { page, limit: LIST_PAGE_SIZE, q: search || undefined, ...filters, ...(fixedStatus ? { status: fixedStatus } : {}), sort: sort.sort, direction: sort.direction };
  const { data, isLoading, isFetching, isError, refetch } = useQuery({
    queryKey: ['shifts', params],
    queryFn: async () => { const { data } = await api.get<{ data: Shift[]; total: number }>('/shifts', { params }); return data; },
  });
  const shifts = data?.data ?? [];
  const [offerShiftIds, setOfferShiftIds] = useState<string[] | null>(null);
  // Venue Managers never send offers (no offer.send); the server refuses them anyway.
  const selection = useRecordSelection(shifts.map(row=>row.id), {
    actions: (ids) => isVenueManager ? [] : [{
      key: 'offer-to-staff',
      label: 'Offer to staff',
      icon: <IconSend size={14} />,
      onClick: () => setOfferShiftIds(ids),
      title: 'Offer every selected open shift to the same staff, all or nothing',
    }],
  });
  const total = data?.total ?? 0;

  const venueName = (id: string) => venues.find((v) => v.id === id)?.name ?? '–';
  const roleName = (id: string) => jobRoles.find((r) => r.id === id)?.name ?? '–';

  // POST /shifts/:id/publish. One publish at a time (the guard stops a double-click sending two), a success toast once
  // the server confirms, and the server's own reason when it refuses (e.g. an invalid transition → 409).
  const publish = useFeedbackMutation<unknown, string>({
    mutationFn: (id) => api.post(`/shifts/${id}/publish`),
    successMessage: 'Shift published.',
    errorFeedback: { fallback: 'Could not publish this shift. Please try again.' },
    onSettled: () => qc.invalidateQueries({ queryKey: ['shifts'] }),
  });
  // Only DRAFT shifts can be archived (a published shift is cancelled instead); the server enforces it.
  const shiftArchive = useArchiveRestore<Shift>({
    basePath: (shift) => `/shifts/${shift.id}`,
    noun: 'draft shift',
    name: (shift) => `${venueName(shift.venueId)} · ${fmtDate(shift.startsAt)}`,
    invalidate: [['shifts']],
    archiveNote: 'Restore it before publishing.',
  });
  const [timelineFor, setTimelineFor] = useState<Shift | null>(null);

  const isVisible = columnVisibility.isVisible;
  const isFiltered = activeFilterCount > 0 || Boolean(search);

  return (
    <div className="page">
      <PageHeader title={title} action={isVenueManager ? (
            <button className="btn btn-dark" onClick={openShiftRequest}>
              <IconPlus size={14}/> Request shift
            </button>
          ) : (
            <button className="btn btn-dark" onClick={openCreateShift}>
              <IconPlus size={14}/> New shift
            </button>
          )}
        tabs={!fixedStatus && <>
        {[{label:'All shifts', status:''}, {label:'Upcoming', status:'upcoming'}, {label:'Completed', status:'completed'}].map(view => {
          const active = view.status === 'upcoming' ? !!filters.startsAtFrom && !filters.status : view.status === 'completed' ? filters.status === 'completed' : !filters.status && !filters.startsAtFrom;
          return <button key={view.label} className={`tab-link ${active ? 'active' : ''}`} onClick={() => setFilters({...filters, status: view.status === 'completed' ? 'completed' : '', startsAtFrom: view.status === 'upcoming' ? new Date().toLocaleDateString('sv-SE') : ''})}>{view.label}{active && <span className="tab-count"> · {total}</span>}</button>;
        })}
        </>}
      />

      <div className="list-toolbar-row">
        <ListViewSelect label="Shifts view" value={fixedStatus ?? filters.status ?? ''} options={fixedStatus ? [{value:fixedStatus, label:title}] : [{value:'', label:'All shifts'}, ...SHIFT_STATUS_OPTIONS]} onChange={status => setFilters({...filters, status})} />
        <TableSearchInput value={search} onChange={setSearch} />
        <div className="list-toolbar-actions">
          {selection.summary}
          <TableViewControls
            config={config}
            filters={filters}
            onFiltersChange={setFilters}
            sort={sort}
            onSortChange={setSort}
            activeFilterCount={activeFilterCount}
            columnVisibility={columnVisibility}
          />
        </div>
      </div>

      <div className={`table-container${isFetching ? ' table-loading' : ''}`}>
        {isLoading ? (
          <TableSkeleton columns={8} />
        ) : isError ? <ListError retry={refetch} /> : (
          <table className="table shifts-table">
            <thead>
              <tr>
                <th className="checkbox-col">{selection.allCheckbox}</th>
                {isVisible('venue') && <th>Venue</th>}
                {isVisible('role') && <th>Role</th>}
                {isVisible('date') && <th>Date</th>}
                {isVisible('time') && <th>Time</th>}
                {isVisible('filled') && <th>Filled</th>}
                {isVisible('rate') && <th>Rate</th>}
                {isVisible('status') && <th>Status</th>}
                <th style={{ width: 120 }} />
              </tr>
            </thead>
            <tbody>
              {shifts.map((s) => {
                const isRequest = REQUEST_STATUSES.includes(s.status);
                return (
                <arcMotion.tr layout="position" initial={false} transition={{layout:{type:"spring",stiffness:340,damping:34}}}
                  key={s.id}
                  className={selection.isSelected(s.id) ? "row-selected" : undefined}
                  onClick={isRequest ? () => openShiftApproval(s.id) : undefined}
                  style={isRequest ? { cursor: 'pointer' } : undefined}
                >
                  <td className="checkbox-col" onClick={e=>e.stopPropagation()}>{selection.checkbox(s.id,venueName(s.venueId))}</td>
                  {isVisible('venue') && (
                    <td>
                      <button type="button" onClick={event => { event.stopPropagation(); isRequest ? openShiftApproval(s.id) : setTimelineFor(s); }} className="record-chip object-name-chip">
                        <span className="mini-avatar" style={recordAvatarStyle(venueName(s.venueId))}>{venueName(s.venueId)[0]}</span>
                        {venueName(s.venueId)}
                      </button>
                      <RecordOpenAction label={`Open shift at ${venueName(s.venueId)}`} onOpen={() => isRequest ? openShiftApproval(s.id) : setTimelineFor(s)}/>
                    </td>
                  )}
                  {isVisible('role') && <td className="cell-muted">{roleName(s.jobRoleId)}</td>}
                  {isVisible('date') && <td className="cell-muted">{fmtDate(s.startsAt)}</td>}
                  {isVisible('time') && <td><span className="cell-icon-text"><IconClock size={13} />{fmtTime(s.startsAt)}–{fmtTime(s.endsAt)}</span></td>}
                  {isVisible('filled') && <td className="cell-muted">{s.filledCount} / {s.requiredCount}</td>}
                  {isVisible('rate') && <td>{fmtMoney(s.payRatePence)}/hr</td>}
                  {isVisible('status') && (
                    <td>
                      <span className={`badge badge-${s.status}`}>
                        {s.status === 'pending_manager_approval' ? 'Pending approval' : s.status.replace(/_/g, ' ')}
                      </span>
                      {s.archivedAt && <span className="badge badge-archived" style={{ marginLeft: 6 }}>Archived</span>}
                    </td>
                  )}
                  <td onClick={(e) => e.stopPropagation()}>
                    <div className="row-actions action-btns">
                      {s.status === 'pending_manager_approval' && (
                        <button className="btn-icon success" title="Review request" onClick={() => openShiftApproval(s.id)}>
                          <IconRocket size={14} />
                        </button>
                      )}
                      {s.status === 'draft' && !s.archivedAt && (
                        <button className="btn-icon success" title="Publish" aria-label="Publish shift" disabled={publish.busy} aria-busy={(publish.busy && publish.variables === s.id) || undefined} onClick={() => publish.submit(s.id)}>
                          <IconRocket size={14} />
                        </button>
                      )}
                      {s.status === 'draft' && !isVenueManager && (
                        s.archivedAt ? (
                          <button className="btn-icon" title="Restore draft" aria-label="Restore draft" onClick={() => shiftArchive.request(s, 'restore')}>
                            <IconArchiveOff size={14} />
                          </button>
                        ) : (
                          <button className="btn-icon danger" title="Archive draft" aria-label="Archive draft" onClick={() => shiftArchive.request(s, 'archive')}>
                            <IconArchive size={14} />
                          </button>
                        )
                      )}
                      {!isVenueManager && (
                        <button className="btn-icon" title="Timeline" aria-label="Shift timeline" onClick={() => setTimelineFor(s)}>
                          <IconTimelineEvent size={14} />
                        </button>
                      )}
                      {ACTIVE_STATUSES.includes(s.status) && s.filledCount < s.requiredCount && (
                        <button className="btn-icon" title="Send offer" onClick={() => openSendOffer(s)}>
                          <IconSend size={14} />
                        </button>
                      )}
                      {!['cancelled', 'completed', ...REQUEST_STATUSES].includes(s.status) && (
                        <button className="btn-icon danger" title="Cancel shift" onClick={() => openCancelShift(s.id)}>
                          <IconBan size={14} />
                        </button>
                      )}
                    </div>
                  </td>
                </arcMotion.tr>
                );
              })}
              {shifts.length === 0 && (
                <tr><td colSpan={9}>
                  {isFiltered ? (
                    <EmptyState
                      variant="matches"
                      title="No results match these filters."
                      description="Try different values, or clear filters to see the full list."
                      action={<button className="btn btn-outline" onClick={() => { setSearch(''); setFilters({}); }}>Clear filters</button>}
                    />
                  ) : (
                    <EmptyState variant="shifts" title="A little space for the next shift" description="Create a shift and bring your schedule to life." />
                  )}
                </td></tr>
              )}
            </tbody>
          </table>
        )}
      </div>
<RecordFooter total={total} page={page} onPage={setPage} pageSize={LIST_PAGE_SIZE} />
      {shiftArchive.dialog}
      <MultiShiftOfferDialog
        open={offerShiftIds !== null}
        shifts={(offerShiftIds ?? []).flatMap((id) => {
          const s = shifts.find((row) => row.id === id);
          return s ? [{ id: s.id, startsAt: s.startsAt, endsAt: s.endsAt, status: s.status, venueName: venueName(s.venueId), roleName: roleName(s.jobRoleId) }] : [];
        })}
        onClose={() => setOfferShiftIds(null)}
        onSent={() => { setOfferShiftIds(null); selection.clear(); }}
      />
      <ShiftTimelinePanel
        shiftId={timelineFor?.id ?? null}
        title={timelineFor ? `${venueName(timelineFor.venueId)} · ${fmtDate(timelineFor.startsAt)}` : undefined}
        onClose={() => setTimelineFor(null)}
      />
    </div>
  );
}
