import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  IconArrowUpRight,
  IconCalendarEvent,
  IconMail,
  IconBuilding,
  IconClock,
  IconClipboardCheck,
} from '@tabler/icons-react';
import { api } from '../../shared/api';
import { fetchAllPages } from '../../shared/table-toolbar/pagination';
import { runAutomatic } from '../../shared/lib/user-activity';
import PageHeader from '../../shared/components/PageHeader';
import { ListSkeleton } from '../../shared/components/LoadingState';
import { ListError, useRetryUnlessPermanent } from '../../shared/table-toolbar/ListPresentation';
import {
  upcomingShifts,
  awaitingOffers,
  when,
  londonDate,
  previousMonth,
  LONDON,
  statusLabel,
  isUrgent,
  type Shift,
  type Offer,
  type Request,
  type PayrollReviewPeriod,
  type PayrollReviewRow,
} from './upNextModel';
import './up-next.css';
export { upcomingShifts } from './upNextModel';

type QueryState = { isLoading: boolean; isError: boolean; error: unknown; refetch: () => unknown };
function Section({
  title,
  hint,
  to,
  query,
  empty,
  children,
  count,
}: {
  title: string;
  hint?: string;
  to?: string;
  query?: QueryState;
  empty: string;
  children: ReactNode;
  count: number;
}) {
  return (
    <section aria-label={title}>
      <div className="up-next-section-head">
        <h2>
          {title}
          {hint && <span>{hint}</span>}
        </h2>
        {to && (
          <Link to={to}>
            View all <IconArrowUpRight size={12} />
          </Link>
        )}
      </div>
      {query?.isLoading ? (
        <ListSkeleton rows={3} />
      ) : query?.isError ? (
        <ListError error={query.error} retry={query.refetch} />
      ) : count ? (
        <ul className="up-next-list">{children}</ul>
      ) : (
        <p className="up-next-empty">{empty}</p>
      )}
    </section>
  );
}
function Row({
  name,
  detail,
  status,
  date,
  urgent = false,
  icon,
  to,
  onOpen,
}: {
  name: string;
  detail: string;
  status: string;
  date?: string;
  urgent?: boolean;
  icon: ReactNode;
  to?: string;
  onOpen?: () => void;
}) {
  const content = (
    <>
      <span className="up-next-row-icon">{icon}</span>
      <span className="up-next-label">
        <span className="up-next-name">{name}</span>
        <small>{detail}</small>
      </span>
      <span className="up-next-meta">
        <span className={urgent ? 'up-next-status urgent' : 'up-next-status'}>{status}</span>
        {date && <time dateTime={date}>{when(date)}</time>}
      </span>
      <span className="up-next-open" aria-hidden="true">
        <IconArrowUpRight size={16} />
      </span>
    </>
  );
  return (
    <li>
      {to ? (
        <Link to={to}>{content}</Link>
      ) : (
        <button type="button" onClick={onOpen}>
          {content}
        </button>
      )}
    </li>
  );
}
/**
 * What Up next borrows from other features. The shell composes it (shell/UpNextRoute.tsx), so this feature never imports
 * another feature directly: the AI composer, the scheduling timeline panel and the payroll approvability rule come in here.
 */
export interface UpNextProps {
  /** The signed-in account and workspace; every query key carries it, so a switch never shows the previous scope's data. */
  scope: string;
  /** The assistant entry rendered under the queues. */
  composer: ReactNode;
  ShiftTimeline: ComponentType<{ shiftId: string | null; title?: string; onClose: () => void }>;
  /** The payroll feature's own rule for a row this manager may approve. */
  isPayrollApprovable: (row: PayrollReviewRow) => boolean;
}
export default function UpNext(props: UpNextProps) {
  return <UpNextContent key={props.scope} {...props} />;
}
function UpNextContent({ scope, composer, ShiftTimeline, isPayrollApprovable }: UpNextProps) {
  const [now, setNow] = useState(() => new Date());
  const [timeline, setTimeline] = useState<Shift | null>(null);
  useEffect(() => {
    // I1: the clock tick is automatic. Rendered synchronously inside the automatic window, so the fetch a new London day
    // (a new query key) starts is marked background like a poll.
    const timer = window.setInterval(() => runAutomatic(() => flushSync(() => setNow(new Date()))), 30000);
    return () => window.clearInterval(timer);
  }, []);
  const retry = useRetryUnlessPermanent();
  const day = londonDate(now),
    month = day.slice(0, 7);
  const caps = useQuery({
    queryKey: ['up-next', scope, 'capabilities'],
    queryFn: async () => (await api.get<Record<string, boolean>>('/auth/capabilities')).data,
    retry,
    staleTime: 60000,
  });
  const can = (permission: string) => caps.data?.[permission] === true;
  const readSchedule = can('schedule.view'),
    reviewOffers = readSchedule && can('offer.confirm'),
    reviewRequests = can('staffing_request.approve');
  const reviewPayroll = can('payroll.view') && (can('payroll.approve') || can('attendance.view'));
  const shifts = useQuery({
    queryKey: ['up-next', scope, 'shifts', day],
    enabled: readSchedule,
    retry,
    refetchInterval: 60000,
    // BUG-007: every page of the window, not the first 100 rows. Past, draft and cancelled rows in the window used to
    // take up the cap, so an unfilled shift further on (or an urgent offer, below) never reached the page.
    queryFn: () =>
      fetchAllPages<Shift>('/shifts', {
        from: new Date(now.getTime() - 86400000).toISOString(),
        to: new Date(now.getTime() + 14 * 86400000).toISOString(),
        sort: 'startsAt',
        direction: 'asc',
      }),
  });
  const venues = useQuery({
    queryKey: ['up-next', scope, 'venues'],
    enabled: readSchedule && can('venue.view'),
    retry,
    queryFn: () => fetchAllPages<{ id: string; name: string }>('/venues'),
  });
  const offers = useQuery({
    queryKey: ['up-next', scope, 'offers'],
    enabled: reviewOffers,
    retry,
    refetchInterval: 30000,
    queryFn: () => fetchAllPages<Offer>('/offers', { status: 'staff_accepted', sort: 'sentAt', direction: 'asc' }),
  });
  const requests = useQuery({
    queryKey: ['up-next', scope, 'requests'],
    enabled: reviewRequests,
    retry,
    refetchInterval: 60000,
    queryFn: () => fetchAllPages<Request>('/shifts/requests', { status: 'pending' }),
  });
  const lastMonth = previousMonth(month);
  const payroll = useQuery({
    queryKey: ['up-next', scope, 'payroll', lastMonth, month],
    enabled: reviewPayroll,
    retry,
    // WB4 (owner, 2026-12-19: "fetch on open now"): the payroll months are read once each time Up next opens, not
    // re-downloaded every 60 s. 'always' so a reopen inside the 30 s app-wide staleTime still reads them again.
    refetchOnMount: 'always',
    // U-b (owner, 2027-01-02): last month too, so on the 1st last month's unreviewed timesheets stay on the to-do list
    // instead of dropping off it. The same endpoint and permission, one more GET; either read failing fails the section.
    queryFn: async () => {
      const read = async (m: string) =>
        (await api.get<PayrollReviewPeriod>('/payroll/period', { params: { month: m } })).data.rows ?? [];
      const [previous, current] = await Promise.all([read(lastMonth), read(month)]);
      return { previous, current };
    },
  });
  const upcoming = upcomingShifts(shifts.data ?? [], now),
    accepted = awaitingOffers(offers.data ?? [], now);
  const gaps = upcoming.filter((s) => s.filledCount < s.requiredCount).slice(0, 3);
  const urgent = accepted.filter((o) => isUrgent(o.expiresAt, now));
  const pending = (requests.data ?? []).filter((r) => r.status === 'pending_manager_approval').sort((a,b) => Date.parse(a.startsAt)-Date.parse(b.startsAt));
  // Last month's rows first: they are the older, more overdue work. Once per attendance: a shift moved across the month
  // boundary between the two reads can come back in both (and would repeat a React key).
  const seenAttendance = new Set<string>();
  const payrollRows = (payroll.data ? [...payroll.data.previous, ...payroll.data.current] : []).filter(
    (r) => !seenAttendance.has(r.attendanceId) && !!seenAttendance.add(r.attendanceId),
  );
  const reviews = payrollRows.filter(
    (r) =>
      (can('payroll.approve') && isPayrollApprovable(r)) ||
      (can('attendance.view') && ['under_review', 'disputed'].includes(r.attendanceStatus)),
  );
  const venue = (s: Shift) =>
    s.venueName || venues.data?.find((v) => v.id === s.venueId)?.name || 'Upcoming shift';
  const offerRow = (o: Offer) => (
    <Row
      key={o.id}
      name={o.staffName || 'Accepted offer'}
      detail={[
        o.venueName,
        o.startsAt ? 'Assignment ' + when(o.startsAt) : '',
        o.offerKind && o.offerKind !== 'standard' ? statusLabel(o.offerKind) : '',
      ]
        .filter(Boolean)
        .join(' · ')}
      status={isUrgent(o.expiresAt, now) ? 'Expires soon' : 'Awaiting confirmation'}
      date={o.expiresAt}
      urgent={isUrgent(o.expiresAt, now)}
      icon={<IconMail size={16} />}
      to="/offers?status=staff_accepted"
    />
  );
  const attentionQueries = [
    ...(readSchedule ? [shifts] : []),
    ...(reviewOffers ? [offers] : []),
    ...(reviewRequests ? [requests] : []),
  ];
  return (
    <div className="up-next-page">
      <PageHeader title="Up next" />
      <main className="up-next-content">
        <header className="up-next-intro">
          <p className="up-next-date">
            {now.toLocaleDateString('en-GB', {
              timeZone: LONDON,
              weekday: 'long',
              day: 'numeric',
              month: 'long',
            })}
          </p>
          <h1>Your next move.</h1>
          <p>A clear view of your team, shifts and priorities.</p>
          <span>
            <IconClock size={12} /> London time
          </span>
        </header>
        {caps.isLoading ? (
          <ListSkeleton rows={4} />
        ) : caps.isError ? (
          <ListError error={caps.error} retry={caps.refetch} />
        ) : (
          <>
            {(readSchedule || reviewRequests) && (
              <Section
                title="Needs your attention"
                hint="Priorities to review"
                empty="Nothing needs immediate attention in the loaded schedule."
                count={gaps.length + urgent.length + pending.length}
                query={{
                  isLoading: attentionQueries.some((q) => q.isLoading),
                  isError: attentionQueries.some((q) => q.isError),
                  error: attentionQueries.find((q) => q.isError)?.error,
                  refetch: () => Promise.all(attentionQueries.map((q) => q.refetch())),
                }}
              >
                {urgent.slice(0, 3).map(offerRow)}
                {pending.slice(0, 3).map((r) => (
                  <Row
                    key={r.id}
                    name={r.venueName}
                    detail={'Venue request · ' + r.requiredCount + ' staff requested'}
                    status="Pending approval"
                    date={r.startsAt}
                    icon={<IconBuilding size={16} />}
                    onOpen={() =>
                      document.dispatchEvent(
                        new CustomEvent('open-shift-approval', { detail: { shiftId: r.id } }),
                      )
                    }
                  />
                ))}
                {gaps.map((s) => (
                  <Row
                    key={s.id}
                    name={venue(s)}
                    detail={
                      s.requiredCount -
                      s.filledCount +
                      ' unfilled ' +
                      (s.requiredCount - s.filledCount === 1 ? 'position' : 'positions')
                    }
                    status={statusLabel(s.status)}
                    date={s.startsAt}
                    icon={<IconCalendarEvent size={16} />}
                    onOpen={() => setTimeline(s)}
                  />
                ))}
              </Section>
            )}
            {attentionQueries.some((q) => q.isLoading) && (
              <p className="up-next-notice">Checking for further priorities…</p>
            )}
            {attentionQueries.some((q) => q.isError) && (
              <p className="up-next-notice" role="status">
                Some priorities could not be loaded. Retry the affected section below.
              </p>
            )}
            {reviewRequests && requests.isError && (
              <ListError error={requests.error} retry={requests.refetch} />
            )}
            {reviewRequests && pending.length > 3 && (
              <Link className="up-next-more" to="/venue-offers">
                View all venue requests
              </Link>
            )}
            {readSchedule && (
              <Section
                title="Upcoming shifts"
                hint="Next 14 days · first 6"
                to="/shifts"
                query={shifts}
                count={upcoming.length}
                empty="No upcoming shifts to show. Your next shifts will appear here."
              >
                {upcoming.slice(0, 6).map((s) => (
                  <Row
                    key={s.id}
                    name={venue(s)}
                    detail={s.filledCount + ' / ' + s.requiredCount + ' staffed · Ends ' + when(s.endsAt)}
                    status={statusLabel(s.status)}
                    date={s.startsAt}
                    icon={<IconCalendarEvent size={16} />}
                    onOpen={() => setTimeline(s)}
                  />
                ))}
              </Section>
            )}
            {reviewOffers && (
              <Section
                title="Awaiting confirmation"
                hint="Manual review · first 6"
                to="/offers?status=staff_accepted"
                query={offers}
                count={accepted.length}
                empty="You're up to date. No accepted offers are waiting for confirmation."
              >
                {accepted.slice(0, 6).map(offerRow)}
              </Section>
            )}
            {reviewPayroll && (
              <Section
                title="Attendance & timesheets"
                hint="This month and last month · first 6"
                to="/payroll"
                query={payroll}
                count={reviews.length}
                empty="No attendance or timesheets need your review this month or last month."
              >
                {reviews.slice(0, 6).map((r) => (
                  <Row
                    key={r.attendanceId}
                    name={r.staffName}
                    detail={r.venueName}
                    status={
                      ['under_review', 'disputed'].includes(r.attendanceStatus)
                        ? statusLabel(r.attendanceStatus)
                        : 'Ready for payroll review'
                    }
                    date={r.startsAt}
                    icon={<IconClipboardCheck size={16} />}
                    to="/payroll"
                  />
                ))}
              </Section>
            )}
            {!readSchedule && !reviewRequests && !reviewPayroll && (
              <p className="up-next-empty">No staffing queues are available with your current permissions.</p>
            )}
          </>
        )}
        {composer}
      </main>
      <ShiftTimeline
        shiftId={timeline?.id ?? null}
        title={timeline ? venue(timeline) : undefined}
        onClose={() => setTimeline(null)}
      />
    </div>
  );
}
