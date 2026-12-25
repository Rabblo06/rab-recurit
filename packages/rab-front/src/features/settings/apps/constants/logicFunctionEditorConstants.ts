import { IconBolt, IconCode, IconPlayerPlay, IconSettings } from '@tabler/icons-react';

import type { LogicFunctionEditorTab, LogicFunctionTriggerKey } from '../types/appsTypes';
import { APPS_ROOT } from './appsConstants';

export const LIST = `${APPS_ROOT}/custom/functions`;
export const AI_TOOLS = '/settings/ai?tab=tools';
export const TABS: Array<[LogicFunctionEditorTab, string, typeof IconCode]> = [
  ['editor', 'Editor', IconCode],
  ['settings', 'Settings', IconSettings],
  ['test', 'Test', IconPlayerPlay],
  ['triggers', 'Triggers', IconBolt],
];
/** Only the AI tool is live; the other four are "Coming soon" (owner decision 2026-12-25): no switch, nothing saved. */
export const TRIGGER_ROWS: Array<[LogicFunctionTriggerKey, string, string]> = [
  ['http', 'HTTP', 'Run the function when a request reaches a URL.'],
  ['cron', 'Cron', 'Run the function at regular intervals.'],
  ['database', 'Database event', 'Run the function when a record changes.'],
  ['ai', 'AI tool', 'Let the assistant use this function in chat.'],
  ['workflow', 'Workflow action', 'Use the function as a step in a workflow.'],
];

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

export const EDITOR_LINKS: Array<[string, string]> = [
  [APPS_ROOT, 'Apps'],
  [`${APPS_ROOT}/custom`, 'Custom'],
  [LIST, 'Logic functions'],
];
