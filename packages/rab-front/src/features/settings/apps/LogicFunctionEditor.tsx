import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { IconBolt, IconClock, IconCode, IconDeviceFloppy, IconMinus, IconPlayerPlay, IconPlus, IconSettings, IconTool, IconTrash } from '@tabler/icons-react';

import ConfirmDialog from '../../../shared/components/ConfirmDialog';
import { getApiErrorCode } from '../../../shared/lib/apiError';
import { APPS_ROOT, AppsSection, AppsShell, FunctionUnavailable } from './AppsChrome';
import { appsApi, appsKeys } from './appsApi';
import {
  DATABASE_EVENTS,
  HTTP_METHODS,
  LOGIC_FUNCTION_CRON_PATTERN,
  LOGIC_FUNCTION_HTTP_PATH_PATTERN,
  LOGIC_FUNCTION_LIMITS,
  LOGIC_FUNCTION_NAME_PATTERN,
  GUIDED_LOOKUPS,
  logicFunctionToolName,
  type LogicFunctionAiParameter,
  type LogicFunctionDraft,
  type LogicFunctionGuidedDateFilter,
  type LogicFunctionProblem,
  type LogicFunctionTriggers,
  type LogicFunctionView,
  type PermittedLookup,
} from './appsTypes';
import { CodePane, TestPanels } from './CodePane';

const LIST = `${APPS_ROOT}/custom/functions`;
const AI_TOOLS = '/settings/ai?tab=tools';
type Tab = 'editor' | 'settings' | 'test' | 'triggers';
const TABS: Array<[Tab, string, typeof IconCode]> = [
  ['editor', 'Editor', IconCode],
  ['settings', 'Settings', IconSettings],
  ['test', 'Test', IconPlayerPlay],
  ['triggers', 'Triggers', IconBolt],
];
type TriggerKey = 'http' | 'cron' | 'database' | 'ai' | 'workflow';
const TRIGGER_ROWS: Array<[TriggerKey, string, string]> = [
  ['http', 'HTTP', 'Run the function when a request reaches a URL.'],
  ['cron', 'Cron', 'Run the function at regular intervals.'],
  ['database', 'Database event', 'Run the function when a record changes.'],
  ['ai', 'AI tool', 'Let the assistant use this function in chat.'],
  ['workflow', 'Workflow action', 'Use the function as a step in a workflow.'],
];
const DATABASE_OBJECTS = ['Shifts', 'Offers', 'Venues', 'Attendance', 'Payroll'];

export const STARTER = `export const main = async (params: {
  a: string;
  b: number;
}): Promise<object> => {
  const { a, b } = params;

  // Change the message or try your own calculation.
  // Use Guided to build a lookup without writing code.
  const message = \`Hello, input: \${a} and \${b}\`;

  return { message };
};`;

/** A fresh copy of the default triggers for every new draft (all off). */
const defaultTriggers = (): LogicFunctionTriggers => ({
  http: { enabled: false, method: 'POST', path: '/my-function', requireAuth: true },
  cron: { enabled: false, expression: '0 9 * * *' },
  database: { enabled: false, object: 'Shifts', event: 'updated' },
  workflow: { enabled: false },
});

/** A unique starting name among the caller's own functions: new-tool, new-tool-2, ... */
export function nextName(taken: readonly string[]): string {
  const names = new Set(taken.map((n) => n.toLowerCase()));
  let name = 'new-tool';
  let suffix = 1;
  while (names.has(name)) name = `new-tool-${++suffix}`;
  return name;
}

/**
 * The AI tool's input fields, read from `main`'s parameter type for display and for the saved tool schema. The server
 * parses the same source with the runner and refuses anything this sketch accepts but the language does not.
 */
export function declaredParameters(source: string): LogicFunctionAiParameter[] {
  const m = /main\s*=\s*(?:async\s*)?\(\s*[A-Za-z_$][\w$]*\s*:\s*\{([^}]*)\}/.exec(source) ?? /function\s+main\s*\(\s*[A-Za-z_$][\w$]*\s*:\s*\{([^}]*)\}/.exec(source);
  if (!m) return [];
  const out: LogicFunctionAiParameter[] = [];
  for (const field of m[1]!.split(/[;,\n]/)) {
    const f = /^\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*(\?)?\s*:\s*(string|number|boolean)\s*$/.exec(field);
    if (f && out.length < 10) out.push({ name: f[1]!, type: f[3] as 'string' | 'number' | 'boolean', required: !f[2], description: `Input for ${f[1]}.` });
  }
  return out;
}

function sampleValue(p: LogicFunctionAiParameter): unknown {
  return { number: 2, integer: 2, boolean: true, date: 'today', string: 'Alex' }[p.type] ?? 'Alex';
}

function emptyDraft(name: string, guided: boolean, lookup: string | null): LogicFunctionDraft {
  return {
    name,
    description: '',
    timeoutSeconds: LOGIC_FUNCTION_LIMITS.timeoutDefaultSeconds,
    mode: guided ? 'guided' : 'code',
    source: STARTER,
    guided: { lookup: lookup ?? '', dateFilter: 'today', nameFilter: null, limit: LOGIC_FUNCTION_LIMITS.guidedResultLimitMax },
    triggers: defaultTriggers(),
    aiTool: { enabled: true, parameters: [] },
  };
}

function fromView(v: LogicFunctionView, lookup: string | null): LogicFunctionDraft {
  return {
    name: v.name,
    description: v.description,
    timeoutSeconds: v.timeoutSeconds,
    mode: v.mode,
    source: v.source || STARTER,
    guided: v.guided ?? { lookup: lookup ?? '', dateFilter: 'today', nameFilter: null, limit: LOGIC_FUNCTION_LIMITS.guidedResultLimitMax },
    triggers: v.triggers,
    aiTool: v.aiTool,
  };
}

/** Which tab a server problem belongs to. */
function tabOf(field: string): Tab {
  if (/^(name|description|timeoutSeconds)/.test(field)) return 'settings';
  if (/^triggers|^aiTool/.test(field)) return 'triggers';
  return 'editor';
}

function useUnsavedGuard(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
}

/** New function (`id` null) or an owned function (`id`). Nothing is created until Save. */
export default function LogicFunctionEditor({ id }: { id: string | null }) {
  const [params] = useSearchParams();
  const fromAi = params.get('from') === 'ai';
  const list = useQuery({ queryKey: appsKeys.functions(), queryFn: appsApi.functions, retry: false });
  const saved = useQuery({ queryKey: appsKeys.function(id ?? 'new'), queryFn: () => appsApi.function(id!), enabled: id !== null, retry: false });
  const lookups = useQuery({ queryKey: appsKeys.lookups(), queryFn: appsApi.lookups, retry: false, staleTime: 30_000 });

  const notAvailable = getApiErrorCode(list.error) === 'LOGIC_FUNCTION_NOT_AVAILABLE';
  if (notAvailable || (id !== null && saved.isError)) return <FunctionUnavailable />;
  if (list.isLoading || (id !== null && saved.isLoading) || lookups.isLoading) {
    return (
      <AppsShell title={id ? 'Logic function' : 'New function'} Icon={IconCode} links={links}>
        <p className="cfa-empty" role="status">
          Loading…
        </p>
      </AppsShell>
    );
  }
  if (list.isError) {
    return (
      <AppsShell title="Logic functions" Icon={IconCode} links={links}>
        <p className="cfa-empty" role="alert">
          Your functions could not be loaded. Refresh the page to try again.
        </p>
      </AppsShell>
    );
  }
  const permitted = lookups.data ?? [];
  const firstLookup = (permitted.find((l) => l.name === 'list_unfilled_shifts') ?? permitted[0])?.name ?? null;
  const initial = saved.data ? fromView(saved.data, firstLookup) : emptyDraft(nextName(list.data?.items.map((f) => f.name) ?? []), fromAi, firstLookup);
  return (
    <Editor
      key={saved.data ? `${saved.data.id}:${saved.data.version}` : 'new'}
      saved={saved.data ?? null}
      initial={initial}
      lookups={permitted}
      lookupsFailed={lookups.isError}
      takenNames={(list.data?.items ?? []).filter((f) => f.id !== id).map((f) => f.name)}
      fromAi={fromAi}
    />
  );
}

const links: Array<[string, string]> = [
  [APPS_ROOT, 'Apps'],
  [`${APPS_ROOT}/custom`, 'Custom'],
  [LIST, 'Logic functions'],
];

function Toggle({ label, on, onChange }: { label: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} className="cfa-toggle" onClick={() => onChange(!on)}>
      <span />
    </button>
  );
}

function Editor({
  saved,
  initial,
  lookups,
  lookupsFailed,
  takenNames,
  fromAi,
}: {
  saved: LogicFunctionView | null;
  initial: LogicFunctionDraft;
  lookups: PermittedLookup[];
  lookupsFailed: boolean;
  takenNames: string[];
  fromAi: boolean;
}) {
  const navigate = useNavigate();
  const cache = useQueryClient();
  const [params, setParams] = useSearchParams();
  const tab: Tab = TABS.find(([k]) => k === params.get('tab'))?.[0] ?? 'editor';
  const choose = (next: Tab) =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        p.set('tab', next);
        return p;
      },
      { replace: true },
    );
  const origin = fromAi ? AI_TOOLS : LIST;

  const baseline = useRef(JSON.stringify(initial));
  const [draft, setDraft] = useState<LogicFunctionDraft>(initial);
  const [problems, setProblems] = useState<LogicFunctionProblem[]>([]);
  const [error, setError] = useState('');
  const [input, setInput] = useState('{}');
  const [output, setOutput] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [timeoutText, setTimeoutText] = useState(String(initial.timeoutSeconds));

  const parameters = useMemo(() => (draft.mode === 'code' ? declaredParameters(draft.source) : []), [draft.mode, draft.source]);
  const effective: LogicFunctionDraft = useMemo(() => ({ ...draft, aiTool: { ...draft.aiTool, parameters } }), [draft, parameters]);
  const dirty = JSON.stringify(draft) !== baseline.current;
  useUnsavedGuard(dirty);

  const update = (patch: Partial<LogicFunctionDraft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setError('');
    setProblems([]);
  };
  const updateTriggers = (patch: Partial<LogicFunctionTriggers>) => update({ triggers: { ...draft.triggers, ...patch } });
  const lookup = lookups.find((l) => l.name === draft.guided?.lookup);
  const lookupSpec = lookup ? GUIDED_LOOKUPS[lookup.name] : undefined;
  const name = draft.name.trim();

  const invalidate = async () => {
    await Promise.all([
      cache.invalidateQueries({ queryKey: appsKeys.all }),
      // Workspace AI → Tools and the chat capabilities show saved functions: refresh them after every change.
      cache.invalidateQueries({ predicate: ({ queryKey }) => queryKey[0] === 'ai' }),
    ]);
  };

  /** Client checks first (the server repeats every one of them). Returns the failing tab, or null. */
  function check(): Tab | null {
    const t = Number(timeoutText);
    if (!LOGIC_FUNCTION_NAME_PATTERN.test(name)) {
      setError('Use 2 to 48 lower-case letters, digits and hyphens for the name, starting with a letter (for example shift-gross).');
      return 'settings';
    }
    if (takenNames.some((n) => n.toLowerCase() === name.toLowerCase())) {
      setError('Choose a unique function name.');
      return 'settings';
    }
    if (!Number.isInteger(t) || t < LOGIC_FUNCTION_LIMITS.timeoutMinSeconds || t > LOGIC_FUNCTION_LIMITS.timeoutMaxSeconds) {
      setError('Set the timeout to a whole number between 1 and 900 seconds.');
      return 'settings';
    }
    if (draft.triggers.http.enabled && !LOGIC_FUNCTION_HTTP_PATH_PATTERN.test(draft.triggers.http.path)) {
      setError('Enter a path such as /my-function.');
      return 'triggers';
    }
    if (draft.triggers.cron.enabled && !LOGIC_FUNCTION_CRON_PATTERN.test(draft.triggers.cron.expression.trim())) {
      setError('Use a five-field cron expression.');
      return 'triggers';
    }
    if (draft.mode === 'guided' && !lookup) {
      setError('Choose a lookup available to your role.');
      return 'editor';
    }
    return null;
  }

  const save = useMutation({
    mutationFn: async () => {
      const body: LogicFunctionDraft = { ...effective, name, description: draft.description.trim(), timeoutSeconds: Number(timeoutText) };
      return saved ? appsApi.update(saved.id, saved.version, body) : appsApi.create(body);
    },
    meta: { silent: true },
    onSuccess: async (view) => {
      baseline.current = JSON.stringify(draft);
      await invalidate();
      navigate(view.aiTool.enabled && fromAi ? AI_TOOLS : `${LIST}/${view.id}`, { replace: true });
    },
    onError: (e: unknown) => {
      const code = getApiErrorCode(e);
      const body = (e as { response?: { data?: { problems?: LogicFunctionProblem[]; message?: string } } }).response?.data;
      if (code === 'LOGIC_FUNCTION_NAME_TAKEN') {
        choose('settings');
        setError('Choose a unique function name.');
      } else if (code === 'LOGIC_FUNCTION_VERSION_CONFLICT') {
        setError('This function changed somewhere else. Reload the page to see the latest version; your edits here are kept until you leave.');
      } else if (code === 'LOGIC_FUNCTION_LIMIT_REACHED') {
        setError(`You can keep up to ${LOGIC_FUNCTION_LIMITS.maxPerOwner} functions. Delete one first.`);
      } else if (code === 'LOGIC_FUNCTION_INVALID' && body?.problems?.length) {
        setProblems(body.problems);
        choose(tabOf(body.problems[0]!.field));
        setError('Fix the problems below, then save again.');
      } else if (code === 'LOGIC_FUNCTION_NOT_FOUND' || code === 'LOGIC_FUNCTION_NOT_AVAILABLE') {
        setError('This function is no longer available to you. Your draft was not saved.');
      } else {
        setError('The function could not be saved. Check your connection and try again.');
      }
    },
  });

  const remove = useMutation({
    mutationFn: () => appsApi.remove(saved!.id, saved!.version),
    meta: { silent: true },
    onSuccess: async () => {
      baseline.current = JSON.stringify(draft);
      setConfirmDelete(false);
      await invalidate();
      navigate(origin, { replace: true });
    },
    onError: (e: unknown) => {
      setConfirmDelete(false);
      setError(getApiErrorCode(e) === 'LOGIC_FUNCTION_VERSION_CONFLICT' ? 'This function changed somewhere else. Reload the page, then delete it.' : 'The function could not be deleted. Try again.');
    },
  });

  const run = useMutation({
    mutationFn: async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(input);
      } catch {
        throw new LocalError('Enter valid JSON. You can start with a sample input.');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new LocalError('Use a JSON object for the input.');
      if (new TextEncoder().encode(input).length > LOGIC_FUNCTION_LIMITS.inputMaxBytes) throw new LocalError('Enter a JSON object of up to 8 KB.');
      // An unchanged saved function runs its saved version; anything else runs the draft on screen. Neither saves.
      if (saved && !dirty) return appsApi.testSaved(saved.id, input);
      return appsApi.testDraft({ ...effective, timeoutSeconds: Number(timeoutText) || draft.timeoutSeconds }, input);
    },
    meta: { silent: true },
    onMutate: () => {
      setError('');
      setOutput('');
    },
    onSuccess: (result) => {
      if (result.ok) setOutput(result.text || '""');
      else setError(result.error.line ? `Line ${result.error.line} · ${result.error.message}` : result.error.message);
    },
    onError: (e: unknown) => {
      if (e instanceof LocalError) return setError(e.message);
      const code = getApiErrorCode(e);
      setError(
        code === 'LOGIC_FUNCTION_NOT_AVAILABLE'
          ? 'Testing is not available to you right now.'
          : code === 'CONCURRENCY_LIMIT'
            ? 'Another function run is still in progress. Wait for it to finish, then try again.'
            : (e as { response?: { status?: number } }).response?.status === 429
              ? 'Too many test runs. Wait a moment and try again.'
              : code === 'RATE_LIMIT_UNAVAILABLE'
                ? 'Testing is temporarily unavailable. Try again in a moment.'
                : 'The test could not run. Check the function and input, then try again.',
      );
    },
  });

  const cancel = (e: React.MouseEvent) => {
    if (dirty && !window.confirm('Discard your unsaved changes?')) e.preventDefault();
    else baseline.current = JSON.stringify(draft);
  };

  const enabledTriggers = TRIGGER_ROWS.filter(([k]) => (k === 'ai' ? draft.aiTool.enabled : draft.triggers[k].enabled));
  function sample(key: TriggerKey | 'manual') {
    if (draft.mode === 'guided') {
      // A guided run takes only `date` and `name` (strings) for this run; nothing else.
      setInput(JSON.stringify({ date: draft.guided?.dateFilter ?? 'today' }, null, 2));
      setError('');
      setOutput('');
      return;
    }
    const data: Record<string, unknown> = Object.fromEntries(parameters.map((p) => [p.name, sampleValue(p)]));
    if (key === 'http') Object.assign(data, { method: draft.triggers.http.method, path: draft.triggers.http.path, body: {} });
    if (key === 'cron') data.scheduledAt = new Date().toISOString();
    if (key === 'database') {
      const ev = draft.triggers.database.event;
      Object.assign(data, { object: draft.triggers.database.object, event: ev, before: ev === 'created' ? null : {}, after: ev === 'deleted' ? null : {} });
    }
    if (key === 'workflow') data.step = 'Manual test';
    setInput(JSON.stringify(data, null, 2));
    setError('');
    setOutput('');
  }
  const switchMode = (guided: boolean) => {
    if ((draft.mode === 'guided') === guided) return;
    update({ mode: guided ? 'guided' : 'code' });
    setInput('{}');
    setOutput('');
  };

  const title = name || 'New function';
  const busy = save.isPending || remove.isPending;
  const actions = (
    <>
      <Link replace to={origin} className="cfa-cancel" onClick={cancel}>
        Cancel
      </Link>
      <button type="button" className="cfa-primary" disabled={!name || busy} aria-busy={save.isPending} onClick={() => {
        const failing = check();
        if (failing) return choose(failing);
        save.mutate();
      }}>
        <IconDeviceFloppy size={14} aria-hidden="true" />
        {save.isPending ? 'Saving…' : 'Save'}
      </button>
    </>
  );
  const tabs = (
    <nav className="cfa-tabs" aria-label="Function sections">
      {TABS.map(([key, label, Icon]) => (
        <button key={key} type="button" aria-current={tab === key ? 'page' : undefined} aria-selected={tab === key} onClick={() => choose(key)}>
          <Icon size={15} aria-hidden="true" />
          {label}
        </button>
      ))}
    </nav>
  );
  const nameInput = (
    <input className="cfa-input" aria-label="Function name" placeholder="Function name" maxLength={LOGIC_FUNCTION_LIMITS.nameMaxChars} value={draft.name} onChange={(e) => update({ name: e.target.value.toLowerCase() })} />
  );
  const mode = (
    <div className="lf-files">
      <button type="button" aria-pressed={draft.mode === 'code'} onClick={() => switchMode(false)}>
        index.ts
      </button>
      <button type="button" aria-pressed={draft.mode === 'guided'} onClick={() => switchMode(true)}>
        Guided
      </button>
    </div>
  );
  const testButton = (
    <button type="button" className="cfa-primary" onClick={() => choose('test')}>
      <IconPlayerPlay size={14} aria-hidden="true" />
      Test
    </button>
  );
  const guided = draft.guided!;
  const setGuided = (patch: Partial<typeof guided>) => update({ guided: { ...guided, ...patch } });
  const toolName = logicFunctionToolName(LOGIC_FUNCTION_NAME_PATTERN.test(name) ? name : 'my-function');

  return (
    <AppsShell title={title} Icon={IconCode} links={links} actions={actions} tabs={tabs}>
      <div className="cfa-builder" key={tab}>
        {!!error && (
          <p className="cfa-error" role="alert">
            {error}
          </p>
        )}
        {!!problems.length && (
          <ul className="cfa-problems">
            {problems.map((p, i) => (
              <li key={i}>{p.message}</li>
            ))}
          </ul>
        )}

        {tab === 'editor' &&
          (draft.mode === 'guided' ? (
            <AppsSection title="Build your function" description="Choose a lookup and give it a name you can use in chat.">
              <div className="cfa-box">
                <div className="cfa-box-heading">
                  {mode}
                  {testButton}
                </div>
                <div className="cfa-steps">
                  <label>
                    What should Crewflow do?
                    <select className="cfa-input" aria-label="Lookup" value={guided.lookup} onChange={(e) => setGuided({ lookup: e.target.value })}>
                      {!lookup && <option value="">Choose a lookup</option>}
                      {lookups.map((l) => (
                        <option key={l.name} value={l.name}>
                          {l.label}
                        </option>
                      ))}
                    </select>
                    <small>{lookupsFailed ? 'Your lookups could not be loaded. Refresh the page to try again.' : lookups.length ? lookup?.summary : 'No lookups are available to your role.'}</small>
                  </label>
                  <label>
                    Which day?
                    <select className="cfa-input" value={guided.dateFilter ?? 'today'} onChange={(e) => setGuided({ dateFilter: e.target.value as LogicFunctionGuidedDateFilter })}>
                      <option value="today">Today</option>
                      <option value="tomorrow">Tomorrow</option>
                    </select>
                  </label>
                  {lookupSpec?.nameFilter && (
                    <label>
                      Only names containing (optional)
                      <input className="cfa-input" value={guided.nameFilter ?? ''} maxLength={LOGIC_FUNCTION_LIMITS.guidedNameFilterMaxChars} placeholder="For example Riverside" onChange={(e) => setGuided({ nameFilter: e.target.value || null })} />
                      <small>Matches the venue or job role name.</small>
                    </label>
                  )}
                  {lookupSpec?.limit !== false && (
                    <label>
                      How many results?
                      <select className="cfa-input" value={String(guided.limit)} onChange={(e) => setGuided({ limit: Number(e.target.value) })}>
                        <option value={String(LOGIC_FUNCTION_LIMITS.guidedResultLimitMax)}>Full result (up to 25 rows)</option>
                        <option value="5">First 5 rows</option>
                      </select>
                    </label>
                  )}
                  <label>
                    Function name
                    {nameInput}
                  </label>
                </div>
              </div>
              <div className="cfa-example">
                <strong>{draft.aiTool.enabled ? 'Try it in chat' : 'Manual test'}</strong>
                <p>
                  {draft.aiTool.enabled ? `After saving, ask the assistant to use “${name || 'your function'}” in chat.` : 'Use the Test tab to run this function.'} {lookup?.summary}
                </p>
                <p>Save keeps the version you last selected: saving in Guided keeps the lookup and drops the index.ts code.</p>
              </div>
            </AppsSection>
          ) : (
            <AppsSection title="Code your function" description="Write your function in TypeScript below.">
              <CodePane label="TypeScript source" value={draft.source} height={450} maxLength={LOGIC_FUNCTION_LIMITS.sourceMaxBytes} heading={mode} actions={testButton} onChange={(v) => {
                update({ source: v });
                setOutput('');
              }} />
              <details className="lf-help">
                <summary>What can I run here?</summary>
                <p>Use JSON fields, calculations and text templates. You can also call one read lookup available to your role. The server runs this limited subset of TypeScript; it never runs your code as JavaScript.</p>
                <p>Choose Guided to build a lookup without code. Save keeps the version you last selected: saving in index.ts drops a guided lookup.</p>
                <code>{`await crewflow.read("${lookup?.name ?? lookups[0]?.name ?? 'list_unfilled_shifts'}", { from: "2027-01-04", to: "2027-01-10" })`}</code>
              </details>
            </AppsSection>
          ))}

        {tab === 'settings' && (
          <>
            <AppsSection title="About" description="Name and describe your function">
              {nameInput}
              <textarea className="cfa-input cfa-description" aria-label="Description" value={draft.description} placeholder="Description" maxLength={LOGIC_FUNCTION_LIMITS.descriptionMaxChars} onChange={(e) => update({ description: e.target.value })} />
              <div className="cfa-group">
                <div className="cfa-setting">
                  <i aria-hidden="true">
                    <IconClock size={16} />
                  </i>
                  <div>
                    <strong id="lf-timeout-title">Timeout</strong>
                    <span id="lf-timeout-hint">Maximum execution time in seconds (1–900)</span>
                  </div>
                  <div className="cfa-stepper">
                    <button type="button" className="cfa-icon" aria-label="Decrease timeout" disabled={Number(timeoutText) <= 1} onClick={() => {
                      const v = Math.max(1, (Number(timeoutText) || 1) - 5);
                      setTimeoutText(String(v));
                      update({ timeoutSeconds: v });
                    }}>
                      <IconMinus size={14} aria-hidden="true" />
                    </button>
                    <input aria-label="Timeout in seconds" aria-describedby="lf-timeout-hint" type="number" inputMode="numeric" min={1} max={900} step={1} value={timeoutText} onChange={(e) => {
                      setTimeoutText(e.target.value);
                      const v = Number(e.target.value);
                      if (Number.isInteger(v)) update({ timeoutSeconds: v });
                    }} />
                    <button type="button" className="cfa-icon" aria-label="Increase timeout" disabled={Number(timeoutText) >= 900} onClick={() => {
                      const v = Math.min(900, (Number(timeoutText) || 0) + 5);
                      setTimeoutText(String(v));
                      update({ timeoutSeconds: v });
                    }}>
                      <IconPlus size={14} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>
            </AppsSection>
            {saved && (
              <AppsSection title="Danger zone" description="Remove this function and its AI tool from your account.">
                <button type="button" className="btn btn-secondary cfa-remove" onClick={() => setConfirmDelete(true)} disabled={busy}>
                  <IconTrash size={14} aria-hidden="true" />
                  Delete function
                </button>
              </AppsSection>
            )}
          </>
        )}

        {tab === 'test' && (
          <AppsSection title="Test your function" description="Enter a JSON object, then press “Run Function”. The test uses your own permissions and never saves the function.">
            <div className="lf-samples">
              <span>Fill with sample input from</span>
              {(enabledTriggers.length ? enabledTriggers : [['manual', 'Function', ''] as const]).map(([key, label]) => (
                <button key={key} type="button" className="btn btn-secondary" aria-label={key === 'ai' ? 'Fill sample input' : `${label} sample input`} onClick={() => sample(key)}>
                  <IconTool size={14} aria-hidden="true" />
                  {label}
                </button>
              ))}
            </div>
            <TestPanels input={input} onInput={(v) => {
              setInput(v);
              setError('');
              setOutput('');
            }} busy={run.isPending} onRun={() => run.mutate()} output={output} onCopyFailed={() => setError('Select the output to copy it.')} />
          </AppsSection>
        )}

        {tab === 'triggers' &&
          TRIGGER_ROWS.map(([key, label, hint], index) => {
            const on = key === 'ai' ? draft.aiTool.enabled : draft.triggers[key].enabled;
            const set = (v: boolean) => (key === 'ai' ? update({ aiTool: { ...draft.aiTool, enabled: v } }) : updateTriggers({ [key]: { ...draft.triggers[key], enabled: v } } as Partial<LogicFunctionTriggers>));
            const firstSaved = TRIGGER_ROWS.find(([k]) => k !== 'ai' && draft.triggers[k as Exclude<TriggerKey, 'ai'>].enabled)?.[0];
            return (
              <section key={key} className="cfa-section lf-trigger">
                <div className="cfa-heading">
                  <h3>{label}</h3>
                  <Toggle label={label} on={on} onChange={set} />
                </div>
                <p>{hint}</p>
                {on && (
                  <div className="lf-trigger-fields">
                    {key === 'http' && (
                      <>
                        <div className="lf-columns">
                          <label>
                            Method
                            <select className="cfa-input" value={draft.triggers.http.method} onChange={(e) => updateTriggers({ http: { ...draft.triggers.http, method: e.target.value as LogicFunctionTriggers['http']['method'] } })}>
                              {HTTP_METHODS.map((m) => (
                                <option key={m}>{m}</option>
                              ))}
                            </select>
                          </label>
                          <label>
                            Path
                            <input className="cfa-input" value={draft.triggers.http.path} maxLength={LOGIC_FUNCTION_LIMITS.httpPathMaxChars} onChange={(e) => updateTriggers({ http: { ...draft.triggers.http, path: e.target.value } })} />
                          </label>
                        </div>
                        <div className="cfa-heading">
                          Require authentication
                          <Toggle label="Require authentication" on={draft.triggers.http.requireAuth} onChange={(v) => updateTriggers({ http: { ...draft.triggers.http, requireAuth: v } })} />
                        </div>
                      </>
                    )}
                    {key === 'cron' && (
                      <label>
                        Expression
                        <input className="cfa-input" aria-label="Expression" value={draft.triggers.cron.expression} maxLength={LOGIC_FUNCTION_LIMITS.cronExpressionMaxChars} onChange={(e) => updateTriggers({ cron: { expression: e.target.value, enabled: true } })} />
                        <small>Use five fields for minute, hour, day of month, month and weekday. For example, 0 9 * * * means daily at 09:00 UTC.</small>
                      </label>
                    )}
                    {key === 'database' && (
                      <div className="lf-columns">
                        <label>
                          Object
                          <select className="cfa-input" value={draft.triggers.database.object} onChange={(e) => updateTriggers({ database: { ...draft.triggers.database, object: e.target.value } })}>
                            {DATABASE_OBJECTS.map((o) => (
                              <option key={o}>{o}</option>
                            ))}
                          </select>
                        </label>
                        <label>
                          Event
                          <select className="cfa-input" value={draft.triggers.database.event} onChange={(e) => updateTriggers({ database: { ...draft.triggers.database, event: e.target.value as LogicFunctionTriggers['database']['event'] } })}>
                            {DATABASE_EVENTS.map((ev) => (
                              <option key={ev}>{ev}</option>
                            ))}
                          </select>
                        </label>
                      </div>
                    )}
                    {key === 'ai' ? (
                      <>
                        {parameters.length ? (
                          <div className="cfa-table lf-schema">
                            <div className="cfa-head" aria-hidden="true">
                              <span>Name</span>
                              <span>Type</span>
                              <span>Required</span>
                            </div>
                            {parameters.map((p) => (
                              <div key={p.name} className="cfa-row">
                                <span>{p.name}</span>
                                <span>{p.type}</span>
                                <span>{p.required ? 'Yes' : 'No'}</span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <p className="cfa-empty">No parameters</p>
                        )}
                        <small>
                          Only you can use this tool, with your own permissions. The assistant sees it as {toolName}. Turning this off removes it from Tools and chat; manual tests still work.
                        </small>
                      </>
                    ) : (
                      key === firstSaved && <small>Saved as a setting only: Crewflow does not start this function from {index === 0 ? 'a URL' : 'this trigger'}. Use the Test tab to try it with a sample input. Only the AI tool runs outside the editor.</small>
                    )}
                  </div>
                )}
              </section>
            );
          })}
      </div>
      <ConfirmDialog
        open={confirmDelete}
        title="Delete function?"
        description={`Remove “${saved?.name ?? ''}” from your functions and AI tools?`}
        confirmLabel="Delete"
        destructive
        loading={remove.isPending}
        onConfirm={() => remove.mutate()}
        onCancel={() => setConfirmDelete(false)}
      />
    </AppsShell>
  );
}

class LocalError extends Error {}
