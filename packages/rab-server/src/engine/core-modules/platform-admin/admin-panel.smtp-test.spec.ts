import { BadRequestException, ForbiddenException, ValidationPipe } from '@nestjs/common';
import { AddressInfo, createServer, Server, Socket } from 'node:net';

import { AuditAction } from '../audit/audit.service';
import { GLOBAL_VALIDATION_PIPE_OPTIONS } from '../../utils/global-validation-pipe';
import { AdminPanelService } from './admin-panel.service';
import { TestSmtpDto } from './dto/test-smtp.dto';
import { UpdateSmtpConfigDto } from './dto/update-smtp-config.dto';

// The fake relay listens on 127.0.0.1, which the real assertPublicHost refuses by design; it is covered by its own spec.
jest.mock('./utils/assert-public-host.util', () => ({ assertPublicHost: jest.fn().mockResolvedValue(undefined) }));

/**
 * SMTP-TLS-01 (#373 reviews): the admin SMTP test never reads or decrypts the STORED SMTP password (owner decision on the
 * re-review of ed15009f8), is platform-admin only at the service too (no step-up since owner H87), refuses plain text with
 * credentials in production, and 'starttls'
 * requires STARTTLS. Decision 105 (owner, 2026-12-09): no SMTP password is stored at all any more, so updateSmtpConfig
 * neither takes nor keeps one and getConfig reports no `hasPassword`. A LOCAL fake SMTP server (net) advertises AUTH but
 * never STARTTLS and records every verb; nothing leaves the machine.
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

function build(opts: { stored?: Record<string, unknown> | null; isPlatformAdmin?: jest.Mock; record?: jest.Mock }) {
  const record = opts.record ?? jest.fn().mockResolvedValue(undefined);
  const isPlatformAdmin = opts.isPlatformAdmin ?? jest.fn().mockResolvedValue(true);
  const stored = opts.stored ?? null;
  const manager = {
    findOne: jest.fn().mockResolvedValue(stored),
    createQueryBuilder: jest.fn(() => {
      throw new Error('no query builder: the SMTP paths read platform_config with findOne only');
    }),
    query: jest.fn(() => {
      throw new Error('no raw SQL on the SMTP paths');
    }),
    update: jest.fn().mockResolvedValue(undefined),
    insert: jest.fn().mockResolvedValue(undefined),
  };
  const tenantContext = { runInTenantContext: jest.fn((_c: unknown, fn: (m: unknown) => unknown) => fn(manager)) };
  const env = { get: jest.fn(() => undefined) };
  const service = new AdminPanelService(
    tenantContext as never,
    { record } as never,
    env as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { isPlatformAdmin } as never,
  );
  return { service, record, isPlatformAdmin, manager, tenantContext };
}

describe('AdminPanelService.testSmtp: only the password typed in the request (SMTP-TLS-01, #373 reviews; Decision 105)', () => {
  let fake: Awaited<ReturnType<typeof smtpWithoutStartTls>>;
  beforeEach(async () => {
    fake = await smtpWithoutStartTls();
  });
  afterEach(async () => {
    await fake.close();
  });

  const dto = (over: Partial<TestSmtpDto>): TestSmtpDto =>
    ({ host: '127.0.0.1', port: fake.port, encryption: 'starttls', username: 'relay-user', ...over }) as TestSmtpDto;
  const savedFor = (over: Record<string, unknown> = {}) => ({
    smtpHost: '127.0.0.1',
    smtpPort: fake.port,
    smtpUsername: 'relay-user',
    smtpEncryption: 'starttls',
    ...over,
  });

  it.each([
    ['the saved target', {}],
    ['a host other than the saved one', { smtpHost: 'smtp.other.example.com' }],
  ])('ABUSE: no password, settings saved for %s -> 400; nothing read, no smtp_tested row, a refusal row, no socket', async (_n, over) => {
    const { service, record, manager, tenantContext } = build({ stored: savedFor(over) });
    await expect(service.testSmtp(ctx, dto({}))).rejects.toBeInstanceOf(BadRequestException);
    expect(manager.findOne).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.anything(), ctx, AuditAction.PLATFORM_CONFIG_SMTP_STORED_PASSWORD_REFUSED, {
      metadata: { route: 'test', changes: ['password_required'], host: '127.0.0.1', port: fake.port, encryption: 'starttls' },
    });
    expect(record.mock.calls.map((c) => c[2])).not.toContain(AuditAction.PLATFORM_CONFIG_SMTP_TESTED);
    // The refusal row is its own tenant transaction.
    expect(tenantContext.runInTenantContext).toHaveBeenCalledTimes(1);
    expect(fake.verbs).toEqual([]);
  });

  it('no password and no username (an open-relay test) -> 400 as well: the password is always required', async () => {
    const { service } = build({ stored: null });
    await expect(service.testSmtp(ctx, dto({ username: undefined }))).rejects.toBeInstanceOf(BadRequestException);
    expect(fake.verbs).toEqual([]);
  });

  it('ABUSE (layer 2, owner H87 removed the step-up): a direct caller who is not a platform admin, or an Admin Inspect context, is refused 403 before any read, audit or socket', async () => {
    const notAdmin = build({ stored: savedFor(), isPlatformAdmin: jest.fn().mockResolvedValue(false) });
    await expect(notAdmin.service.testSmtp(ctx, dto({ password: 'typed' }))).rejects.toBeInstanceOf(ForbiddenException);
    expect(notAdmin.isPlatformAdmin).toHaveBeenCalledWith(ctx);
    const failing = build({ stored: savedFor(), isPlatformAdmin: jest.fn().mockRejectedValue(new Error('db down')) });
    await expect(failing.service.testSmtp(ctx, dto({ password: 'typed' }))).rejects.toBeInstanceOf(ForbiddenException);
    const inspected = build({ stored: savedFor() });
    await expect(inspected.service.testSmtp({ ...(ctx as object), inspectedBy: 'admin-1' } as never, dto({ password: 'typed' }))).rejects.toBeInstanceOf(ForbiddenException);
    expect(inspected.isPlatformAdmin).not.toHaveBeenCalled();
    for (const b of [notAdmin, failing, inspected]) {
      expect(b.manager.findOne).not.toHaveBeenCalled();
      expect(b.record).not.toHaveBeenCalled();
    }
    expect(fake.verbs).toEqual([]);
  });

  it.each([
    ['a username', { username: 'relay-user' }],
    ['a password', { username: undefined, password: 'typed' }],
  ])("ABUSE: production refuses encryption 'none' with %s (400, before the admin check and any socket)", async (_n, over) => {
    const { service, isPlatformAdmin } = build({ stored: savedFor() });
    await inProduction(() =>
      expect(service.testSmtp(ctx, dto({ encryption: 'none', ...over } as Partial<TestSmtpDto>))).rejects.toBeInstanceOf(BadRequestException),
    );
    expect(isPlatformAdmin).not.toHaveBeenCalled();
    expect(fake.verbs).toEqual([]);
  });

  it("'starttls' against a server that offers no STARTTLS -> ok:false and no AUTH; the typed password is used, nothing is read", async () => {
    const { service, record, manager } = build({ stored: savedFor() });
    const result = await service.testSmtp(ctx, dto({ password: 'typed-password' }));
    expect(result).toEqual({ ok: false, message: 'Could not connect. Check the host, port and credentials.' });
    expect(fake.verbs).toContain('EHLO');
    expect(fake.verbs).toContain('STARTTLS');
    expect(fake.verbs).not.toContain('AUTH');
    expect(manager.findOne).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith(expect.anything(), ctx, AuditAction.PLATFORM_CONFIG_SMTP_TESTED, {
      metadata: { host: '127.0.0.1', port: fake.port, encryption: 'starttls', testEmail: false },
    });
    expect(JSON.stringify(record.mock.calls)).not.toContain('typed-password');
  });

  it("'none' outside production with the typed credentials: the test connects and authenticates with them (the test path still works)", async () => {
    const { service, record } = build({ stored: null });
    const result = await service.testSmtp(ctx, dto({ encryption: 'none', password: 'typed-password' }));
    expect(result.ok).toBe(true);
    expect(fake.verbs).toContain('AUTH');
    expect(record.mock.calls.map((c) => c[2])).toEqual([AuditAction.PLATFORM_CONFIG_SMTP_TESTED]);
    expect(JSON.stringify(record.mock.calls)).not.toContain('typed-password');
  });

  it('fail closed: an audit row that cannot be written means no test (no socket)', async () => {
    const record = jest.fn().mockRejectedValue(new Error('audit down'));
    const { service } = build({ stored: null, record });
    await expect(service.testSmtp(ctx, dto({ password: 'typed-password' }))).rejects.toThrow('audit down');
    expect(fake.verbs).toEqual([]);
  });
});

describe('AdminPanelService.updateSmtpConfig: settings only, no password stored (Decision 105)', () => {
  const saved = {
    smtpHost: 'smtp.saved.example',
    smtpPort: 2525,
    smtpUsername: 'relay-user',
    smtpEncryption: 'starttls',
  };
  const update = (over: Partial<UpdateSmtpConfigDto> = {}): UpdateSmtpConfigDto =>
    ({ host: 'smtp.saved.example', port: 2525, encryption: 'starttls', username: 'relay-user', fromEmail: 'noreply@example.com', ...over }) as UpdateSmtpConfigDto;
  const SETTINGS = ['organisationId', 'smtpHost', 'smtpPort', 'smtpEncryption', 'smtpUsername', 'smtpFromName', 'smtpFromEmail', 'updatedBy'];

  it.each([
    ['host', { host: 'smtp.new.example' }],
    ['port', { port: 2587 }],
    ['username', { username: 'new-user' }],
    ['encryption', { encryption: 'tls' }],
    ['from name', { fromName: 'Crewflow' }],
  ])('a changed %s is saved and audited (no password field written or audited)', async (_n, over) => {
    const { service, manager, record } = build({ stored: saved });
    await service.updateSmtpConfig(ctx, update(over as Partial<UpdateSmtpConfigDto>));
    expect(manager.update).toHaveBeenCalledTimes(1);
    const values = (manager.update.mock.calls[0] as unknown[])[2] as Record<string, unknown>;
    expect(Object.keys(values).sort()).toEqual([...SETTINGS].sort());
    expect(record.mock.calls.map((c) => c[2])).toEqual([AuditAction.PLATFORM_CONFIG_SMTP_UPDATED]);
    expect(record.mock.calls[0][3]).toEqual({ metadata: { host: values.smtpHost, port: values.smtpPort, encryption: values.smtpEncryption } });
  });

  it('nothing saved yet: the first save inserts the settings row', async () => {
    const { service, manager } = build({ stored: null });
    await service.updateSmtpConfig(ctx, update({ host: 'smtp.first.example' }));
    expect(manager.insert).toHaveBeenCalledTimes(1);
    expect(Object.keys((manager.insert.mock.calls[0] as unknown[])[1] as Record<string, unknown>).sort()).toEqual([...SETTINGS].sort());
  });

  it('ABUSE: a password smuggled past validation (a direct caller with no DTO) is never stored, encrypted or audited', async () => {
    const { service, manager, record } = build({ stored: saved });
    await service.updateSmtpConfig(ctx, { ...update(), password: 'smuggled-password' } as unknown as UpdateSmtpConfigDto);
    expect(JSON.stringify(manager.update.mock.calls)).not.toContain('smuggled-password');
    expect(JSON.stringify(record.mock.calls)).not.toContain('smuggled-password');
  });

  it('ABUSE (layer 2, owner H87 removed the step-up): the platform-admin check comes first; a non-admin direct caller or an Inspect context is refused before any read or write', async () => {
    const notAdmin = build({ stored: saved, isPlatformAdmin: jest.fn().mockResolvedValue(false) });
    await expect(notAdmin.service.updateSmtpConfig(ctx, update({ host: 'smtp.attacker.example' }))).rejects.toBeInstanceOf(ForbiddenException);
    expect(notAdmin.isPlatformAdmin).toHaveBeenCalledWith(ctx);
    const inspected = build({ stored: saved });
    await expect(inspected.service.updateSmtpConfig({ ...(ctx as object), inspectedBy: 'admin-1' } as never, update({ host: 'smtp.attacker.example' }))).rejects.toBeInstanceOf(ForbiddenException);
    for (const b of [notAdmin, inspected]) {
      expect(b.manager.findOne).not.toHaveBeenCalled();
      expect(b.manager.update).not.toHaveBeenCalled();
      expect(b.manager.insert).not.toHaveBeenCalled();
    }
  });
});

describe('AdminPanelService.getConfig: the SMTP settings, and no password indicator (Decision 105)', () => {
  it('returns exactly the saved settings fields', async () => {
    const { service } = build({ stored: { smtpHost: 'smtp.saved.example', smtpPort: 2525, smtpEncryption: 'tls', smtpFromEmail: 'noreply@example.com' } });
    const config = await service.getConfig(ctx);
    expect(config.smtp).toEqual({ host: 'smtp.saved.example', port: 2525, encryption: 'tls', username: null, fromName: null, fromEmail: 'noreply@example.com' });
    expect(Object.keys(config.smtp)).not.toContain('hasPassword');
  });
});

describe('UpdateSmtpConfigDto: a body carrying a password is a 400 (forbidNonWhitelisted, Decision 105)', () => {
  const pipe = new ValidationPipe({ ...GLOBAL_VALIDATION_PIPE_OPTIONS });
  const body = { host: 'smtp.example.com', port: 587, encryption: 'starttls', username: 'relay-user', fromEmail: 'noreply@example.com' };
  const meta = { type: 'body' as const, metatype: UpdateSmtpConfigDto };

  it('the settings alone validate', async () => {
    await expect(pipe.transform(body, meta)).resolves.toBeInstanceOf(UpdateSmtpConfigDto);
  });

  it.each([['password', 'hunter2'], ['passwordEncrypted', 'x'], ['smtpPasswordEncrypted', 'x']])('ABUSE: %s in the body -> 400', async (field, value) => {
    await expect(pipe.transform({ ...body, [field]: value }, meta)).rejects.toBeInstanceOf(BadRequestException);
  });
});
