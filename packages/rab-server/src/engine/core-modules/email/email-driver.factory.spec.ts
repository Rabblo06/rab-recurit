import nodemailer from 'nodemailer';

import { EnvironmentService } from '../environment/environment.service';
import { LoggerDriver } from './drivers/logger.driver';
import { ResendDriver } from './drivers/resend.driver';
import { SmtpDriver } from './drivers/smtp.driver';
import { EmailDriverFactory } from './email-driver.factory';
import { smtpTlsOptions } from './smtp-tls-options';

function buildFactory(vars: Record<string, unknown>): EmailDriverFactory {
  const env = { get: jest.fn((key: string) => vars[key]) } as unknown as EnvironmentService;
  return new EmailDriverFactory(env);
}

describe('EmailDriverFactory', () => {
  it('returns a LoggerDriver for EMAIL_DRIVER=LOGGER', () => {
    const factory = buildFactory({ EMAIL_DRIVER: 'LOGGER' });
    expect(factory.getDriver()).toBeInstanceOf(LoggerDriver);
  });

  it('returns an SmtpDriver for EMAIL_DRIVER=SMTP when EMAIL_SMTP_HOST is set', () => {
    const factory = buildFactory({
      EMAIL_DRIVER: 'SMTP',
      EMAIL_SMTP_HOST: 'smtp.example.test',
      EMAIL_SMTP_PORT: 587,
      EMAIL_SMTP_NO_TLS: false,
    });
    expect(factory.getDriver()).toBeInstanceOf(SmtpDriver);
  });

  it('refuses SMTP without EMAIL_SMTP_HOST', () => {
    const factory = buildFactory({ EMAIL_DRIVER: 'SMTP' });
    expect(() => factory.getDriver()).toThrow(/EMAIL_SMTP_HOST/);
  });

  it('returns a ResendDriver for EMAIL_DRIVER=RESEND when RESEND_API_KEY is set', () => {
    const factory = buildFactory({ EMAIL_DRIVER: 'RESEND', RESEND_API_KEY: 're_test_key' });
    expect(factory.getDriver()).toBeInstanceOf(ResendDriver);
  });

  it('refuses RESEND without RESEND_API_KEY', () => {
    const factory = buildFactory({ EMAIL_DRIVER: 'RESEND' });
    expect(() => factory.getDriver()).toThrow(/RESEND_API_KEY/);
  });

  it('rejects an unrecognised EMAIL_DRIVER value', () => {
    const factory = buildFactory({ EMAIL_DRIVER: 'MAILGUN' });
    expect(() => factory.getDriver()).toThrow(/LOGGER, SMTP, or RESEND/);
  });

  // SMTP-TLS-01: the options the real SMTP transport is created with. Captured from nodemailer.createTransport itself
  // (no socket is opened: createTransport only builds the transport), so a regression in the driver's spread shows here.
  describe('SMTP TLS options (SMTP-TLS-01)', () => {
    let createTransport: jest.SpyInstance;
    beforeEach(() => {
      createTransport = jest.spyOn(nodemailer, 'createTransport');
    });
    afterEach(() => createTransport.mockRestore());

    const transportOptionsFor = (vars: Record<string, unknown>) => {
      buildFactory({ EMAIL_DRIVER: 'SMTP', EMAIL_SMTP_HOST: 'smtp.example.test', ...vars }).getDriver();
      expect(createTransport).toHaveBeenCalledTimes(1);
      return createTransport.mock.calls[0][0] as Record<string, unknown>;
    };

    it.each([587, 2525, 25])('REQUIRES STARTTLS on port %i (never a clear-text fallback)', (port) => {
      expect(transportOptionsFor({ EMAIL_SMTP_PORT: port, EMAIL_SMTP_NO_TLS: false })).toMatchObject({
        port,
        secure: false,
        requireTLS: true,
        ignoreTLS: false,
      });
    });

    it('requires STARTTLS when EMAIL_SMTP_NO_TLS is unset (the default)', () => {
      expect(transportOptionsFor({ EMAIL_SMTP_PORT: 587 })).toMatchObject({ secure: false, requireTLS: true, ignoreTLS: false });
    });

    it('uses implicit TLS on port 465', () => {
      expect(transportOptionsFor({ EMAIL_SMTP_PORT: 465, EMAIL_SMTP_NO_TLS: false })).toMatchObject({
        port: 465,
        secure: true,
        requireTLS: false,
        ignoreTLS: false,
      });
    });

    it('plain text only when EMAIL_SMTP_NO_TLS=true (a local test sink; production refuses to boot with it)', () => {
      expect(transportOptionsFor({ EMAIL_SMTP_PORT: 2525, EMAIL_SMTP_NO_TLS: true })).toMatchObject({
        secure: false,
        requireTLS: false,
        ignoreTLS: true,
      });
    });

    it('passes the credentials only with both user and password', () => {
      expect(transportOptionsFor({ EMAIL_SMTP_PORT: 587, EMAIL_SMTP_USER: 'u', EMAIL_SMTP_PASSWORD: 'p' })).toMatchObject({
        auth: { user: 'u', pass: 'p' },
        requireTLS: true,
      });
    });
  });

  describe('smtpTlsOptions (pure)', () => {
    it.each([
      [587, false, { secure: false, requireTLS: true, ignoreTLS: false }],
      [587, undefined, { secure: false, requireTLS: true, ignoreTLS: false }],
      [undefined, false, { secure: false, requireTLS: true, ignoreTLS: false }],
      [465, false, { secure: true, requireTLS: false, ignoreTLS: false }],
      [465, true, { secure: false, requireTLS: false, ignoreTLS: true }],
      [2525, true, { secure: false, requireTLS: false, ignoreTLS: true }],
    ])('port %p, noTls %p', (port, noTls, expected) => {
      expect(smtpTlsOptions(port, noTls)).toEqual(expected);
    });
  });
});
