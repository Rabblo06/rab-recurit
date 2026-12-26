import { useId, useState } from 'react';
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
  if (status === 409 && code === 'MFA_NOT_ENABLED') {
    return `${memberName} doesn’t have two-factor authentication turned on, so they don’t need a recovery code.`;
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
 * from the session. H64 may later add the issuer's own `code`; a step-up answer already goes through StepUpHost.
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
  const issue = useMutation({
    gcTime: 0,
    mutationFn: async () =>
      (
        await api.post<IssuedRecoveryCode>(
          `/members/${encodeURIComponent(userId)}/two-factor/recovery-code`,
        )
      ).data,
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
          It works once{expiry ? ` and expires ${expiry}` : ''}. When they use
          it, two-factor authentication is turned off for their account and
          their other devices are signed out. They should set it up again in
          Settings → Security.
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
