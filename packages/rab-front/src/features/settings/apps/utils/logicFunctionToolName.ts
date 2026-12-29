/** The AI tool name the registry gives a saved function (contract `logicFunctionToolName`). */
export function logicFunctionToolName(name: string): string {
  return `fn_${name.replace(/-/g, '_')}`;
}
