import 'reflect-metadata';

import { IMAGE_UPLOAD_THROTTLE } from '../../engine/core-modules/storage/upload-limits';
import { AdminOrganisationSettingsController } from '../../modules/identity/controllers/admin-organisation-settings.controller';
import { ProfileController } from '../../modules/identity/controllers/profile.controller';
import { ManagerWorkspaceController } from '../../modules/manager-workspace/controllers/manager-workspace.controller';
import { VenueManagerController } from '../../modules/manager/controllers/venue-manager.controller';
import { StaffController } from '../../modules/staff/controllers/staff.controller';
import { VenueController } from '../../modules/venue/controllers/venue.controller';

/**
 * §6e: every accepted image is decoded and re-encoded, so the six image upload routes carry their own per-IP limit on top of
 * the global 120/min tier. The real throttle is exercised by rate-limiting.integration.spec.ts; this pins which handlers carry
 * it, so a new image route or a refactor cannot silently drop it.
 */
describe('image upload routes are rate-limited (§6e)', () => {
  const limitOf = (handler: unknown) => Reflect.getMetadata('THROTTLER:LIMITdefault', handler as object);
  const ttlOf = (handler: unknown) => Reflect.getMetadata('THROTTLER:TTLdefault', handler as object);

  it('the image upload limit is 10 per minute, tighter than the global 120/min tier', () => {
    expect(IMAGE_UPLOAD_THROTTLE).toEqual({ default: { limit: 10, ttl: 60_000 } });
  });

  it.each([
    ['POST /profile/avatar', ProfileController.prototype.uploadAvatar],
    ['POST /staff/:id/avatar', StaffController.prototype.uploadAvatar],
    ['POST /venue-managers/:id/avatar', VenueManagerController.prototype.uploadAvatar],
    ['POST /manager-workspaces/me/logo', ManagerWorkspaceController.prototype.uploadLogo],
    ['POST /admin/organisations/:organisationId/settings/logo', AdminOrganisationSettingsController.prototype.uploadLogo],
    ['POST /venues/:id/photo', VenueController.prototype.uploadPhoto],
  ])('%s carries the image upload throttle', (_route, handler) => {
    expect(limitOf(handler)).toBe(10);
    expect(ttlOf(handler)).toBe(60_000);
  });
});
