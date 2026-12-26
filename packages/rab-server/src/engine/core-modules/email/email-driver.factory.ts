import { Injectable } from '@nestjs/common';

import { EnvironmentService } from '../environment/environment.service';
import { EmailDriverInterface } from './drivers/interfaces/email-driver.interface';
import { LoggerDriver } from './drivers/logger.driver';
import { ResendDriver } from './drivers/resend.driver';
import { SmtpDriver } from './drivers/smtp.driver';
import { EmailDriver } from './enums/email-driver.enum';
import { smtpTlsOptions } from './smtp-tls-options';

/**
 * Resolved fresh per send() call — cheap (a switch), and env vars are
 * validated once at boot via class-validator, so there's no need for a
 * config-hash caching layer (that pattern only earns its keep when config
 * is DB-editable at runtime, which ours isn't).
 */
@Injectable()
export class EmailDriverFactory {
  constructor(private readonly env: EnvironmentService) {}

  getDriver(): EmailDriverInterface {
    const driver = this.env.get('EMAIL_DRIVER');

    switch (driver) {
      case EmailDriver.LOGGER:
        return new LoggerDriver();
      case EmailDriver.SMTP: {
        const host = this.env.get('EMAIL_SMTP_HOST');
        if (!host) {
          throw new Error('SMTP driver requires EMAIL_SMTP_HOST to be set.');
        }
        const user = this.env.get('EMAIL_SMTP_USER');
        const pass = this.env.get('EMAIL_SMTP_PASSWORD');
        const port = this.env.get('EMAIL_SMTP_PORT');
        // SMTP-TLS-01: implicit TLS on 465, STARTTLS REQUIRED on every other port (never opportunistic).
        return new SmtpDriver({
          host,
          port,
          ...smtpTlsOptions(port, this.env.get('EMAIL_SMTP_NO_TLS')),
          auth: user && pass ? { user, pass } : undefined,
        });
      }
      case EmailDriver.RESEND: {
        const apiKey = this.env.get('RESEND_API_KEY');
        if (!apiKey) {
          throw new Error('RESEND driver requires RESEND_API_KEY to be set.');
        }
        return new ResendDriver({ apiKey, replyTo: this.env.get('EMAIL_REPLY_TO') });
      }
      default:
        throw new Error(`Invalid EMAIL_DRIVER: "${driver}". Expected LOGGER, SMTP, or RESEND.`);
    }
  }
}
