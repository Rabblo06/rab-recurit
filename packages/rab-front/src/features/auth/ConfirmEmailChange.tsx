import AuthLayout from './AuthLayout';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { api } from '../../shared/api';
import { s, ease, stepVariants } from './authStyles';
import { getApiErrorMessage } from '../../shared/lib/apiError';

/**
 * CF-04 / owner H103: the page behind the link mailed to a NEW sign-in address, after a person asked to change their
 * own email (Settings → Profile; no one changes anyone else's). Confirming proves control of that address; only then
 * does the account's email change (and every existing session ends). Nothing happens until the person presses the
 * button, so a mail scanner that merely opens the link cannot confirm the change.
 */
/** The server's text for the H123 refusal (#557); the same line as EmailChangeSection's `COPY.enrolFirst`. */
export const ENROL_FIRST =
  'Your organisation requires two-factor authentication. Set it up in Settings → Security, then request the email change again.';

export default function ConfirmEmailChange() {
  const [params] = useSearchParams();
  // The token is read once and kept here; the address bar and this history entry lose it at once (as
  // LoginHandoffLanding does), so it isn't left in history, a shared screenshot or a later Referer.
  const tokenRef = useRef<string | null>(null);
  if (tokenRef.current === null) tokenRef.current = params.get('token') ?? '';
  const token = tokenRef.current;
  useEffect(() => {
    window.history.replaceState(null, '', window.location.pathname);
  }, []);
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');

  async function handleConfirm() {
    setError('');
    setLoading(true);
    try {
      await api.post('/email-change/confirm', { token });
      setDone(true);
    } catch (err: any) {
      // Owner H123: a 403 STEP_UP_MFA_ENROLMENT_REQUIRED (the organisation requires two-factor and the person hasn't set
      // it up) gets the server's own text for it (#557), so it reads the same even if the message were filtered.
      const fallback = 'This confirmation link is invalid or has expired.';
      setError(
        getApiErrorMessage(err, {
          fallback,
          messages: { unauthorized: fallback, not_found: fallback },
          codes: { STEP_UP_MFA_ENROLMENT_REQUIRED: ENROL_FIRST },
        }),
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthLayout>
      {!token ? (
        <div>
          <h1 style={s.title}>This link is incomplete</h1>
          <p role="alert" style={{ ...s.subtitle, ...s.errorText }}>Open the confirmation link from your email again, or send a new one from Settings → Profile.</p>
          <Link to="/login" style={s.backBtn}>← Back to sign in</Link>
        </div>
      ) : (
        <AnimatePresence mode="wait">
          {done ? (
            <motion.div key="done" variants={stepVariants} initial="initial" animate="animate" exit="exit">
              <h1 style={s.title}>Email confirmed</h1>
              <p style={s.subtitle}>This address is now your sign-in email. You have been signed out everywhere, so sign in again with it.</p>
              <Link to="/login" style={{ ...s.submitBtn, display: 'block', textAlign: 'center', textDecoration: 'none', boxSizing: 'border-box' }}>
                Go to sign in
              </Link>
            </motion.div>
          ) : (
            <motion.div key="confirm" variants={stepVariants} initial="initial" animate="animate" exit="exit">
              <h1 style={s.title}>Confirm your new sign-in email</h1>
              <p style={s.subtitle}>You asked to make this address the sign-in email for your account. Confirm it to finish the change.</p>
              {error && (
                <motion.p role="alert" style={s.error} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={ease}>
                  {error}
                </motion.p>
              )}
              <button type="button" className="flow-button" aria-busy={loading || undefined} style={{ ...s.submitBtn, opacity: loading ? 0.65 : 1 }} disabled={loading} onClick={handleConfirm}>
                {loading ? 'Confirming…' : 'Confirm this email'}
              </button>
              <Link to="/login" style={s.backBtn}>← Back to sign in</Link>
            </motion.div>
          )}
        </AnimatePresence>
      )}
    </AuthLayout>
  );
}
