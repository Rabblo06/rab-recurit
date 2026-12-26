/**
 * The ONE place that turns EMAIL_SMTP_PORT / EMAIL_SMTP_NO_TLS into nodemailer's TLS options (security finding
 * SMTP-TLS-01, THREAT-MODEL.md). Used by the SMTP send driver and by both admin SMTP probes, so the probes test the
 * same TLS behaviour that the real sends use.
 *
 *   - port 465: implicit TLS (`secure: true`), the connection is encrypted from the first byte.
 *   - any other port: STARTTLS is REQUIRED (`requireTLS: true`). nodemailer's default is opportunistic: when the server's
 *     greeting does not advertise STARTTLS (for example because an on-path attacker stripped it) it carries on in clear
 *     text, AUTH and message bodies included. With `requireTLS` the send fails instead (fail closed).
 *   - EMAIL_SMTP_NO_TLS=true: plain text, for a local test SMTP server only. Production refuses to boot with it
 *     (env.validation.ts productionConfigurationProblems).
 */
export const SMTP_IMPLICIT_TLS_PORT = 465;

export interface SmtpTlsOptions {
  secure: boolean;
  requireTLS: boolean;
  ignoreTLS: boolean;
}

/** Pure. */
export function smtpTlsOptions(port: number | undefined, noTls: boolean | undefined): SmtpTlsOptions {
  if (noTls === true) return { secure: false, requireTLS: false, ignoreTLS: true };
  if (port === SMTP_IMPLICIT_TLS_PORT) return { secure: true, requireTLS: false, ignoreTLS: false };
  return { secure: false, requireTLS: true, ignoreTLS: false };
}
