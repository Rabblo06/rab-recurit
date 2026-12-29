import type { ReactNode } from 'react';
import { IconClock, IconMinus, IconPlus, IconTrash } from '@tabler/icons-react';

import { AppsSection } from '../components/AppsChrome';
import { LOGIC_FUNCTION_LIMITS } from '../constants/appsConstants';
import type { LogicFunctionDraft, LogicFunctionView } from '../types/appsTypes';

/** Settings tab: name, description, timeout and (for a saved function) the danger zone. */
export function LogicFunctionSettingsTab({
  nameInput,
  draft,
  update,
  timeoutText,
  setTimeoutText,
  saved,
  busy,
  setConfirmDelete,
}: {
  nameInput: ReactNode;
  draft: LogicFunctionDraft;
  update: (patch: Partial<LogicFunctionDraft>) => void;
  timeoutText: string;
  setTimeoutText: (v: string) => void;
  saved: LogicFunctionView | null;
  busy: boolean;
  setConfirmDelete: (v: boolean) => void;
}) {
  return (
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
  );
}
