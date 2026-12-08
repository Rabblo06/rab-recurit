import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { AddressInfo, createServer, Server, Socket } from 'node:net';

import { AuditAction } from '../audit/audit.service';
import { AdminPanelService } from './admin-panel.service';
import { TestSmtpDto } from './dto/test-smtp.dto';
import { UpdateSmtpConfigDto } from './dto/update-smtp-config.dto';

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

/** N1: the production refusal reads the repo's `isProductionRuntime(process.env)`, so the tests set NODE_ENV there. */
async function inProduction<T>(fn: () => Promise<T>): Promise<T> {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    return await fn();
  } finally {
    process.env.NODE_ENV = previous;
  }
}

function build(opts: { stored?: Record<string, unknown> | null; stepUp?: jest.Mock; record?: jest.Mock }) {
  const decrypt = jest.fn(() => 'stored-relay-password');
  const encrypt = jest.fn(() => Buffer.from('new-ciphertext'));
  const record = opts.record ?? jest.fn().mockResolvedValue(undefined);
  const stepUp = opts.stepUp ?? jest.fn().mockResolvedValue(undefined);
  const qb: { addSelect: jest.Mock; where: jest.Mock; getOne: jest.Mock } = {
    addSelect: jest.fn(() => qb),
    where: jest.fn(() => qb),
    getOne: jest.fn().mockResolvedValue(opts.stored ?? null),
  };
  const manager = { createQueryBuilder: jest.fn(() => qb), update: jest.fn().mockResolvedValue(undefined), insert: jest.fn().mockResolvedValue(undefined) };
  const tenantContext = { runInTenantContext: jest.fn((_c: unknown, fn: (m: unknown) => unknown) => fn(manager)) };
  const env = { get: jest.fn(() => undefined) };
  const service = new AdminPanelService(
    tenantContext as never,
    { record } as never,
    env as never,
    { decrypt, encrypt } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { assertRecentStepUp: stepUp } as never,
  );
  return { service, decrypt, encrypt, record, stepUp, qb, manager, tenantContext };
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
    smtpEncryption: 'starttls',
    smtpPasswordEncrypted: Buffer.from('ciphertext'),
    ...over,
  });

  it('ABUSE: password omitted and a host other than the stored one -> 400; never decrypted, no socket; the attempt is audited in its own transaction', async () => {
    const { service, decrypt, record, tenantContext } = build({ stored: storedFor({ smtpHost: 'smtp.saved.example' }) });
    await expect(service.testSmtp(ctx, dto({}))).rejects.toBeInstanceOf(BadRequestException);
    expect(decrypt).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.anything(), ctx, AuditAction.PLATFORM_CONFIG_SMTP_STORED_PASSWORD_REFUSED, {
      metadata: { route: 'test', changes: ['host'], host: '127.0.0.1', port: fake.port, encryption: 'starttls' },
    });
    // The read and the refusal audit are two separate tenant transactions (the throw cannot roll the audit back).
    expect(tenantContext.runInTenantContext).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(record.mock.calls)).not.toContain('stored-relay-password');
    expect(fake.verbs).toEqual([]);
  });

  it('the hidden password column is selected by its PROPERTY path (the column name is never hydrated)', async () => {
    const { service, qb } = build({ stored: storedFor() });
    await service.testSmtp(ctx, dto({}));
    expect(qb.addSelect).toHaveBeenCalledWith('pc.smtpPasswordEncrypted');
  });

  it('password omitted and nothing stored -> 400, no refusal audit, no socket', async () => {
    const { service, decrypt, record } = build({ stored: null });
    await expect(service.testSmtp(ctx, dto({}))).rejects.toBeInstanceOf(BadRequestException);
    expect(decrypt).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(fake.verbs).toEqual([]);
  });

  it.each([
    ['another port', { smtpPort: 1 }, {}],
    ['another username', { smtpUsername: 'someone-else' }, {}],
    ['another encryption', { smtpEncryption: 'tls' }, {}],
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
    const { service, stepUp, decrypt } = build({ stored: storedFor() });
    await inProduction(() =>
      expect(service.testSmtp(ctx, dto({ encryption: 'none', ...over } as Partial<TestSmtpDto>))).rejects.toBeInstanceOf(BadRequestException),
    );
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

describe('AdminPanelService.updateSmtpConfig: the stored password stays bound to its target (SMTP-TLS-01, #373 re-review F1)', () => {
  const saved = {
    smtpHost: 'smtp.saved.example',
    smtpPort: 2525,
    smtpUsername: 'relay-user',
    smtpEncryption: 'starttls',
    smtpPasswordEncrypted: Buffer.from('ciphertext'),
  };
  const update = (over: Partial<UpdateSmtpConfigDto> = {}): UpdateSmtpConfigDto =>
    ({ host: 'smtp.saved.example', port: 2525, encryption: 'starttls', username: 'relay-user', fromEmail: 'noreply@example.com', ...over }) as UpdateSmtpConfigDto;
  const MESSAGE = 'Re-enter the SMTP password when changing the host, port, username or encryption';

  it.each([
    ['host', { host: 'smtp.attacker.example' }, ['host']],
    ['port', { port: 2587 }, ['port']],
    ['username', { username: 'someone-else' }, ['username']],
    ['username removed', { username: undefined }, ['username']],
    ['encryption', { encryption: 'tls' }, ['encryption']],
    ['encryption none', { encryption: 'none' }, ['encryption', 'encryption_none']],
  ])('ABUSE: a changed %s without a password -> 400, nothing written, the attempt audited (no secret)', async (_n, over, changes) => {
    const { service, manager, record, encrypt, decrypt } = build({ stored: saved });
    await expect(service.updateSmtpConfig(ctx, update(over as Partial<UpdateSmtpConfigDto>))).rejects.toThrow(new BadRequestException(MESSAGE));
    expect(manager.update).not.toHaveBeenCalled();
    expect(manager.insert).not.toHaveBeenCalled();
    expect(encrypt).not.toHaveBeenCalled();
    expect(decrypt).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][2]).toBe(AuditAction.PLATFORM_CONFIG_SMTP_STORED_PASSWORD_REFUSED);
    expect(record.mock.calls[0][3]).toEqual({ metadata: expect.objectContaining({ route: 'update', changes }) });
  });

  it.each([
    ['host', { host: 'smtp.new.example' }],
    ['port', { port: 2587 }],
    ['username', { username: 'new-user' }],
    ['encryption', { encryption: 'tls' }],
  ])('the same %s change WITH a new password succeeds (encrypted, written, audited as an update)', async (_n, over) => {
    const { service, manager, record, encrypt } = build({ stored: saved });
    await service.updateSmtpConfig(ctx, update({ ...over, password: 'new-relay-password' } as Partial<UpdateSmtpConfigDto>));
    expect(encrypt).toHaveBeenCalledWith('new-relay-password');
    expect(manager.update).toHaveBeenCalledTimes(1);
    expect((manager.update.mock.calls[0] as unknown[])[2]).toMatchObject({ smtpPasswordEncrypted: Buffer.from('new-ciphertext') });
    expect(record.mock.calls.map((c) => c[2])).toEqual([AuditAction.PLATFORM_CONFIG_SMTP_UPDATED]);
    expect(JSON.stringify(record.mock.calls)).not.toContain('new-relay-password');
  });

  it('an unchanged target without a password keeps the stored password (only the from-fields change)', async () => {
    const { service, manager, encrypt } = build({ stored: saved });
    await service.updateSmtpConfig(ctx, update({ fromName: 'Crewflow' }));
    expect(encrypt).not.toHaveBeenCalled();
    expect((manager.update.mock.calls[0] as unknown[])[2]).toMatchObject({ smtpHost: 'smtp.saved.example', smtpPasswordEncrypted: saved.smtpPasswordEncrypted });
  });

  it('nothing stored yet: a first save without a password is allowed (there is no secret to move)', async () => {
    const { service, manager } = build({ stored: null });
    await service.updateSmtpConfig(ctx, update({ host: 'smtp.first.example' }));
    expect(manager.insert).toHaveBeenCalledTimes(1);
  });

  it('ABUSE (chained): PATCH a new host without a password -> 400, then a test against that host -> 400; decrypt is never called', async () => {
    const { service, manager, decrypt, record } = build({ stored: saved });
    await expect(service.updateSmtpConfig(ctx, update({ host: 'smtp.attacker.example' }))).rejects.toThrow(new BadRequestException(MESSAGE));
    expect(manager.update).not.toHaveBeenCalled();
    // The row is unchanged (the mock still returns the saved target), so the test on the attacker host is refused too.
    await expect(
      service.testSmtp(ctx, { host: 'smtp.attacker.example', port: 2525, encryption: 'starttls', username: 'relay-user' } as TestSmtpDto),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(decrypt).not.toHaveBeenCalled();
    expect(record.mock.calls.map((c) => [c[2], (c[3] as { metadata: { route: string } }).metadata.route])).toEqual([
      [AuditAction.PLATFORM_CONFIG_SMTP_STORED_PASSWORD_REFUSED, 'update'],
      [AuditAction.PLATFORM_CONFIG_SMTP_STORED_PASSWORD_REFUSED, 'test'],
    ]);
  });

  it('the step-up comes first: a stale session is refused before any read or write', async () => {
    const stepUp = jest.fn().mockRejectedValue(new ForbiddenException({ code: 'STEP_UP_REQUIRED' }));
    const { service, manager, qb } = build({ stored: saved, stepUp });
    await expect(service.updateSmtpConfig(ctx, update({ host: 'smtp.attacker.example' }))).rejects.toBeInstanceOf(ForbiddenException);
    expect(stepUp).toHaveBeenCalledWith(ctx, 'platform.smtp_config.update');
    expect(qb.getOne).not.toHaveBeenCalled();
    expect(manager.update).not.toHaveBeenCalled();
  });
});
