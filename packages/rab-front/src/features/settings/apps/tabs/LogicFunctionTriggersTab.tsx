import type { ReactNode } from 'react';

import { LogicFunctionToggle as Toggle } from '../components/LogicFunctionToggle';
import { TRIGGER_ROWS } from '../constants/logicFunctionEditorConstants';
import type { LogicFunctionAiParameter, LogicFunctionDraft } from '../types/appsTypes';

/**
 * Triggers tab (owner decision 2026-12-25 12:50): the AI tool is live and lists the parameters the assistant fills.
 * HTTP, Cron, Database event and Workflow action are "Coming soon": greyed out, their switch cannot be turned on, they
 * have no fields and no sample button, and nothing about them is saved (appsApi sends every manual trigger off).
 */
export function LogicFunctionTriggersTab({
  draft,
  update,
  parameters,
  toolName,
  providerNote,
}: {
  draft: LogicFunctionDraft;
  update: (patch: Partial<LogicFunctionDraft>) => void;
  parameters: LogicFunctionAiParameter[];
  toolName: string;
  providerNote: ReactNode;
}) {
  return (
    <>
      {TRIGGER_ROWS.map(([key, label, hint]) =>
        key === 'ai' ? (
          <section key={key} className="cfa-section lf-trigger">
            <div className="cfa-heading">
              <h3>{label}</h3>
              <Toggle label={label} on={draft.aiTool.enabled} onChange={(v) => update({ aiTool: { ...draft.aiTool, enabled: v } })} />
            </div>
            <p>{hint}</p>
            {draft.aiTool.enabled && (
              <div className="lf-trigger-fields">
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
                {providerNote}
              </div>
            )}
          </section>
        ) : (
          <section key={key} className="cfa-section lf-trigger lf-soon" aria-disabled="true">
            <div className="cfa-heading">
              <h3>
                {label} <span className="cfa-soon">Coming soon</span>
              </h3>
              <Toggle label={`${label} (coming soon)`} on={false} disabled onChange={() => undefined} />
            </div>
            <p>{hint}</p>
          </section>
        ),
      )}
    </>
  );
}
