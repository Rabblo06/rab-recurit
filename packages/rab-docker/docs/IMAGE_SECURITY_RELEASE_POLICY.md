# Image security release policy (Docker hardening H5)

This policy covers THE Crewflow image (`packages/rab-docker/rab/Dockerfile`, final stage `rab`). O1 (one image): the
API and the Worker run the same image and differ only by command (default CMD `./api-prestart.sh`; the Worker's entrypoint is `./worker-start.sh`, which execs
`node packages/rab-worker/dist/main.js` under `tini`); the former Worker bundle image (`Dockerfile.worker-bundle`, built FROM the API
image) and its root launcher are retired. The gate's single policy role `image` is the merge of the former `api` and
`worker` roles and keeps every Worker check. It says which checks block a release, how the version floors are raised,
and how a finding that cannot be fixed gets an explicit owner decision.

| File | Purpose |
|---|---|
| `.github/workflows/image-security-gate.yaml` | The gate: builds the one image per platform and checks it |
| `.github/workflows/ci-security.yaml` (`image-gate`, `ci-security-gate`) | Runs the gate on every PR and every push to `main`, in PR mode |
| `.github/workflows/publish-image.yaml` | Runs the gate in release mode on both platforms, then (after approval of the `release` environment) pushes the exact gated index to `docker.io/adhin007/adolphus` under ONE tag, the full commit (O2) |
| `packages/rab-docker/scripts/image-security/publish-gated.sh` | The only push path: one gated index, one immutable tag, existing tags refused, served digests verified |
| `packages/rab-docker/rab/security-floors.env` | Minimum Node and libexpat versions, the Alpine branch, npm floors (no Chromium floor since P5: no image installs Chromium) |
| `packages/rab-docker/rab/security-floors.sh`, `module-paths-gate.cjs` | H1 build-time gates, re-run by the gate against the finished image |
| `packages/rab-docker/scripts/image-security/policy.json` | Expected users, entrypoints, writable dirs, code paths, package lists (including the P5 forbidden browser stack per role), scanner pins |
| `tools/check-no-browser-in-worker.cjs` | P5 source guard: `@rab/worker` / `@rab/server` may not declare or import a browser package (run by `ci-worker` and the gate's `static` job) |
| `packages/rab-docker/scripts/image-security/vulnerability-decisions.json` | Owner risk decisions (empty until the owner decides) |
| `packages/rab-docker/scripts/image-security/scanner-blind-advisories.json` | Known High advisories that the scanners miss |
| `packages/rab-docker/scripts/image-security/image_gate.py` | The checks; `tests/` holds their self-tests |

## 1. When the gate runs

| Trigger | Mode | Platforms | Pushes an image? |
|---|---|---|---|
| Pull request, push to `main` (`ci-security.yaml`) | `pr` | linux/amd64; linux/arm64 too when Docker inputs change (`changed-files.yaml` `docker` filter) | **No.** The gate workflow only has `contents: read` (+ `security-events: write` for SARIF) and never logs in to a registry |
| `workflow_dispatch` of `image-security-gate.yaml` | `release` | both | No. It builds (or verifies a candidate) and exports the gated layouts as a candidate |
| `workflow_dispatch` of `publish-image.yaml`, `mode: candidate-verify` (default) | `release` | both | **No.** It runs the full gate, including the native amd64 + arm64 PDF render, against a fresh build or an earlier candidate given by run id and index digests |
| GitHub release published, or `workflow_dispatch` of `publish-image.yaml` with `mode: publish` | `release` | both | Only after the gate passes **and** a required reviewer approves the `release` environment, and only the gated digests |

A merge to `main` never publishes or deploys anything through these workflows. Each platform is built on a native
runner (`ubuntu-24.04`, `ubuntu-24.04-arm`) with `--pull --no-cache`, so no cached apk layer can skip a newer package.
The floors are also re-checked inside the finished image, so a cached layer cannot bypass them.

## 2. Modes and what blocks

Each check reports PASS, HOLD or FAIL. **FAIL blocks in every mode.** **HOLD** is a release-only block. On a pull request
it appears as a warning and in the job summary as *NEEDS OWNER APPROVAL (blocks a release)*. In release mode it is a
failure. Checks that did not run (because the build failed, a step was skipped, or a platform is missing) count as
FAILED in the summary, and the aggregate jobs (`image security gate`, `ci-security gate`) fail unless every required job
succeeded. The default mode of `image_gate.py` is `release`, so forgetting the flag can only make a check stricter.

| Check (`image_gate.py` command) | FAIL (every mode) | HOLD (blocks a release) |
|---|---|---|
| `static` | Unpinned `FROM` / `COPY --from` / remote `ADD`; floors file malformed, or a `MIN_CHROMIUM_VERSION` line (retired in P5); a role without `forbidden_apk` / `forbidden_npm` / `sbom_must_not_include` or without `apk-absent:chromium`; decision register invalid or expired; scanner image not pinned by digest | Unpinned `# syntax=` frontend line |
| `config` | Wrong platform, runtime user, entrypoint, cmd, exposed ports or healthcheck; `org.opencontainers.image.revision` ≠ the source commit; a secret-like env name or a URL with credentials in the image config | – |
| `container` | `security-floors.sh` fails inside the image (Node or libexpat below the floor; Alpine branch or repositories wrong; Chromium present in either image); `module-paths-gate.cjs` finds a writable module path or a plantable `$HOME/.node_modules` for any runtime identity; `native-addons-smoke.cjs` (as 1000:1000, `--network none`, read-only) cannot hash and verify with argon2id m=19456,t=2,p=1, or msgpackr's native extractor (msgpackr-extract) did not load | – |
| `fs` (exported filesystem) | setuid/setgid file; file capability; world-writable file or a non-sticky world-writable directory; code under `/app`, `/opt/crewflow-bundle`, `/usr/local` not `0:0` or group/other-writable; **P5: any installed apk matching the role's `forbidden_apk` (Chromium and the 149 OS packages only it pulled in: ffmpeg and every codec, the X11/Wayland/Mesa/GTK stack, fonts, audio, `libxml2`, `glib`, `cups-libs`, `cjson`, ...), any npm package matching `forbidden_npm` (`playwright`, `playwright-core`, `chromium-bidi`, `@playwright/*`, `puppeteer*`), or a `/usr/lib/chromium` / `/usr/bin/chromium*` path**; HOME writable; extra uid 0 account; unapproved apk repository, drop-in, apk config or tag pin; test files, `.env*` files or `.git` in application code; esbuild/vite; an npm package below an `NPM_FLOOR` | Development-only packages (the H3 list in `policy.json`) |
| `scan` | A scanner failed; the scanner version is not the pinned one; DB older than 72 h; the scanned image ID or layer chain is not the gated image | – |
| `vulns` | **Fixable** High/Critical (either scanner knows a fixed version) without a valid owner decision | **Unfixed** High/Critical without a valid owner decision; a watch-list package whose version changed (re-verify) |
| `pdf` (the image, run as the Worker) | No PDF: the image config carries a `CHROMIUM_*` / `PLAYWRIGHT_*` key; the render does not run as the Worker runs in production (uid 1000, `HOME=/nonexistent`, TMPDIR/XDG on the jobs tmpfs, the per-instance heartbeat file); the render through the production native renderer (`pdf-render-smoke.cjs`; it refuses to run while the Chromium renderer is still exported) fails; the output lacks a `%PDF-` header, `%%EOF`, a page, the known text markers (including the synthetic markup, which must come out as literal text) or an embedded image; the image ran on a host of another architecture (emulated) | – |
| `secrets` | Any Trivy secret finding in any layer (including files deleted in later layers) or in the image config | – |
| `attest` | Build output is not the gated image; no SBOM; SBOM too small or missing key packages, or naming a package in `sbom_must_not_include` (P5: `chromium`, `playwright`, `playwright-core`); no or more than one provenance; provenance records a build argument not in the allowlist, a build secret, SSH, a credential-like string, or a source revision ≠ the commit | – |
| `manifest` | Platforms ≠ the expected set; config OS/architecture ≠ descriptor; an image without its attestation manifest; revision label mismatch | – |

Medium and Low findings never block. They are counted and listed in the evidence artifacts and the job summary.

**Fixable vs unfixed.** A finding is *fixable* if either scanner reports a fixed version. A fixable High or Critical
finding must be fixed by rebuilding or upgrading. An *unfixed* High or Critical finding cannot be fixed by rebuilding,
so it needs an explicit owner decision before a release (section 5). It is never silenced.

## 3. Floors (`security-floors.env`)

- `MIN_NODE_VERSION`, `MIN_LIBEXPAT_VERSION` and `ALPINE_BRANCH` are read by `security-floors.sh` at build time and
  again by the gate inside the finished image. A build argument with the same name can only **raise** a floor. All
  comparisons are real version comparisons (`apk version -t` for Alpine packages; numeric comparison for Node), never
  string comparisons. `MIN_CHROMIUM_VERSION` was retired in P5 (PDF renderer migration): no image installs Chromium,
  both images run `apk-absent:chromium`, and `static` refuses the key if it comes back.
- `NPM_FLOOR=<package>@<major.minor.patch>` (repeatable) sets a minimum for **every installed copy** of an npm package in
  the image, using semantic-version precedence. Use it for patched-dependency requirements (for example
  `NPM_FLOOR=prismjs@1.30.0` once H4a merges).
- **Raising a floor** after a security release (Node, Alpine):
  1. Confirm that the fixed package is in Alpine `v3.24/main|community` (`apk policy`, APKINDEX) or that the Node base
     digest has it.
  2. Raise the value in `security-floors.env` (and bump the `node:<version>-alpine3.24@sha256` digest in **all three** `FROM` lines
     for Node).
  3. Open a PR. The PR gate builds without cache and fails if the repositories do not serve the new version yet.
- Floors are never lowered to make a build pass. A floor that cannot be met yet means waiting for the fix or an owner
  decision, not editing the floor.
- Changing `ALPINE_BRANCH` (for example to v3.25) is a base-image migration. Change the base digest, re-baseline the
  scanners, and re-verify the watch list at the same time.

## 4. Scanners

Trivy and Grype run as container images pinned by tag **and** digest (`policy.json` `scanners`). Each run downloads a
fresh vulnerability DB, and the gate fails if a DB is older than 72 hours. Versions and DB timestamps are written to
`<role>-scanner-versions.json` in the evidence artifact.

To update a scanner:
1. Resolve the new tag's multi-arch digest with `docker buildx imagetools inspect`.
2. Update `image`, `version` and the comment in the PR, and compare the findings before and after in the PR description.

Neither scanner can see the tarball-installed Node runtime's own CVEs. The Node floor is the only control for it, so
it is never dropped because a scanner reports zero. (Until P5 the same was true of Chromium, whose Alpine secdb entries
stop at 144; P5 removed Chromium from every image instead.) Docker Scout is not
used: it needs a Docker Hub credential, which has not been approved (section 9).

## 5. Owner risk decisions (`vulnerability-decisions.json`)

The register is **not** an ignore list. It is the written record of an owner decision, and the gate validates each
entry:

```json
{
  "id": "CVE-2026-67215",
  "packages": ["cjson"],
  "images": ["worker"],
  "decision": "accepted-risk",
  "owner_decision_ref": "https://github.com/Rabblo06/rab-recurit/issues/<n> (or PR comment URL)",
  "decided_by": "<owner>",
  "decided_on": "YYYY-MM-DD",
  "expires": "YYYY-MM-DD",
  "justification": "Reachability evidence: ... (link the analysis)"
}
```

Rules, all enforced by `image_gate.py static` / `vulns`:
- An entry names exactly **one** advisory (a CVE or GHSA id, no wildcard) and an explicit list of exact package names.
- `decision` is one of:
  - `accepted-risk`: the risk is real and accepted until the expiry date;
  - `not-affected`: the code path or version is not affected, with evidence;
  - `false-positive`: the scanner matched the wrong thing.
- `expires` is at most **180 days** after `decided_on`. After it expires, the entry fails the gate and the finding counts
  as undecided again. Renewing an entry needs a new decision.
- A decision changes only the verdict on a matching **unfixed** High or Critical finding (it is shown as "decided" in
  the summary). It never hides the finding from the evidence. An unused decision is reported so it can be removed.
- **A decision never covers a FIXABLE finding** (review F3). If either scanner knows a fixed version, the finding fails
  in every mode whatever the register says (the summary notes the decision as "IGNORED"). Fix it by upgrading.
- **The one exception: `fix-unpublished`** (owner decision 2026-12-18, #427). It is for a fixed Alpine release that is
  not yet published for one architecture, so the image cannot be fixed by upgrading there. Alpine's security data is
  per branch, so the scanners call the finding fixable on every architecture. Such an entry:
  - also carries `platforms` (for example `["linux/arm64"]`) and `fixed_version` (an Alpine `X.Y.Z-rN`);
  - lasts at most **14 days**;
  - applies only on an image job for a listed platform (`vulns --platform`), never on another platform and never on a
    job that names none;
  - applies only when `fixed_version` is a fix version the scanners report and the installed version is below it.

  Both `static` (every PR) and `vulns` read that platform's Alpine `main` and `community` `APKINDEX` for the floors'
  `ALPINE_BRANCH`. The entry **fails the gate** in any of these cases:
  - any listed package already has a version at or above `fixed_version` (the fix is published: rebuild and remove
    the entry);
  - a listed package is missing from the index;
  - the index cannot be read (fail closed).

  `platforms` may also scope the other decision types, but for them F3 is unchanged.
- `IMAGE_GATE_TODAY` (a self-test date override) is refused in release mode and in CI, so it can never move an expiry.
- Entries are added in a PR that links the owner's written decision. An agent or a CI job never adds one on its own
  initiative.

**Current state (2026-11-03): the register is empty.** Until P5, the Worker's unfixed High/Critical findings (the
seven Chromium-dependency CVEs from the 2026-11-02 report, plus those Grype reports through NVD CPE matching) appeared as
HOLD on every PR. P5 removes Chromium and every package those findings were in (MEASURED in the P5 PR: absent from the
built Worker image); any finding that remains is listed in the P5 PR body and keeps its HOLD until decided.

## 6. Scanner-blind watch list (`scanner-blind-advisories.json`)

Some advisories are reported by neither scanner. Trivy reads Alpine's secdb, which lists fixed CVEs only. Grype matches
some of these advisories only through NVD CPE ranges. Each watch-list entry **adds** a finding when one of its packages is
installed:
- at a listed affected version, it is an unfixed High finding;
- at any other version, it is a HOLD that asks for re-verification against the Alpine security tracker.

The list never removes or downgrades a scanner finding. Re-verify it on every Alpine point release and at least monthly,
and update `verified_on`.

## 7. SBOM and provenance

- Every gate build attaches a BuildKit **SPDX SBOM** and **SLSA provenance** (`mode=max`) to the OCI image index.
  - The SBOM generator (`docker/buildkit-syft-scanner`), the BuildKit image and the Dockerfile frontend are pinned by
    digest in `build-gate-images.sh` and the workflow.
  - The gate checks that the SBOM lists the expected packages.
  - The gate checks that the provenance names the image manifest, records the source commit, and records no build
    argument outside `policy.json` `provenance.allowed_build_args`, no build secret, no SSH and no credential-like
    string.
- Trivy also writes a **CycloneDX** SBOM of the exact image (`<role>-sbom.cdx.json`).
- Each platform's evidence artifact (`image-gate-evidence-<arch>`) contains:
  - the results;
  - the raw scanner JSON;
  - the SPDX and CycloneDX SBOMs;
  - the provenance;
  - the scanner versions and DB timestamps;
  - the build metadata.
- On publish, `actions/attest-build-provenance` adds a GitHub-signed provenance attestation for the pushed index digest.
  It uses `GITHUB_TOKEN` with `id-token: write` and `attestations: write`, on the publish job only.

## 8. Publishing and tags

- **Target.** The private Docker Hub repository `docker.io/adhin007/adolphus`. GHCR is no longer published to: a
  second registry would need its own tag policy, verification and cleanup, so it does not come for free. The image is
  one multi-arch index (linux/amd64 + linux/arm64) built from the release commit.
- **Exactly ONE immutable tag per release (O2):**
  - `<full commit sha>` (40 hex, nothing else), pointing at the one multi-arch index that runs the API and the Worker,
    and, as one-off containers of the API service, `bootstrap-admin` and the three operations commands;
  - no `latest`, no prefix, no version or per-architecture tags, nothing that moves; `publish-gated.sh` refuses any other
    tag, including the retired `api-<sha>` / `worker-<sha>` (its self-tests prove it);
  - the push refuses any existing tag, whatever digest it points at;
  - after the push, the registry must serve that tag, the index digest and every per-platform manifest with exactly the
    gated digests, or the publish fails.

  Releases up to v0.4.0 were two images under `api-<sha>` / `worker-<sha>`; those tags stay as published. Rolling back to
  one of them: `release/OWNER-LOGIN-RECOVERY.md` section 4.4.

  **Deploy only by index digest:** `docker.io/adhin007/adolphus@sha256:...`, taken from the release manifest. The tags
  are labels, not references.
- **What is pushed.**
  1. ONE image is built per platform; there is no Worker image built FROM the API image any more, so there is no
     base-image dependency to prove.
  2. The publish job pushes exactly the one gated layout with `publish-gated.sh`, under the one tag, which:
     - checks every blob hash and the expected index digest;
     - logs in with the environment secret;
     - fails if the tag exists, or if the registry's answer is anything but "not found";
     - copies with `skopeo copy --all --preserve-digests` (no rebuild);
     - verifies that the tag, the index digest and every per-platform manifest are served with exactly the gated
       digests.
- **Approval.** The `publish` job runs in the GitHub environment `release`, which must have required reviewers.
  The reviewer approves after the gate's results are visible, including the native ARM64 PDF render of the exact
  candidate.
- **Ref restriction** (review F2). `environment-check` (`release_guard.py environment`) fails the run before anything is
  built unless:
  - the environment exists with at least one required reviewer;
  - the environment has a deployment-branch policy of **custom** branch/tag rules that allow only `main` (branch) and
    `rab/v*` (tag);
  - the run is a dispatch from `refs/heads/main`, or a release on `refs/tags/rab/vX.Y.Z` whose commit is on
    `origin/main`.

  A branch could edit this check out of its own copy of the workflow, so the environment's server-side branch policy
  and branch protection on `main` (owner settings, below) are the real controls; this job makes their absence fail
  closed.
- **Candidate verify.** `publish-image.yaml` -> Run workflow -> `mode: candidate-verify`, with an optional
  `candidate-run-id` plus the index digest (`candidate-image-digest`, from that run's `release-manifest-candidate`
  artifact):
  - re-runs every gate against exactly that candidate, including the native PDF render on both architectures;
  - never publishes;
  - to publish a verified candidate, dispatch again with `mode: publish` and the same inputs;
  - dispatch on the candidate's commit, because the revision checks compare the images with the checked-out commit.
  - **Candidate origin** (review F1). Image labels and provenance are written by whoever builds the image, so they
    cannot prove where a candidate came from. Before any candidate artifact is downloaded (the gate's
    `candidate-origin` job, repeated in the publish job), `release_guard.py candidate` requires the candidate run to
    be:
    - in this repository, with the head repository equal to it (no fork);
    - a run of `image-security-gate.yaml` or `publish-image.yaml`;
    - started by `workflow_dispatch` or `release`, the only events that export complete gated layouts (pull-request
      and push runs never do);
    - for exactly this commit (`head_sha` = the current run's commit);
    - `completed` / `success`;
    - on `main` (dispatch) or a `rab/vX.Y.Z` tag (release).

    Any API error fails closed.
- **Release manifest.** The gate's manifest job writes `release-manifest-candidate` with:
  - the commit;
  - the index digest and reference, and the per-platform manifest digests;
  - the SBOM (SPDX) and provenance (SLSA v1) attestation-manifest and blob digests;
  - the scanner versions and DB timestamps per image and platform;
  - the native PDF render results.

  After the push, the publish job adds the published tag and the GitHub attestation URL, and uploads it as
  `release-manifest` (retained 90 days).

- **Cutting a release.** Release tags are `rab/vX.Y.Z` (optionally `-suffix`, e.g. `rab/v0.2.0-beta`), the only form
  `release_guard.py` and the `release` environment's tag policy accept. A release created or published with a
  workflow's `GITHUB_TOKEN` starts no other workflow, so no workflow publishes a release on the owner's behalf:
  - **Usual path:** the owner publishes the release in GitHub (Releases -> Draft a new release -> new tag
    `rab/vX.Y.Z` on `main` -> Publish, or `gh release create` with their own login). That `release: published` event
    starts `publish-image` on the tag; approve the `release` environment after the gate. If the new tag also starts
    `cd-deploy-tag`, it finds the release and changes nothing.
  - **Tag pushed with git:** `cd-deploy-tag` creates a **draft** release with the deploy notes
    (`tools/create-github-release.sh`; it never publishes), only if the tagged commit is on `origin/main`; a tag on
    any other commit is refused and gets no release record. The owner reviews it and clicks **Publish release**; that
    starts `publish-image` as above.
  - **Image already published by a dispatch from `main`** (as for v0.6.0: dispatch on the release commit, then the
    release): the release-event run will reach the `release` approval for an image that already exists. Reject it (the
    push refuses an existing `<commit>` tag anyway) and deploy the digest from the dispatch run's `release-manifest`.

## 9. Credentials

| Need | Credential | Where it is available |
|---|---|---|
| Build, gate, Trivy, Grype, DB downloads, SBOM, BuildKit provenance, candidate download | none (`GITHUB_TOKEN` `contents: read`, `actions: read`) | gate jobs |
| SARIF upload to code scanning | `GITHUB_TOKEN` `security-events: write` | gate image job |
| Push to `docker.io/adhin007/adolphus` | **secret `DOCKERHUB_PUSH_TOKEN`** + **variable `DOCKERHUB_USERNAME`** | **only** the `publish` job, through the protected environment `release` |
| GitHub build-provenance attestation | `GITHUB_TOKEN` `id-token: write` + `attestations: write` | `publish` job only |
| Read `release` environment protection | `GITHUB_TOKEN` (public repository) | `environment-check` |

**Docker Hub token: what the owner creates, by hand, once.**

- **Account type.** `adhin007` is a **personal** Docker account (Docker Hub API `type: User`). Docker's repository-scoped
  *organization access tokens* (Image Push scope on chosen repositories) exist only for organizations on a Docker Team or
  Business plan. For this account, the minimum is a **personal access token**.
- **Token.** A personal access token with permission **"Repo Read & Write"**:
  - never "Read, Write, Delete";
  - an expiry date (for example 90 days) and a description naming this repository and workflow.

  A PAT cannot be limited to one repository: Read & Write applies to every repository the account can access.
- **Recommended mitigation.** Create a dedicated Docker account used only for CI, give it access to `adhin007/adolphus`
  only, and issue the PAT from that account. Then the token can reach nothing else. Check that the owner's Docker plan
  allows collaborators on private repositories. The stricter alternative is moving the repository into a Docker
  organization (Team plan) and using an organization access token with **Image Push** on `adolphus` only.
- **Where to put it.** GitHub -> Settings -> Environments -> **`release`**:
  - add required reviewers (at least one; preferably not the person who publishes the release);
  - add the environment **secret `DOCKERHUB_PUSH_TOKEN`** (the PAT);
  - add the environment **variable `DOCKERHUB_USERNAME`** (the account that owns the PAT);
  - **required:** Deployment branches and tags = **Selected branches and tags**, with exactly `main` (branch) and
    `rab/v*` (tag). `environment-check` refuses to publish without this policy.

  Do not create them as repository-wide secrets.
- **Other owner settings** (not changed by any workflow or agent):
  - **Branch protection on `main`** (or a ruleset), requiring pull-request review and the `ci-security gate` status
    check. Without it, the environment's `main` restriction only limits *which branch*, not *what reaches it*.
  - Optionally, CODEOWNERS for `packages/rab-docker/scripts/image-security/**` and `.github/workflows/**`, so that
    decision-register and gate changes need owner review.
  - **Docker Hub immutable tags** on `adhin007/adolphus` (repository settings), so even a holder of the PAT cannot
    move a `<sha>` tag (or the historical `api-<sha>` / `worker-<sha>`). The workflow's own tag-existence check is serialised only within this
    workflow.
- **Fail closed.**
  - If either value is absent, the publish job stops with an explicit error before any registry call.
  - If the environment is missing, has no required reviewers or has no `main` / `rab/v*` deployment policy, or the run
    is not on `main` or a release tag, `environment-check` stops the run before the gate.
- **Usage.** The token is used only by `publish-gated.sh`, via `skopeo login --password-stdin` into a temporary auth
  file that is deleted at the end. It is never echoed, and it is not exposed to the gate, PR workflows or forks.

Docker Scout is not used.

## 10. Development dependencies (H3)

`policy.json` `packages.h3_target` lists development-only packages that H3 (production-only `node_modules`) removes.
Until H3 merges, their presence is a HOLD. Once the images are free of them, move the list into `packages.block` in the
same PR, so a regression fails every PR. `packages.block` (esbuild, vite) already fails today.

**Install-time-only packages (node-gyp).** `yarn workspaces focus --production` keeps more than the runtime needs: Yarn
injects `node-gyp: npm:latest` into the lockfile entry of every package with a native build (argon2, node-addon-api,
msgpackr-extract, fsevents), and node-gyp brings tar, tinyglobby, fdir, picomatch 4 (GHSA-fc5q-39xc-vjpf, High, no fix),
a nested undici 8, which, nopt, graceful-fs and a few more. None of it runs in the image: argon2 and msgpackr-extract load
their prebuilt addons through node-gyp-build, and the final stage has no toolchain. Both dependency stages
(`runtime-modules`, `worker-modules`) therefore run `runtime-deps.cjs prune` right after `focus`: it cuts the edges to
the names in `RUNTIME_PRUNE` (exported by `runtime-deps.cjs`; today only `node-gyp`) and removes every package that is
then unreachable from the explicit `--root` workspaces (`@rab/server`; `@rab/worker @rab/server` for the Worker tree),
keeping anything a runtime package also reaches. It removes nothing if a root is missing or if any kept package's code,
comments included, loads a package it would remove (the one tolerated hit: an install-time-only `bin` file loading a
`RUNTIME_PRUNE` name). The final stage's import scan (every compiled import still resolves), `--forbid node-gyp
tinyglobby` and the `container` check's native-addon smoke (argon2id hash and verify, msgpackr's native extractor, as
1000:1000 offline) prove the result on every build. An advisory in such a package is fixed by pruning it,
never by a register entry (section 5): add a name to `RUNTIME_PRUNE` only when nothing at runtime loads it.

## 11. Proving a gate still fails

`image_gate.py` runs locally against any image:

```bash
python3 packages/rab-docker/scripts/image-security/image_gate.py --mode release --results /tmp/r fs worker <image>
```

The H5 PR records one intentional, non-secret violation per gate, run against a throwaway local image. Repeat that
when you change a check. `tests/` covers the policy logic without Docker:

```bash
python3 -m unittest discover -s packages/rab-docker/scripts/image-security/tests
```
