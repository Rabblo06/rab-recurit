import { LogicFunctionToggle as Toggle } from '../components/LogicFunctionToggle';
import { DATABASE_EVENTS, HTTP_METHODS, LOGIC_FUNCTION_LIMITS } from '../constants/appsConstants';
import { DATABASE_OBJECTS, TRIGGER_ROWS } from '../constants/logicFunctionEditorConstants';
import type { LogicFunctionAiParameter, LogicFunctionDraft, LogicFunctionTriggerKey, LogicFunctionTriggers } from '../types/appsTypes';

/** Triggers tab: one section per trigger; the AI tool lists the parameters the assistant fills. */
export function LogicFunctionTriggersTab({
  draft,
  update,
  updateTriggers,
  parameters,
  toolName,
}: {
  draft: LogicFunctionDraft;
  update: (patch: Partial<LogicFunctionDraft>) => void;
  updateTriggers: (patch: Partial<LogicFunctionTriggers>) => void;
  parameters: LogicFunctionAiParameter[];
  toolName: string;
}) {
  return (
    <>
      {    TRIGGER_ROWS.map(([key, label, hint], index) => {
      const on = key === 'ai' ? draft.aiTool.enabled : draft.triggers[key].enabled;
      const set = (v: boolean) => (key === 'ai' ? update({ aiTool: { ...draft.aiTool, enabled: v } }) : updateTriggers({ [key]: { ...draft.triggers[key], enabled: v } } as Partial<LogicFunctionTriggers>));
      const firstSaved = TRIGGER_ROWS.find(([k]) => k !== 'ai' && draft.triggers[k as Exclude<LogicFunctionTriggerKey, 'ai'>].enabled)?.[0];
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
    </>
  );
}
