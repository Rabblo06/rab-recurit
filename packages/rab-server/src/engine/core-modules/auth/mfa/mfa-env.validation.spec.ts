import { validate } from '../../environment/env.validation';
import { RETIRED_SECOND_FACTOR_SETTINGS } from '../../../worker-shared/retired-second-factor-settings';

const validEnv = {
  DATABASE_URL: 'postgres://rab:rab@localhost:5432/rab',
  REDIS_URL: 'redis://localhost:6379',
  APP_SECRET: 'a'.repeat(32),
};

describe('wave 4 lane MFA — environment', () => {
  it('enrolment is available; handoff is off; the retired server-wide switches are not in the schema (owner rules R.1)', () => {
    const env = validate({ ...validEnv });
    expect(env.AUTH_MFA_ENROLMENT_ENABLED).toBe(true);
    for (const name of RETIRED_SECOND_FACTOR_SETTINGS) expect(name in env).toBe(false);
    expect(env.AUTH_MFA_CHALLENGE_TTL_SECONDS).toBe(300);
    expect(env.AUTH_MFA_CHALLENGE_MAX_ATTEMPTS).toBe(5);
    expect(env.AUTH_STEP_UP_WINDOW_SECONDS).toBe(300);
    expect(env.AUTH_STEP_UP_MFA_FOR_LEGACY_ACTIONS).toBe(false);
    expect(env.AUTH_LOGIN_HANDOFF_ENABLED).toBe(false);
    expect(env.AUTH_LOGIN_HANDOFF_TTL_SECONDS).toBe(900); // H65: 15 minutes, like Twenty
  });

  it('security switches are strict booleans: a typo refuses to boot', () => {
    for (const key of ['AUTH_MFA_ENROLMENT_ENABLED', 'AUTH_STEP_UP_MFA_FOR_LEGACY_ACTIONS', 'AUTH_LOGIN_HANDOFF_ENABLED']) {
      expect(() => validate({ ...validEnv, [key]: 'yes' })).toThrow(/Invalid environment configuration/);
    }
  });

  it('R.1: a retired name still set (any value, even a typo) never refuses the boot, in development or production', () => {
    for (const name of RETIRED_SECOND_FACTOR_SETTINGS) {
      expect(() => validate({ ...validEnv, [name]: 'sometimes' })).not.toThrow();
    }
  });

  it('bounds: challenge TTL 60..600 s, handoff TTL 10..60 s, step-up window 60..900 s', () => {
    expect(() => validate({ ...validEnv, AUTH_MFA_CHALLENGE_TTL_SECONDS: '30' })).toThrow();
    expect(() => validate({ ...validEnv, AUTH_MFA_CHALLENGE_TTL_SECONDS: '601' })).toThrow();
    expect(() => validate({ ...validEnv, AUTH_LOGIN_HANDOFF_TTL_SECONDS: '901' })).toThrow();
    expect(() => validate({ ...validEnv, AUTH_STEP_UP_WINDOW_SECONDS: '901' })).toThrow();
    expect(validate({ ...validEnv, AUTH_LOGIN_HANDOFF_TTL_SECONDS: '30' }).AUTH_LOGIN_HANDOFF_TTL_SECONDS).toBe(30);
  });

  it('the login handoff requires host routing AND registry-backed origin trust (boot refused otherwise)', () => {
    expect(() => validate({ ...validEnv, AUTH_LOGIN_HANDOFF_ENABLED: 'true' })).toThrow(/AUTH_LOGIN_HANDOFF_ENABLED=true requires/);
    expect(() => validate({ ...validEnv, AUTH_LOGIN_HANDOFF_ENABLED: 'true', WORKSPACE_HOST_ROUTING_ENABLED: 'true', WORKSPACE_BASE_DOMAIN: 'localhost:5173' })).toThrow(
      /AUTH_LOGIN_HANDOFF_ENABLED=true requires/,
    );
    const env = validate({
      ...validEnv,
      AUTH_LOGIN_HANDOFF_ENABLED: 'true',
      WORKSPACE_HOST_ROUTING_ENABLED: 'true',
      WORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED: 'true',
      WORKSPACE_BASE_DOMAIN: 'localhost:5173',
    });
    expect(env.AUTH_LOGIN_HANDOFF_ENABLED).toBe(true);
  });
});
