import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import { api } from '../../../shared/api';
import {
  getApiErrorCode,
  getApiErrorStatus,
} from '../../../shared/lib/apiError';
import { retryAfterMs } from '../../../shared/lib/polling';
import { Notice } from '../../auth/mfa/ui/primitives';
import SecurityModal from '../../auth/mfa/ui/SecurityModal';
import { AcsIcon } from '../../auth/mfa/ui/icons';

/** `POST /members/:userId/two-factor/recovery-code` 200 (contract §7.4b). */
export interface IssuedRecoveryCode {
  recoveryCode: string;
  expiresAt: string;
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
  if (
    status === 403 &&
    (code === 'STEP_UP_REQUIRED' || code === 'STEP_UP_MFA_REQUIRED')
  ) {
    // The "Confirm it's you" prompt was cancelled or failed: nothing was issued.
    return 'Confirm it’s you to issue a recovery code. Nothing was issued.';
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
 * Contract §7.4b (lead O4): a CEO issues a one-time recovery code for a member of their own organisation who lost
 * their authenticator. Twenty has no admin-issued code: a member can only remove their OWN method
 * (`two-factor-authentication.resolver.ts:233-275`) and otherwise recovers with their own backup codes. This is the lead's
 * O4 addition: one code, typed into the normal sign-in challenge. Using it turns two-factor off for the member, signs
 * out their other devices and emails them.
 *
 * The code comes from the 200 and is shown ONCE: it lives in this dialog's state only (the mutation is reset and
 * never cached), and closing the dialog drops it. Nothing is sent but the route: the organisation and the issuer come
 * from the session. H64 may later add the issuer's own `code`; a step-up answer goes through StepUpHost, the top layer above this dialog.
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
  // Re-review info 3: leaving the page while "Confirm it's you" is open must not replay the POST afterwards (a code
  // nobody sees, and the member's earlier code revoked). The request's signal is aborted on unmount; the step-up replay
  // (shared/lib/step-up-retry.ts) never resends an aborted request.
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);
  const issue = useMutation({
    gcTime: 0,
    // Offline fails at once instead of pausing and sending later, when the dialog may be gone.
    networkMode: 'always',
    mutationFn: async () => {
      const controller = new AbortController();
      abortRef.current = controller;
      return (
        await api.post<IssuedRecoveryCode>(
          `/members/${encodeURIComponent(userId)}/two-factor/recovery-code`,
          undefined,
          { signal: controller.signal },
        )
      ).data;
    },
    onError: (error) => {
      // The member left the workspace meanwhile: the list is stale.
      if (getApiErrorStatus(error) === 404)
        void qc.invalidateQueries({ queryKey: ['members'] });
    },
  });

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
          <li>{issued.recoveryCode}</li>
        </ol>
        <div className="acs-row acs-row--wrap">
          <button
            ref={copyRef}
            type="button"
            className="acs-btn acs-btn--secondary"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(issued.recoveryCode);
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
        if (!issue.isPending) issue.mutate();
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
            disabled={issue.isPending}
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
      {issue.isError && (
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
