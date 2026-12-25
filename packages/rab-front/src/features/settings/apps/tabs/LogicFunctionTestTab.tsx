import { IconTool } from '@tabler/icons-react';

import { AppsSection } from '../components/AppsChrome';
import { TestPanels } from '../components/CodePane';
import type { LogicFunctionTriggerKey } from '../types/appsTypes';

/** Test tab: sample input, the JSON input and the run output. Never saves the function. */
export function LogicFunctionTestTab({
  enabledTriggers,
  sample,
  input,
  setInput,
  setError,
  setOutput,
  run,
  output,
}: {
  enabledTriggers: Array<[LogicFunctionTriggerKey, string, string]>;
  sample: (key: LogicFunctionTriggerKey | 'manual') => void;
  input: string;
  setInput: (v: string) => void;
  setError: (v: string) => void;
  setOutput: (v: string) => void;
  run: { isPending: boolean; mutate: () => void };
  output: string;
}) {
  return (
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
  );
}
