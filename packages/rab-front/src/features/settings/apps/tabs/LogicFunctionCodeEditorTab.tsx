import type { ReactNode } from 'react';

import { AppsSection } from '../components/AppsChrome';
import { CodePane } from '../components/CodePane';
import { LOGIC_FUNCTION_LIMITS } from '../constants/appsConstants';
import type { LogicFunctionDraft, LogicFunctionGuidedDateFilter, LogicFunctionGuidedSpec, PermittedLookup } from '../types/appsTypes';

/** What a lookup returns, from the fields the server lists for it. */
const lookupSummary = (l: PermittedLookup | undefined) => (l?.fields.length ? `Returns ${l.fields.join(', ')}.` : undefined);

/** Editor tab: the Guided builder or the index.ts code pane, whichever mode the draft is in. */
export function LogicFunctionCodeEditorTab({
  draft,
  mode,
  testButton,
  nameInput,
  lookup,
  lookupSpec,
  lookups,
  lookupsFailed,
  guided,
  setGuided,
  name,
  update,
  setOutput,
  providerNote,
}: {
  draft: LogicFunctionDraft;
  mode: ReactNode;
  testButton: ReactNode;
  nameInput: ReactNode;
  lookup: PermittedLookup | undefined;
  lookupSpec: { nameFilter: boolean; limit: boolean } | undefined;
  lookups: PermittedLookup[];
  lookupsFailed: boolean;
  guided: LogicFunctionGuidedSpec;
  setGuided: (patch: Partial<LogicFunctionGuidedSpec>) => void;
  name: string;
  update: (patch: Partial<LogicFunctionDraft>) => void;
  setOutput: (v: string) => void;
  providerNote: ReactNode;
}) {
  return (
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
              <small>{lookupsFailed ? 'Your lookups could not be loaded. Refresh the page to try again.' : lookups.length ? lookupSummary(lookup) : 'No lookups are available to your role.'}</small>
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
          <strong>{draft.isTool ? 'Try it in chat' : 'Manual test'}</strong>
          <p>
            {draft.isTool ? `After saving, ask the assistant to use “${name || 'your function'}” in chat.` : 'Use the Test tab to run this function.'} {lookupSummary(lookup)}
          </p>
          <p>Save keeps the version you last selected: saving in Guided keeps the lookup and drops the index.ts code.</p>
          {draft.isTool && providerNote}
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
    ))
  );
}
