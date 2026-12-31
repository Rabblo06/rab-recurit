import {
  AccountActivationEmail,
  AccountInviteEmail,
  AccountSuspendedEmail,
  PasswordResetEmail,
  PasswordUpdatedEmail,
  WelcomeEmail,
} from '@rab/emails';
import { plainTextSelectors, toPlainText } from '@react-email/render';
import { renderToStaticMarkup } from 'react-dom/server';

import { escapeHtml } from '../../utils/escape-html';

interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

/**
 * Renders via `react-dom/server`'s `renderToStaticMarkup` directly rather
 * than `@react-email/render`'s `render()` — that helper does
 * `await import('react-dom/server')` internally, which Jest's CJS test
 * runner can't execute without `--experimental-vm-modules` (a Node VM
 * sandbox limitation, not an ESM/CJS authoring choice we control). Static
 * import sidesteps it entirely; the DOCTYPE prefix below matches what
 * `render()` prepends, since our templates have no async/Suspense content.
 */
function toEmailHtml(node: React.ReactElement): string {
  const markup = renderToStaticMarkup(node);
  return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">${markup.replace(/<!DOCTYPE.*?>/, '')}`;
}

/**
 * The plain-text part of a React email. `<Preview>` renders a hidden `display:none` div that only inbox list views
 * read. React 18 hoisted it between `</head>` and `<body>`, so `toPlainText` (which reads `<body>` only) never saw
 * it. React 19 keeps it inside `<body>`, which would prepend the preview sentence and several hundred invisible
 * filler characters to every plain-text email. Skipping that div keeps the plain text exactly as recipients read
 * it today; `@react-email/render`'s own selectors (images skipped, link formatting) still apply.
 */
const EMAIL_TEXT_OPTIONS = {
  selectors: [...plainTextSelectors, { selector: 'div[style*="display:none"]', format: 'skip' }],
};

function toEmailText(html: string): string {
  return toPlainText(html, EMAIL_TEXT_OPTIONS);
}

export function renderAccountInviteEmail(params: { firstName: string; organisationName: string; setupUrl: string }): RenderedEmail {
  const html = toEmailHtml(AccountInviteEmail(params));
  return { subject: 'Your account has been created', html, text: toEmailText(html) };
}

export function renderAccountActivationEmail(params: { recipientEmail: string; activationUrl: string }): RenderedEmail {
  const html = toEmailHtml(AccountActivationEmail(params));
  return { subject: 'Welcome to RAB', html, text: toEmailText(html) };
}

/**
 * P2.9 — the Super Admin/CEO/Initial Manager activation emails deliberately reuse
 * `AccountActivationEmail`'s own body (the underlying action — "set a password to activate this
 * account" — is identical for every role); only the subject line is purpose-specific, so a
 * Super Admin's inbox doesn't read "Welcome to RAB" for what is actually a platform-bootstrap
 * credential. See `AccountLifecycleService.sendAccountInvite`'s `templateRenderer` override.
 */
export function renderSuperAdminActivationEmail(params: { recipientEmail: string; activationUrl: string }): RenderedEmail {
  const html = toEmailHtml(AccountActivationEmail(params));
  return { subject: 'Activate your Crewflow Super Admin account', html, text: toEmailText(html) };
}

export function renderCeoInvitationEmail(params: { recipientEmail: string; activationUrl: string }): RenderedEmail {
  const html = toEmailHtml(AccountActivationEmail(params));
  return { subject: "You've been invited to lead your organisation on Crewflow", html, text: toEmailText(html) };
}

export function renderInitialManagerInvitationEmail(params: { recipientEmail: string; activationUrl: string }): RenderedEmail {
  const html = toEmailHtml(AccountActivationEmail(params));
  return { subject: "You've been invited to manage your organisation on Crewflow", html, text: toEmailText(html) };
}

/**
 * Email-first member invitation (Settings → Members → Invite). Same body as every other activation email —
 * the recipient follows the link and sets up their own account — and, like them, contains no personal data
 * beyond the recipient's own address: no inviter name, no workspace name, no role.
 */
export function renderMemberInvitationEmail(params: { recipientEmail: string; activationUrl: string }): RenderedEmail {
  const html = toEmailHtml(AccountActivationEmail(params));
  return { subject: "You've been invited to join your team on Crewflow", html, text: toEmailText(html) };
}

export function renderPasswordResetEmail(params: {
  firstName: string;
  resetUrl: string;
  selfRequested: boolean;
}): RenderedEmail {
  const html = toEmailHtml(PasswordResetEmail(params));
  return { subject: 'Reset your rab password', html, text: toEmailText(html) };
}

export function renderWelcomeEmail(params: { firstName: string; organisationName: string }): RenderedEmail {
  const html = toEmailHtml(WelcomeEmail(params));
  return { subject: `Welcome to ${params.organisationName}`, html, text: toEmailText(html) };
}

export function renderPasswordUpdatedEmail(params: { firstName: string }): RenderedEmail {
  const html = toEmailHtml(PasswordUpdatedEmail(params));
  return { subject: 'Your rab password was changed', html, text: toEmailText(html) };
}

export function renderAccountSuspendedEmail(params: { firstName: string; organisationName: string }): RenderedEmail {
  const html = toEmailHtml(AccountSuspendedEmail(params));
  return { subject: 'Your account access has been suspended', html, text: toEmailText(html) };
}

/**
 * SF-1: the one renderer for a manager-written bulk email (`POST /staff/bulk-email`, `POST /managers/bulk-email`
 * and the venue-manager route, which delegates to the manager one). The message is plain text typed by a user, so
 * it is HTML-escaped before it goes into the HTML part; a line break becomes `<br>` only after escaping, so no
 * markup the sender typed can reach the recipient's mail client. The plain-text part is the message as typed.
 */
export function renderBulkNotificationEmail(params: { subject: string; message: string }): RenderedEmail {
  const body = escapeHtml(params.message).replace(/\r\n|\r|\n/g, '<br>');
  return { subject: params.subject, html: `<p>${body}</p>`, text: params.message };
}

function plainEmail(subject: string, paragraphs: string[], action?: { label: string; url: string }): RenderedEmail {
  const body = paragraphs.map((p) => `<p style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#30271f">${escapeHtml(p)}</p>`).join('');
  const button = action
    ? `<p><a href="${escapeHtml(action.url)}" style="display:inline-block;padding:12px 20px;background:#30271f;color:#ffffff;text-decoration:none;border-radius:6px;font-family:Arial,sans-serif">${escapeHtml(action.label)}</a></p>`
    : '';
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f7f3ee">${body}${button}</body></html>`;
  const text = [...paragraphs, ...(action ? [`${action.label}: ${action.url}`] : [])].join('\n\n');
  return { subject, html, text };
}

/**
 * CF-04: sent to the NEW address only. Proves control of it; the account's email does not change until this is used.
 * Owner H103 (27 Dec 2026): only the account's own user can ask for this now, so the copy says "You asked".
 */
export function renderEmailChangeVerificationEmail(params: { confirmUrl: string; expiresInHours: number }): RenderedEmail {
  return plainEmail(
    'Confirm your new Crewflow sign-in email',
    [
      'You asked to make this address the sign-in email for your Crewflow account.',
      `Confirm it within ${params.expiresInHours} ${params.expiresInHours === 1 ? 'hour' : 'hours'}. Until you do, the account keeps its current email.`,
      'If you did not expect this, ignore this email. Nothing will change.',
    ],
    { label: 'Confirm this email', url: params.confirmUrl },
  );
}

/**
 * CF-04: sent to the OLD address, when a change is requested and again when it completes. Never contains the new address.
 * #557 security review L1: the "requested" copy (owner-approved, H107) points to the administrator, who can suspend the
 * account (EmailChangeService.confirm then cancels the request). Since owner H124 A1 a password change, a password reset,
 * an administrator password reset and "sign out everywhere" also cancel the open request; the copy is unchanged.
 */
export function renderEmailChangeNoticeEmail(params: { firstName: string; stage: 'requested' | 'completed' }): RenderedEmail {
  const greeting = `Hello ${params.firstName},`;
  return params.stage === 'requested'
    ? plainEmail('A change to your Crewflow sign-in email was requested', [
        greeting,
        'Someone signed in to your Crewflow account asked to change its sign-in email. It only changes once the new address is confirmed.',
        'If this was not you, contact your administrator straight away. They can suspend the account, which stops the change.',
      ])
    : plainEmail('Your Crewflow sign-in email was changed', [
        greeting,
        'The sign-in email for your Crewflow account was changed, and you were signed out everywhere.',
        'If you did not expect this, contact your administrator straight away.',
      ]);
}

/** Account security step 1 (P7): which second-factor change a security notice reports. */
/**
 * `reset_by_server` (H119, owner 27 Dec): the break-glass reset of a platform administrator's factor by the server-shell
 * command `mfa:break-glass-reset` (command/mfa-break-glass-reset.command.ts). `reset_by_admin` is the in-app platform-admin
 * reset's notice; it stays even after that reset is removed (#569, planned), so rows already queued still render.
 */
export type MfaSecurityNoticeKind = 'enabled' | 'disabled' | 'recovery_codes_regenerated' | 'reset_by_admin' | 'issued_recovery_code_used' | 'reset_by_server';

/**
 * Account security step 1 (P7): "a security setting on your account changed" — sent to the account's own address for
 * every second-factor change. It never contains a secret, provisioning link, code, recovery code or the name of the
 * administrator: only what changed and what to do if it was not you. Plain (no link), so it carries nothing to phish
 * with and the outbox keeps it as an ordinary NOTIFICATION body.
 */
export function renderMfaSecurityNoticeEmail(params: { firstName: string; kind: MfaSecurityNoticeKind }): RenderedEmail {
  const greeting = `Hello ${params.firstName || 'there'},`;
  const notYou = 'If you did not make this change, contact your workspace administrator straight away.';
  switch (params.kind) {
    case 'enabled':
      return plainEmail('Two-factor authentication was turned on for your Crewflow account', [
        greeting,
        'Two-factor authentication is now on for your Crewflow account. From now on, every sign-in on the web and in the mobile apps asks for a code from your authenticator app.',
        'Keep your recovery codes somewhere safe. Each one works once if you lose access to your authenticator.',
        notYou,
      ]);
    case 'disabled':
      return plainEmail('Two-factor authentication was turned off for your Crewflow account', [
        greeting,
        'Two-factor authentication was turned off for your Crewflow account. Your authenticator app and your recovery codes no longer work, and your password is now the only step needed to sign in.',
        'Your other signed-in devices were signed out.',
        notYou,
      ]);
    case 'recovery_codes_regenerated':
      return plainEmail('New recovery codes were created for your Crewflow account', [
        greeting,
        'A new set of two-factor recovery codes was created for your Crewflow account. Your previous recovery codes no longer work.',
        notYou,
      ]);
    case 'reset_by_admin':
      return plainEmail('An administrator reset two-factor authentication on your Crewflow account', [
        greeting,
        'A Crewflow administrator reset two-factor authentication on your account. Your authenticator app and recovery codes no longer work, and you were signed out on every device.',
        'You can sign in with your password and turn two-factor authentication on again under Settings, Security.',
        'If you did not ask for this, contact your workspace administrator straight away.',
      ]);
    case 'issued_recovery_code_used':
      // Admin sign-in like Twenty, PR 4: sent whether or not the organisation requires two-factor. Never names the
      // administrator who issued the code and never contains the code.
      return plainEmail('A one-time recovery code was used to sign in to your Crewflow account', [
        greeting,
        'A one-time recovery code from your administrator was used to sign in. Two-factor authentication was turned off and your other devices were signed out.',
        'Set it up again in Settings → Security.',
        "If this wasn't you, contact your administrator.",
      ]);
    case 'reset_by_server':
      return plainEmail('Two-factor authentication was reset on your Crewflow account', [
        greeting,
        'Two-factor authentication on your Crewflow platform administrator account was reset from the Crewflow server, as an account recovery. Your authenticator app and recovery codes no longer work, and you were signed out on every device.',
        'You can sign in with your password and turn two-factor authentication on again under Settings, Security.',
        'If you did not ask for this, tell your other platform administrator or your security contact straight away.',
      ]);
  }
}
