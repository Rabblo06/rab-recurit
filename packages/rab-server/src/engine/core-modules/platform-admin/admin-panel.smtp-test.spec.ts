import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { AddressInfo, createServer, Server, Socket } from 'node:net';

import { AuditAction } from '../audit/audit.service';
import { AdminPanelService } from './admin-panel.service';
import { TestSmtpDto } from './dto/test-smtp.dto';

// The fake relay listens on 127.0.0.1, which the real assertPublicHost refuses by design; it is covered by its own spec.
jest.mock('./utils/assert-public-host.util', () => ({ assertPublicHost: jest.fn().mockResolvedValue(undefined) }));

/**
 * SMTP-TLS-01 follow-up (security review of #373, F1): the admin SMTP test must never hand the STORED SMTP password to an
 * arbitrary host, must need a recent step-up, must refuse plain text with credentials in production, and 'starttls' must
 * require STARTTLS. A LOCAL fake SMTP server (net) advertises AUTH but never STARTTLS and records every verb; nothing
 * leaves the machine.
 */
async function smtpWithoutStartTls(): Promise<{ port: number; verbs: string[]; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const verbs: string[] = [];
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    socket.write('220 fake.test ESMTP\r\n');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index: number;
      while ((index = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const verb = line.split(' ')[0].toUpperCase();
        verbs.push(verb);
        if (verb === 'EHLO') socket.write('250-fake.test\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (verb === 'AUTH') socket.write('235 2.7.0 authenticated\r\n');
        else if (verb === 'STARTTLS') socket.write('502 5.5.1 not implemented\r\n');
        else if (verb === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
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

const ctx = { userId: 'u-1', organisationId: 'o-1' } as never;

function build(opts: { nodeEnv?: string; stored?: Record<string, unknown> | null; stepUp?: jest.Mock; record?: jest.Mock }) {
  const decrypt = jest.fn(() => 'stored-relay-password');
  const record = opts.record ?? jest.fn().mockResolvedValue(undefined);
  const stepUp = opts.stepUp ?? jest.fn().mockResolvedValue(undefined);
  const qb = { addSelect: () => qb, where: () => qb, getOne: jest.fn().mockResolvedValue(opts.stored ?? null) };
  const manager = { createQueryBuilder: jest.fn(() => qb) };
  const tenantContext = { runInTenantContext: jest.fn((_c: unknown, fn: (m: unknown) => unknown) => fn(manager)) };
  const env = { get: jest.fn((k: string) => (k === 'NODE_ENV' ? (opts.nodeEnv ?? 'test') : undefined)) };
  const service = new AdminPanelService(
    tenantContext as never,
    { record } as never,
    env as never,
    { decrypt } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { assertRecentStepUp: stepUp } as never,
  );
  return { service, decrypt, record, stepUp, qb };
}

describe('AdminPanelService.testSmtp (SMTP-TLS-01 follow-up, #373 review F1)', () => {
  let fake: Awaited<ReturnType<typeof smtpWithoutStartTls>>;
  beforeEach(async () => {
    fake = await smtpWithoutStartTls();
  });
  afterEach(async () => {
    await fake.close();
  });

  const dto = (over: Partial<TestSmtpDto>): TestSmtpDto =>
    ({ host: '127.0.0.1', port: fake.port, encryption: 'starttls', username: 'relay-user', ...over }) as TestSmtpDto;
  const storedFor = (over: Record<string, unknown> = {}) => ({
    smtpHost: '127.0.0.1',
    smtpPort: fake.port,
    smtpUsername: 'relay-user',
    smtpPasswordEncrypted: Buffer.from('ciphertext'),
    ...over,
  });

  it('ABUSE: password omitted and a host other than the stored one -> 400; the stored password is never decrypted and no socket is opened', async () => {
    const { service, decrypt, record } = build({ stored: storedFor({ smtpHost: 'smtp.saved.example' }) });
    await expect(service.testSmtp(ctx, dto({}))).rejects.toBeInstanceOf(BadRequestException);
    expect(decrypt).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(fake.verbs).toEqual([]);
  });

  it.each([
    ['another port', { smtpPort: 1 }, {}],
    ['another username', { smtpUsername: 'someone-else' }, {}],
    ['encryption none', {}, { encryption: 'none' }],
  ])('ABUSE: password omitted with %s -> 400, never decrypted, no AUTH', async (_n, storedOver, dtoOver) => {
    const { service, decrypt } = build({ stored: storedFor(storedOver) });
    await expect(service.testSmtp(ctx, dto(dtoOver as Partial<TestSmtpDto>))).rejects.toBeInstanceOf(BadRequestException);
    expect(decrypt).not.toHaveBeenCalled();
    expect(fake.verbs).not.toContain('AUTH');
  });

  it('ABUSE: no recent step-up -> refused before any read, decrypt, audit or socket', async () => {
    const stepUp = jest.fn().mockRejectedValue(new ForbiddenException({ code: 'STEP_UP_REQUIRED' }));
    const { service, decrypt, record, qb } = build({ stored: storedFor(), stepUp });
    await expect(service.testSmtp(ctx, dto({}))).rejects.toBeInstanceOf(ForbiddenException);
    expect(stepUp).toHaveBeenCalledWith(ctx, 'platform.smtp_config.test');
    expect(qb.getOne).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(fake.verbs).toEqual([]);
  });

  it.each([
    ['a username', { username: 'relay-user' }],
    ['a password', { username: undefined, password: 'typed' }],
  ])("ABUSE: production refuses encryption 'none' with %s (400, before the step-up and any socket)", async (_n, over) => {
    const { service, stepUp, decrypt } = build({ nodeEnv: 'production', stored: storedFor() });
    await expect(service.testSmtp(ctx, dto({ encryption: 'none', ...over } as Partial<TestSmtpDto>))).rejects.toBeInstanceOf(BadRequestException);
    expect(stepUp).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
    expect(fake.verbs).toEqual([]);
  });

  it("'starttls' against a server that offers no STARTTLS -> ok:false and no AUTH (typed password)", async () => {
    const { service, record } = build({ stored: null });
    const result = await service.testSmtp(ctx, dto({ password: 'typed-password' }));
    expect(result).toEqual({ ok: false, message: 'Could not connect. Check the host, port and credentials.' });
    expect(fake.verbs).toContain('EHLO');
    expect(fake.verbs).toContain('STARTTLS');
    expect(fake.verbs).not.toContain('AUTH');
    expect(record).toHaveBeenCalledWith(expect.anything(), ctx, AuditAction.PLATFORM_CONFIG_SMTP_TESTED, {
      metadata: { host: '127.0.0.1', port: fake.port, encryption: 'starttls', usedStoredPassword: false, testEmail: false },
    });
    expect(JSON.stringify(record.mock.calls)).not.toContain('typed-password');
  });

  it('the stored password is used only for the stored host, port and username with encryption; still no AUTH without STARTTLS', async () => {
    const { service, decrypt, record } = build({ stored: storedFor() });
    const result = await service.testSmtp(ctx, dto({}));
    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    expect(fake.verbs).not.toContain('AUTH');
    expect(record.mock.calls[0][3]).toEqual({
      metadata: { host: '127.0.0.1', port: fake.port, encryption: 'starttls', usedStoredPassword: true, testEmail: false },
    });
    expect(JSON.stringify(record.mock.calls)).not.toContain('stored-relay-password');
  });

  it('fail closed: an audit row that cannot be written means no test (no socket)', async () => {
    const record = jest.fn().mockRejectedValue(new Error('audit down'));
    const { service } = build({ stored: null, record });
    await expect(service.testSmtp(ctx, dto({ password: 'typed-password' }))).rejects.toThrow('audit down');
    expect(fake.verbs).toEqual([]);
  });
});
