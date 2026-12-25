import { api } from '../../../shared/api';
import type {
  AppsCustomView,
  AppsOverviewView,
  AppsStandardView,
  LogicFunctionDraft,
  LogicFunctionListView,
  LogicFunctionTestResult,
  LogicFunctionView,
  PermittedLookup,
} from './types/appsTypes';
import { GUIDED_LOOKUPS } from './constants/appsConstants';
import { defaultTriggers } from './utils/logicFunctionDraft';

/**
 * Settings → Apps REST client (`rest/v1`, the base the shared client adds). Identity, organisation and workspace come
 * from the session cookie on the server; nothing here sends them. Bodies carry only fields the server DTOs declare.
 */
export const appsKeys = {
  all: ['apps'] as const,
  overview: () => ['apps', 'overview'] as const,
  standard: () => ['apps', 'standard'] as const,
  custom: () => ['apps', 'custom'] as const,
  functions: () => ['apps', 'functions'] as const,
  function: (id: string) => ['apps', 'function', id] as const,
  lookups: () => ['apps', 'lookups'] as const,
  aiAvailability: () => ['apps', 'ai-availability'] as const,
};

const enc = encodeURIComponent;

/** The one field of `GET /ai/availability` the editor reads: whether chat can use a saved function right now. */
export type AppsAiAvailability = { available: boolean; reason: string | null };

/** Maps the editor draft onto exactly the create/update body fields (never a spread of client state). */
function body(draft: LogicFunctionDraft) {
  return {
    name: draft.name,
    description: draft.description,
    timeoutSeconds: draft.timeoutSeconds,
    mode: draft.mode,
    source: draft.mode === 'code' ? draft.source : '',
    guided: draft.mode === 'guided' ? draft.guided : null,
    // Owner decision 2026-12-25: HTTP, Cron, Database event and Workflow action are "Coming soon". Nothing about them is
    // saved, whatever the draft holds: every manual trigger is sent switched off with its defaults.
    triggers: defaultTriggers(),
    aiTool: draft.aiTool,
  };
}

export const appsApi = {
  overview: async () => (await api.get<AppsOverviewView>('/apps')).data,
  standard: async () => (await api.get<AppsStandardView>('/apps/standard')).data,
  custom: async () => (await api.get<AppsCustomView>('/apps/custom')).data,
  functions: async () => (await api.get<LogicFunctionListView>('/logic-functions')).data,
  function: async (id: string) => (await api.get<LogicFunctionView>(`/logic-functions/${enc(id)}`)).data,
  create: async (draft: LogicFunctionDraft) => (await api.post<LogicFunctionView>('/logic-functions', body(draft))).data,
  update: async (id: string, expectedVersion: number, draft: LogicFunctionDraft) =>
    (await api.patch<LogicFunctionView>(`/logic-functions/${enc(id)}`, { expectedVersion, ...body(draft) })).data,
  remove: async (id: string, expectedVersion: number) =>
    (await api.delete<{ deleted: true }>(`/logic-functions/${enc(id)}`, { data: { confirm: true, expectedVersion } })).data,
  /**
   * Runs an UNSAVED draft against the caller's own permitted read-only data (be-exec `POST /logic-functions/test`). Never
   * saves anything. Only the program and the editor's JSON text are sent (the server parses the text with its limits).
   */
  testDraft: async (draft: LogicFunctionDraft, input: string) =>
    (
      await api.post<LogicFunctionTestResult>('/logic-functions/test', {
        mode: draft.mode,
        ...(draft.mode === 'code' ? { source: draft.source } : { guided: draft.guided }),
        timeoutSeconds: draft.timeoutSeconds,
        input,
      })
    ).data,
  /** Runs the SAVED version of one of the caller's own functions (be-exec `POST /logic-functions/:id/test`). */
  testSaved: async (id: string, input: string) => (await api.post<LogicFunctionTestResult>(`/logic-functions/${enc(id)}/test`, { input })).data,
  /**
   * The Guided lookups this user may use right now: the AI read tools they hold (`GET /ai/capabilities`) that are also
   * logic-function lookups. Offering one grants nothing; every run re-checks its flag.
   */
  lookups: async (): Promise<PermittedLookup[]> =>
    ((await api.get<{ tools: PermittedLookup[] }>('/ai/capabilities')).data.tools ?? []).filter((t) => t.name in GUIDED_LOOKUPS),
  /** Whether the assistant can run at all (a provider key and a model). Test runs on the Test tab never need it. */
  aiAvailability: async (): Promise<AppsAiAvailability> => {
    const d = (await api.get<{ available?: unknown; reason?: unknown }>('/ai/availability')).data;
    return { available: d.available === true, reason: typeof d.reason === 'string' ? d.reason : null };
  },
};
