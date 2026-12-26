import { clearSessionAndRedirect } from '../../../../shared/api';
import { toast } from '../../../../shared/lib/toast';
import {
  disableTwoFactor,
  onlyProviders,
  PROVIDER_LABEL,
  type MfaStatus,
} from '../../../auth/mfa/mfaApi';
import { Notice } from '../../../auth/mfa/ui/primitives';
import SecurityModal from '../../../auth/mfa/ui/SecurityModal';
import CodeProofField from './CodeProofField';
import ConfirmIdentityFields, {
  usesPassword,
  type ReauthResult,
} from './ConfirmIdentityFields';
import { useFactorChangeProof } from './useFactorChangeProof';

/**
 * "Turn off two-factor authentication?" (design state `disable`): identity + a current code or a recovery code →
 * `POST /auth/mfa/disable`. Only after the server's 204 is the page's status re-read and the dialog closed with a
 * success toast; the server ends the account's other sessions and leaves no secret or recovery code behind.
 *
 * When the organisation requires two-factor (`status.enforced`), turning it off is allowed, like Twenty (owner H67
 * (2a); Twenty `DeleteTwoFactorAuthenticationMethod.tsx:76-81`): the dialog warns first that it signs the person out
 * everywhere, and on the server's 200 `{ signedOut: true }` (every session of the account revoked, this one included)
 * it leaves the app for the sign-in page at once, where set-up is asked for again. The decision is the server's answer,
 * never `status.enforced` alone: a stale status can't keep a revoked session on screen, or sign out a kept one.
 */
export default function TurnOffDialog({
  status,
  reauthResult,
  onDisabled,
  onClose,
  returnFocus,
}: {
  status: MfaStatus;
  reauthResult?: ReauthResult;
  /** Re-reads the status; awaited before the dialog closes, so the card already shows the server's answer. */
  onDisabled: () => Promise<unknown> | void;
  onClose: () => void;
  returnFocus: () => HTMLElement | null;
}) {
  const proof = useFactorChangeProof(
    status,
    'Couldn’t turn off two-factor authentication. Try again.',
  );
  const providers = onlyProviders(status.linkedProviders).map(
    (p) => PROVIDER_LABEL[p],
  );

  async function submit(): Promise<void> {
    // The status re-read runs INSIDE the guarded request: "Turn off 2FA" stays disabled ("Turning off…") until the card
    // already shows the server's answer, so it can't be pressed a second time (which would answer MFA_NOT_ENABLED).
    // Signed out: no status re-read (it would only 401); the whole page goes to /login.
    const result = await proof.run(disableTwoFactor, (answer) =>
      answer.signedOut ? undefined : onDisabled(),
    );
    if (!result.ok) return;
    if (result.value.signedOut) {
      clearSessionAndRedirect();
      return;
    }
    toast.success('Two-factor authentication is off.');
    onClose();
  }

  return (
    <SecurityModal
      titleId="acs-disable-title"
      descriptionId="acs-disable-desc"
      returnFocus={returnFocus}
      open
      icon="lock"
      title="Turn off two-factor authentication?"
      description={
        status.enforced
          ? 'Your organisation requires two-factor authentication. Turning it off signs you out everywhere, and you’ll set it up again at your next sign-in.'
          : usesPassword(status)
          ? 'Your password will be the only step needed to sign in. You can turn 2FA on again at any time.'
          : `Signing in with ${providers.length ? providers.join(' or ') : 'your provider'} will be the only step needed. You can turn 2FA on again at any time.`
      }
      onClose={() => {
        if (!proof.busy) onClose();
      }}
      onSubmit={() => void submit()}
      footer={
        <>
          <button
            type="button"
            className="acs-btn acs-btn--secondary"
            disabled={proof.busy}
            onClick={onClose}
          >
            Keep 2FA on
          </button>
          <button
            type="submit"
            className="acs-btn acs-btn--danger"
            disabled={!proof.canSubmit}
            aria-busy={proof.busy || undefined}
          >
            {proof.busy ? 'Turning off…' : 'Turn off 2FA'}
          </button>
        </>
      }
    >
      <ConfirmIdentityFields
        status={status}
        intent="disable"
        password={proof.password}
        onPasswordChange={proof.setPassword}
        passwordError={proof.passwordError}
        needsReauth={proof.needsReauth}
        reauthResult={reauthResult}
        disabled={proof.busy}
      />
      <CodeProofField
        proof={proof.proof}
        onChange={proof.setProof}
        error={proof.codeError}
        errorId="acs-disable-code-error"
        disabled={proof.busy}
      />
      {proof.formError && (
        <Notice tone="error" live>
          {proof.formError}
        </Notice>
      )}
      <Notice tone="warning">
        {status.enforced
          ? 'Your existing authenticator and recovery codes will stop working, and you’ll be signed out on every device, this one included.'
          : 'Your existing authenticator and recovery codes will stop working.'}
      </Notice>
    </SecurityModal>
  );
}
