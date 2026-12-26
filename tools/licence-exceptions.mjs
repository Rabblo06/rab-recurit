/**
 * Per-package licence exceptions for tools/check-licences.mjs, keyed by EXACT name@version and the exact licence string the
 * package declares. Nothing here widens the global allowlist: another package with the same licence, another version of a
 * listed package, or a listed package that starts declaring a different licence fails the gate again until someone
 * re-reviews it. Each entry names the owner decision that approved it.
 *
 * Owner answer A8 / H56 (2026-12-26, option (a)): the prebuilt libvips shared library used by sharp (the §6e upload
 * re-encode, PR #492). It is the unmodified library, loaded at runtime by sharp's Apache-2.0 native addon; libvips and
 * several of its bundled libraries are LGPLv3 (the package README's licence table, shipped in node_modules). Hosted use
 * creates no LGPL obligation; the image's licence notices (packages/rab-docker/rab/THIRD-PARTY-NOTICES.md) carry the LGPL
 * notice and the libvips source link for the case where the image is handed to someone else.
 * linux-* are the glibc builds (CI, the developer machines); linuxmusl-* are the ones in the Alpine image.
 */
const LIBVIPS_H56 = Object.freeze({ licence: 'LGPL-3.0-or-later', approved: 'owner 2026-12-26 (A8 / H56)' });

export const PACKAGE_LICENCE_EXCEPTIONS = Object.freeze(
  new Map([
    ['@img/sharp-libvips-linux-x64@1.3.5', LIBVIPS_H56],
    ['@img/sharp-libvips-linux-arm64@1.3.5', LIBVIPS_H56],
    ['@img/sharp-libvips-linuxmusl-x64@1.3.5', LIBVIPS_H56],
    ['@img/sharp-libvips-linuxmusl-arm64@1.3.5', LIBVIPS_H56],
  ]),
);

/** True only for an exact name@version on the list that declares exactly the reviewed licence. */
export function allowedByException(name, version, licence, exceptions = PACKAGE_LICENCE_EXCEPTIONS) {
  if (typeof name !== 'string' || typeof version !== 'string' || typeof licence !== 'string') return false;
  const entry = exceptions.get(`${name}@${version}`);
  return entry !== undefined && entry.licence === licence;
}
