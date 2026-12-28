import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../shared/api';
import type { CurrentProfile } from '../../../shared/hooks/useCurrentProfile';

/**
 * Owner decision 27 Dec 04:15 (H103, like Twenty's EmailField + useUpdateEmail): a person changes their OWN sign-in
 * email here, and no one changes anyone else's.
 *
 * - Offered only when `GET /profile` says `canChangeEmail: true`. The server works that out from the organisation's
 *   setting, impersonation, being a platform admin and (owner 04:30, like Twenty) belonging to more than one workspace, and says which in
 *   `emailChangeBlockedReason`. Absent (an older server) → read-only.
 * - A fresh authenticator code is asked for only if the person's own two-factor is on (their `GET /auth/mfa`); no
 *   password. A 403 `STEP_UP_MFA_REQUIRED` (status stale) reveals the code field.
 * - Owner H123 (27 Dec 22:40): while the organisation's "Require two-factor" switch is on and the person hasn't set
 *   two-factor up, the server refuses until they enrol: `GET /profile` says `TWO_FACTOR_ENROLMENT_REQUIRED`, and the
 *   request or resend (if the profile was stale) answers 403 `STEP_UP_MFA_ENROLMENT_REQUIRED`. All show the
 *   server's set-up-first text. The server decides; this screen only says why.
 * - Nothing changes yet: the server mails a link to the new address (valid 1 hour) and the email changes only when the
 *   link is opened (ConfirmEmailChange). Until then this section says "check your new inbox" and offers a resend after
 *   the server's cool-down. The countdown is display only; the server enforces it.
 * - Owner H118 (27 Dec 18:30, Twenty's way): an address another account uses (here or in another organisation, or
 *   taken in a race) answers 409 `EMAIL_ALREADY_IN_USE` → "This email is already in use."; the same address as now
 *   answers 409 `EMAIL_UNAVAILABLE`. The server's daily limit (429 `RATE_LIMITED`, the same answer for a free or a
 *   used address) caps how many addresses anyone can probe here.
 *
 * tw-be's contract (27 Dec, final once the organisation-setting SQL is approved): `POST /profile/email`
 * `{ newEmail, code? }` → 202 `{ pendingEmail, resendAvailableAt, expiresAt }`; `POST /profile/email/resend` → 202
 * `{ resendAvailableAt }`, 429 `EMAIL_CHANGE_RESEND_TOO_SOON` `{ retryAfter }` (1-minute cool-down), 404 when nothing
 * is pending.
 */

/** Same key and the same raw `GET /auth/mfa` body as `MFA_STATUS_KEY` in auth/mfa/mfaApi.ts (the spec asserts the two
 * are equal), so this shares SecurityPage's cache entry without a cross-feature import. */
export const OWN_MFA_STATUS_QUERY_KEY = ['auth', 'mfa'] as const;

/** These requests carry their own inline code, so the shared "Confirm it's you" prompt must not open on top. */
const OWN_CODE_ONLY = { _stepUpRetried: true } as unknown as Parameters<
  typeof api.post
>[2];

const CODE_LENGTH = 6;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const COPY = {
  notAllowed:
    'Your organisation doesn’t let members change their email here. Ask your manager if it needs to change.',
  invalidEmail: 'Enter a valid email address.',
  unavailable: 'You can’t use that email address. Enter a different one.',
  inUse: 'This email is already in use.',
  codeNeeded:
    'Enter the 6-digit code from your authenticator app to confirm this change.',
  codeInvalid:
    'That code didn’t work. Check your authenticator app and try again.',
  signInAgain:
    'For your security, sign out and sign back in, then try this change again.',
  impersonating: 'You can’t change the email while signed in as someone else.',
  multipleWorkspaces:
    'Email can only be updated when you belong to a single workspace.',
  platformAdmin: 'Platform admin sign-in emails can’t be changed here.',
  noLongerPending:
    'That email change has ended. Choose “Change email” to start again.',
  failed: 'Could not start the email change. Please try again.',
  resendFailed: 'Could not send a new link. Please try again.',
  // The server's own text for this refusal (#557); keep the two in step.
  enrolFirst:
    'Your organisation requires two-factor authentication. Set it up in Settings → Security, then request the email change again.',
} as const;

type FieldError = { field: 'email' | 'code' | 'form'; message: string };
interface Pending {
  email: string;
  resendAt: number | null;
}

function blockedMessage(
  reason: CurrentProfile['emailChangeBlockedReason'],
): string {
  if (reason === 'IMPERSONATING') return COPY.impersonating;
  if (reason === 'MULTIPLE_WORKSPACES') return COPY.multipleWorkspaces;
  if (reason === 'PLATFORM_ADMIN') return COPY.platformAdmin;
  if (reason === 'TWO_FACTOR_ENROLMENT_REQUIRED') return COPY.enrolFirst;
  return COPY.notAllowed;
}

function parseTime(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

function retryMessage(seconds: unknown): string {
  const s =
    typeof seconds === 'number' && seconds > 0 ? Math.ceil(seconds) : null;
  if (s === null)
    return 'Too many attempts. Please wait a few minutes and try again.';
  if (s >= 2 * 60 * 60)
    return `Too many attempts. Try again in ${Math.ceil(s / 3600)} hours.`;
  return s < 60
    ? `Too many attempts. Try again in ${s} seconds.`
    : `Too many attempts. Try again in ${Math.ceil(s / 60)} minutes.`;
}

/** Re-renders once a second until `until` passes, so the resend button counts down. */
function useNow(until: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    // A new deadline counts from now, not from whenever this last ticked.
    setNow(Date.now());
    if (until === null || until <= Date.now()) return undefined;
    const timer = setInterval(() => {
      const t = Date.now();
      setNow(t);
      if (t >= until) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [until]);
  return now;
}

export default function EmailChangeSection({
  profile,
}: {
  profile: CurrentProfile | undefined;
}) {
  const qc = useQueryClient();
  const allowed = profile?.canChangeEmail === true;
  const mfa = useQuery({
    queryKey: OWN_MFA_STATUS_QUERY_KEY,
    queryFn: async () =>
      (await api.get<{ enabled?: boolean }>('/auth/mfa')).data,
    enabled: allowed,
  });

  const [editing, setEditing] = useState(false);
  const [newEmail, setNewEmail] = useState('');
  const [code, setCode] = useState('');
  const [codeForced, setCodeForced] = useState(false);
  const [error, setError] = useState<FieldError | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [resendNote, setResendNote] = useState('');

  // A change requested earlier (another tab, or before a reload) still shows as "check your new inbox". Once the
  // loaded profile says nothing is pending (the link was opened, it expired, or it was replaced), that notice goes.
  const serverPending = profile?.pendingEmailChange ?? null;
  const serverSaysNone =
    profile !== undefined && profile.pendingEmailChange === null;
  useEffect(() => {
    if (serverPending?.email)
      setPending({
        email: serverPending.email,
        resendAt: parseTime(serverPending.resendAvailableAt),
      });
    else if (serverSaysNone) setPending(null);
  }, [serverPending?.email, serverPending?.resendAvailableAt, serverSaysNone]);

  const now = useNow(pending?.resendAt ?? null);
  const askCode = mfa.data?.enabled === true || codeForced;
  const statusLoading = allowed && mfa.isLoading;
  const resendWait = pending?.resendAt
    ? Math.max(0, Math.ceil((pending.resendAt - now) / 1000))
    : 0;

  function startEditing() {
    setEditing(true);
    setNewEmail('');
    setCode('');
    setError(null);
  }
  function cancelEditing() {
    setEditing(false);
    setNewEmail('');
    setCode('');
    setError(null);
  }

  async function submit() {
    const email = newEmail.trim();
    if (!EMAIL_SHAPE.test(email))
      return setError({ field: 'email', message: COPY.invalidEmail });
    if (profile && email.toLowerCase() === profile.email.toLowerCase()) {
      return setError({ field: 'email', message: COPY.unavailable });
    }
    if (askCode && code.length !== CODE_LENGTH)
      return setError({ field: 'code', message: COPY.codeNeeded });
    setError(null);
    setBusy(true);
    try {
      const res = await api.post(
        '/profile/email',
        askCode ? { newEmail: email, code } : { newEmail: email },
        OWN_CODE_ONLY,
      );
      const body = (res?.data ?? {}) as {
        pendingEmail?: unknown;
        resendAvailableAt?: unknown;
      };
      setPending({
        email:
          typeof body.pendingEmail === 'string' ? body.pendingEmail : email,
        resendAt: parseTime(body.resendAvailableAt),
      });
      setResendNote('');
      setEditing(false);
      setNewEmail('');
      void qc.invalidateQueries({ queryKey: ['profile'] });
    } catch (e: any) {
      const status = e?.response?.status;
      const refusal = e?.response?.data?.code;
      if (refusal === 'STEP_UP_MFA_REQUIRED') {
        setCodeForced(true);
        setError({ field: 'code', message: COPY.codeNeeded });
      } else if (refusal === 'STEP_UP_MFA_ENROLMENT_REQUIRED') {
        setEditing(false);
        setError({ field: 'form', message: COPY.enrolFirst });
        void qc.invalidateQueries({ queryKey: ['profile'] });
      } else if (refusal === 'STEP_UP_MFA_INVALID') {
        setError({ field: 'code', message: COPY.codeInvalid });
      } else if (refusal === 'STEP_UP_REQUIRED') {
        setError({ field: 'form', message: COPY.signInAgain });
      } else if (refusal === 'EMAIL_CHANGE_MULTIPLE_WORKSPACES') {
        setEditing(false);
        setError({ field: 'form', message: COPY.multipleWorkspaces });
        void qc.invalidateQueries({ queryKey: ['profile'] });
      } else if (refusal === 'EMAIL_ALREADY_IN_USE') {
        setError({ field: 'email', message: COPY.inUse });
      } else if (refusal === 'EMAIL_UNAVAILABLE' || status === 409) {
        setError({ field: 'email', message: COPY.unavailable });
      } else if (refusal === 'EMAIL_CHANGE_NOT_ALLOWED') {
        setEditing(false);
        setError({ field: 'form', message: COPY.notAllowed });
        void qc.invalidateQueries({ queryKey: ['profile'] });
      } else if (refusal === 'IMPERSONATION_NOT_ALLOWED') {
        setError({ field: 'form', message: COPY.impersonating });
      } else if (status === 429) {
        setError({
          field: 'form',
          message: retryMessage(e?.response?.data?.retryAfter),
        });
      } else if (status === 400 && !refusal) {
        // Only a plain validation 400 means a mistyped address; a 400 carrying a refusal code is not a typo.
        setError({ field: 'email', message: COPY.invalidEmail });
      } else {
        setError({ field: 'form', message: COPY.failed });
      }
    } finally {
      // The server spends a code before it checks the address, so a code is never sent twice.
      setCode('');
      setBusy(false);
    }
  }

  async function resend() {
    if (!pending) return;
    setBusy(true);
    setResendNote('');
    try {
      const res = await api.post(
        '/profile/email/resend',
        undefined,
        OWN_CODE_ONLY,
      );
      setPending({
        ...pending,
        resendAt: parseTime(res?.data?.resendAvailableAt),
      });
      setResendNote(`We sent a new link to ${pending.email}.`);
    } catch (e: any) {
      if (e?.response?.status === 429) {
        const after = e?.response?.data?.retryAfter;
        setPending({
          ...pending,
          resendAt:
            Date.now() +
            (typeof after === 'number' && after > 0 ? after : 60) * 1000,
        });
      } else if (
        e?.response?.data?.code === 'STEP_UP_MFA_ENROLMENT_REQUIRED'
      ) {
        // Owner H123: no new link until two-factor is set up.
        setError({ field: 'form', message: COPY.enrolFirst });
        void qc.invalidateQueries({ queryKey: ['profile'] });
      } else if (e?.response?.status === 404) {
        // EMAIL_CHANGE_NOT_PENDING: expired or already confirmed.
        setPending(null);
        setError({ field: 'form', message: COPY.noLongerPending });
        void qc.invalidateQueries({ queryKey: ['profile'] });
      } else {
        setResendNote(COPY.resendFailed);
      }
    } finally {
      setBusy(false);
    }
  }

  const emailErrorId = 'profile-new-email-error';
  const codeErrorId = 'profile-email-code-error';

  return (
    <section className="settings-section">
      <h3>Email address</h3>
      <p>The email associated with your account.</p>
      <div className="field">
        <input
          aria-label="Email address"
          id="profile-email"
          value={profile?.email ?? ''}
          disabled
        />
      </div>
      {!allowed && profile && (
        <p className="field-hint">
          {blockedMessage(profile.emailChangeBlockedReason)}
        </p>
      )}
      {pending && (
        <div role="status">
          <p>
            Check your new inbox. We sent a link to{' '}
            <strong>{pending.email}</strong>. Your email stays {profile?.email}{' '}
            until you open the link. The link works for 1 hour.
          </p>
          <button
            type="button"
            className="btn btn-outline"
            onClick={resend}
            disabled={busy || resendWait > 0}
          >
            {resendWait > 0 ? `Resend link in ${resendWait} s` : 'Resend link'}
          </button>
          {resendNote && <p>{resendNote}</p>}
        </div>
      )}
      {error?.field === 'form' && (
        <p role="alert" className="field-error-message">
          {error.message}
        </p>
      )}
      {allowed && !editing && (
        <button
          type="button"
          className="btn btn-outline"
          onClick={startEditing}
        >
          Change email
        </button>
      )}
      {allowed && editing && (
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="field">
            <label htmlFor="profile-new-email">New email address</label>
            <input
              id="profile-new-email"
              type="email"
              autoComplete="email"
              value={newEmail}
              disabled={busy}
              onChange={(e) => {
                setNewEmail(e.target.value);
                if (error?.field === 'email') setError(null);
              }}
              {...(error?.field === 'email'
                ? {
                    'aria-invalid': true as const,
                    'aria-describedby': emailErrorId,
                  }
                : {})}
            />
            {error?.field === 'email' && (
              <span id={emailErrorId} className="field-error-message">
                {error.message}
              </span>
            )}
          </div>
          {askCode && (
            <div className="field">
              <label htmlFor="profile-email-code">Authenticator code</label>
              <input
                id="profile-email-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={CODE_LENGTH}
                value={code}
                disabled={busy}
                onChange={(e) => {
                  setCode(
                    e.target.value.replace(/\D/g, '').slice(0, CODE_LENGTH),
                  );
                  if (error?.field === 'code') setError(null);
                }}
                {...(error?.field === 'code'
                  ? {
                      'aria-invalid': true as const,
                      'aria-describedby': codeErrorId,
                    }
                  : {})}
              />
              {error?.field === 'code' ? (
                <span id={codeErrorId} className="field-error-message">
                  {error.message}
                </span>
              ) : (
                <span className="field-hint">
                  The 6-digit code from your authenticator app. A recovery code
                  won’t work here.
                </span>
              )}
            </div>
          )}
          <button
            type="submit"
            className="btn btn-dark"
            disabled={busy || statusLoading}
          >
            {busy ? 'Sending…' : 'Send verification link'}
          </button>{' '}
          <button
            type="button"
            className="btn btn-outline"
            onClick={cancelEditing}
            disabled={busy}
          >
            Cancel
          </button>
        </form>
      )}
    </section>
  );
}
