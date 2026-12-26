import { INestApplication } from '@nestjs/common';
import request from 'supertest';

import { hotp, totpStepAt, TOTP_STEP_SECONDS } from '../../../engine/core-modules/auth/mfa/totp';
import { codeAt, secretFromOtpauth } from './mfa-test-kit';
import { TestIdentity, TestIdentityFactory } from './test-identities';

/** What `TestIdentityFactory.signedInContext` returns, for the session that enrolled. */
export type EnrolledContext = { organisationId: string; workspaceId: string | null; userId: string; role: string; sessionId: string; applicationTarget: 'manager_web' };

/**
 * Owner rules R.4 (26 Dec): the step-up actions take the actor's own FRESH authenticator code in the request. The server
 * accepts a TOTP step inside ±1 of now and strictly after the last one this user spent (replay protection), so this
 * tracks each user's last step and, when the next free step is too far ahead, waits for the clock (at most one
 * 30-second step). Enrolment runs through the real routes; the session that enrolled stays signed in and is the one to
 * use afterwards, because an enrolled account's next password sign-in is answered with a second-factor challenge.
 */
export class FreshTotpCodes {
  private readonly steps = new Map<string, { secret: Buffer; lastStep: number }>();

  constructor(private readonly app: INestApplication, private readonly factory: TestIdentityFactory) {}

  /** Signs `who` in once (manager web), enrols TOTP with that session, and returns its token and context. */
  async enrol(who: TestIdentity): Promise<{ token: string; ctx: EnrolledContext }> {
    const token = await this.factory.login(who, { applicationTarget: 'manager_web' });
    await this.enrolSession(who, token);
    const { sid } = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { sid?: string };
    if (!sid) throw new Error('FreshTotpCodes.enrol: the access token carries no sid');
    return {
      token,
      ctx: { organisationId: who.organisationId, workspaceId: who.workspaceId, userId: who.userId, role: '', sessionId: sid, applicationTarget: 'manager_web' },
    };
  }

  /**
   * Enrols TOTP with a session the suite already holds (`token`, signed in with `user.password`). That session stays
   * signed in; every OTHER session of the user ends (enrolment signs the rest out).
   */
  async enrolSession(user: { userId: string; password: string }, token: string): Promise<void> {
    const http = () => request(this.app.getHttpServer());
    const started = await http().post('/rest/v1/auth/mfa/enrolment').set('Authorization', `Bearer ${token}`).send({ currentPassword: user.password });
    if (started.status !== 200) throw new Error(`FreshTotpCodes.enrol: enrolment start returned ${started.status} ${JSON.stringify(started.body)}`);
    const secret = secretFromOtpauth(started.body.otpauthUri);
    const confirmed = await http().post('/rest/v1/auth/mfa/enrolment/confirm').set('Authorization', `Bearer ${token}`).send({ code: codeAt(secret, -1) });
    if (confirmed.status !== 200) throw new Error(`FreshTotpCodes.enrol: enrolment confirm returned ${confirmed.status} ${JSON.stringify(confirmed.body)}`);
    // The confirmation spent the previous step (or, across a step boundary, an even earlier one): start after it.
    this.steps.set(user.userId, { secret, lastStep: totpStepAt(Date.now()) - 1 });
  }

  /** A code the server has not seen for this user yet (marks it spent). */
  async code(who: { userId: string }): Promise<string> {
    const user = this.steps.get(who.userId);
    if (!user) throw new Error('FreshTotpCodes.code: enrol this user first');
    for (;;) {
      const now = totpStepAt(Date.now());
      const next = Math.max(user.lastStep + 1, now);
      if (next <= now + 1) {
        user.lastStep = next;
        return hotp(user.secret, next);
      }
      const intoStepMs = Date.now() % (TOTP_STEP_SECONDS * 1000);
      await new Promise((resolve) => setTimeout(resolve, TOTP_STEP_SECONDS * 1000 - intoStepMs + 100));
    }
  }

  /** A code this user has ALREADY spent (the last one), for replay tests. */
  replayed(who: { userId: string }): string {
    const user = this.steps.get(who.userId);
    if (!user) throw new Error('FreshTotpCodes.replayed: enrol this user first');
    return hotp(user.secret, user.lastStep);
  }
}
