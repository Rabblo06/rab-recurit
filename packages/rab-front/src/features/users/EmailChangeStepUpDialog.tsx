import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../shared/api';
import ModalFrame from '../../shared/components/ModalFrame';
import { getApiErrorCode, getApiErrorMessage } from '../../shared/lib/apiError';

/**
 * The signed-in person's own `GET /auth/mfa`. The key is the same as `features/auth/mfa` `MFA_STATUS_KEY` (the spec
 * asserts it), so this dialog shares that cache entry without importing another feature.
 */
export const OWN_MFA_STATUS_QUERY_KEY = ['auth', 'mfa'] as const;

export interface EmailChangeProof {
  currentPassword: string;
  /** The actor's current authenticator code; sent only when the actor has two-factor on. */
  code?: string;
}

const CODE_LENGTH = 6;
const CODE_MISSING = 'Enter the 6-digit code from your authenticator app to confirm this change.';
const CODE_INVALID = 'That code didn’t work. Check your authenticator app and try again.';
const WRONG_PASSWORD = 'That password didn’t work. Check it and try again.';
/** A leftover session-window refusal (an older server): never a silent dead end. */
const SIGN_IN_AGAIN = 'For your security, sign out and sign back in, then try this change again.';
/** rab-server step-up-reauth.service.ts `PASSWORD_MESSAGE` (a wrong current password). */
const SERVER_WRONG_PASSWORD = 'Re-enter your current password to continue.';

function isWrongPassword(err: unknown, errorCode: string | null): boolean {
  if (errorCode === 'STEP_UP_PASSWORD_INVALID') return true;
  const data = (err as { response?: { status?: number; data?: { message?: unknown } } } | null)?.response;
  return data?.status === 403 && data.data?.message === SERVER_WRONG_PASSWORD;
}

/**
 * CF-04: changing the sign-in email of an account that can already sign in is a credential change. The administrator
 * confirms their OWN current password, and the change only takes effect once the new address confirms it. Built on the
 * shared `.modal-overlay` / `.modal` classes (same look as ConfirmDialog), not a new visual system.
 *
 * Owner decision H64 (like Twenty): when the administrator has two-factor on, the same request also carries their
 * current authenticator code (a recovery code is not accepted). The field shows when their own status says two-factor
 * is on, or when the server asks for it (403 `STEP_UP_MFA_REQUIRED`, e.g. the status could not be read). Owner H99: the
 * email routes take this inline proof alone (no session window), for a verified target and an INVITED one (`invited`:
 * the pending invitation's address is corrected at once, no confirmation link). Every refusal after a submit is shown
 * here, never a silent dead end, and a code that was sent is cleared after ANY error (the server spends it before its
 * target checks). The server decides in every case; this only collects the proof.
 */
export default function EmailChangeStepUpDialog({
  newEmail,
  invited = false,
  onSubmit,
  onCancel,
}: {
  newEmail: string;
  /** The target has not accepted their invitation yet: the change corrects the invitation's address directly. */
  invited?: boolean;
  onSubmit: (proof: EmailChangeProof) => Promise<void>;
  onCancel: () => void;
}) {
  const [password, setPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState('');
  const [serverAskedForCode, setServerAskedForCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const codeInput = useRef<HTMLInputElement | null>(null);

  const ownMfa = useQuery({
    queryKey: OWN_MFA_STATUS_QUERY_KEY,
    queryFn: async () => (await api.get<{ enabled?: boolean }>('/auth/mfa')).data,
    retry: false,
  });
  const needsCode = ownMfa.data?.enabled === true || serverAskedForCode;
  // While the status is still loading, wait: a request without the code would only be refused (and audited). If the
  // read fails, the person can still submit and the server says whether a code is needed.
  const statusLoading = ownMfa.isPending && !serverAskedForCode;
  const cleanCode = code.replace(/\s+/g, '');
  const canSubmit = !busy && !statusLoading && !!password && (!needsCode || cleanCode.length === CODE_LENGTH);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [busy, onCancel]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError('');
    setCodeError('');
    setPasswordError('');
    const sentCode = needsCode;
    try {
      await onSubmit(sentCode ? { currentPassword: password, code: cleanCode } : { currentPassword: password });
    } catch (err: unknown) {
      // The server spends a presented code before it checks the target (404/400/409), so it never works twice.
      if (sentCode) setCode('');
      const errorCode = getApiErrorCode(err);
      if (errorCode === 'STEP_UP_MFA_REQUIRED') {
        setServerAskedForCode(true);
        setCodeError(CODE_MISSING);
        requestAnimationFrame(() => codeInput.current?.focus());
      } else if (errorCode === 'STEP_UP_MFA_INVALID') {
        setCodeError(CODE_INVALID);
        requestAnimationFrame(() => codeInput.current?.focus());
      } else if (isWrongPassword(err, errorCode)) {
        setPasswordError(WRONG_PASSWORD);
      } else if (errorCode === 'STEP_UP_REQUIRED') {
        setError(SIGN_IN_AGAIN);
      } else {
        setError(getApiErrorMessage(err, 'The email could not be changed.'));
      }
      setBusy(false);
    }
  }

  return (
    <ModalFrame
      open
      onBackdropMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onCancel(); }}
      dialogProps={{ role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'email-step-up-title' }}
    >
      <form onSubmit={submit}>
        <h3 id="email-step-up-title">Confirm it’s you</h3>
        <p style={{ fontSize: 13, color: 'var(--font-secondary)' }}>
          {invited ? (
            <>The pending invitation will use <strong>{newEmail}</strong> instead of the current address.</>
          ) : (
            <>We’ll send a confirmation link to <strong>{newEmail}</strong>. The account keeps its current email until that link is used, and it is then signed out everywhere.</>
          )}
        </p>
        <label htmlFor="email-step-up-password" style={{ fontSize: 13, fontWeight: 600 }}>Your current password</label>
        <input
          id="email-step-up-password"
          className="input"
          type="password"
          autoComplete="current-password"
          autoFocus
          value={password}
          onChange={(e) => { setPassword(e.target.value); setPasswordError(''); }}
          aria-invalid={passwordError ? true : undefined}
          aria-describedby={passwordError ? 'email-step-up-password-error' : undefined}
          style={{ width: '100%', marginTop: 6 }}
        />
        {passwordError && (
          <p id="email-step-up-password-error" role="alert" style={{ fontSize: 13, color: 'var(--color-red)', marginTop: 8 }}>{passwordError}</p>
        )}
        {needsCode && (
          <div style={{ marginTop: 12 }}>
            <label htmlFor="email-step-up-code" style={{ fontSize: 13, fontWeight: 600 }}>Authenticator code</label>
            <p id="email-step-up-code-hint" style={{ fontSize: 12, color: 'var(--font-secondary)', margin: '2px 0 0' }}>
              The 6-digit code from your authenticator app. A recovery code won’t work here.
            </p>
            <input
              id="email-step-up-code"
              ref={codeInput}
              className="input"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={CODE_LENGTH + 2}
              value={code}
              onChange={(e) => { setCode(e.target.value.replace(/[^\d\s]/g, '')); setCodeError(''); }}
              aria-invalid={codeError ? true : undefined}
              aria-describedby={codeError ? 'email-step-up-code-hint email-step-up-code-error' : 'email-step-up-code-hint'}
              style={{ width: '100%', marginTop: 6 }}
            />
            {codeError && (
              <p id="email-step-up-code-error" role="alert" style={{ fontSize: 13, color: 'var(--color-red)', marginTop: 8 }}>{codeError}</p>
            )}
          </div>
        )}
        {error && <p role="alert" style={{ fontSize: 13, color: 'var(--color-red)', marginTop: 8 }}>{error}</p>}
        <div className="modal-actions">
          <button type="button" className="btn btn-outline" onClick={onCancel} disabled={busy}>Cancel</button>
          <button type="submit" className="btn btn-dark" disabled={!canSubmit}>{busy ? 'Please wait…' : invited ? 'Change email' : 'Send confirmation link'}</button>
        </div>
      </form>
    </ModalFrame>
  );
}
