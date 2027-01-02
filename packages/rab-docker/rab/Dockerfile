# syntax=docker/dockerfile:1@sha256:4edf897a3ffa55b89f906fc8cc78afdb3f1834cc9c7083565e611a8a7d5fe99e
# The Dockerfile frontend is pinned by its OCI index digest (H5 release gate refuses an unpinned frontend). Verified
# 2026-11-03 with `docker buildx imagetools inspect docker/dockerfile:1` (the :1 tag resolves to this digest).

# Security floors (H1): the minimum Node and libexpat versions, and the only Alpine branch apk may resolve from,
# live in ONE place: packages/rab-docker/rab/security-floors.env. The stages below run security-floors.sh against it
# through a build-time bind mount (nothing is copied into an image); a version below a floor FAILS the build, there is no
# warn-only mode. A build argument of the same name can only RAISE a floor, never lower it.
#
# node:26.15.1-alpine3.24 = Node 26.15.1 (LTS "Lithium", bundled OpenSSL 3.5.10) on Alpine 3.24, pinned by its multi-arch
# OCI INDEX digest (linux/amd64 + linux/arm64/v8, both from alpine-minirootfs 3.24.4, plus their attestation manifests).
# Verified 2027-01-01 against docker-library/repo-info repos/node/remote/26-alpine3.24.md (index digest dd6f241b...,
# NODE_VERSION 26.15.1, built 2026-12-17); the same digest Dependabot proposed in #459. The alpine3.24 variant on purpose:
# security-floors.env holds apk to ALPINE_BRANCH=v3.24. The Alpine packages (libssl3/libcrypto3, busybox, ...) come from
# v3.24/main through the final stage's `apk upgrade` and do not depend on the Node major.
# Node 25+ images ship neither Corepack nor Yarn 1: the build stages run the repository's committed Yarn release (the
# .yarnrc.yml yarnPath, hash-pinned by package.json packageManager) directly with node; nothing is downloaded for it.
# (Was node:24.24.0-alpine3.24, digest 0a86784c..., 2026-12-17; before that node:24-alpine = 24.22.3-alpine3.24.)
# All three FROM lines (base, worker-modules, rab) use the SAME digest: keep them in step.
FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f AS base
ARG MIN_NODE_VERSION
# The Node that compiles the native modules (argon2) in `deps` is held to the same floor as the runtime.
RUN --mount=type=bind,source=packages/rab-docker/rab/security-floors.sh,target=/tmp/security-floors.sh \
    --mount=type=bind,source=packages/rab-docker/rab/security-floors.env,target=/tmp/security-floors.env \
    sh /tmp/security-floors.sh /tmp/security-floors.env node alpine
# python3/make/g++: fallback native build toolchain for deps that ship no
# prebuilt musl binary (e.g. bcrypt, landing in M1).
# yarn: a launcher for the committed Yarn release (no Corepack on Node 25+). It reads yarnPath from /app/.yarnrc.yml when
# it runs (the deps stage copies .yarnrc.yml and .yarn first) and refuses if that release is missing. Build stages only:
# the final stage starts from a fresh FROM and still removes and forbids every package manager.
RUN apk add --no-cache python3 make g++ \
  && rm -f /usr/local/bin/yarn /usr/local/bin/yarnpkg \
  && printf '%s\n' '#!/bin/sh' 'set -eu' \
       'r="$(sed -n "s/^yarnPath: *//p" /app/.yarnrc.yml)"' \
       '[ -n "$r" ] && [ -f "/app/$r" ] || { echo "yarn: no committed Yarn release (yarnPath) in /app/.yarnrc.yml" >&2; exit 1; }' \
       'exec node "/app/$r" "$@"' > /usr/local/bin/yarn \
  && chmod 0755 /usr/local/bin/yarn
WORKDIR /app

FROM base AS deps
COPY package.json yarn.lock .yarnrc.yml ./
COPY .yarn ./.yarn
COPY packages/rab-server/package.json packages/rab-server/package.json
COPY packages/rab-worker/package.json packages/rab-worker/package.json
COPY packages/rab-shared/package.json packages/rab-shared/package.json
COPY packages/rab-ui/package.json packages/rab-ui/package.json
COPY packages/rab-front/package.json packages/rab-front/package.json
COPY packages/rab-emails/package.json packages/rab-emails/package.json
COPY packages/rab-e2e-testing/package.json packages/rab-e2e-testing/package.json
COPY packages/rab-utils/package.json packages/rab-utils/package.json
RUN yarn install --immutable

FROM deps AS build
# §6f: only what `nx run-many -t build -p rab-server,rab-worker,rab-shared` reads, not the whole build context, so an edit
# to the web app, the docs or any other package never re-runs this stage. The root manifests are already here from
# `deps`; the Nx workspace configuration and the base tsconfig every package extends come next, then the four packages the
# build compiles: rab-shared and rab-emails (built first, through Nx's ^build edges from rab-server's and rab-worker's
# workspace dependencies), rab-server and rab-worker. Least often changed first, so a rab-worker edit keeps the earlier
# layers. The other workspaces are package.json only (from `deps`): Nx sees them as projects and builds none of them.
# The `runtime-fingerprint` lines printed below prove the result: they must equal the previous build's.
COPY nx.json tsconfig.base.json ./
COPY packages/rab-shared packages/rab-shared
COPY packages/rab-emails packages/rab-emails
COPY packages/rab-server packages/rab-server
COPY packages/rab-worker packages/rab-worker
# rab-worker depends on rab-server/rab-shared via `workspace:*` — Nx's own
# dependency graph builds those first automatically, no explicit ordering
# needed here (verified: rab-worker's package.json declares the dependency,
# Nx infers the build-order edge from it).
# @rab/ui is not built (Phase X XM-07): no runtime package depends on it (it is a front-end library) and the runtime stage
# does not copy it. Its package.json is still copied into deps/worker-modules above: `yarn install --immutable` needs every
# workspace manifest to match the lockfile.
RUN npx nx run-many -t build -p rab-server,rab-worker,rab-shared
# OWNER-DB-ULTIMATE Part B3: the release version (root package.json, MAJOR.MINOR.PATCH) is baked into the image as
# CREWFLOW_APP_VERSION. A build argument that differs from package.json fails the build (one source of truth).
ARG CREWFLOW_APP_VERSION
RUN node -e "const v=require('./package.json').version,a=process.env.CREWFLOW_APP_VERSION||'';if(!/^(0|[1-9][0-9]{0,3})[.](0|[1-9][0-9]{0,3})[.](0|[1-9][0-9]{0,3})$/.test(v)){console.error('FATAL: the root package.json version is not MAJOR.MINOR.PATCH');process.exit(1)}if(a&&a!==v){console.error('FATAL: CREWFLOW_APP_VERSION '+a+' differs from the root package.json version '+v);process.exit(1)}"
# BUILD-01 regression guard: a silently-incomplete `rab-worker` build (e.g.
# the project dropping out of the Nx/Yarn workspace graph, as happened when
# it was untracked) must fail the image build loudly, here, rather than
# produce an image that looks fine and crashes at container startup with
# "Cannot find module '/app/packages/rab-worker/dist/main.js'" — exactly the
# failure a clean checkout of a stale commit reproduced.
RUN test -f packages/rab-worker/dist/main.js || (echo "FATAL: packages/rab-worker/dist/main.js was not produced by the build above — rab-worker build is incomplete or missing from the workspace." && exit 1)
RUN test -f packages/rab-server/dist/main.js || (echo "FATAL: packages/rab-server/dist/main.js was not produced by the build above." && exit 1)
# H1: compiled tests never reach a runtime image. tsc already skips *.spec.ts/*.test.ts, but rab-worker compiles its
# src/__tests__/** helpers (fixtures, a fake SMTP sink, test identities) into dist. Delete every __tests__/__mocks__/
# __fixtures__ directory and spec/test/jest/test-helper file from the dist folders the runtime stage copies (the source
# tree is untouched), prove nothing left there imports a deleted path, and clear any group/other write bit.
# H3: type declarations (*.d.ts), source maps and TypeScript build-info files are build-only output as well: nothing loads
# them at runtime, and a source map can embed original source. They are deleted from the same dist folders (only .d.ts is
# emitted today, about 4.9 MB; the final stage refuses any source map that comes back). packages/rab-ui is no longer in
# the list: no runtime file imports @rab/ui (it is a front-end library), so the runtime stage does not copy it.
RUN set -eu; \
    dists="packages/rab-server/dist packages/rab-worker/dist packages/rab-shared/dist-cjs packages/rab-emails/dist"; \
    for d in $dists; do test -d "$d"; done; \
    find $dists -type d \( -name __tests__ -o -name __mocks__ -o -name __fixtures__ \) -prune -exec rm -rf {} +; \
    find $dists -type f \( -name '*.spec.*' -o -name '*.test.*' -o -name 'jest-*' -o -name 'test-helpers.*' \) -delete; \
    find $dists -type f \( -name '*.d.ts' -o -name '*.d.cts' -o -name '*.d.mts' -o -name '*.map' -o -name '*.tsbuildinfo' \) -delete; \
    left="$(find $dists \( -name __tests__ -o -name __mocks__ -o -name __fixtures__ -o -name '*.spec.*' -o -name '*.test.*' -o -name 'jest-*' -o -name 'test-helpers.*' \) -print)"; \
    if [ -n "$left" ]; then echo "FATAL: test files remain in runtime dist folders:"; echo "$left"; exit 1; fi; \
    rc=0; refs="$(grep -rlE "(require\(|from |import\()[[:space:]]*['\"][^'\"]*(/__tests__/|/__mocks__/|/__fixtures__/|\.spec(\.js)?['\"]|\.test(\.js)?['\"]|/test-helpers(\.js)?['\"]|/jest-[A-Za-z0-9-]+(\.js)?['\"])" $dists)" || rc=$?; \
    if [ "$rc" -gt 1 ]; then echo "FATAL: the import scan itself failed (grep exit $rc)"; exit 1; fi; \
    if [ -n "$refs" ]; then echo "FATAL: runtime code imports a removed test file:"; echo "$refs"; exit 1; fi; \
    find $dists ! -type l -perm /022 -exec chmod go-w {} +
# §6f: the build's runtime fingerprint, printed to the build log (nothing is written to any layer): one sha256 over the
# content, and one over the mode, of every file the final stage copies from this stage (the four dist folders after the
# clean-up above, and the five package.json files). Two builds with the same fingerprint ship the same compiled code,
# whatever else changed in the build context: this is how a change to the build inputs (e.g. narrower COPYs) is proved
# not to change the runtime.
# Every value is computed into a variable under pipefail first (a failing find/sha256sum/stat fails the build instead of
# printing a hash of partial input); names are passed NUL-separated; symbolic links are hashed as `path -> target`.
RUN set -euo pipefail; \
    roots="packages/rab-server/dist packages/rab-worker/dist packages/rab-shared/dist-cjs packages/rab-emails/dist"; \
    pkgs="package.json packages/rab-server/package.json packages/rab-worker/package.json packages/rab-shared/package.json packages/rab-emails/package.json"; \
    files() { { find "$@" -type f; } | LC_ALL=C sort; }; \
    content() { tr '\n' '\0' | xargs -0 sha256sum; }; \
    links() { find "$@" -type l | LC_ALL=C sort | while read -r l; do printf '%s -> %s\n' "$l" "$(readlink "$l")"; done; }; \
    for r in $roots; do \
      n="$(files "$r" | wc -l)"; nl="$(links "$r" | wc -l)"; h="$( { files "$r" | content; links "$r"; } | sha256sum | cut -c1-64)"; \
      echo "runtime-fingerprint $r: $n files, $nl links, $h"; \
    done; \
    all="$( { files $roots; printf '%s\n' $pkgs; } | LC_ALL=C sort)"; \
    c="$( { printf '%s\n' "$all" | content; links $roots; } | sha256sum | cut -c1-64)"; \
    m="$(printf '%s\n' "$all" | tr '\n' '\0' | xargs -0 stat -c '%a %n' | sha256sum | cut -c1-64)"; \
    echo "runtime-fingerprint content: $c"; \
    echo "runtime-fingerprint modes: $m"

# H3: the runtime node_modules is the PRODUCTION dependency closure of @rab/server alone, not the deps stage's whole
# workspace install (which also holds the front end's, the e2e suite's and every test and build package: Nx, TypeScript,
# Jest, Vite/esbuild — whose nested Go binaries were 1 CRITICAL + ~25 HIGH in the 2026-10-30 scan — react-email's preview
# server, the Playwright test runner, ...). `yarn workspaces focus @rab/server --production` prunes the deps stage's install
# in place, from the same lockfile and the yarn cache already in that layer, keeping only @rab/server's `dependencies` and,
# transitively, those of the workspaces it depends on (@rab/shared, @rab/emails); the lockfile is verified unchanged.
# The Worker-only packages (the native PDF renderer's closure) are NOT in it: the `worker-modules` stage below adds exactly
# the Worker's extra packages. The final stage proves the combined closure (runtime-deps.cjs: every compiled import of the
# API and the Worker resolves, no build or test tool is present), so a package the runtime needs but the manifests
# misclassify fails the BUILD.
# H1: any group/other write bit a package tarball shipped with is cleared here (only the offending entries are touched,
# so this stage does not rewrite the whole tree); the final stage then re-verifies the whole of /app.
# node-gyp: Yarn injects `node-gyp: npm:latest` into the lockfile entry of every package with a native build (argon2,
# node-addon-api, msgpackr-extract, fsevents), and `focus --production` keeps it. The root package.json `resolutions`
# pin it to node-gyp 13.0.1 with tar 8.1.4 and a local patch (.yarn/patches) that lets it run on tar 8. It is
# install-time only (argon2 loads its prebuilt addon through node-gyp-build; this image compiles nothing and has no
# toolchain), and it drags in tar, tinyglobby, picomatch 4, undici 8, ... `runtime-deps.cjs prune` cuts the edges to its
# RUNTIME_PRUNE list (node-gyp) and removes every package then unreachable from the named --root workspaces (explicit; a
# missing root refuses), keeping anything a runtime package also reaches; it refuses if kept code loads a package it
# would remove. The final stage's import scan, --forbid and the image gate's in-image native-addon smoke (argon2,
# msgpackr-extract) prove the result.
FROM deps AS runtime-modules
RUN --mount=type=bind,source=packages/rab-docker/rab/runtime-deps.cjs,target=/tmp/runtime-deps.cjs \
    set -eu; \
    lock="$(sha256sum yarn.lock)"; \
    yarn workspaces focus @rab/server --production; \
    test "$(sha256sum yarn.lock)" = "$lock"; \
    nested="$(find packages -mindepth 2 -maxdepth 2 -name node_modules -print)"; \
    if [ -n "$nested" ]; then echo "FATAL: the production install put packages under a workspace, which the runtime stage does not copy:"; echo "$nested"; exit 1; fi; \
    node /tmp/runtime-deps.cjs prune /app/node_modules --lockfile yarn.lock --root @rab/server; \
    find node_modules ! -type l -perm /022 -exec chmod go-w {} +

# H3 (O1 one image): the Worker's production dependency closure, resolved from the committed manifests and lockfile with
# the same pinned Node image. Lifecycle scripts are disabled: nothing is built here, and the packages the Worker adds must
# not need building (runtime-deps.cjs worker-delta refuses one that does, and refuses unless every package of the API tree
# is in the Worker tree at the same path and version). Only that DELTA (the native PDF renderer's closure, about 55
# packages) reaches the final stage, on top of the API tree above. The Worker tree is pruned exactly like the API tree first
# (node-gyp also reaches it through bullmq > msgpackr > msgpackr-extract), or the delta would carry node-gyp's tree back;
# its roots are both processes this tree serves: @rab/worker and @rab/server.
FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f AS worker-modules
WORKDIR /app
COPY package.json yarn.lock .yarnrc.yml ./
COPY .yarn ./.yarn
COPY packages/rab-server/package.json packages/rab-server/package.json
COPY packages/rab-worker/package.json packages/rab-worker/package.json
COPY packages/rab-shared/package.json packages/rab-shared/package.json
COPY packages/rab-ui/package.json packages/rab-ui/package.json
COPY packages/rab-front/package.json packages/rab-front/package.json
COPY packages/rab-emails/package.json packages/rab-emails/package.json
COPY packages/rab-e2e-testing/package.json packages/rab-e2e-testing/package.json
COPY packages/rab-utils/package.json packages/rab-utils/package.json
RUN --mount=type=bind,from=runtime-modules,source=/app/node_modules,target=/api/node_modules \
    --mount=type=bind,source=packages/rab-docker/rab/runtime-deps.cjs,target=/tmp/runtime-deps.cjs \
    set -eu; \
    lock="$(sha256sum yarn.lock)"; \
    yarn="/app/$(sed -n 's/^yarnPath: *//p' .yarnrc.yml)"; test -f "$yarn"; \
    YARN_ENABLE_SCRIPTS=false node "$yarn" workspaces focus @rab/worker --production; \
    test "$(sha256sum yarn.lock)" = "$lock"; \
    nested="$(find packages -mindepth 2 -maxdepth 2 -name node_modules -print)"; \
    if [ -n "$nested" ]; then echo "FATAL: the production install put packages under a workspace:"; echo "$nested"; exit 1; fi; \
    node /tmp/runtime-deps.cjs prune /app/node_modules --lockfile yarn.lock --root @rab/worker @rab/server; \
    node /tmp/runtime-deps.cjs worker-delta /api/node_modules /app/node_modules /worker-delta; \
    test -d /worker-delta/node_modules; \
    find /worker-delta ! -type l -perm /022 -exec chmod go-w {} +
# §6f: size report, printed to the build log (nothing is written): the runtime node_modules (the API tree plus the Worker
# delta, exactly what the final stage copies) in total and its ten largest top-level packages, nested dependencies included.
RUN --mount=type=bind,from=runtime-modules,source=/app/node_modules,target=/api/node_modules \
    set -eu; \
    echo "node-modules-size total: $(du -sck /api/node_modules /worker-delta/node_modules | tail -n 1 | cut -f1) KiB"; \
    for t in /api/node_modules /worker-delta/node_modules; do \
      cd "$t"; for p in * @*/*; do case "$p" in @*/*|[!@]*) if [ -d "$p" ]; then echo "$(du -sk "$p" | cut -f1) $p"; fi;; esac; done; \
    done | awk '{s[$2]+=$1} END {for (k in s) print s[k], k}' | sort -rn | head -n 10 | sed 's/^/node-modules-top10 KiB /'

# Final stage = THE image (O1, owner decision "exactly like Twenty"): ONE image runs every Crewflow process, chosen by
# command: rab-api (the default CMD, ./api-prestart.sh), rab-worker (`node packages/rab-worker/dist/main.js`), and the
# one-off rab-migrate and the owner-login one-off commands. It is also the Dockerfile's last stage,
# which Docker builds by default when no `--target` is given (OpenShip and Render cannot pass one): keep it last.
# The same pinned Node image as `base`, WITHOUT base's native build toolchain (python3/make/g++/gcc): those are build-only
# (image scan 2026-10-30: python3 3.14.8 = 4 CRITICAL) and the runtime compiles nothing. Keep the digest in step with `base`.
#
# H2/P5: NO browser, system fonts or PDF settings: since P5 the Worker renders PDFs natively (@react-pdf/renderer, pure
# JavaScript, vendored fonts), and the API only serves PDFs the Worker already stored. The image carries none of
# Chromium's dependency tree (ffmpeg, libxml2, cups, pulse, …) or its unfixable advisories; it re-checks
# apk-absent:chromium, a build-time guard refuses every OS package of the former browser stack by name, and the image gate
# fails on any browser-stack package (policy.json forbidden_apk/_npm).
FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f AS rab
ARG MIN_NODE_VERSION
ARG MIN_LIBEXPAT_VERSION
WORKDIR /app
ENV NODE_ENV=production
# OWNER-DB-ULTIMATE Part B3: the baked release version (empty → the code reads /app/package.json, copied below).
ARG CREWFLOW_APP_VERSION
ENV CREWFLOW_APP_VERSION=${CREWFLOW_APP_VERSION}
# Alpine security updates, resolved from the base image's own stable v3.24 main/community repositories at build time
# (no edge repository is ever added; the floors gate below refuses any other repository line), plus tini, the image's
# ENTRYPOINT (reaps orphans and forwards signals for every command), then fail the build if the toolchain is somehow
# present. tini is the only OS package added.
RUN apk upgrade --no-cache \
  && apk add --no-cache tini \
  && test -z "$(apk info -e python3 make g++ gcc)"
# Security floors, after the last apk transaction: Node, the Alpine branch/repositories, Chromium ABSENT (fail closed if a
# future change pulls it back into the image), and libexpat at or above its floor if anything installs it.
RUN --mount=type=bind,source=packages/rab-docker/rab/security-floors.sh,target=/tmp/security-floors.sh \
    --mount=type=bind,source=packages/rab-docker/rab/security-floors.env,target=/tmp/security-floors.env \
    sh /tmp/security-floors.sh /tmp/security-floors.env node alpine apk-absent:chromium apk-if-installed:libexpat
# P5 guard: no OS package of the former browser stack may come back by any route (Chromium and the libraries only it pulled
# in: ffmpeg, libsndfile, alsa-lib, glib, libxml2, cups-libs, cjson, ...). The image gate's `fs` check enforces the same
# names from policy.json (roles.image.forbidden_apk) on the exported filesystem.
RUN set -eu; \
    test "$(apk info -e tini)" = tini; test -x /sbin/tini; \
    back="$(apk info -e chromium chromium-swiftshader chromium-lang nss nspr ffmpeg-libavcodec ffmpeg-libavformat \
      ffmpeg-libavutil ffmpeg-libswresample ffmpeg-libswscale libsndfile alsa-lib libpulse glib libxml2 cups-libs cjson \
      librist mesa-gbm libdrm at-spi2-core libx11 libxcb dbus-libs harfbuzz fontconfig ttf-liberation font-noto || true)"; \
    if [ -n "$back" ]; then echo "FATAL: browser-stack packages in the image:"; echo "$back"; exit 1; fi; \
    for p in /usr/lib/chromium /usr/bin/chromium /usr/bin/chromium-browser; do test ! -e "$p"; done
# Dependency scan (2026-10-30): every library finding Trivy reports for the base image (undici 6.27.0, tar, brace-expansion,
# ip-address, postcss-selector-parser) is inside the npm CLI the node image bundles. The runtime never runs npm or npx (the
# API, the Worker bundle, rab-migrate and the one-off commands all start `node <file>`; npx is used by the build stage only,
# which keeps it), so the final stage drops the npm CLI.
# H3: the other package managers the node image ships go too: Yarn 1 (/opt/yarn-v*, the yarn/yarnpkg links) and Corepack
# (the yarn/pnpm launcher). Dependencies are installed in the build stages only; nothing at runtime installs, resolves or
# downloads a package, so a package manager in the runtime image is unused build tooling.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
      /usr/local/lib/node_modules/corepack /usr/local/bin/corepack /opt/yarn-v* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
  && test ! -e /usr/local/lib/node_modules/npm && test ! -e /usr/local/lib/node_modules/corepack \
  && test -z "$(ls -d /opt/yarn-v* 2>/dev/null)" \
  && for b in npm npx corepack yarn yarnpkg pnpm pnpx; do if command -v "$b" >/dev/null 2>&1; then echo "FATAL: package manager $b in the runtime image"; exit 1; fi; done
# H1: application code and dependencies are ROOT-owned and not group/other-writable (COPY's default owner is 0:0). The
# runtime user `node` (uid/gid 1000, shipped by the node alpine base) can read and execute them but never rewrite them, so a
# compromised process cannot persist by editing code it later re-imports. Only /app/storage (below) is writable by it.
# O1: the API and the Worker share this one tree. The Worker-only packages (the native PDF renderer's closure) are the
# worker-modules DELTA, copied on top of the API's production tree; they are present in the API's filesystem but never
# imported by the API process (the import-graph checks of the image gate are the guard).
# Host umask independence: the package.json files come from the build context (a COPY keeps the checkout's modes, so
# a checkout made with umask 0002 has them 0664) and are therefore copied with an explicit --chmod=0644. Everything else
# copied here was already normalised in its own stage (`find ... -perm /022 -exec chmod go-w`: the dist folders in
# `build`, node_modules in `runtime-modules` and `worker-modules`). The gate below stays unchanged and strict;
# test_image_gate.py (FinalStageCopyModes) refuses a final-stage COPY that is neither --chmod'ed nor from a normalised path.
COPY --from=runtime-modules /app/node_modules ./node_modules
COPY --from=worker-modules /worker-delta/node_modules/ ./node_modules/
COPY --from=build --chmod=0644 /app/package.json ./package.json
# Each package's dist is copied BEFORE its package.json: a COPY with --chmod gives the directories it creates implicitly
# the same mode (0644, no search bit), which made /app/packages/* untraversable for the `node` user ("Cannot find
# module"). The dist COPYs create those directories 0755; test_image_gate.py refuses a --chmod COPY into a new directory.
COPY --from=build /app/packages/rab-server/dist ./packages/rab-server/dist
COPY --from=build --chmod=0644 /app/packages/rab-server/package.json ./packages/rab-server/package.json
COPY --from=build /app/packages/rab-worker/dist ./packages/rab-worker/dist
COPY --from=build --chmod=0644 /app/packages/rab-worker/package.json ./packages/rab-worker/package.json
COPY --from=build /app/packages/rab-shared/dist-cjs ./packages/rab-shared/dist-cjs
COPY --from=build --chmod=0644 /app/packages/rab-shared/package.json ./packages/rab-shared/package.json
COPY --from=build /app/packages/rab-emails/dist ./packages/rab-emails/dist
COPY --from=build --chmod=0644 /app/packages/rab-emails/package.json ./packages/rab-emails/package.json
# Entry scripts are read+execute only (0555) and set in the COPY itself (no separate chmod layer). The API's command is
# api-prestart.sh; start.sh is kept only as a forwarder to it. DB-SETUP: the deploy compose files make api-prestart.sh and
# worker-start.sh the ENTRYPOINT of rab-api / rab-worker (PID 1), then `/sbin/tini -s -- node ...`. Owner decision
# 2026-11-18 (Twenty's way): both read PG_DATABASE_URL, the crewflow_owner URL, from their environment; no credential file
# or volume exists any more.
COPY --chmod=0555 packages/rab-docker/rab/api-prestart.sh ./api-prestart.sh
COPY --chmod=0555 packages/rab-docker/rab/worker-start.sh ./worker-start.sh
# PR #125 option A: the one-shot db-setup service's entrypoint (the only app-image service with the database admin URL).
COPY --chmod=0555 packages/rab-docker/rab/db-setup.sh ./db-setup.sh
COPY --chmod=0555 packages/rab-docker/rab/start.sh ./start.sh
# The Worker's per-instance jobs health check (compose: `env CREWFLOW_PROVISIONER_ENABLED=false node
# /opt/crewflow-bundle/worker-bundle-health.cjs`), at the path every compose file and gate already uses. 0444 file, 0755
# directory (set below), root-owned: code the runtime user can read but never rewrite.
COPY --chown=root:root --chmod=0444 packages/rab-docker/rab/worker-bundle/worker-bundle-health.cjs /opt/crewflow-bundle/
# STORAGE_LOCAL_ROOT (default ./storage, i.e. /app/storage) is written at runtime, not copied in at build time: the one
# directory under /app the runtime user owns (0750). Then fail the build unless everything else under /app is root-owned,
# not group/other-writable, and free of compiled tests (symlinks are skipped: their own mode bits are meaningless).
# Security review H1-M1: Node's CommonJS loader also searches $HOME/.node_modules and $HOME/.node_libraries
# (require('module').globalPaths), and the node alpine base ships /home/node owned by node (2755). A process running as node
# could plant e.g. $HOME/.node_modules/pg-native, which TypeORM's Postgres driver tries to load on every start: persistent
# code execution after a restart. /home/node therefore becomes root-owned 0555 (nothing at runtime writes HOME: no npm or
# yarn, no browser; the Worker runs with HOME=/nonexistent from compose). The module-paths gate after `USER node` below
# proves no module search path is writable by the runtime user. No setuid/setgid file may remain.
# The Worker's jobs directories exist as mount points (compose mounts a tmpfs on each): /tmp/crewflow-jobs (0700, 1000)
# for its TMPDIR / XDG caches and /run/crewflow-health/jobs (0755, 1000) for its per-instance heartbeat.
RUN set -eu; \
    mkdir -p /app/storage && chown node:node /app/storage && chmod 0750 /app/storage; \
    chown root:root /home/node && chmod 0555 /home/node; \
    chmod 0755 /opt/crewflow-bundle && test "$(stat -c %a /opt/crewflow-bundle/worker-bundle-health.cjs)" = 444; \
    test "$(id -u node)" = 1000; test "$(id -g node)" = 1000; \
    mkdir -p /tmp/crewflow-jobs /run/crewflow-health/jobs; \
\
    chown 1000:1000 /tmp/crewflow-jobs /run/crewflow-health/jobs; \
    chmod 0700 /tmp/crewflow-jobs; chmod 0755 /run/crewflow-health /run/crewflow-health/jobs; \
    test -f /app/packages/rab-server/dist/main.js; \
    test -f /app/packages/rab-worker/dist/main.js; \
    test -f /app/packages/rab-server/dist/database/typeorm/workspace-schema/provision-workspace-schema.js; \
    test -f /app/packages/rab-server/dist/database/typeorm/scripts/owner-login/bootstrap-owner-login.js; \
    test -f /app/packages/rab-server/dist/database/typeorm/scripts/boot-refusal-wait.js; \
    test ! -e /app/packages/rab-server/dist/database/typeorm/scripts/owner-login/derive-runtime-url.js; \
    ls /app/packages/rab-server/dist/database/typeorm/core/migrations/ | grep -Eq '^[0-9]{13}-[A-Za-z0-9]+\.js$'; \
    test "$(stat -c %a /app/db-setup.sh)" = 555; \
    test "$(stat -c %a /app/api-prestart.sh)" = 555; test "$(stat -c %a /app/worker-start.sh)" = 555; \
    test -d /app/packages/rab-shared/dist-cjs; test -d /app/packages/rab-emails/dist; \
    for f in /app/.env /app/packages/rab-worker/.env /app/packages/rab-worker/.env.provisioner /app/packages/rab-server/.env; do test ! -e "$f"; done; \
    test -z "$(find /app -path /app/node_modules -prune -o -name '.env*' -print)"; \
    suid="$(find / -xdev -type f -perm /6000 -print | head -n 20)"; \
    if [ -n "$suid" ]; then echo "FATAL: setuid/setgid files in the runtime image:"; echo "$suid"; exit 1; fi; \
    test "$(stat -c '%u:%g' /app)" = 0:0; \
    bad="$(find /app -path /app/storage -prune -o ! -type l \( ! -user 0 -o ! -group 0 -o -perm /022 \) -print | head -n 20)"; \
    if [ -n "$bad" ]; then echo "FATAL: application files not root-owned or group/other-writable:"; echo "$bad"; exit 1; fi; \
    tests="$(find /app/packages \( -name __tests__ -o -name '*.spec.js' -o -name '*.test.js' \) -print | head -n 20)"; \
    if [ -n "$tests" ]; then echo "FATAL: compiled tests in the runtime image:"; echo "$tests"; exit 1; fi; \
    maps="$(find /app/packages \( -name '*.map' -o -name '*.tsbuildinfo' \) -print | head -n 20)"; \
    if [ -n "$maps" ]; then echo "FATAL: source maps or TypeScript build-info in the runtime image:"; echo "$maps"; exit 1; fi
# H3 runtime-dependency gate (packages/rab-docker/rab/runtime-deps.cjs, bind-mounted, never shipped), ONE check for the
# one image (the union of the former API and Worker checks, so stricter for the API): every bare import in the code this
# image runs (Worker, server, shared and emails dist) resolves with Node's own resolver, and no build or test tool, browser
# driver (playwright, playwright-core, chromium-bidi), SWC compiler or native-build tool (node-gyp and tinyglobby, removed
# by the prune in runtime-modules and worker-modules) is anywhere in node_modules. D5/T2 + review L-4: the
# whole '@swc/*' and '@swc-node/*' scopes stay banned with ONE exact exception, the runtime helper library @swc/helpers
# (Apache-2.0, required by fontkit, a dependency of the native renderer), named by --allow. The native renderer and its
# vendored fonts must be present (the fonts are copied next to the compiled native module by the rab-worker build), and
# every dependency is root-owned and not group/other-writable. (prettier is NOT on the list: it is a declared runtime
# dependency of @react-email/render and of nest-commander's completion helper, so it is in the production closure.)
RUN --mount=type=bind,source=packages/rab-docker/rab/runtime-deps.cjs,target=/tmp/runtime-deps.cjs \
    set -eu; \
    node /tmp/runtime-deps.cjs check /app/node_modules \
      --scan /app/packages/rab-worker/dist /app/packages/rab-server/dist /app/packages/rab-shared/dist-cjs /app/packages/rab-emails/dist \
      --forbid typescript nx '@nx/*' jest '@jest/*' ts-jest ts-node ts-node-dev tsx vite esbuild '@esbuild/*' eslint \
        '@swc/*' '@swc-node/*' \
        webpack react-email @playwright/test supertest aws-sdk-client-mock @nestjs/testing concurrently wait-on \
        playwright playwright-core chromium-bidi \
        node-gyp tinyglobby \
      --allow @swc/helpers; \
    test -f /app/node_modules/@react-pdf/renderer/package.json; \
    for f in LiberationSans-Regular.ttf LiberationSans-Bold.ttf OFL.txt fonts.sha256; do test -f "/app/packages/rab-worker/dist/queues/rab-reports/native/assets/fonts/$f"; done; \
    bad="$(find /app/node_modules ! -type l \( ! -user 0 -o ! -group 0 -o -perm /022 \) -print | head -n 20)"; \
    if [ -n "$bad" ]; then echo "FATAL: dependencies not root-owned or group/other-writable:"; echo "$bad"; exit 1; fi

# O1: the image's default user is the non-root `node` (1000:1000) for EVERY command; no process in this image ever starts
# as root (the former Worker image ended `USER root` for its launcher, now retired).
USER node
# Security review H1-M1 gate, run as the runtime user itself, once with the API's HOME (/home/node) and once with the
# Worker's (HOME=/nonexistent, as compose sets it): no Node module search path (globalPaths including $HOME/.node_modules
# and $HOME/.node_libraries, NODE_PATH, and the node_modules lookup chain of every entry point) may be writable or
# creatable, and planting $HOME/.node_modules/pg-native must fail.
RUN --mount=type=bind,source=packages/rab-docker/rab/module-paths-gate.cjs,target=/tmp/module-paths-gate.cjs \
    node /tmp/module-paths-gate.cjs \
  && HOME=/nonexistent node /tmp/module-paths-gate.cjs
EXPOSE 3000
# tini is PID 1's child or PID 1 itself: with `-s` it registers as a subreaper when compose's own init (`init: true`) is PID
# 1, so orphans are reaped and signals forwarded either way. No image HEALTHCHECK: each service's check lives in compose
# (the API's /healthz, the Worker's per-instance heartbeat), because one image-level check would apply to every command.
ENTRYPOINT ["/sbin/tini", "-s", "--"]
# The default command is the API: api-prestart.sh (env refusals, the runtime-isolation check, the owner-login migration
# child when CREWFLOW_MIGRATE_ON_START=true or the read-only code<->schema compatibility check otherwise, then main.js).
# The deploy compose files override this ENTRYPOINT with ./api-prestart.sh (rab-api) and ./worker-start.sh (rab-worker),
# which exec this same tini once the environment is clean. Real shell scripts rather than command strings, so platforms
# that do not shell-parse a command field behave the same.
CMD ["./api-prestart.sh"]
