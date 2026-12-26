import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  IconApps,
  IconAppsFilled,
  IconBook,
  IconCode,
  IconDashboard,
  IconFlag,
  IconLayout,
  IconLayoutNavbar,
  IconListDetails,
  IconLock,
  IconPlus,
  IconShield,
  IconTable,
  IconTool,
  type Icon as TablerIcon,
} from '@tabler/icons-react';

import { getApiErrorCode } from '../../../shared/lib/apiError';
import { AppsFilter, AppsSearch, AppsSection, AppsShell, AppsTable, FunctionUnavailable, matches, type AppsRow } from './components/AppsChrome';
import { APPS_ROOT } from './constants/appsConstants';
import { permissionFlagText } from './constants/permissionFlagText';
import { appsApi, appsKeys } from './appsApi';
import type { AppsInventoryItem, AppsStandardResource, AppsStandardResourceKey, LogicFunctionSummaryView, LogicFunctionTriggerKey } from './types/appsTypes';
import LogicFunctionEditor from './LogicFunctionEditor';
import './apps.css';

const ROLE_EDITOR = '/settings/workspace/members/roles/';

const APPS = [
  { id: 'standard', name: 'Standard', type: 'Built-in', Icon: IconAppsFilled, desc: 'Crewflow views, skills, tools and permissions.' },
  { id: 'custom', name: 'Custom', type: 'Local', Icon: IconApps, desc: 'Your logic functions and custom workspace roles.' },
] as const;
type AppId = (typeof APPS)[number]['id'];

/** Standard resources: URL segment, title, icon, description and table headers (the demo's names and order). */
const STANDARD: Record<AppsStandardResourceKey, { slug: string; title: string; Icon: TablerIcon; info: string }> = {
  views: { slug: 'views', title: 'Views', Icon: IconTable, info: 'Saved tables, boards and calendars' },
  viewFields: { slug: 'fields', title: 'View fields', Icon: IconListDetails, info: 'Fields shown in each view and their order' },
  pageLayouts: { slug: 'layouts', title: 'Page layouts', Icon: IconLayout, info: 'Layouts for workspace pages' },
  pageLayoutTabs: { slug: 'tabs', title: 'Page layout tabs', Icon: IconLayoutNavbar, info: 'Tabs inside a page layout' },
  navigationItems: { slug: 'navigation', title: 'Navigation items', Icon: IconDashboard, info: 'Shortcuts in the workspace sidebar' },
  aiSkills: { slug: 'skills', title: 'Skills', Icon: IconBook, info: 'Instructions for your AI assistant' },
  aiTools: { slug: 'tools', title: 'Tools', Icon: IconTool, info: 'Built-in actions for the assistant' },
  permissionFlags: { slug: 'permissions', title: 'Permission flags', Icon: IconFlag, info: 'Access to specific features' },
};
/**
 * Owner H80 items 4 and 5 (match the demo): Views lists Name / Object / Fields and Permission flags Name / Description /
 * Access, each with a filter on its middle or last column. Every other Standard list stays Name / Description.
 */
const STANDARD_TABLE: Partial<Record<AppsStandardResourceKey, { headers: string[]; filter: { label: string; column: number }; values: (i: AppsInventoryItem) => { name: string; values: string[] } }>> = {
  views: {
    headers: ['Name', 'Object', 'Fields'],
    filter: { label: 'Filter by object', column: 0 },
    values: (i) => ({ name: i.label, values: [i.description ?? '', ''] }),
  },
  permissionFlags: {
    headers: ['Name', 'Description', 'Access'],
    filter: { label: 'Filter by access', column: 1 },
    values: (i) => {
      const text = permissionFlagText(i.key, i.description);
      return { name: text.name, values: [text.description, i.allowed === true ? 'Allowed' : i.allowed === false ? 'Not allowed' : ''] };
    },
  },
};

const SECTIONS: Array<[AppsStandardResource['section'], string, string]> = [
  ['interface', 'Interface', 'How records are shown and navigated.'],
  ['automationAndAi', 'Automation and AI', 'Skills and tools available to your role.'],
  ['access', 'Access', 'Who can see and do what.'],
];
const SECTION_COLOUR: Record<AppsStandardResource['section'], string> = {
  interface: 'var(--cfa-violet)',
  automationAndAi: 'var(--cfa-orange)',
  access: 'var(--cfa-red)',
};

/**
 * The server's `unavailableReason` for a Standard resource, as fixed text. Only the server's own codes are shown; an
 * unknown code shows no reason at all (never one guessed here).
 */
const UNAVAILABLE_REASON: Record<NonNullable<AppsStandardResource['unavailableReason']>, string> = {
  not_in_crewflow: 'Not part of Crewflow',
  not_permitted: 'Not available to you',
};
const unavailableText = (reason: unknown): string | undefined =>
  typeof reason === 'string' && Object.prototype.hasOwnProperty.call(UNAVAILABLE_REASON, reason) ? UNAVAILABLE_REASON[reason as keyof typeof UNAVAILABLE_REASON] : undefined;

const TRIGGER_LABEL: Record<LogicFunctionTriggerKey, string> = { ai: 'Tool', http: 'HTTP', cron: 'Cron', database: 'Database', workflow: 'Workflow' };

export const duration = (s: number) => (s % 60 ? `${s} s` : `${s / 60} min`);

export function TriggerBadge({ triggers }: { triggers: LogicFunctionTriggerKey[] }) {
  const names = (['ai', 'http', 'cron', 'database', 'workflow'] as const).filter((k) => triggers.includes(k)).map((k) => TRIGGER_LABEL[k]);
  return (
    <small className="cfa-trigger" aria-label={names.join(', ') || 'Manual'}>
      {names[0] ?? 'Manual'}
      {names.length > 1 ? ` +${names.length - 1}` : ''}
    </small>
  );
}

function StatusLine({ children, alert = false }: { children: React.ReactNode; alert?: boolean }) {
  return (
    <p className="cfa-empty" role={alert ? 'alert' : 'status'}>
      {children}
    </p>
  );
}

function Installed() {
  const [query, setQuery] = useState('');
  const rows: AppsRow[] = APPS.filter((a) => matches(`${a.name} ${a.type} ${a.desc}`, query)).map((a) => ({
    key: a.id,
    name: a.name,
    Icon: a.Icon,
    mark: `cfa-${a.id}`,
    values: [a.type, a.desc],
    to: `${APPS_ROOT}/${a.id}`,
  }));
  return (
    <AppsShell
      title="Apps"
      Icon={IconApps}
      tabs={
        <div className="cfa-tabs" role="tablist" aria-label="Apps">
          <button type="button" role="tab" aria-selected="true" onClick={() => setQuery('')}>
            <IconApps size={15} aria-hidden="true" />
            Installed
          </button>
        </div>
      }
    >
      <AppsSection title="Installed apps" description="All the applications currently installed on this workspace">
        <AppsSearch label="Search an application" value={query} onChange={setQuery} />
        <AppsTable rows={rows} headers={['Name', 'Type', 'Description']} kind="installed" caption="Installed apps" />
        {!rows.length && <StatusLine>No matching applications.</StatusLine>}
      </AppsSection>
    </AppsShell>
  );
}

/** A resource as the Overview and Resource pages see it (Standard from the inventory, Custom from the custom view). */
interface Resource {
  slug: string;
  title: string;
  Icon: TablerIcon;
  colour: string;
  info: string;
  count: number;
  rows: AppsRow[];
  headers: string[];
  kind: string;
  create?: [string, string];
  /** A filter on one value column (index into `values`), as in the demo's funnel beside the search. */
  filter?: { label: string; column: number };
  /** Why the server lists nothing here (Standard only, from `unavailableReason`). */
  unavailable?: string;
}

/** Only an in-app path is ever linked (a server href that is not one renders as plain text, never a link). */
const internal = (href: string | null | undefined): string | undefined => (href && href.startsWith('/') && !href.startsWith('//') ? href : undefined);

function standardResources(view: { resources: AppsStandardResource[] }): Array<[string, string, Resource[]]> {
  return SECTIONS.map(([section, name, desc]) => [
    name,
    desc,
    view.resources
      .filter((r) => r.section === section)
      .map((r) => {
        const meta = STANDARD[r.key];
        const table = STANDARD_TABLE[r.key];
        return {
          slug: meta.slug,
          title: meta.title,
          Icon: meta.Icon,
          colour: SECTION_COLOUR[section],
          info: meta.info,
          count: r.count,
          headers: table?.headers ?? ['Name', 'Description'],
          kind: table ? 'details' : 'pairs',
          filter: table?.filter,
          rows: r.items.map((i) => {
            const shown = table ? table.values(i) : { name: i.label, values: [i.description ?? ''] };
            return { key: i.key, name: shown.name, Icon: meta.Icon, values: shown.values, to: internal(i.href) };
          }),
          unavailable: unavailableText(r.unavailableReason),
        };
      }),
  ]);
}

function functionRows(items: LogicFunctionSummaryView[]): AppsRow[] {
  return items.map((f) => ({
    key: f.id,
    name: f.name,
    Icon: IconCode,
    colour: 'var(--cfa-orange)',
    to: `${APPS_ROOT}/custom/functions/${f.id}`,
    values: [f.description || 'Custom logic function', <TriggerBadge key="t" triggers={f.isTool ? ['ai'] : []} />, duration(f.timeoutSeconds)],
  }));
}

function useResources(appId: AppId) {
  const standard = useQuery({ queryKey: appsKeys.standard(), queryFn: appsApi.standard, enabled: appId === 'standard', retry: false });
  const custom = useQuery({ queryKey: appsKeys.custom(), queryFn: appsApi.custom, enabled: appId === 'custom', retry: false });
  const query = appId === 'standard' ? standard : custom;
  const groups = useMemo((): Array<[string, string, Resource[]]> | null => {
    if (appId === 'standard') return standard.data ? standardResources(standard.data) : null;
    const c = custom.data;
    if (!c) return null;
    const resources: Resource[] = [];
    if (c.logicFunctions.available) {
      resources.push({
        slug: 'functions',
        title: 'Logic functions',
        Icon: IconCode,
        colour: 'var(--cfa-orange)',
        info: 'Reusable actions you can test and make available in AI',
        count: c.logicFunctions.count,
        headers: ['Name', 'Description', 'Trigger', 'Timeout'],
        kind: 'functions',
        rows: functionRows(c.logicFunctions.items),
        create: [`${APPS_ROOT}/custom/functions/new`, 'New function'],
      });
    }
    if (c.roles.available) {
      resources.push({
        slug: 'roles',
        title: 'Roles',
        Icon: IconLock,
        colour: 'var(--cfa-red)',
        info: 'Custom sets of permissions for workspace members',
        count: c.roles.count,
        headers: ['Name', 'Description'],
        kind: 'pairs',
        rows: c.roles.items.map((r) => ({ key: r.key, name: r.label, Icon: IconShield, values: [r.description || 'Custom workspace role'], to: internal(r.href) ?? `${ROLE_EDITOR}${encodeURIComponent(r.key)}` })),
        create: [`${ROLE_EDITOR}new`, 'New role'],
      });
    }
    return [['Content', 'What Custom adds to your workspace', resources]];
  }, [appId, standard.data, custom.data]);
  return { query, groups };
}

function Overview({ app }: { app: (typeof APPS)[number] }) {
  const [query, setQuery] = useState('');
  const { query: q, groups } = useResources(app.id);
  const isStandard = app.id === 'standard';
  const shown = (groups ?? [])
    .map(([name, desc, resources]) => {
      const rows: AppsRow[] = resources
        .filter((r) => matches([name, r.title, r.info, ...r.rows.map((x) => x.name)].join(' '), query))
        .map((r) => ({
          key: r.slug,
          name: r.title,
          Icon: r.Icon,
          colour: r.colour,
          to: `${APPS_ROOT}/${app.id}/${r.slug}`,
          values: [
            r.unavailable ? <span className="cfa-unavailable">{r.unavailable}</span> : isStandard ? r.info : r.rows.map((x) => x.name).join(', ') || r.info,
            r.count,
          ],
        }));
      return [name, desc, rows] as const;
    })
    .filter(([, , rows]) => rows.length);
  return (
    <AppsShell title={app.name} Icon={app.Icon} links={[[APPS_ROOT, 'Apps']]}>
      {isStandard && (
        <div className="cfa-section">
          <AppsSearch label="Search all resources…" value={query} onChange={setQuery} />
        </div>
      )}
      {q.isLoading && <StatusLine>Loading…</StatusLine>}
      {q.isError && <StatusLine alert>The resources could not be loaded. Refresh the page to try again.</StatusLine>}
      {shown.map(([name, desc, rows]) => (
        <AppsSection key={name} title={name} description={desc}>
          <AppsTable rows={rows} headers={['Name', isStandard ? 'Description' : 'Includes', 'Count']} caption={name} />
        </AppsSection>
      ))}
      {groups && !shown.length && <StatusLine>{query ? 'No matching resources.' : 'No resources are available to you.'}</StatusLine>}
    </AppsShell>
  );
}

function ResourceList({ app, resource }: { app: (typeof APPS)[number]; resource: Resource }) {
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const links: Array<[string, string]> = [
    [APPS_ROOT, 'Apps'],
    [`${APPS_ROOT}/${app.id}`, app.name],
  ];
  const filter = resource.filter;
  const columnOf = (r: AppsRow) => (filter && typeof r.values[filter.column] === 'string' ? (r.values[filter.column] as string) : '');
  const options = filter ? [...new Set(resource.rows.map(columnOf).filter(Boolean))].sort() : [];
  const shown = resource.rows.filter(
    (r) => matches([r.name, ...r.values.filter((v): v is string => typeof v === 'string')].join(' '), query) && (picked === null || columnOf(r) === picked),
  );
  return (
    <AppsShell
      title={resource.title}
      Icon={resource.Icon}
      links={links}
      actions={
        resource.create && (
          <Link className="cfa-primary cfa-create" to={resource.create[0]}>
            <IconPlus size={14} aria-hidden="true" />
            {resource.create[1]}
          </Link>
        )
      }
    >
      <AppsSection title={resource.title} description={resource.info}>
        <div className="cfa-searchline">
          <AppsSearch label={`Search ${resource.title.toLowerCase()}…`} value={query} onChange={setQuery} />
          {filter && <AppsFilter label={filter.label} options={options} value={picked} onChange={setPicked} />}
        </div>
        <AppsTable rows={shown} headers={resource.headers} kind={resource.kind} caption={resource.title} />
        {!shown.length && (
          <StatusLine>{resource.rows.length ? 'No matching records.' : resource.unavailable ? `${resource.unavailable}.` : `No ${resource.title.toLowerCase()} yet.`}</StatusLine>
        )}
      </AppsSection>
    </AppsShell>
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Settings → Apps (`/settings/apps/*`): Installed → Standard | Custom → a resource list → (Custom) a logic function.
 * Everything shown comes from the server, which filters by the caller's current role, permissions and ownership;
 * this component never decides access itself (a hidden button is not a control).
 */
export default function AppsPage() {
  const [appId, type, id, ...extra] = (useParams()['*'] ?? '').split('/').filter(Boolean);
  const app = APPS.find((a) => a.id === appId);
  if (!app) return <Installed />;
  if (!type) return <Overview key={app.id} app={app} />;
  return <ResourcePage key={`${app.id}/${type}`} app={app} type={type} id={id} extra={extra} />;
}

function ResourcePage({ app, type, id, extra }: { app: (typeof APPS)[number]; type: string; id?: string; extra: string[] }) {
  const { query, groups } = useResources(app.id);
  if (app.id === 'custom' && type === 'functions' && id) {
    if (extra.length || (id !== 'new' && !UUID.test(id))) return <FunctionUnavailable />;
    return <LogicFunctionEditor key={id} id={id === 'new' ? null : id} />;
  }
  if (query.isLoading) {
    return (
      <AppsShell title="Apps" Icon={IconApps} links={[[APPS_ROOT, 'Apps']]}>
        <StatusLine>Loading…</StatusLine>
      </AppsShell>
    );
  }
  const resource = groups?.flatMap(([, , r]) => r).find((r) => r.slug === type);
  if (!resource || id) {
    const unavailable = query.isError && getApiErrorCode(query.error) !== 'LOGIC_FUNCTION_NOT_AVAILABLE';
    return (
      <AppsShell title="Not available" Icon={IconApps} links={[[APPS_ROOT, 'Apps'], [`${APPS_ROOT}/${app.id}`, app.name]]}>
        <AppsSection title="Not available" description={unavailable ? 'This list could not be loaded.' : 'This resource is not available to you.'}>
          <Link to={`${APPS_ROOT}/${app.id}`}>Back to {app.name}</Link>
        </AppsSection>
      </AppsShell>
    );
  }
  return <ResourceList app={app} resource={resource} />;
}
