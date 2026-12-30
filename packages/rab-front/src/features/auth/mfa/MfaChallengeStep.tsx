import { useRef, useState, type FormEvent, type ReactNode } from 'react';

import { api, withAuthLock } from '../../../shared/api';
import {
  challengeFailureOf,
  EnrolmentMaterial,
  minutesLabel,
  normalizeRecoveryCode,
  isRecoveryCodeLength,
  RECOVERY_CODE_MAX_INPUT,
  SecondFactorChallenge,
  secondFactorChallengeOf,
  triesLeftLabel,
  type ChallengeFailure,
} from './mfaApi';
import OtpInput, { OTP_LENGTH } from './ui/OtpInput';
import { Emblem, Notice, TextField } from './ui/primitives';
import RecoveryCodesPanel from './ui/RecoveryCodesPanel';
import ScanBlock from './ui/ScanBlock';
import type { AcsIconName } from './ui/icons';

/** What a completed challenge returns (same body as a successful /auth/login for the web). */
export interface SignedInBody {
  mustResetPassword: boolean;
  sessionExpiresAt?: string;
  /** An issued recovery code was redeemed: the server turned the account's two-factor off (tw-be contract §7.4b). */
  twoFactorTurnedOff?: boolean;
}

/** tw-be contract §7.4b: two-factor is never removed silently. The server also emails the member. */
const TURNED_OFF_LINE =
  'Two-factor authentication was turned off for your account. Set it up again in Settings → Security.';
/** The same line on the 409 `enroll` after a redeemed code, where setup follows straight away. */
const TURNED_OFF_SETUP_NOW_LINE =
  'Two-factor authentication was turned off for your account. Your organisation requires it, so set it up again now to finish signing in.';
const TURNED_OFF_DESCRIPTION_ID = 'mfa-turned-off-description';

type View =
  | { kind: 'code' }
  | { kind: 'recovery' }
  | { kind: 'expired' }
  | { kind: 'locked' }
  | { kind: 'rate-limited'; minutes: number }
  /** The code was accepted (the challenge is spent) but finishing the sign-in failed: the only way on is signing in again. */
  | { kind: 'finish-failed' }
  /** `afterReset`: the server said (`twoFactorTurnedOff: true`) an issued recovery code just turned two-factor off. */
  | { kind: 'enrol-intro'; afterReset?: boolean }
  | { kind: 'enrol-scan'; material: EnrolmentMaterial }
  | { kind: 'enrol-codes'; codes: string[]; body: SignedInBody }
  /** Signed in with an issued recovery code; two-factor is now off. Said before the sign-in finishes, never skipped. */
  | { kind: 'turned-off'; body: SignedInBody };

/** An inline problem on a still-usable view: a wrong code (with the server's own attempt count) or anything else. */
type InlineError =
  | { kind: 'invalid'; attemptsRemaining?: number }
  | { kind: 'message'; message: string }
  | null;

const SUPPORT_CAPTION = (
  <p className="acs-caption">
    Lost your phone and recovery codes?
    <br />
    Contact your workspace admin or Crewflow support.
  </p>
);

/**
 * The second step of a sign-in that answered 409 SECOND_FACTOR_REQUIRED (password, Google or Microsoft), in the
 * account-security design (sign-in states code / invalid / recovery / expired / locked). Every state comes from the
 * server's answer (`MfaLoginService` failure states): `MFA_CODE_INVALID` + `attemptsRemaining` → invalid ("N tries left"
 * only when the server sent it), `MFA_CHALLENGE_EXPIRED` → expired, `MFA_CHALLENGE_EXHAUSTED` → locked, 429
 * `MFA_RATE_LIMITED` → too many attempts with the server's retry time. The session cookies are set by the server only
 * when this step succeeds.
 *
 * `enroll` (the organisation's "Require two-factor" switch is on and the member has no factor yet, owner rules R.1; also
 * after an issued recovery code reset it there): set it up right here — QR + manual key, confirm with the first code,
 * save the recovery codes — and the sign-in finishes.
 */
export default function MfaChallengeStep({
  challenge,
  email,
  onSignedIn,
  onRestart,
}: {
  challenge: SecondFactorChallenge;
  /** The email typed in the password step (the account chip). Unknown after Google/Microsoft → no chip. */
  email?: string;
  onSignedIn: (body: SignedInBody) => void | Promise<void>;
  onRestart: () => void;
}) {
  const [view, setView] = useState<View>(
    challenge.requirement === 'enroll'
      ? { kind: 'enrol-intro' }
      : { kind: 'code' },
  );
  /**
   * The live challenge. It starts as the sign-in's and is replaced once, when an issued recovery code resets the factor
   * and the server answers 409 `enroll` with a fresh challenge (tw-be contract §7.4b). Never stored anywhere else.
   */
  const [challengeToken, setChallengeToken] = useState(
    challenge.challengeToken,
  );
  const [code, setCode] = useState('');
  const [error, setError] = useState<InlineError>(null);
  const [busy, setBusy] = useState(false);
  /** The verify REQUEST is in flight (narrower than `busy`, which also covers finishing a confirmed sign-in). */
  const [checking, setChecking] = useState(false);
  const [saved, setSaved] = useState(false);
  const busyRef = useRef(false);
  const cancelling = useRef(false);

  function setBusyBoth(value: boolean): void {
    busyRef.current = value;
    setBusy(value);
  }

  /**
   * Maps a failure to the next view (dead challenge) or an inline error (still usable). Exactly ONE announcement per
   * failure: the inline notice (`role="alert"`) or the new view (focus moves to its "Back to sign in", which is described
   * by the view's explanation). No toast on top of it.
   */
  function fail(err: unknown): void {
    const failure: ChallengeFailure = challengeFailureOf(err);
    if (failure.kind === 'expired') setView({ kind: 'expired' });
    else if (failure.kind === 'locked') setView({ kind: 'locked' });
    else if (failure.kind === 'rate-limited')
      setView({ kind: 'rate-limited', minutes: failure.minutes });
    else if (failure.kind === 'invalid')
      setError({
        kind: 'invalid',
        attemptsRemaining: failure.attemptsRemaining,
      });
    else setError({ kind: 'message', message: failure.message });
    setBusyBoth(false);
  }

  /**
   * The server has accepted the factor and set the session cookies; the caller finishes the sign-in (identity read-back,
   * navigation). Kept apart from `fail`: the challenge is SPENT now, so a failure here can never be retried on this
   * screen (that would only answer "expired"). The user is sent back to sign in, with the reason.
   */
  async function finish(body: SignedInBody): Promise<void> {
    try {
      await onSignedIn(body);
    } catch {
      setError(null);
      setView({ kind: 'finish-failed' });
      setBusyBoth(false);
    }
  }

  async function verify(value: string): Promise<void> {
    const trimmed =
      view.kind === 'recovery' ? normalizeRecoveryCode(value) : value.trim();
    if (busyRef.current || !trimmed) return;
    // A recovery code is 16 characters (your own) or 20 (issued by an administrator) once spaces and dashes are gone;
    // anything else is never sent.
    if (view.kind === 'recovery' && !isRecoveryCodeLength(trimmed)) return;
    setBusyBoth(true);
    setError(null);
    let data: SignedInBody;
    setChecking(true);
    try {
      ({ data } = await withAuthLock(
        () =>
          api.post<SignedInBody>('/auth/mfa/challenge/verify', {
            challengeToken,
            code: trimmed,
          }),
        { ownSignIn: true },
      ));
    } catch (err) {
      setChecking(false);
      // An issued recovery code was accepted, the old factor is gone and the organisation requires one: the server hands
      // over a NEW challenge that can only enrol. Nothing was issued yet; setup continues here, as in Twenty.
      const next = secondFactorChallengeOf(err);
      if (next?.requirement === 'enroll') {
        setChallengeToken(next.challengeToken);
        setCode('');
        setError(null);
        // The "turned off" line only on the server's word; setup continues either way.
        setView({
          kind: 'enrol-intro',
          afterReset: next.twoFactorTurnedOff === true,
        });
        setBusyBoth(false);
        return;
      }
      fail(err);
      return;
    }
    setChecking(false);
    if (data?.twoFactorTurnedOff === true) {
      // The session is set, but the member is told first that their two-factor is gone; "Continue" finishes.
      setCode('');
      setView({ kind: 'turned-off', body: data });
      setBusyBoth(false);
      return;
    }
    // Still busy: the button stays "Verifying…" until the sign-in has finished (or failed). No second submit.
    await finish(data);
  }

  /** "Continue" after the recovery codes or the turned-off notice: already signed in server-side; finish exactly once. */
  async function continueSignedIn(body: SignedInBody): Promise<void> {
    if (busyRef.current) return;
    setBusyBoth(true);
    await finish(body);
  }

  async function startEnrolment(): Promise<void> {
    if (busyRef.current) return;
    setBusyBoth(true);
    setError(null);
    try {
      const { data } = await api.post<EnrolmentMaterial>(
        '/auth/mfa/challenge/enrolment',
        { challengeToken },
      );
      setView({ kind: 'enrol-scan', material: data });
      setBusyBoth(false);
    } catch (err) {
      fail(err);
    }
  }

  async function confirmEnrolment(): Promise<void> {
    if (busyRef.current || code.length < OTP_LENGTH) return;
    setBusyBoth(true);
    setError(null);
    try {
      const { data } = await withAuthLock(
        () =>
          api.post<SignedInBody & { recoveryCodes: string[] }>(
            '/auth/mfa/challenge/enrolment/confirm',
            { challengeToken, code },
          ),
        { ownSignIn: true },
      );
      const { recoveryCodes, ...body } = data;
      setCode('');
      setSaved(false);
      setView({ kind: 'enrol-codes', codes: recoveryCodes, body });
      setBusyBoth(false);
    } catch (err) {
      fail(err);
    }
  }

  async function cancel(): Promise<void> {
    if (cancelling.current) return;
    cancelling.current = true;
    try {
      await api.post('/auth/mfa/challenge/cancel', { challengeToken });
    } catch {
      // Expired or already used — nothing to cancel.
    }
    onRestart();
  }

  function switchTo(next: 'code' | 'recovery'): void {
    setCode('');
    setError(null);
    setView({ kind: next });
  }

  const errorId = 'mfa-challenge-error';
  const errorNotice = (recovery: boolean) =>
    error && (
      <div id={errorId}>
        <Notice tone="error" live>
          {error.kind === 'invalid'
            ? `${recovery ? 'That recovery code didn’t work. Check it and try again.' : 'That code didn’t work. Check your app and try again.'}${
                error.attemptsRemaining !== undefined
                  ? ` ${triesLeftLabel(error.attemptsRemaining)}`
                  : ''
              }`
            : error.message}
        </Notice>
      </div>
    );

  if (
    view.kind === 'expired' ||
    view.kind === 'locked' ||
    view.kind === 'rate-limited' ||
    view.kind === 'finish-failed'
  ) {
    const title =
      view.kind === 'expired'
        ? 'Your sign-in session expired'
        : view.kind === 'locked'
          ? 'Let’s start again'
          : view.kind === 'finish-failed'
            ? 'We couldn’t finish signing you in'
            : 'Too many attempts';
    const description =
      view.kind === 'expired'
        ? 'For your security, this verification session has ended. Sign in again to request a new session.'
        : view.kind === 'locked'
          ? `Too many incorrect codes were entered. Sign in${email ? ' with your password' : ''} again to continue.`
          : view.kind === 'finish-failed'
            ? 'Your code was accepted, but signing in didn’t complete. Sign in again to continue.'
            : `Too many verification attempts were made. Try again in ${minutesLabel(view.minutes)}.`;
    const note =
      view.kind === 'expired'
        ? 'Verification sessions expire after a few minutes.'
        : view.kind === 'locked'
          ? 'Verification is temporarily unavailable for this session.'
          : view.kind === 'finish-failed'
            ? 'This verification session has been used. If this keeps happening, check your connection.'
            : 'Verification is temporarily unavailable for this account.';
    // One announcement: focus moves to "Back to sign in", which is described by the explanation. The note is static
    // (not a second live region) and nothing else (no toast) announces the same event.
    return (
      <>
        <Head
          icon="shield"
          title={title}
          description={description}
          descriptionId={ENDED_DESCRIPTION_ID}
        />
        <div className="acs-stack">
          <Notice tone="warning">{note}</Notice>
        </div>
        <div className="acs-auth-actions">
          <button
            type="button"
            className="acs-btn acs-btn--primary"
            autoFocus
            aria-describedby={ENDED_DESCRIPTION_ID}
            onClick={
              view.kind === 'rate-limited' ? () => void cancel() : onRestart
            }
          >
            Back to sign in
          </button>
          {SUPPORT_CAPTION}
        </div>
      </>
    );
  }

  if (view.kind === 'enrol-intro') {
    return (
      <>
        <Head
          icon="shield"
          title="Set up two-factor authentication"
          description="Your organisation requires a second step for this account. You’ll need an authenticator app such as Google Authenticator, Microsoft Authenticator or 1Password."
        />
        {view.afterReset && (
          <div className="acs-stack">
            <Notice>{TURNED_OFF_SETUP_NOW_LINE}</Notice>
          </div>
        )}
        {error && <div className="acs-stack">{errorNotice(false)}</div>}
        <div className="acs-auth-actions">
          <button
            type="button"
            className="acs-btn acs-btn--primary"
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => void startEnrolment()}
          >
            {busy ? 'Preparing…' : 'Set up now'}
          </button>
          <button
            type="button"
            className="acs-link"
            disabled={busy}
            onClick={() => void cancel()}
          >
            Back to sign in
          </button>
        </div>
      </>
    );
  }

  if (view.kind === 'enrol-scan') {
    return (
      <>
        <Head
          icon="shield"
          title="Connect your authenticator"
          description="Scan the QR code with your authenticator app, then enter the 6-digit code."
        />
        <Form onSubmit={() => void confirmEnrolment()}>
          <div className="acs-stack">
            <ScanBlock material={view.material} />
            <OtpInput
              value={code}
              onChange={(v) => {
                setCode(v);
                if (error) setError(null);
              }}
              invalid={error?.kind === 'invalid'}
              describedBy={error ? errorId : undefined}
              disabled={busy}
              autoFocus
            />
            {errorNotice(false)}
          </div>
          <div className="acs-auth-actions">
            <button
              type="submit"
              className="acs-btn acs-btn--primary"
              disabled={busy || code.length < OTP_LENGTH}
              aria-busy={busy || undefined}
            >
              {busy ? 'Checking…' : 'Turn on and sign in'}
            </button>
            <button
              type="button"
              className="acs-link"
              disabled={busy}
              onClick={() => void cancel()}
            >
              Back to sign in
            </button>
          </div>
        </Form>
      </>
    );
  }

  if (view.kind === 'turned-off') {
    return (
      <>
        <Head
          icon="shield"
          title="Two-factor authentication is off"
          description={TURNED_OFF_LINE}
          descriptionId={TURNED_OFF_DESCRIPTION_ID}
        />
        <div className="acs-auth-actions">
          <button
            type="button"
            className="acs-btn acs-btn--primary"
            autoFocus
            aria-describedby={TURNED_OFF_DESCRIPTION_ID}
            disabled={busy}
            aria-busy={busy || undefined}
            onClick={() => void continueSignedIn(view.body)}
          >
            {busy ? 'Signing in…' : 'Continue'}
          </button>
        </div>
      </>
    );
  }

  if (view.kind === 'enrol-codes') {
    return (
      <>
        <Head
          icon="key"
          title="Save your recovery codes"
          description="Each code can be used once if you lose access to your authenticator. You won’t see these codes again."
        />
        <div className="acs-stack">
          <Notice tone="success" live>
            Two-factor authentication is on.
          </Notice>
          <RecoveryCodesPanel
            codes={view.codes}
            accountLabel={email}
            acknowledged={saved}
            onAcknowledgedChange={setSaved}
          />
        </div>
        <div className="acs-auth-actions">
          <button
            type="button"
            className="acs-btn acs-btn--primary"
            disabled={!saved || busy}
            aria-busy={busy || undefined}
            onClick={() => void continueSignedIn(view.body)}
          >
            {busy ? 'Signing in…' : 'Continue'}
          </button>
        </div>
      </>
    );
  }

  const recovery = view.kind === 'recovery';
  const avatar = email?.trim().charAt(0).toUpperCase();
  return (
    <>
      <Head
        icon={recovery ? 'key' : 'shield'}
        title={recovery ? 'Use a recovery code' : 'Verify your sign-in'}
        description={
          recovery
            ? 'Enter one of the recovery codes you saved when you turned on two-factor authentication, or the one-time code your administrator gave you.'
            : 'Open your authenticator app and enter the 6-digit code for Crewflow.'
        }
      />
      <Form onSubmit={() => void verify(code)}>
        <div className="acs-stack">
          {recovery ? (
            <>
              <TextField
                label="Recovery code"
                value={code}
                onChange={(v) => {
                  setCode(v.slice(0, RECOVERY_CODE_MAX_INPUT));
                  if (error) setError(null);
                }}
                placeholder="XXXX-XXXX-XXXX-XXXX"
                invalid={error?.kind === 'invalid'}
                describedBy={error ? errorId : undefined}
                disabled={busy}
                autoFocus
              />
              {errorNotice(true)}
              <Notice>
                Each recovery code works once. It will be used after you sign
                in.
              </Notice>
            </>
          ) : (
            <>
              {email && (
                <div className="acs-account-chip">
                  <span className="acs-avatar" aria-hidden="true">
                    {avatar}
                  </span>
                  <span>
                    <span className="acs-visually-hidden">Signing in as </span>
                    {email}
                  </span>
                </div>
              )}
              <OtpInput
                value={code}
                onChange={(v) => {
                  setCode(v);
                  if (error) setError(null);
                }}
                onComplete={(v) => void verify(v)}
                invalid={error?.kind === 'invalid'}
                describedBy={error ? errorId : undefined}
                disabled={busy}
                autoFocus
              />
              {errorNotice(false)}
            </>
          )}
        </div>
        <div className="acs-auth-actions">
          <button
            type="submit"
            className="acs-btn acs-btn--primary"
            disabled={
              busy ||
              (recovery
                ? !isRecoveryCodeLength(normalizeRecoveryCode(code))
                : code.length < OTP_LENGTH)
            }
            aria-busy={busy || undefined}
          >
            {busy ? 'Verifying…' : recovery ? 'Verify recovery code' : 'Verify'}
          </button>
          <button
            type="button"
            className="acs-link"
            disabled={checking}
            onClick={() => switchTo(recovery ? 'code' : 'recovery')}
          >
            {recovery
              ? 'Use an authenticator code instead'
              : 'Use a recovery code'}
          </button>
          <button
            type="button"
            className="acs-link"
            disabled={checking}
            onClick={() => void cancel()}
          >
            Back to sign in
          </button>
        </div>
      </Form>
    </>
  );
}

const ENDED_DESCRIPTION_ID = 'mfa-challenge-ended-desc';

function Head({
  icon,
  title,
  description,
  descriptionId,
}: {
  icon: AcsIconName;
  title: string;
  description: string;
  descriptionId?: string;
}) {
  return (
    <div className="acs-auth-head">
      <Emblem icon={icon} />
      <h1>{title}</h1>
      <p id={descriptionId}>{description}</p>
    </div>
  );
}

function Form({
  onSubmit,
  children,
}: {
  onSubmit: () => void;
  children: ReactNode;
}) {
  return (
    <form
      className="acs-auth-form"
      noValidate
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      {children}
    </form>
  );
}
