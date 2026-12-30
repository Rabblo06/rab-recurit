import { SetMetadata } from '@nestjs/common';

export const ALLOW_WITHOUT_ADMIN_IDENTITY_ASSERTION = 'rab.allowWithoutAdminIdentityAssertion';

/**
 * Admin sign-in like Twenty, PR 7 (#509 review M1): JwtAuthGuard skips the platform-admin identity-proxy check on this
 * route. It exists for ONE route only, `POST /auth/logout`: an admin refused by the proxy check must still be able to end
 * their own session (revoke it and its refresh family, and clear the cookies). Every other check JwtAuthGuard runs on
 * that route stays, including the Origin/CSRF check for cookie requests. Logging out grants nothing, so skipping the
 * assertion there opens nothing.
 *
 * Never put this on any other route: `allow-without-admin-identity-assertion.decorator.spec.ts` fails if it appears
 * anywhere but `AuthController.logout`.
 */
export const AllowWithoutAdminIdentityAssertion = () => SetMetadata(ALLOW_WITHOUT_ADMIN_IDENTITY_ASSERTION, true);
