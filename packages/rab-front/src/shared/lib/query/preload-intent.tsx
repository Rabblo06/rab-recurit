import { createContext, useContext } from 'react';

/**
 * Owner prompt 2026-12-26 §2: "this link is about to be opened" (hover or keyboard focus). The shell provides what it
 * means (download the page's code, prefetch its fixed-key data: shell/consolePages.ts `preloadNavTarget`); a feature's
 * own links call it with their path. Features never import the shell, so the shell hands the function down here.
 * Outside the shell (tests, standalone pages) it does nothing.
 */
export type PreloadIntent = (path: string, options?: { codeOnly?: boolean }) => void;

/** `codeOnly`: download the page's code but ask the server for nothing (the command palette lists every command). */
const PreloadIntentContext = createContext<PreloadIntent>(() => undefined);

export const PreloadIntentProvider = PreloadIntentContext.Provider;

export function usePreloadIntent(): PreloadIntent {
  return useContext(PreloadIntentContext);
}
