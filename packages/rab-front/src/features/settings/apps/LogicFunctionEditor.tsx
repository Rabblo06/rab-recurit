import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { IconCode, IconDeviceFloppy, IconPlayerPlay } from '@tabler/icons-react';

import ConfirmDialog from '../../../shared/components/ConfirmDialog';
import { getApiErrorCode } from '../../../shared/lib/apiError';
import { AppsShell, FunctionUnavailable } from './components/AppsChrome';
import { appsApi, appsKeys } from './appsApi';
import { LOGIC_FUNCTION_LIMITS, LOGIC_FUNCTION_NAME_PATTERN } from './constants/appsConstants';
import { AI_TOOLS, EDITOR_LINKS, LIST, TABS, TRIGGER_ROWS } from './constants/logicFunctionEditorConstants';
import { LogicFunctionCodeEditorTab } from './tabs/LogicFunctionCodeEditorTab';
import { LogicFunctionSettingsTab } from './tabs/LogicFunctionSettingsTab';
import { LogicFunctionTestTab } from './tabs/LogicFunctionTestTab';
import { LogicFunctionTriggersTab } from './tabs/LogicFunctionTriggersTab';
import type { LogicFunctionDraft, LogicFunctionEditorTab, LogicFunctionProblem, LogicFunctionTriggerKey, LogicFunctionView, PermittedLookup } from './types/appsTypes';
import { declaredParameters, emptyDraft, fromView, nextName, sampleValue, schemaParameters, tabOf } from './utils/logicFunctionDraft';
import { logicFunctionToolName } from './utils/logicFunctionToolName';
import { useUnsavedGuard } from './utils/useUnsavedGuard';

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
      <AppsShell title={id ? 'Logic function' : 'New function'} Icon={IconCode} links={EDITOR_LINKS}>
        <p className="cfa-empty" role="status">
          Loading…
        </p>
      </AppsShell>
    );
  }
  if (list.isError) {
    return (
      <AppsShell title="Logic functions" Icon={IconCode} links={EDITOR_LINKS}>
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
  const tab: LogicFunctionEditorTab = TABS.find(([k]) => k === params.get('tab'))?.[0] ?? 'editor';
  const choose = (next: LogicFunctionEditorTab) =>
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

  // The saved program shows the server-derived schema; an edited one shows the client's preview until the next save.
  const parameters = useMemo(
    () => (draft.mode !== 'code' ? [] : saved && saved.mode === 'code' && saved.source === draft.source ? schemaParameters(saved.toolInputSchema) : declaredParameters(draft.source)),
    [draft.mode, draft.source, saved],
  );
  const effective: LogicFunctionDraft = draft;
  const dirty = JSON.stringify(draft) !== baseline.current;
  useUnsavedGuard(dirty);

  const update = (patch: Partial<LogicFunctionDraft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setError('');
    setProblems([]);
  };
  const aiAvailability = useQuery({ queryKey: appsKeys.aiAvailability(), queryFn: appsApi.aiAvailability, staleTime: 60_000, retry: false, meta: { silent: true } });
  const lookup = lookups.find((l) => l.name === draft.guided?.lookup);
  const lookupSpec = lookup ? { nameFilter: lookup.nameFilter, limit: lookup.limit } : undefined;
  const name = draft.name.trim();

  const invalidate = async () => {
    await Promise.all([
      cache.invalidateQueries({ queryKey: appsKeys.all }),
      // Workspace AI → Tools and the chat capabilities show saved functions: refresh them after every change.
      cache.invalidateQueries({ predicate: ({ queryKey }) => queryKey[0] === 'ai' }),
    ]);
  };

  /** Client checks first (the server repeats every one of them). Returns the failing tab, or null. */
  function check(): LogicFunctionEditorTab | null {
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
      navigate(view.isTool && fromAi ? AI_TOOLS : `${LIST}/${view.id}`, { replace: true });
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
      } else if (code === 'LOGIC_FUNCTION_TOOL_LIMIT') {
        // The server's fixed text (it never echoes input); the mirror only if a proxy dropped the body.
        choose('triggers');
        setError(typeof body?.message === 'string' && body.message ? body.message : `You can have AI tool turned on for at most ${LOGIC_FUNCTION_LIMITS.maxToolsPerOwner} functions. Turn it off for another function first.`);
      } else if (code === 'TRIGGER_COMING_SOON') {
        choose('triggers');
        setError('Only the AI tool trigger is available. The other triggers are coming soon.');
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

  // Sample buttons exist for the AI tool only: the "Coming soon" triggers have none (owner decision 2026-12-25).
  const enabledTriggers = TRIGGER_ROWS.filter(([k]) => k === 'ai' && draft.isTool);
  function sample(_key: LogicFunctionTriggerKey | 'manual') {
    if (draft.mode === 'guided') {
      // A guided run takes only `date` and `name` (strings) for this run; nothing else.
      setInput(JSON.stringify({ date: draft.guided?.dateFilter ?? 'today' }, null, 2));
      setError('');
      setOutput('');
      return;
    }
    const data: Record<string, unknown> = Object.fromEntries(parameters.map((p) => [p.name, sampleValue(p)]));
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
  // Truthful about the provider: without one the assistant cannot run, so chat use is not promised (Test still works).
  const providerNote = aiAvailability.data?.available === false && aiAvailability.data.reason === 'not_configured' && (
    <p className="cfa-provider-missing" role="status">
      AI isn't set up yet: a platform admin needs to add a provider key before the assistant can use this function in chat. You can still save it and run it on the Test tab.
    </p>
  );

  return (
    <AppsShell title={title} Icon={IconCode} links={EDITOR_LINKS} actions={actions} tabs={tabs}>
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

        {tab === 'editor' && (
          <LogicFunctionCodeEditorTab draft={draft} mode={mode} testButton={testButton} nameInput={nameInput} lookup={lookup} lookupSpec={lookupSpec} lookups={lookups} lookupsFailed={lookupsFailed} guided={guided} setGuided={setGuided} name={name} update={update} setOutput={setOutput} providerNote={providerNote} />
        )}
        {tab === 'settings' && <LogicFunctionSettingsTab nameInput={nameInput} draft={draft} update={update} timeoutText={timeoutText} setTimeoutText={setTimeoutText} saved={saved} busy={busy} setConfirmDelete={setConfirmDelete} />}
        {tab === 'test' && <LogicFunctionTestTab enabledTriggers={enabledTriggers} sample={sample} input={input} setInput={setInput} setError={setError} setOutput={setOutput} run={run} output={output} />}
        {tab === 'triggers' && <LogicFunctionTriggersTab draft={draft} update={update} parameters={parameters} toolName={toolName} providerNote={providerNote} />}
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
