import 'reflect-metadata';
import { ArgumentMetadata, NotFoundException, ValidationPipe } from '@nestjs/common';
import { Request } from 'express';

import { EnvironmentService } from '../../../../engine/core-modules/environment/environment.service';
import { GLOBAL_VALIDATION_PIPE_OPTIONS } from '../../../../engine/utils/global-validation-pipe';
import { FirstRunController } from '../controllers/first-run.controller';
import { FirstRunSignUpDto } from '../dto/first-run.dto';
import { FirstRunService } from '../services/first-run.service';
import { RETIRED_BOOTSTRAP_ADMIN_ENV_NAMES, retiredBootstrapAdminEnvWarning } from '../services/retired-bootstrap-admin-env-warning';

const STRONG = 'Correct-Horse-42-battery';
const VALID = { email: 'Ada@Example.test', firstName: 'Ada', lastName: 'Lovelace', organisationName: 'Analytical Engines', password: STRONG };
const pipe = new ValidationPipe({ ...GLOBAL_VALIDATION_PIPE_OPTIONS });
const meta: ArgumentMetadata = { type: 'body', metatype: FirstRunSignUpDto };
const validate = (body: Record<string, unknown>) => pipe.transform(body, meta);

describe('FirstRunSignUpDto (the global pipe: whitelist + forbidNonWhitelisted)', () => {
  it('accepts exactly the five fields; the email is trimmed and lower-cased', async () => {
    await expect(validate({ ...VALID, email: '  Ada@Example.test ' })).resolves.toMatchObject({ email: 'ada@example.test' });
  });

  it.each(['organisationId', 'role', 'isPlatformAdmin', 'status', 'workspaceId', 'canImpersonate'])('abuse case 5: a body with %s → 400', async (extra) => {
    await expect(validate({ ...VALID, [extra]: 'x' })).rejects.toMatchObject({ status: 400 });
  });

  it.each([
    ['no email', { email: undefined }],
    ['a malformed email', { email: 'not-an-email' }],
    ['a blank first name', { firstName: '   ' }],
    ['no last name', { lastName: undefined }],
    ['a 121-character organisation name', { organisationName: 'x'.repeat(121) }],
    ['no password', { password: undefined }],
    ['a 129-character password', { password: 'A1-'.padEnd(129, 'x') }],
  ])('abuse case 6: %s → 400', async (_label, patch) => {
    await expect(validate({ ...VALID, ...patch })).rejects.toMatchObject({ status: 400 });
  });
});

describe('FirstRunController (transport adapter only)', () => {
  const env = { trustedProxyCidrs: [] } as unknown as EnvironmentService;
  const req = (method = 'POST') =>
    ({ method, originalUrl: '/rest/v1/auth/first-run', headers: { 'user-agent': 'jest' }, get: (h: string) => (h === 'user-agent' ? 'jest' : undefined), socket: { remoteAddress: '203.0.113.9' }, ip: '203.0.113.9' }) as unknown as Request;

  it('GET answers { open } and nothing else', async () => {
    const service = { isOpen: jest.fn().mockResolvedValue(false) } as unknown as FirstRunService;
    await expect(new FirstRunController(service, env).status()).resolves.toEqual({ open: false });
  });

  it('POST on a closed install: 404 with exactly the body Nest gives an unknown route', async () => {
    const service = { signUp: jest.fn().mockResolvedValue(null) } as unknown as FirstRunService;
    const error = await new FirstRunController(service, env).signUp(VALID as FirstRunSignUpDto, req()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toEqual(new NotFoundException('Cannot POST /rest/v1/auth/first-run').getResponse());
  });

  it('POST created: returns the service answer and passes the client IP and user agent', async () => {
    const signUp = jest.fn().mockResolvedValue({ managerLoginUrl: 'https://x/login' });
    await expect(new FirstRunController({ signUp } as unknown as FirstRunService, env).signUp(VALID as FirstRunSignUpDto, req())).resolves.toEqual({ managerLoginUrl: 'https://x/login' });
    expect(signUp.mock.calls[0]![1]).toMatchObject({ userAgent: 'jest' });
    expect(typeof signUp.mock.calls[0]![1].ip).toBe('string');
  });
});

describe('retiredBootstrapAdminEnvWarning (H43: warn, never refuse)', () => {
  it('names every retired key that is set, never a value; blank is unset', () => {
    const env = { BOOTSTRAP_ADMIN_EMAIL: 'secret-admin@example.test', BOOTSTRAP_ADMIN_ORG_SLUG: 'acme', BOOTSTRAP_ADMIN_LAST_NAME: '  ' };
    const warning = retiredBootstrapAdminEnvWarning(env)!;
    expect(warning).toMatch(/^BOOTSTRAP_ADMIN_EMAIL, BOOTSTRAP_ADMIN_ORG_SLUG are set but no longer read/);
    expect(warning).not.toContain('secret-admin');
    expect(warning).not.toContain('acme');
    expect(warning).not.toContain('LAST_NAME');
  });

  it('nothing set → no warning; the five names are exactly the retired inputs; the password is not among them (still refused)', () => {
    expect(retiredBootstrapAdminEnvWarning({})).toBeNull();
    expect([...RETIRED_BOOTSTRAP_ADMIN_ENV_NAMES]).toEqual(['BOOTSTRAP_ADMIN_EMAIL', 'BOOTSTRAP_ADMIN_FIRST_NAME', 'BOOTSTRAP_ADMIN_LAST_NAME', 'BOOTSTRAP_ADMIN_ORG_SLUG', 'BOOTSTRAP_ADMIN_ORG_NAME']);
    expect(retiredBootstrapAdminEnvWarning({ BOOTSTRAP_ADMIN_PASSWORD: 'x' })).toBeNull();
  });
});
