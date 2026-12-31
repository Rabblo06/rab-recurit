import { readFileSync } from 'node:fs';
import path from 'node:path';

import * as templates from './templates';
import {
  renderAccountActivationEmail,
  renderAccountInviteEmail,
  renderAccountSuspendedEmail,
  renderBulkNotificationEmail,
  renderEmailChangeNoticeEmail,
  renderPasswordResetEmail,
  renderPasswordUpdatedEmail,
  renderMfaSecurityNoticeEmail,
  renderWelcomeEmail,
} from './templates';

/**
 * Rendering regression coverage for the production email path
 * (`react-dom/server`'s `renderToStaticMarkup` + `@react-email/render`'s
 * `toPlainText`) — deliberately independent of the `react-email` CLI
 * devDependency in `rab-emails` (see that package's own `project.json`
 * `start` target), which this suite never touches. Fixture data below is
 * synthetic — no real names, emails, or URLs.
 */
describe('production email rendering', () => {
  it('renders the account invite email with subject, HTML, and plain text', () => {
    const result = renderAccountInviteEmail({
      firstName: 'Test',
      organisationName: 'Acme Staffing',
      setupUrl: 'https://example.test/setup/abc123',
    });
    expect(result.subject).toBe('Your account has been created');
    expect(result.html).toContain('Test');
    expect(result.html).toContain('Acme Staffing');
    expect(result.html).toContain('https://example.test/setup/abc123');
    expect(result.html).toMatch(/^<!DOCTYPE html/);
    expect(result.text.length).toBeGreaterThan(0);
    expect(result.text).toContain('Set your password');
  });

  it('renders the password reset email for both self-requested and admin-triggered variants', () => {
    const self = renderPasswordResetEmail({
      firstName: 'Test',
      resetUrl: 'https://example.test/reset/xyz789',
      selfRequested: true,
    });
    expect(self.subject).toBe('Reset your rab password');
    expect(self.html).toContain('https://example.test/reset/xyz789');
    expect(self.text.length).toBeGreaterThan(0);

    const admin = renderPasswordResetEmail({
      firstName: 'Test',
      resetUrl: 'https://example.test/reset/xyz789',
      selfRequested: false,
    });
    expect(admin.html).toContain('https://example.test/reset/xyz789');
  });

  it('renders the welcome email', () => {
    const result = renderWelcomeEmail({ firstName: 'Test', organisationName: 'Acme Staffing' });
    expect(result.subject).toBe('Welcome to Acme Staffing');
    expect(result.html).toContain('Welcome, Test');
    expect(result.html).toContain('Acme Staffing');
    expect(result.text.length).toBeGreaterThan(0);
  });

  it('renders the password updated email', () => {
    const result = renderPasswordUpdatedEmail({ firstName: 'Test' });
    expect(result.subject).toBe('Your rab password was changed');
    expect(result.html).toContain('Test');
    expect(result.text.length).toBeGreaterThan(0);
  });

  it('renders the account suspended email', () => {
    const result = renderAccountSuspendedEmail({ firstName: 'Test', organisationName: 'Acme Staffing' });
    expect(result.subject).toBe('Your account access has been suspended');
    expect(result.html).toContain('Test');
    expect(result.html).toContain('Acme Staffing');
    expect(result.text.length).toBeGreaterThan(0);
  });

  it('never throws a runtime import/render error for any template', () => {
    expect(() =>
      renderAccountInviteEmail({ firstName: 'A', organisationName: 'B', setupUrl: 'https://example.test' }),
    ).not.toThrow();
    expect(() =>
      renderPasswordResetEmail({ firstName: 'A', resetUrl: 'https://example.test', selfRequested: true }),
    ).not.toThrow();
    expect(() => renderWelcomeEmail({ firstName: 'A', organisationName: 'B' })).not.toThrow();
    expect(() => renderPasswordUpdatedEmail({ firstName: 'A' })).not.toThrow();
    expect(() => renderAccountSuspendedEmail({ firstName: 'A', organisationName: 'B' })).not.toThrow();
  });

  // The plain-text part, byte for byte. Captured with domutils 3.2.2 (html-to-text 9.0.5 → htmlparser2 8.0.2) before the
  // GHSA-42h4-gpjh-8xhf / GHSA-67qx-9g9r-35qr upgrade to domutils 4.1.2, so a dependency change that alters what
  // recipients read fails here. The organisation name and query string carry characters that are entity-encoded in HTML.
  describe('plain-text part (exact output)', () => {
    it('account invite', () => {
      const { text } = renderAccountInviteEmail({
        firstName: 'Test',
        organisationName: 'Acme & Sons <Ltd>',
        setupUrl: 'https://example.test/setup/abc123',
      });
      expect(text).toBe(
        'R\n\n\nHELLO TEST\n\nYour account has been created for Acme & Sons <Ltd> on rab.\n\n' +
          "For security, you'll need to set your own password before you can sign in.\n\n" +
          'Set your password https://example.test/setup/abc123\n\n' +
          'This link expires in 48 hours and can only be used once. If you did not expect this account, please contact your administrator — do not share this link with anyone.\n\n' +
          "This is an automated message — please don't reply to this email.",
      );
    });

    it('account activation', () => {
      const { text } = renderAccountActivationEmail({
        recipientEmail: 'person@example.test',
        activationUrl: 'https://example.test/activate/abc?x=1&y=2',
      });
      expect(text).toBe(
        'R\n\n\nWELCOME TO RAB\n\nAn account has been created for person@example.test. Activate it to set your own password and get started.\n\n' +
          'Activate account https://example.test/activate/abc?x=1&y=2\n\n' +
          "This link expires in 24 hours and can only be used once. If you weren't expecting this, you can safely ignore this email.\n\n" +
          "This is an automated message — please don't reply to this email.",
      );
    });

    it('password reset (self-requested)', () => {
      const { text } = renderPasswordResetEmail({ firstName: 'Test', resetUrl: 'https://example.test/reset/xyz', selfRequested: true });
      expect(text).toBe(
        'R\n\n\nHELLO TEST\n\nWe received a request to reset your rab password.\n\n' +
          "Click below to set a new password. You'll need to sign in with it afterward.\n\n" +
          'Reset your password https://example.test/reset/xyz\n\n' +
          'This link expires soon and can only be used once. If you did not request this, you can safely ignore this email — your password will not change.\n\n' +
          "This is an automated message — please don't reply to this email.",
      );
    });
  });

  // SF-1: a manager-written bulk-email message is plain text. None of it may reach the HTML part as markup.
  describe('renderBulkNotificationEmail (SF-1)', () => {
    const hostile = [
      '<script>alert(1)</script>',
      '<a href="https://evil.example/login">Reset your password</a>',
      'x" onmouseover="alert(2)',
      "it's & <b>bold</b>",
    ].join('\n');

    it('escapes every HTML-significant character the sender typed', () => {
      const { html } = renderBulkNotificationEmail({ subject: 'Hi', message: hostile });
      expect(html).not.toContain('<script');
      expect(html).not.toContain('<a ');
      expect(html).not.toContain('<b>');
      expect(html).not.toContain('" onmouseover=');
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(html).toContain('&lt;a href=&quot;https://evil.example/login&quot;&gt;Reset your password&lt;/a&gt;');
      expect(html).toContain('x&quot; onmouseover=&quot;alert(2)');
      expect(html).toContain('it&#39;s &amp; &lt;b&gt;bold&lt;/b&gt;');
    });

    it('keeps line breaks only as <br>, added after escaping', () => {
      const { html } = renderBulkNotificationEmail({ subject: 'Hi', message: 'one\ntwo\r\nthree\rfour' });
      expect(html).toBe('<p>one<br>two<br>three<br>four</p>');
    });

    it('keeps the plain-text part and subject exactly as typed', () => {
      const result = renderBulkNotificationEmail({ subject: 'Rota <update>', message: hostile });
      expect(result.text).toBe(hostile);
      expect(result.subject).toBe('Rota <update>');
    });
  });
  // React 19 (§3): every email's subject and plain-text part, byte for byte, as React 18.3.1 rendered them. React 19
  // moves `<Preview>`'s hidden div inside `<body>`; without `toEmailText`'s skip, its sentence and invisible filler
  // would lead every plain-text email. The baseline file was captured on React 18.3.1 with these exact inputs.
  describe('subject and plain text match the React 18 baseline (all 19 renders)', () => {
    const baseline: Record<string, { subject: string; text: string }> = JSON.parse(
      readFileSync(path.join(__dirname, 'templates.plain-text.baseline.json'), 'utf8'),
    );
    const act = { recipientEmail: 'sam@example.test', activationUrl: 'https://app.example.test/activate?token=abc123' };
    const cases: Record<string, () => { subject: string; html: string; text: string }> = {
      accountInvite: () =>
        templates.renderAccountInviteEmail({ firstName: 'Sam', organisationName: 'Hotel & Co <Ltd>', setupUrl: 'https://app.example.test/setup?x=1&y=2' }),
      accountActivation: () => templates.renderAccountActivationEmail(act),
      superAdminActivation: () => templates.renderSuperAdminActivationEmail(act),
      ceoInvitation: () => templates.renderCeoInvitationEmail(act),
      initialManagerInvitation: () => templates.renderInitialManagerInvitationEmail(act),
      memberInvitation: () => templates.renderMemberInvitationEmail(act),
      passwordResetSelf: () =>
        templates.renderPasswordResetEmail({ firstName: 'Sam', resetUrl: 'https://app.example.test/reset?t=1', selfRequested: true }),
      passwordResetAdmin: () =>
        templates.renderPasswordResetEmail({ firstName: 'Sam', resetUrl: 'https://app.example.test/reset?t=1', selfRequested: false }),
      welcome: () => templates.renderWelcomeEmail({ firstName: 'Sam', organisationName: 'Hotel & Co' }),
      passwordUpdated: () => templates.renderPasswordUpdatedEmail({ firstName: 'Sam' }),
      accountSuspended: () => templates.renderAccountSuspendedEmail({ firstName: 'Sam', organisationName: 'Hotel & Co' }),
      bulkNotification: () => templates.renderBulkNotificationEmail({ subject: 'Rota "update"', message: 'Line one\nLine <two> & three' }),
      emailChangeVerification: () =>
        templates.renderEmailChangeVerificationEmail({ confirmUrl: 'https://app.example.test/confirm?t=9', expiresInHours: 1 }),
      emailChangeNoticeRequested: () => templates.renderEmailChangeNoticeEmail({ firstName: 'Sam', stage: 'requested' }),
      emailChangeNoticeCompleted: () => templates.renderEmailChangeNoticeEmail({ firstName: 'Sam', stage: 'completed' }),
      mfaEnabled: () => templates.renderMfaSecurityNoticeEmail({ firstName: 'Sam', kind: 'enabled' }),
      mfaDisabled: () => templates.renderMfaSecurityNoticeEmail({ firstName: 'Sam', kind: 'disabled' }),
      mfaRecoveryCodes: () => templates.renderMfaSecurityNoticeEmail({ firstName: 'Sam', kind: 'recovery_codes_regenerated' }),
      mfaResetByAdmin: () => templates.renderMfaSecurityNoticeEmail({ firstName: 'Sam', kind: 'reset_by_admin' }),
    };

    it('covers exactly the 19 baseline renders', () => {
      expect(Object.keys(cases).sort()).toEqual(Object.keys(baseline).sort());
    });

    it.each(Object.keys(cases))('%s', (name) => {
      const rendered = cases[name]();
      expect(rendered.subject).toBe(baseline[name].subject);
      expect(rendered.text).toBe(baseline[name].text);
    });

    it('the hidden preview stays in the HTML, so inbox list views still show it', () => {
      const { html, text } = templates.renderAccountActivationEmail(act);
      expect(html).toContain('Activate your rab account to get started');
      expect(text).not.toContain('Activate your rab account to get started');
    });
  });

  describe('renderEmailChangeNoticeEmail (#557 security review L1)', () => {
    it('the "requested" notice does not tell the owner a password change helps; it names what does stop the change', () => {
      const { subject, text, html } = renderEmailChangeNoticeEmail({ firstName: 'Ada', stage: 'requested' });
      expect(subject).toBe('A change to your Crewflow sign-in email was requested');
      // The approved copy (H107) names the administrator / suspension; it is pinned exactly, so it never changes silently.
      // (Since owner H124 A1 a password change also cancels the open request; the copy was not changed for that.)
      expect(text.toLowerCase()).not.toContain('change your password');
      expect(html.toLowerCase()).not.toContain('change your password');
      expect(text).toBe(
        [
          'Hello Ada,',
          'Someone signed in to your Crewflow account asked to change its sign-in email. It only changes once the new address is confirmed.',
          'If this was not you, contact your administrator straight away. They can suspend the account, which stops the change.',
        ].join('\n\n'),
      );
    });

    it('never names the new address', () => {
      for (const stage of ['requested', 'completed'] as const) {
        expect(renderEmailChangeNoticeEmail({ firstName: 'Ada', stage }).text).not.toContain('@');
      }
    });
  });

  // Admin sign-in like Twenty, PR 4: the notice a member gets when an issued one-time recovery code signed them in.
  describe('issued recovery code used notice', () => {
    it('says what happened and what to do, and carries no code, no issuer and no link', () => {
      const result = renderMfaSecurityNoticeEmail({ firstName: 'Test', kind: 'issued_recovery_code_used' });
      expect(result.subject).toBe('A one-time recovery code was used to sign in to your Crewflow account');
      expect(result.text).toContain('Hello Test,');
      expect(result.text).toContain('A one-time recovery code from your administrator was used to sign in.');
      expect(result.text).toContain('Two-factor authentication was turned off and your other devices were signed out.');
      expect(result.text).toContain('Set it up again in Settings → Security.');
      expect(result.text).toContain("If this wasn't you, contact your administrator.");
      for (const body of [result.subject, result.html, result.text]) {
        // No recovery code (XXXX-XXXX-XXXX-XXXX in any case), no 6-digit code, no link, no issuer name or address.
        expect(body).not.toMatch(/[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/i);
        expect(body).not.toMatch(/\b\d{6}\b/);
        expect(body).not.toMatch(/https?:\/\/|<a\s/i);
        expect(body).not.toMatch(/@/);
        expect(body).not.toMatch(/issued by|platform administrator|\bCEO\b/i);
      }
    });
  });
});
