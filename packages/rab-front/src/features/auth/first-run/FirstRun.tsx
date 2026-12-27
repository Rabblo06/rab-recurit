import { checkPasswordStrength, MAX_PASSWORD_LENGTH } from '@rab/shared';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';

import { getApiErrorMessage } from '../../../shared/lib/apiError';
import AuthLayout from '../AuthLayout';
import { s } from '../authStyles';
import { fetchFirstRunOpen, submitFirstRun } from './firstRunApi';

type Phase = 'checking' | 'closed' | 'form' | 'done';

/**
 * First run (owner decision H66/H90 (a)): on an EMPTY install the first person to sign up becomes the platform admin. The
 * page asks the server whether the install is still empty and shows the form only then; once the first account exists the
 * server answers 404 and this page says it is closed. No session is issued: the new admin signs in on the normal sign-in page
 * (where two-factor and every other sign-in control apply), then turns on two-factor in their profile.
 */
export default function FirstRun() {
  const [phase, setPhase] = useState<Phase>('checking');
  const [email, setEmail] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [organisationName, setOrganisationName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const inFlight = useRef(false);

  useEffect(() => {
    let live = true;
    void fetchFirstRunOpen().then((open) => {
      if (live) setPhase(open ? 'form' : 'closed');
    });
    return () => {
      live = false;
    };
  }, []);

  const strength = password ? checkPasswordStrength(password, email.trim().toLowerCase()) : null;
  const mismatch = confirm.length > 0 && password !== confirm;
  const filled = [email, firstName, lastName, organisationName].every((v) => v.trim() !== '');
  const canSubmit = filled && Boolean(strength?.valid) && !mismatch && confirm.length > 0;

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    // Synchronous guard: a fast double click or double Enter must send once.
    if (!canSubmit || inFlight.current) return;
    inFlight.current = true;
    setError('');
    setLoading(true);
    try {
      const result = await submitFirstRun({ email: email.trim(), firstName: firstName.trim(), lastName: lastName.trim(), organisationName: organisationName.trim(), password });
      if (result.kind === 'closed') setPhase('closed');
      else {
        setLoginUrl(result.managerLoginUrl);
        setPhase('done');
      }
    } catch (err) {
      setError(getApiErrorMessage(err, { fallback: 'Could not create the account right now. Please try again.' }));
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }

  const field = (id: string, label: string, value: string, set: (v: string) => void, type: string, autoComplete: string, maxLength: number) => (
    <>
      <label style={s.label} htmlFor={id}>{label}</label>
      <input id={id} style={s.input} type={type} value={value} onChange={(e) => set(e.target.value)} autoComplete={autoComplete} maxLength={maxLength} required disabled={loading} />
    </>
  );

  return (
    <AuthLayout variant="onboarding">
      {phase === 'checking' && <p style={s.subtitle} aria-live="polite">Checking this install…</p>}

      {phase === 'closed' && (
        <div>
          <h1 style={s.title}>Sign-up is closed</h1>
          <p style={s.subtitle}>This install already has its administrator. Ask them to invite you.</p>
          <Link to="/login" style={{ ...s.submitBtn, display: 'block', textAlign: 'center' }}>Go to sign in</Link>
        </div>
      )}

      {phase === 'done' && (
        <div>
          <h1 style={s.title}>Your account is ready</h1>
          <p style={s.subtitle}>You are the administrator of this install, and sign-up is now closed. Sign in, then turn on two-factor in your profile.</p>
          <a href={loginUrl ?? '/login'} style={{ ...s.submitBtn, display: 'block', textAlign: 'center' }}>Sign in</a>
        </div>
      )}

      {phase === 'form' && (
        <form onSubmit={handleSubmit} noValidate>
          <h1 style={s.title}>Create the first account</h1>
          <p style={s.subtitle}>The first account on a new install becomes its administrator. After that, this page closes for good.</p>
          {field('first-run-first-name', 'First name', firstName, setFirstName, 'text', 'given-name', 100)}
          {field('first-run-last-name', 'Last name', lastName, setLastName, 'text', 'family-name', 100)}
          {field('first-run-email', 'Email', email, setEmail, 'email', 'email', 320)}
          {field('first-run-organisation', 'Organisation name', organisationName, setOrganisationName, 'text', 'organization', 120)}
          {field('first-run-password', 'Password', password, setPassword, 'password', 'new-password', MAX_PASSWORD_LENGTH)}
          {strength && !strength.valid && (
            <ul style={s.strengthList} aria-live="polite">{strength.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>
          )}
          {field('first-run-confirm', 'Confirm password', confirm, setConfirm, 'password', 'new-password', MAX_PASSWORD_LENGTH)}
          {mismatch && <p style={s.error} aria-live="polite">Passwords don't match.</p>}
          {error && <p role="alert" style={s.error}>{error}</p>}
          <button type="submit" style={{ ...s.submitBtn, opacity: loading || !canSubmit ? 0.65 : 1 }} disabled={loading || !canSubmit}>
            {loading ? 'Creating…' : 'Create account'}
          </button>
        </form>
      )}
    </AuthLayout>
  );
}
