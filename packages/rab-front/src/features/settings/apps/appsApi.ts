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
} from './appsTypes';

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
};

const enc = encodeURIComponent;

/** Maps the editor draft onto exactly the create/update body fields (never a spread of client state). */
function body(draft: LogicFunctionDraft) {
  return {
    name: draft.name,
    description: draft.description,
    timeoutSeconds: draft.timeoutSeconds,
    mode: draft.mode,
    source: draft.mode === 'code' ? draft.source : '',
    guided: draft.mode === 'guided' ? draft.guided : null,
    triggers: draft.triggers,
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
  /** Runs an UNSAVED draft against the caller's own permitted read-only data. Never saves anything. */
  testDraft: async (draft: LogicFunctionDraft, input: unknown) =>
    (await api.post<LogicFunctionTestResult>('/logic-functions/test', { draft: body(draft), input })).data,
  /** The read lookups this user may use right now (the AI read tools whose flag they hold). */
  lookups: async (): Promise<PermittedLookup[]> => (await api.get<{ tools: PermittedLookup[] }>('/ai/capabilities')).data.tools ?? [],
};
