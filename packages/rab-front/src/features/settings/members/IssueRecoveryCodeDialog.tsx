import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api } from '../../../shared/api';
import {
  getApiErrorCode,
  getApiErrorStatus,
} from '../../../shared/lib/apiError';
import { retryAfterMs } from '../../../shared/lib/polling';
import { Notice, TextField } from '../../auth/mfa/ui/primitives';
import SecurityModal from '../../auth/mfa/ui/SecurityModal';
import { AcsIcon } from '../../auth/mfa/ui/icons';

/** `POST /members/:userId/two-factor/recovery-code` 200 (contract §7.4b). */
export interface IssuedRecoveryCode {
  recoveryCode: string;
  expiresAt: string;
}

/**
 * The issuer's own `GET /auth/mfa`. The key equals `features/auth/mfa` `MFA_STATUS_KEY` (the spec asserts it), so this
 * shares that cache entry without another import from the auth feature.
 */
export const OWN_MFA_STATUS_QUERY_KEY = ['auth', 'mfa'] as const;

/**
 * tw-be's contract (owner rules 26 Dec 21:00, R.3/R.4): issuing needs the issuer's own current authenticator code in
 * the request, with no session window. The one place these codes live. All 403.
 */
const ISSUE_STEP_UP = {
  /** The issuer has no two-factor of their own. */
  enrolmentRequired: 'STEP_UP_MFA_ENROLMENT_REQUIRED',
  /** No code in the request. */
  codeMissing: 'STEP_UP_MFA_REQUIRED',
  /** A wrong or replayed code. */
  codeInvalid: 'STEP_UP_MFA_INVALID',
  /** An older server that still wants a session window. */
  windowRequired: 'STEP_UP_REQUIRED',
} as const;

export const SET_UP_OWN_FIRST = 'Set up two-factor on your own account first.';
const CODE_LENGTH = 6;

/** 20 characters in groups of 5 (`XXXXX-XXXXX-XXXXX-XXXXX`); anything else is shown exactly as the server sent it. */
export function groupRecoveryCode(code: string): string {
  const bare = code.replace(/[\s-]+/g, '').toUpperCase();
  return /^[0-9A-Z]{20}$/.test(bare) ? bare.match(/.{5}/g)!.join('-') : code;
}

/** The one place a server error becomes words for this dialog. Every rule is the server's; this only explains it. */
export function issueRecoveryCodeErrorText(
  error: unknown,
  memberName: string,
): string {
  const status = getApiErrorStatus(error);
  const code = getApiErrorCode(error);
  if (status === 400 && code === 'MFA_RECOVERY_SELF') {
    return 'You can’t issue a recovery code for your own account. Use one of your own recovery codes instead.';
  }
  if (status === 404)
    return `${memberName} is no longer a member of this workspace.`;
  if (
    status === 409 &&
    (code === 'MFA_RECOVERY_NOT_AVAILABLE' ||
      code === 'MFA_RECOVERY_REQUIRES_SECOND_ADMIN')
  ) {
    // Fixed words: never says why (that would disclose the member's platform role). The CEO route answers
    // MFA_RECOVERY_NOT_AVAILABLE (§7.4b); the admin route's code gets the same line, so either is harmless.
    return 'A recovery code for this account can’t be issued here. Contact platform support.';
  }
  if (status === 403 && code === ISSUE_STEP_UP.enrolmentRequired) {
    return SET_UP_OWN_FIRST;
  }
  if (status === 403 && code === ISSUE_STEP_UP.codeMissing) {
    return 'Enter the 6-digit code from your authenticator app. Nothing was issued.';
  }
  if (status === 403 && code === ISSUE_STEP_UP.codeInvalid) {
    return 'That code didn’t work. Check your authenticator app and try again. Nothing was issued.';
  }
  if (status === 403 && code === ISSUE_STEP_UP.windowRequired) {
    return 'For your security, sign out and sign back in, then try again. Nothing was issued.';
  }
  if (status === 409 && code === 'MFA_NOT_ENABLED') {
    return `${memberName} doesn’t have two-factor authentication turned on, so they don’t need a recovery code.`;
  }
  if (status === 503 && code === 'MFA_RECOVERY_ISSUE_UNAVAILABLE') {
    // Until the server's TW-5 migration (H68): retrying now can't help.
    return 'Recovery codes aren’t available yet.';
  }
  if (status === 429) {
    const minutes = Math.max(
      1,
      Math.ceil((retryAfterMs(error) ?? 60_000) / 60_000),
    );
    return `You’ve issued the most recovery codes allowed for now. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`;
  }
  return 'The recovery code couldn’t be issued. Try again.';
}

function formatExpiry(expiresAt: string): string | null {
  const at = new Date(expiresAt);
  if (Number.isNaN(at.getTime())) return null;
  return at.toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

/**
 * Owner rules 26 Dec 21:00 (R.3, like Twenty `two-factor-authentication-recovery.service.ts`): a CEO issues a one-time
 * recovery code for a member of their own organisation who lost their phone. Using it resets the member's two-factor,
 * so they set it up again, and emails them.
 *
 * Issuing needs the issuer's own current authenticator code in the same request (R.4 step-up; `{ code }`, no session
 * window, so the request opts out of the shared "Confirm it's you" prompt). An issuer without two-factor of their own
 * is told "Set up two-factor on your own account first." and nothing is sent. The code is spent by the server on every
 * attempt, so the field is cleared after any error.
 *
 * The recovery code comes from the 200 and is shown ONCE, as 20 characters in groups of 5 with its expiry: it lives in
 * this dialog's state only (the mutation is reset and never cached), and closing the dialog drops it. The organisation
 * and the issuer come from the session.
 */
export default function IssueRecoveryCodeDialog({
  userId,
  memberName,
  onClose,
}: {
  userId: string;
  memberName: string;
  onClose: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const qc = useQueryClient();
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>(
    'idle',
  );
  const [code, setCode] = useState('');
  const ownMfa = useQuery({
    queryKey: OWN_MFA_STATUS_QUERY_KEY,
    queryFn: async () =>
      (await api.get<{ enabled?: boolean }>('/auth/mfa')).data,
    retry: false,
  });
  const issue = useMutation({
    // gcTime 0: neither the issuer's code nor the issued code stays in the MutationCache.
    gcTime: 0,
    // Offline fails at once instead of pausing and sending later, when the dialog may be gone.
    networkMode: 'always',
    mutationFn: async (issuerCode: string) =>
      (
        await api.post<IssuedRecoveryCode>(
          `/members/${encodeURIComponent(userId)}/two-factor/recovery-code`,
          { code: issuerCode },
          // The dialog collects the proof itself: never the shared "Confirm it's you" prompt on top of it.
          { _stepUpRetried: true } as unknown as Parameters<typeof api.post>[2],
        )
      ).data,
    onError: (error) => {
      // The server spent the code on this attempt (right or wrong): a new one is needed.
      setCode('');
      // The member left the workspace meanwhile: the list is stale.
      if (getApiErrorStatus(error) === 404)
        void qc.invalidateQueries({ queryKey: ['members'] });
    },
  });
  // The issuer's own status says off, or the server said so: nothing can be issued until they set it up.
  const issuerHasNoTwoFactor =
    ownMfa.data?.enabled === false ||
    (issue.isError &&
      getApiErrorCode(issue.error) === ISSUE_STEP_UP.enrolmentRequired);
  const statusLoading = ownMfa.isPending;
  const codeIsInvalid =
    issue.isError &&
    (getApiErrorCode(issue.error) === ISSUE_STEP_UP.codeInvalid ||
      getApiErrorCode(issue.error) === ISSUE_STEP_UP.codeMissing);
  const canIssue =
    !issue.isPending &&
    !statusLoading &&
    !issuerHasNoTwoFactor &&
    code.length === CODE_LENGTH;

  function close(): void {
    issue.reset();
    onClose();
  }

  const issued =
    issue.data &&
    typeof issue.data.recoveryCode === 'string' &&
    issue.data.recoveryCode
      ? issue.data
      : null;

  // The confirm view's focused button goes away when the code arrives: move focus to Copy (no live region on the code).
  const copyRef = useRef<HTMLButtonElement | null>(null);
  const hasCode = issued !== null;
  useEffect(() => {
    if (hasCode) copyRef.current?.focus();
  }, [hasCode]);

  if (issued) {
    const expiry = formatExpiry(issued.expiresAt);
    const shown = groupRecoveryCode(issued.recoveryCode);
    return (
      <SecurityModal
        open
        icon="key"
        titleId={titleId}
        descriptionId={descriptionId}
        title={`Recovery code for ${memberName}`}
        description="Give it to them yourself, in person or by phone. You won’t see this code again."
        footer={
          <button
            type="button"
            className="acs-btn acs-btn--primary"
            onClick={close}
          >
            Done
          </button>
        }
      >
        <ol className="acs-code-list" aria-label="Recovery code">
          <li>{shown}</li>
        </ol>
        <div className="acs-row acs-row--wrap">
          <button
            ref={copyRef}
            type="button"
            className="acs-btn acs-btn--secondary"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(shown);
                setCopyState('copied');
              } catch {
                setCopyState('failed');
              }
            }}
          >
            <AcsIcon name={copyState === 'copied' ? 'check' : 'copy'} />{' '}
            {copyState === 'copied' ? 'Copied' : 'Copy code'}
          </button>
        </div>
        <span className="acs-visually-hidden" role="status">
          {copyState === 'copied'
            ? 'Recovery code copied.'
            : copyState === 'failed'
              ? 'Couldn’t copy. Select the code and copy it.'
              : ''}
        </span>
        {copyState === 'failed' && (
          <p className="acs-helper-text">
            Couldn’t copy. Select the code and copy it.
          </p>
        )}
        <Notice tone="warning">
          It works once{expiry ? ` and expires ${expiry}` : ''}. Any earlier
          code stops working. When they use it, two-factor authentication is
          turned off for their account and their other devices are signed out.
          They should set it up again in Settings → Security.
        </Notice>
      </SecurityModal>
    );
  }

  return (
    <SecurityModal
      open
      icon="key"
      titleId={titleId}
      descriptionId={descriptionId}
      title={`Issue a recovery code for ${memberName}?`}
      description="For a member who lost their authenticator and their own recovery codes. They type it in at sign-in, once."
      onClose={() => {
        if (!issue.isPending) close();
      }}
      onSubmit={() => {
        if (canIssue) issue.mutate(code);
      }}
      footer={
        <>
          <button
            type="button"
            className="acs-btn acs-btn--secondary"
            disabled={issue.isPending}
            onClick={close}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="acs-btn acs-btn--primary"
            disabled={!canIssue}
            aria-busy={issue.isPending || undefined}
          >
            {issue.isPending ? 'Issuing…' : 'Issue code'}
          </button>
        </>
      }
    >
      <Notice tone="info">
        Using it turns two-factor authentication off for their account and signs
        out their other devices. They get an email when it’s used.
      </Notice>
      {issuerHasNoTwoFactor ? (
        <Notice tone="warning" live>
          {SET_UP_OWN_FIRST} You need it to issue a recovery code.
        </Notice>
      ) : (
        <TextField
          label="Your authenticator code"
          value={code}
          onChange={(value) => {
            setCode(value.replace(/\D/g, '').slice(0, CODE_LENGTH));
            if (issue.isError) issue.reset();
          }}
          invalid={codeIsInvalid}
          placeholder="6-digit code"
          disabled={issue.isPending}
        />
      )}
      {issue.isError && !issuerHasNoTwoFactor && (
        <Notice tone="error" live>
          {issueRecoveryCodeErrorText(issue.error, memberName)}
        </Notice>
      )}
      {issue.isSuccess && !issued && (
        <Notice tone="error" live>
          The recovery code couldn’t be issued. Try again.
        </Notice>
      )}
    </SecurityModal>
  );
}
