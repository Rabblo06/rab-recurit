# OpenShip compatibility of the image Compose variant

> **Owner login (2026-11-04).** The root Worker launcher is retired. OpenShip stays **unsupported** for the owner-login deployment (M0 D11); see `OWNER-LOGIN-DEPLOYMENT.md` section 6 and `OWNER-LOGIN-ORACLE-VM-PLAN.md`.
>
> **O1 (one image, 2026-11-05).** The API and the Worker are one image whose default user is the non-root `node` (1000), so a platform that drops `user:` no longer runs the Worker as root. The other dropped keys (read-only root, capabilities, no-new-privileges, PID limits, tmpfs, init) still make OpenShip unsupported. The rows below describe the earlier two-image, launcher-based deployment.

> **Compose split (owner decisions 2026-12-19, 3.1-3.5; audit X14).** The bundled `db` and its data volume moved into
> `docker-compose.bundled-db.yml`, which `docker-compose.image.yml` and `docker-compose.production.yml` pull in with
> `include:`. OpenShip with your own database (e.g. Neon) imports **`docker-compose.external-db.yml`** instead: a standalone
> copy of `docker-compose.production.yml` with no `db`, no `include:` and no bundled-db volume or network. See §7.

Status: analysis from public source, 2026-11-03. Owner decision R5: verify every H6 restriction against OpenShip and
never drop a security setting silently. Nothing was deployed, imported or connected.

> **`depends_on`, one-shot services and `deploy.replicas` (re-checked 2026-11-18 from source, OpenShip main `1c455e4b`, release
> v1.0.1 `3d2c1eae`; read-only, nothing deployed).** Since v0.9.12 (commit `2aef5b84`) OpenShip honours `service_healthy`
> and `service_completed_successfully` (`packages/platform/src/engine/modules/deployments/dependency-readiness.ts`;
> gate in `.../deployments/compose/deploy.service.ts:2774-2834`). A dependency with a condition but no container fails the
> dependent ("Service "db-setup" skipped: Dependency "db" has no container for service_healthy", `deploy.service.ts:2785`),
> and its dependents are skipped in turn. `deploy.replicas` is not modelled at all (`compose-parser.ts:856-871`, `962-987`):
> `replicas: 0` still creates the container; the `db` service must be switched off in OpenShip. `restart: true` and
> `required: false` inside `depends_on` are ignored with a warning (`compose-parser.ts:646-649`). The wait for a
> `service_completed_successfully` / `service_healthy` dependency is `max(120 s, start_period + retries x (interval +
> timeout))` of the DEPENDENCY's health check (`deploy.service.ts:2789-2796`): 180 s for db-setup (no health check), 1125 s
> for rab-api (rab-worker's wait). Hence db-setup has no `depends_on` and waits for the database itself (wait-for-db),
> by default for 170 s, so it fails with its own line inside that 180 s window.
> The rows below about `depends_on` describe v0.9.8.

## 1. What was checked, and the gap

| Item | Value |
|---|---|
| Source | `github.com/oblien/openship` (Apache-2.0), read-only clone |
| Latest release | **v0.9.8**, tag commit `7865dd18c77915a509014216e71afa8399a0523e`, published 2026-11-02 09:57 UTC |
| HEAD of `main` | **`1d0cb17d86c65595d14e891c5ad777276b816c32`**, 2026-11-03 15:09 UTC (22 commits after v0.9.8) |
| Difference between the two in the files cited below | Only `packages/platform/src/engine/modules/deployments/compose/deploy.service.ts` changed (+16/−7). The compose parser, the container runtime, the resource limits, the stability watch, the interpolation and the import path are byte-identical. Line numbers below are the same in both unless two are given (v0.9.8 / HEAD). |
| **Deployed OpenShip version** | **BLOCKED.** The OpenShip connector is not authenticated in this session, so the version running the temporary deployment is unknown. To unblock: the owner authorises the connector or states the version; then repeat this check at that tag (`git diff <tag> v0.9.8 -- <the files cited below>`). |

## 2. How OpenShip runs a Compose file

OpenShip does **not** run `docker compose`. It parses the file itself
(`packages/platform/src/engine/lib/compose-parser.ts`) and creates every service container through the Docker Engine
API with its own `HostConfig` (`packages/adapters/src/runtime/docker.ts:6475-6521`, `createContainer`). A Compose key
that the parser does not translate never reaches Docker.

That `HostConfig` sets only `RestartPolicy`, `LogConfig`, the resource limits, GPU and shared-memory options,
`PortBindings`, `Binds`, `NetworkMode`, `ExtraHosts` and `PidMode` (`docker.ts:6499-6521`). It sets no `User`,
`ReadonlyRootfs`, `Tmpfs`, `CapDrop`, `CapAdd`, `SecurityOpt` or `PidsLimit`. OpenShip applies exactly those
hardening flags to its **own** helper container in the Swarm runtime (`packages/adapters/src/runtime/swarm/runtime.ts:710-714`),
never to a user's services.

Unmodelled keys are collected as "unsupported" (`compose-parser.ts:683-730` `UNSUPPORTED_SERVICE_KEYS`, `756-818`
`collectUnsupported`) and shown in the import wizard (`prepare.service.ts:1284-1287`). Only **blocking** entries refuse
the import (`prepare.service.ts:1310-1316`, `ComposeConfigurationError`). Every other entry is a warning, and the
service deploys without the key.

## 3. Key-by-key matrix (`docker-compose.image.yml`)

Legend: **HONOURED** = applied to the container; **DROPPED (warning)** = imported without the key, the wizard lists
it; **DROPPED (silent)** = imported without the key and not listed; **REJECTED** = the import is refused. The same
result holds at v0.9.8 and HEAD for every row.

| Key | Services | OpenShip result | Evidence (file:line) | Consequence |
|---|---|---|---|---|
| `image` (`repository@sha256:…`) | all | HONOURED | `compose-parser.ts:195-209` (interpolated); `docker.ts:6385-6409` (pulled before the old container is removed; a digest reference is re-inspected) | The digest is what runs. |
| `command` (argv) | all | HONOURED | `compose-parser.ts:518`, `adapters/src/runtime/compose-cmd.ts:11-17` | — |
| `entrypoint` | rab-api (`./api-prestart.sh`), rab-worker (`./worker-start.sh`), db-setup (`./db-setup.sh`), db (its certificate step) — DB-SETUP | HONOURED (source read; NOT re-verified on a running OpenShip) | `compose-parser.ts:604`, `compose-cmd.ts:31-35` | The scripts are PID 1 and exec tini. PR #125: rab-api / rab-worker never receive a database URL (`PG_DATABASE_URL: ""`), whatever the entrypoint. |
| One-shot `db-setup` (`restart: "no"`) and rab-api's `depends_on: db-setup: condition: service_completed_successfully` — PR #125 | db-setup, rab-api | **NOT VERIFIED** on OpenShip (the condition is discarded, row below; whether OpenShip runs a service that exits, and whether a dependency that exited 0 lets rab-api be created, is not known) | `compose-parser.ts:399-403` | The API does not rely on the condition: `api-prestart.sh` waits, bounded (120 s), for db-setup's target file and `crewflow_owner` password file, then refuses with a fixed message (exit 75); it never takes an admin path. If OpenShip never runs db-setup, the API does not start (fail closed). |
| `environment`, `${VAR:?}`, `${VAR:-default}` | all | HONOURED; a missing required variable is listed for the operator to fill, not refused | `compose-parser.ts:405-430`, `packages/core/src/compose-interpolation.ts:341-370`, `prepare.service.ts:1280-1283` | An empty digest would be prompted for, not rejected. |
| YAML anchors / merge keys | — (not used) | HONOURED | `compose-parser.ts:167-171` | — |
| `ports` with a host IP | rab-api | HONOURED (an unpinned port defaults to loopback) | `docker.ts:666-705` | `${CREWFLOW_API_BIND}` is applied. |
| `volumes`: named volume, read-only bind | rab-redis; db (`crewflow-db-data`, `crewflow-db-ca`); db-setup (`crewflow-db-ca` read-only, `crewflow-db-target`); rab-api / rab-worker (`crewflow-db-ca`, `crewflow-db-target`, read-only) — DB-SETUP | HONOURED for a named volume (source read); a named volume SHARED between services is NOT VERIFIED on OpenShip | `compose-parser.ts:495-509` | If OpenShip did not share `crewflow-db-ca`, the app would not find the bundled db's CA and refuse to connect (verify-full); if it did not share `crewflow-db-target`, the API would wait 120 s for the target file and the password file and refuse (exit 75): fail closed. |
| `volumes`: `type: tmpfs` (long form) | rab-api (`/tmp`, `docker-compose.image.yml` only) | **REJECTED** (blocking) | `packages/core/src/compose-spec.ts:240-255`; enforced at `prepare.service.ts:1310-1316` and `modules/migration/migrate.service.ts:109` | **The variant cannot be imported** (§4). |
| `healthcheck` | rab-redis, rab-api, rab-worker | HONOURED | `compose-parser.ts:569-570`, `docker.ts:805-835`, `6377`, `6496` | — |
| `restart` (incl. `"no"`) | all | HONOURED | `compose-parser.ts:250-253`, `docker.ts:281-286`, `527-532` | — |
| `stop_grace_period` | rab-api, rab-worker | HONOURED (`StopTimeout`, whole seconds) | `compose-parser.ts:615-640`, `docker.ts:838-860`, `6378` | The drains are kept (rab-api 40 s since 2026-11-11, rab-worker 45 s). |
| `mem_limit`, `cpus` | rab-redis, rab-api, rab-worker | HONOURED (`Memory`, `NanoCpus`) | `compose-parser.ts:572`, `877-900`; `adapters/src/runtime/resource-limits.ts:29-48`; `docker.ts:6502` | — |
| `depends_on` with `condition:` | rab-api, rab-worker | **PARTIAL**: names only; `service_healthy` and `service_completed_successfully` are discarded without a warning; a dependency only has to be *running* | `compose-parser.ts:399-403` (`parseDependsOn` keeps the keys), `deploy.service.ts:290-306` / `293-309` ("Every service that must be RUNNING before this one is created"), `2732` / `2740` (a dependency that failed blocks its dependents) | rab-api could start while rab-migrate is still running. The application gates still hold: `api-prestart.sh` refuses pending migrations and the Worker refuses them too. |
| `env_file` | rab-api, rab-worker (`docker-compose.image.yml`: `database.env`, `runtime.env`), db-setup (`database.env` only) | **DROPPED (silent)**: not parsed and not in the unsupported list | `compose-parser.ts` (no `env_file` handling; table at `683-730` does not list it) | rab-api and rab-worker would start without their runtime settings (`APP_SECRET` among them) and refuse to boot, and db-setup without its TLS settings: fail closed, but not reported at import. `docker-compose.production.yml` uses per-service `environment` instead, which is honoured. |
| `profiles` | — (not used since PR 2 #124; the gates refuse any profiled service, the bundled db included) | DROPPED (warning): "every service in the file is imported" | `compose-parser.ts:729` | None today. A service behind a profile would be started on OpenShip. `compose-one-image.cjs` refuses an operations service or an `ops` profile coming back. |
| `user` | rab-api, rab-worker, rab-migrate | **DROPPED (warning)** | `compose-parser.ts:708`; no `User` at `docker.ts:6475-6521` | API: the image's `USER node` (1000) still applies. **Worker: the image's `USER root`** (`rab/Dockerfile.worker-bundle:103`) applies, which is what the launcher expects. |
| `read_only` | rab-api, rab-worker | **DROPPED (warning)** | `compose-parser.ts:715` | Writable root filesystem. |
| `tmpfs` (service key) | rab-worker | **DROPPED (warning)** | `compose-parser.ts:716` | No per-child tmpfs. The launcher's preflight needs its directories; the Worker would fail or run without the isolation. |
| `cap_drop` | rab-api, rab-worker | **DROPPED (warning)** | `compose-parser.ts:687` | Docker's default capability set (14 capabilities, including CHOWN, DAC_OVERRIDE, FOWNER, SETUID, SETGID, NET_RAW). |
| `cap_add` | rab-worker | DROPPED (warning) | `compose-parser.ts:686` | No effect on its own, because the defaults already include SETUID/SETGID/KILL. |
| `security_opt: no-new-privileges` | rab-api, rab-worker | **DROPPED (warning)** | `compose-parser.ts:690` | `NoNewPrivs=0`. |
| `pids_limit` | rab-api, rab-worker | **DROPPED (warning)** | `compose-parser.ts:699` | No PID/thread cap. |
| `name` (top level) | — | Not used; OpenShip names its own projects | — | — |
| `init` | — (not used since DB-SETUP: rab-worker's `worker-start.sh` execs tini itself; the gates refuse `init: true`) | — | — | — |
| top-level `networks` with `internal: true` | db, rab-api, rab-worker (`crewflow-db`) — DB-SETUP | NOT VERIFIED on OpenShip | — | If dropped, db sits on the project's default network: still unpublished, but reachable by every service of the project. |
| nested interpolation `${PG_DATABASE_URL:-postgresql://postgres:${PG_DATABASE_PASSWORD:?…}@db:5432/…}` | db-setup only (PR #125) — DB-SETUP | NOT VERIFIED on OpenShip's interpolator | — | Verify before relying on the default; otherwise enter `PG_DATABASE_URL` explicitly. If the interpolator mishandled it, db-setup would get a wrong URL and fail; rab-api / rab-worker (`PG_DATABASE_URL: ""`, a literal) still never receive a database URL. |
| `user` on db (`999:999`) | db — DB-SETUP | DROPPED (warning), as for every service | `compose-parser.ts:708` | db then starts as root: its entrypoint chowns its TLS directory and the image's docker-entrypoint.sh drops to `postgres`. NOT measured on OpenShip. |

**Summary.** At v0.9.8 and HEAD, OpenShip drops **seven of the H6 runtime security keys** (`user`, `read_only`, `tmpfs`,
`cap_drop`, `cap_add`, `security_opt`, `pids_limit`) with an import warning, drops the `depends_on` conditions and
`env_file` silently, and honours the image digest, command, healthchecks, restart policies, grace periods and
memory/CPU limits. No OpenShip setting or feature applies the dropped keys to a user's service (option (c) below).

## 4. How the variant behaves on OpenShip

1. **Import refused.** rab-api's `/tmp` in `docker-compose.image.yml` (16 MiB, mode 0555 on a root-owned tmpfs, so it adds no path the API can write) is a long-form `type: tmpfs` volume. It moved there in PR 2 #124 from the removed operations container, which had it since O3 removed rab-migrate. OpenShip classifies that as blocking
   ("would be created as a persistent volume on disk rather than in memory") and refuses the whole file with
   `ComposeConfigurationError`. This is deliberate: the file cannot be deployed there with its security keys silently
   dropped.
   - Not verified from source: whether a redeploy of a project that was already imported repeats this check. The
     check runs on the prepare/import path and the server-migration path (`prepare.service.ts:1310`,
     `migrate.service.ts:109`).
2. **Runtime refusal (fail closed), if the import guard were removed or OpenShip started modelling long-form tmpfs.**
   rab-api and rab-worker run with `CREWFLOW_RUNTIME_ISOLATION=enforce`:
   - API: `CapBnd` would not be 0, `NoNewPrivs=0`, a writable root and no PID limit. `api-prestart.sh` refuses to
     start (exit 64) and names each gap.
   - Worker: `CapBnd` would be Docker's default set instead of `00000000000000e0`, `NoNewPrivs=0`, a writable root,
     0 of 4 tmpfs mounts and no PID limit. The launcher refuses with a `BundleConfigError`.

   **Dependency:** this needs release images containing the H6 enforce mode (commit 09286aef, in this branch's base). An image built
   before it ignores the variable and starts with a WARNING line, which is the current production file's behaviour
   ("warn").
3. **The production file (`docker-compose.production.yml`, build-based until 2026-11-11 and image-based since — it now pulls `adhin007/adolphus@${CREWFLOW_IMAGE_TAG}` and never builds — default "warn") on OpenShip.** The same seven
   keys are dropped with warnings. The API and Worker start, and log one WARNING line naming each missing control.
   That is the documented H6 posture for the temporary deployment: it is reported, not refused. It is not changed
   here.

## 5. Options when a platform drops a security key

| Option | What it means | Assessment |
|---|---|---|
| (a) Enforce mode | `CREWFLOW_RUNTIME_ISOLATION=enforce`: the API and Worker refuse to start when any declared control is missing. | **The safe default; always on in this variant.** It turns a silent weakening into an outage that cannot be missed. It is not a deployment method: on OpenShip, nothing would run. |
| (b) Plain `docker compose` on a VM | Run `docker-compose.image.yml` with the Docker Compose CLI on a VM the operator controls. Compose applies every key. | **Recommended for staging and for the DigitalOcean production.** It matches the Infrastructure agent's topology A (one VM, self-hosted PostgreSQL 16, Redis, Caddy edge). Use a VM that OpenShip does not manage. Running a second, unmanaged stack on OpenShip's Oracle VM would compete with OpenShip's edge proxy for ports 80/443, and OpenShip does not know about the stack. |
| (c) An OpenShip feature or setting | A supported way to pass these keys. | **Not available** at v0.9.8 or HEAD. The keys are explicitly "not modeled", and the runtime has no per-service security settings. It would need an upstream change: the parser would have to map the keys and `docker.ts` would have to send them in `HostConfig`. |
| (d) Import guard | A long-form `type: tmpfs` mount, which OpenShip classifies as blocking. | **Included** (rab-api `/tmp` in `docker-compose.image.yml` since PR 2 #124; before that, the operations container's, and rab-migrate's until O3). It refuses the import before anything runs. It depends on OpenShip's current classification, which is why (a) stays as the runtime backstop. `staging/verify-image-compose.cjs` fails if the guard is missing. |

**Recommendation: (b) plain `docker compose` on a dedicated VM**, with (a) and (d) kept as safeguards (owner decision 25,
2026-11-21: DigitalOcean; the runbook and the override are `docs/deploy/DIGITALOCEAN.md` and
`digitalocean/docker-compose.digitalocean.yml`). Do not deploy
this variant through OpenShip. The temporary OpenShip deployment stays as it is: not redeployed, not migrated, and
no settings changed (R4).

## 5a. PDF rendering after P5 (PDF renderer migration)

Since P5 the Worker image contains no browser: PDFs are rendered by the native renderer (pure JavaScript, vendored
fonts) inside the jobs process. For OpenShip this removes every **PDF-specific** concern:

- no Chromium process tree, so `pids_limit` (DROPPED above) no longer has to budget for browser threads, and no browser
  process can outlive a job;
- no browser sandbox, seccomp profile, user namespace, `/dev/shm` sizing or setuid helper is needed, so there is no
  security key a platform could drop that weakens PDF rendering in particular;
- no system fonts, fontconfig cache or `CHROMIUM_*` / `PLAYWRIGHT_*` settings to carry over.

This does **not** make the variant deployable on OpenShip. Every row of the matrix in §3 and the behaviour in §4 are
unchanged: `user`, `read_only`, `tmpfs`, `cap_drop`, `security_opt` and `pids_limit` are still dropped, and in enforce
mode the API and the Worker still refuse to start without them. P5 removes Chromium from that list of problems; it does
not remove the list.

## 6. Re-checking a newer OpenShip

```bash
git clone --filter=blob:none https://github.com/oblien/openship.git && cd openship
git diff v0.9.8 <new-tag> -- packages/platform/src/engine/lib/compose-parser.ts packages/core/src/compose-spec.ts \
  packages/adapters/src/runtime/docker.ts packages/adapters/src/runtime/resource-limits.ts \
  packages/platform/src/engine/modules/deployments/prepare.service.ts \
  packages/platform/src/engine/modules/deployments/compose/deploy.service.ts
grep -n "UNSUPPORTED_SERVICE_KEYS" -A 50 packages/platform/src/engine/lib/compose-parser.ts
```

If `user`, `read_only`, `tmpfs`, `cap_drop`, `cap_add`, `security_opt` or `pids_limit` leaves the unsupported table, check
that `docker.ts` really sends the matching `HostConfig` field before relying on it. Repeat the runtime proof: the API's
and the launcher's "runtime isolation as declared" line must appear.

## 7. Compose split: which file OpenShip imports (owner decisions 2026-12-19, 3.1-3.5; audit X14)

Since the compose split, OpenShip with your own database (Neon on the temporary deployment) imports
**`packages/rab-docker/docker-compose.external-db.yml`**, not `docker-compose.production.yml`.

| Item | What it is | Why |
|---|---|---|
| `docker-compose.bundled-db.yml` | The bundled PostgreSQL `db` and its data volume `crewflow-db-data`, and nothing else. | 3.1: one definition of the bundled db, shared by the image and production files. |
| `include:` in `docker-compose.image.yml` and `docker-compose.production.yml` | Exactly `include:` / `  - docker-compose.bundled-db.yml` (the local file, short form, one entry). | 3.1. `scripts/compose-include.cjs` refuses an `include:` anywhere else, any other form (another file, `../`, an absolute path, a git or OCI source, the long form, a second entry), and an `include:` or any extra top-level key inside the included file. Compose resolves the path against the **project directory** (the first `-f` file's directory unless `--project-directory` says otherwise), so keep the two files side by side. |
| `docker-compose.external-db.yml` | A standalone copy of `docker-compose.production.yml` without the bundled db: no `include:`, no `db`, no `crewflow-db-data` / `crewflow-db-ca` volume and no mount of them, no internal `crewflow-db` network. `CREWFLOW_BUNDLED_DB` is the literal `'0'` on db-setup (and on db-harden, before H250 merged it into db-setup), and the bundled superuser URL (`CREWFLOW_BUNDLED_DB_ADMIN_URL`, the only user of `PG_DATABASE_PASSWORD`) is gone. Everything else is word for word production's (#430's Redis setup, the caches' defaults (`NOTIFICATION_UNREAD_CACHE_ENABLED` and the other four on since 1 Jan 2027), every pinned value). | 3.3 / 3.4 / X14. OpenShip parses compose files itself, drops `env_file` and does not document `include:` (owner: it ignores it), so the file must work on its own. `scripts/compose-external-db.cjs` derives it from production.yml and fails CI on any other difference (text and parsed YAML); it renders standalone in an empty project directory in CI. |
| `CREWFLOW_BUNDLED_DB=0` where the bundled db runs | The `db` entrypoint refuses it first (exit 64, before the password check, the lock and the volume): only exactly `1` (unset = `1`) runs the bundled db. | 3.2 (b). With plain Compose the db has 0 replicas when the switch is 0 and never starts; OpenShip ignores `deploy.replicas` (top of this file), so on the old file the db container would start and now refuses instead. The gates check that db's own `CREWFLOW_BUNDLED_DB` renders exactly its replica count. |

**On OpenShip with `docker-compose.external-db.yml`:**

- There is no `db` service, so the earlier "switch `db` off in OpenShip" step is no longer needed, and no
  `depends_on` points at a missing container.
- `PG_DATABASE_URL` must name your own database. If it is left on the default (host `db`), db-setup refuses at once
  (exit 64: `CREWFLOW_BUNDLED_DB=0 (your own database) but PG_DATABASE_URL still names the bundled host db`) and rab-api
  does not start: fail closed. `PG_DATABASE_PASSWORD` is not used by this file.
- `CREWFLOW_BUNDLED_DB` cannot be switched back on from the platform's variables: it is a literal in the file.
- Everything in §3 and §4 about the dropped security keys still applies (the same services and keys as production).
- NOT VERIFIED on a running OpenShip: how it re-scans a project whose compose file path changes (W10 step 1 below).

**Caution before the switch.** Redeploying the temporary OpenShip project from `docker-compose.production.yml` after this
change is not equivalent to before: OpenShip ignores `include:`, so the bundled `db` would be missing from the import,
and a `db` container started with `CREWFLOW_BUNDLED_DB=0` refuses to run. Switch the path first (W10).

**Owner step (3.5 / W10), in this order.** Nothing here was done by the change itself; OpenShip was not touched.

1. Confirm your OpenShip version and how it re-scans the compose file after the path changes.
2. Stop the `db` service, and back up its volume.
3. In OpenShip, set Compose file → Path to `packages/rab-docker/docker-compose.external-db.yml`, press Scan.
