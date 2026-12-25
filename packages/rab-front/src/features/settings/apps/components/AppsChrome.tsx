import { Fragment, useId, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { IconChevronRight, IconCode, IconSearch, IconX, type Icon as TablerIcon } from '@tabler/icons-react';

import { PageSlot, usePageSlots } from '../../../../shared/page-slots';
import { APPS_ROOT } from '../constants/appsConstants';


/** Case-insensitive "contains"; the server already limited the rows to what this user may see. */
export const matches = (text: string, query: string) => text.toLowerCase().includes(query.trim().toLowerCase());

/**
 * The Apps page frame: breadcrumb (left), icon + title (centre), actions (right) in the settings top bar, then an optional
 * tab strip and ONE scroll area under the fixed header with the centred 696 px column. Outside the shell (unit tests)
 * the same parts render inline.
 */
export function AppsShell({
  title,
  Icon,
  links = [],
  actions,
  tabs,
  children,
}: {
  title: string;
  Icon: TablerIcon;
  links?: Array<[string, string]>;
  actions?: ReactNode;
  tabs?: ReactNode;
  children: ReactNode;
}) {
  const { pathname } = useLocation();
  const slots = usePageSlots();
  const crumbs = (
    <nav className="settings-reference-crumb cfa-crumbs" aria-label="Breadcrumb">
      {[['/settings/my-workspace', 'Workspace'] as [string, string], ...links].map(([to, name]) => (
        <Fragment key={to}>
          <Link to={to}>{name}</Link>
          <span aria-hidden="true">/</span>
        </Fragment>
      ))}
      <span aria-current="page">{title}</span>
    </nav>
  );
  const heading = (
    <h1 className="settings-shell-title cfa-title">
      <Icon size={15} aria-hidden="true" />
      <span>{title}</span>
    </h1>
  );
  const actionBar = actions ? <div className="settings-header-actions cfa-actions">{actions}</div> : null;
  return (
    <div className="cf-apps">
      {slots ? (
        <>
          <PageSlot name="tabs">{crumbs}</PageSlot>
          <PageSlot name="title">{heading}</PageSlot>
          {actionBar && <PageSlot name="actions">{actionBar}</PageSlot>}
        </>
      ) : (
        <div className="cfa-inline-header">
          {crumbs}
          {heading}
          {actionBar}
        </div>
      )}
      {tabs}
      <div key={pathname} className="cfa-scroll">
        <div className="cfa-body" id="cfa-panel">
          {children}
        </div>
      </div>
    </div>
  );
}

/** Search with ONE focus border on the whole control (icon, input and clear button share it). */
export function AppsSearch({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <div className="cfa-search">
      <IconSearch size={15} aria-hidden="true" />
      <label htmlFor={id} className="visually-hidden">
        {label}
      </label>
      <input
        id={id}
        type="search"
        placeholder={label}
        value={value}
        maxLength={80}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && value) {
            e.preventDefault();
            onChange('');
          }
        }}
      />
      {value && (
        <button type="button" className="cfa-search-clear" aria-label="Clear search" onClick={() => onChange('')}>
          <IconX size={13} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

export interface AppsRow {
  key: string;
  name: string;
  Icon?: TablerIcon;
  /** CSS colour for the row icon. */
  colour?: string;
  values: ReactNode[];
  /** Destination; a row without one is read-only: no pointer, no chevron, not focusable. */
  to?: string | null;
  mark?: string;
}

/**
 * The Apps list table: a header row and full-width rows. Linked rows are real router links (keyboard: Tab + Enter);
 * read-only rows are plain text. No `title` attributes repeat cell text (no native tooltip over Standard / Workspace).
 */
export function AppsTable({ rows, headers, kind = 'resources', caption }: { rows: AppsRow[]; headers: string[]; kind?: string; caption: string }) {
  return (
    <div className={`cfa-table cfa-${kind}`} data-caption={caption}>
      <div className="cfa-head" aria-hidden="true">
        {headers.map((h) => (
          <span key={h}>
            {h}
          </span>
        ))}
      </div>
      {rows.map(({ key, name, Icon, colour, values, to, mark }) => {
        const inside = (
          <>
            <span>
              {Icon && <Icon size={15} aria-hidden="true" style={colour ? { color: colour } : undefined} />}
              <b>{name}</b>
            </span>
            {values.map((v, j) => (
              <span key={j}>
                {v}
              </span>
            ))}
            {to && <IconChevronRight className="cfa-next" size={14} aria-hidden="true" />}
          </>
        );
        return to ? (
          <Link key={key} to={to} className={`cfa-row cfa-link ${mark ?? ''}`}>
            {inside}
          </Link>
        ) : (
          <div key={key} className={`cfa-row ${mark ?? ''}`}>
            {inside}
          </div>
        );
      })}
    </div>
  );
}

export function AppsSection({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <section className="cfa-section">
      <h3>{title}</h3>
      {description && <p>{description}</p>}
      {children}
    </section>
  );
}

export function FunctionUnavailable() {
  return (
    <AppsShell
      title="Function unavailable"
      Icon={IconCode}
      links={[
        [APPS_ROOT, 'Apps'],
        [`${APPS_ROOT}/custom`, 'Custom'],
      ]}
    >
      <AppsSection title="Function unavailable" description="This function does not exist, or it is not one of yours.">
        <Link to={`${APPS_ROOT}/custom/functions`}>Back to logic functions</Link>
      </AppsSection>
    </AppsShell>
  );
}

