# Third-party notices: Crewflow application image

This file is copied into the image at `/app/THIRD-PARTY-NOTICES.md`. Every third-party npm package in the image keeps its
own `package.json` licence field and its own licence files under `/app/node_modules/`. The licence gate
(`tools/check-licences.mjs`) checks the packages CI installs (Linux glibc) against the allowlist; the image build checks
the version and licence of the musl libvips build it ships. This file records the packages that are outside that
allowlist and are shipped under an owner-approved, exact name@version exception (`tools/licence-exceptions.mjs`).

## libvips (prebuilt shared library used by sharp)

- **Packages:** `@img/sharp-libvips-linuxmusl-x64@1.3.5` or `@img/sharp-libvips-linuxmusl-arm64@1.3.5`, depending on the
  image architecture. The glibc builds `@img/sharp-libvips-linux-x64@1.3.5` and `@img/sharp-libvips-linux-arm64@1.3.5`
  are the same library for CI and developer machines; they are not in this image.
- **What it is:** the libvips 8.18.8 shared library (`lib/libvips-cpp.so.8.18.8`) and the libraries it bundles, as
  published by the sharp-libvips project. sharp's native addon (`sharp`, Apache-2.0) loads it dynamically at run time.
  Crewflow does not modify, rebuild or statically link it.
- **Licence:** the package declares **LGPL-3.0-or-later**. libvips and several of the libraries it bundles (fribidi,
  glib, libexif, libheif, librsvg, pango, proxy-libintl) are used under the **GNU Lesser General Public License,
  version 3**, through the "any later version" clause of their LGPLv2 / LGPLv2.1 licences (the package README's wording).
  cairo is used under the **Mozilla Public License 1.1**, and aom under BSD-2-Clause plus the Alliance for Open Media
  Patent License 1.0. The others are under permissive licences (MIT, BSD, zlib, IJG, libpng, libtiff, freetype, fontconfig).
  The full per-library table is the package's own README, shipped in the image at
  `/app/node_modules/@img/sharp-libvips-linuxmusl-<arch>/README.md`.
  - LGPL-3.0 text: https://www.gnu.org/licenses/lgpl-3.0.txt
  - GPL-3.0 text (which the LGPL-3.0 incorporates): https://www.gnu.org/licenses/gpl-3.0.txt
  - MPL 1.1 text: https://www.mozilla.org/en-US/MPL/1.1/
  - Alliance for Open Media Patent License 1.0: https://aomedia.org/license/patent-license/
- **Source code:**
  - libvips 8.18.8: https://github.com/libvips/libvips/tree/v8.18.8 (release archives: https://github.com/libvips/libvips/releases/tag/v8.18.8)
  - The build scripts and the exact versions of every bundled library for `@img/sharp-libvips-*@1.3.5`:
    https://github.com/lovell/sharp-libvips/tree/v1.3.5 (the package's `versions.json`, shipped beside `lib/`)
- **Replacing it:** sharp loads the library from the package path above at run time, so an image built with a modified
  libvips of the same interface at that path uses it instead.
- **Approval:** owner answer A8 / H56, 2026-12-26 (option (a): an exact name@version exception for these 4 packages only;
  a version bump fails the licence gate until it is reviewed again).
