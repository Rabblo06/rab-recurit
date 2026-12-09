import { AddressInfo, createServer, Server, Socket } from 'node:net';

import { EnvironmentService } from '../../environment/environment.service';
import { EmailDriverFactory } from '../email-driver.factory';
import { SmtpDriver } from './smtp.driver';

/**
 * SMTP-TLS-01 (THREAT-MODEL.md): a server (or an on-path attacker who stripped the capability) that does NOT advertise
 * STARTTLS must make the send FAIL before any credential or message byte is written. A LOCAL fake SMTP server (net)
 * stands in for the relay; nothing leaves the machine. It advertises AUTH but never STARTTLS, and records every verb.
 */
async function smtpWithoutStartTls(): Promise<{ port: number; verbs: string[]; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const verbs: string[] = [];
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    socket.write('220 fake.test ESMTP\r\n');
    let inData = false;
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index: number;
      while ((index = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            socket.write('250 2.0.0 queued as fake\r\n');
          }
          continue;
        }
        const verb = line.split(' ')[0].toUpperCase();
        verbs.push(verb);
        if (verb === 'EHLO') socket.write('250-fake.test\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (verb === 'HELO') socket.write('250 fake.test\r\n');
        else if (verb === 'AUTH') socket.write('235 2.7.0 authenticated\r\n');
        else if (verb === 'MAIL' || verb === 'RCPT' || verb === 'RSET') socket.write('250 ok\r\n');
        else if (verb === 'DATA') {
          inData = true;
          socket.write('354 go ahead\r\n');
        } else if (verb === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('502 not implemented\r\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    verbs,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

const message = { to: 'staff@example.test', from: 'no-reply@example.test', subject: 'Reset', text: 'link', idempotencyKey: 'k-1' };

describe('SMTP-TLS-01: STARTTLS is required on a non-465 port', () => {
  let fake: Awaited<ReturnType<typeof smtpWithoutStartTls>>;
  beforeEach(async () => {
    fake = await smtpWithoutStartTls();
  });
  afterEach(async () => {
    await fake.close();
  });

  it('the production driver (built by the factory) refuses to send, and no AUTH, MAIL or DATA ever reaches the server', async () => {
    const vars: Record<string, unknown> = {
      EMAIL_DRIVER: 'SMTP',
      EMAIL_SMTP_HOST: '127.0.0.1',
      EMAIL_SMTP_PORT: fake.port,
      EMAIL_SMTP_NO_TLS: false,
      EMAIL_SMTP_USER: 'relay-user',
      EMAIL_SMTP_PASSWORD: 'relay-password',
    };
    const env = { get: jest.fn((key: string) => vars[key]) } as unknown as EnvironmentService;
    const driver = new EmailDriverFactory(env).getDriver();

    // Proves WHY it failed, not just that it did: nodemailer insisted on STARTTLS (the fake answers 502) and refused with
    // code ETLS instead of continuing in clear text.
    await expect(driver.send(message)).rejects.toMatchObject({ code: 'ETLS' });
    expect(fake.verbs).toContain('EHLO');
    expect(fake.verbs).toContain('STARTTLS');
    expect(fake.verbs).not.toContain('AUTH');
    expect(fake.verbs).not.toContain('MAIL');
    expect(fake.verbs).not.toContain('DATA');
  });

  it('control: the old opportunistic options DO authenticate in clear text against the same server (what the fix prevents)', async () => {
    const driver = new SmtpDriver({
      host: '127.0.0.1',
      port: fake.port,
      secure: false,
      ignoreTLS: false,
      auth: { user: 'relay-user', pass: 'relay-password' },
    });

    await driver.send(message);
    expect(fake.verbs).toContain('AUTH');
    expect(fake.verbs).toContain('DATA');
  });
});
