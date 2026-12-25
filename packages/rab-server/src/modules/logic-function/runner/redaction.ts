import { RunnerError } from './errors';
import { utf8Length } from './limits';
import { RUNNER_ERROR_CODES, RUNNER_ERROR_MESSAGES, type RunnerErrorCode, type RunnerFailure, type RunResult } from './runner.contract';

/**
 * Error and result redaction. Everything the runner hands back is treated as text that may reach a browser, a log line
 * or an audit row: no stack trace, no file path, no secret-looking token, no unbounded length. Rendering it escaped is
 * still the client's job; this only bounds what is said.
 */

const MAX_MESSAGE_CHARS = 300;
const KNOWN_CODES: ReadonlySet<string> = new Set(RUNNER_ERROR_CODES);

const STACK_FRAME = /\r?\n\s*at\s[\s\S]*$/;
const WINDOWS_PATH = /\b[A-Za-z]:[\\/][^\s'"“”()<>]*/g;
const UNC_PATH = /\\\\[^\s'"“”()<>]+/g;
const FILE_URL = /\bfile:\/\/[^\s'"“”()<>]*/gi;
const POSIX_PATH = /(?<![\w.:/])\/(?:[\w.@-]+\/)+[\w.@-]*/g;
const URL_WITH_CREDENTIALS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]*@[^\s'"“”()<>]*/gi;
const JWT = /\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]*/g;
const BEARER = /\bBearer\s+\S+/gi;
const LONG_TOKEN = /[A-Za-z0-9+/_=-]{32,}/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** Truncates to at most `maxBytes` UTF-8 bytes on a code-point boundary, ending with … when cut. */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (utf8Length(text) <= maxBytes) return { text, truncated: false };
  const budget = Math.max(0, maxBytes - 3);
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const size = utf8Length(ch);
    if (bytes + size > budget) break;
    bytes += size;
    end += ch.length;
  }
  return { text: `${text.slice(0, end)}…`, truncated: true };
}

/** A message safe to show or log: first line of thought only, paths and token-like strings masked, bounded. */
export function redactMessage(text: unknown, maxChars = MAX_MESSAGE_CHARS): string {
  if (typeof text !== 'string' || text.length === 0) return RUNNER_ERROR_MESSAGES.INTERNAL;
  let out = text.length > maxChars * 8 ? text.slice(0, maxChars * 8) : text;
  out = out.replace(STACK_FRAME, '');
  out = out
    .replace(URL_WITH_CREDENTIALS, '[redacted]')
    .replace(FILE_URL, '[path]')
    .replace(WINDOWS_PATH, '[path]')
    .replace(UNC_PATH, '[path]')
    .replace(POSIX_PATH, '[path]')
    .replace(JWT, '[redacted]')
    .replace(BEARER, '[redacted]')
    .replace(LONG_TOKEN, '[redacted]')
    .replace(CONTROL, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (out.length === 0) return RUNNER_ERROR_MESSAGES.INTERNAL;
  const chars = [...out];
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : out;
}

/**
 * Maps anything thrown to a failure the owner may see. A RunnerError keeps its code and its (redacted) message; any
 * other error, including one thrown by a read port or by a bug, becomes INTERNAL with the fixed message, so neither its
 * text nor its stack can leak.
 */
export function publicFailure(err: unknown): RunnerFailure {
  if (err instanceof RunnerError && KNOWN_CODES.has(err.code)) {
    const failure = err.toFailure();
    return { ...failure, message: redactMessage(failure.message) };
  }
  return { code: 'INTERNAL', message: RUNNER_ERROR_MESSAGES.INTERNAL };
}

/** Re-sanitizes a failure received from elsewhere (e.g. a stored test result) before showing it. */
export function sanitizeFailure(failure: RunnerFailure): RunnerFailure {
  const code: RunnerErrorCode = KNOWN_CODES.has(failure?.code) ? failure.code : 'INTERNAL';
  // Lookup and internal failures always get the fixed text: their stored message may have come from outside the runner.
  const fixed = code === 'INTERNAL' || code === 'READ_FAILED';
  const out: RunnerFailure = { code, message: fixed ? RUNNER_ERROR_MESSAGES[code] : redactMessage(failure.message) };
  if (Number.isSafeInteger(failure?.line) && Number.isSafeInteger(failure?.column)) {
    out.line = failure.line;
    out.column = failure.column;
  }
  return out;
}

/** The Test tab's output text, bounded for display (the full value is already bounded by Limits.maxOutputBytes). */
export function previewText(result: RunResult, maxBytes: number): { text: string; truncated: boolean } {
  return result.ok ? truncateUtf8(result.text, maxBytes) : { text: result.error.message, truncated: false };
}

export interface RunAuditSummary {
  outcome: 'success' | 'failure';
  errorCode: RunnerErrorCode | null;
  steps: number;
  durationMs: number;
  readCalls: number;
  outputBytes: number | null;
}

/**
 * What an audit row may record about a run: outcome, error code and counters. Never the input, the output, the error
 * message (it can quote the owner's identifiers) or anything a lookup returned.
 */
export function auditSummary(result: RunResult): RunAuditSummary {
  return {
    outcome: result.ok ? 'success' : 'failure',
    errorCode: result.ok ? null : result.error.code,
    steps: result.stats.steps,
    durationMs: result.stats.durationMs,
    readCalls: result.stats.readCalls,
    outputBytes: result.ok ? result.outputBytes : null,
  };
}
