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

/**
 * CF-04: changing the sign-in email of an account that can already sign in is a credential change. The administrator
 * confirms their OWN current password, and the change only takes effect once the new address confirms it. Built on the
 * shared `.modal-overlay` / `.modal` classes (same look as ConfirmDialog), not a new visual system.
 *
 * Owner decision H64 (like Twenty): when the administrator has two-factor on, the same request also carries their
 * current authenticator code (a recovery code is not accepted). The field shows when their own status says two-factor
 * is on, or when the server asks for it (403 `STEP_UP_MFA_REQUIRED`, e.g. the status could not be read). The server
 * decides in every case; this only collects the proof.
 */
export default function EmailChangeStepUpDialog({
  newEmail,
  onSubmit,
  onCancel,
}: {
  newEmail: string;
  onSubmit: (proof: EmailChangeProof) => Promise<void>;
  onCancel: () => void;
}) {
  const [password, setPassword] = useState('');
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
    try {
      await onSubmit(needsCode ? { currentPassword: password, code: cleanCode } : { currentPassword: password });
    } catch (err: unknown) {
      const errorCode = getApiErrorCode(err);
      if (errorCode === 'STEP_UP_MFA_REQUIRED') {
        setServerAskedForCode(true);
        setCodeError(CODE_MISSING);
        requestAnimationFrame(() => codeInput.current?.focus());
      } else if (errorCode === 'STEP_UP_MFA_INVALID') {
        setCode('');
        setCodeError(CODE_INVALID);
        requestAnimationFrame(() => codeInput.current?.focus());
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
          We’ll send a confirmation link to <strong>{newEmail}</strong>. The account keeps its current email until that link is used, and it is then signed out everywhere.
        </p>
        <label htmlFor="email-step-up-password" style={{ fontSize: 13, fontWeight: 600 }}>Your current password</label>
        <input
          id="email-step-up-password"
          className="input"
          type="password"
          autoComplete="current-password"
          autoFocus
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          style={{ width: '100%', marginTop: 6 }}
        />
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
          <button type="submit" className="btn btn-dark" disabled={!canSubmit}>{busy ? 'Please wait…' : 'Send confirmation link'}</button>
        </div>
      </form>
    </ModalFrame>
  );
}
