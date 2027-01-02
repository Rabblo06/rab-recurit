# DigitalOcean + Cloudflare: production runbook

Owner decisions 24, 25, 26 and 53 (accepted 2026-11-21, `docs/DECISIONS-PENDING.md`): DigitalOcean Managed PostgreSQL in
London; the full hardened compose file under plain `docker compose`, `CREWFLOW_RUNTIME_ISOLATION=enforce`, Redis with a
password, a Cloudflare-only firewall; no standby node yet; managed daily backups + 7-day point-in-time restore + a weekly
restore drill.

**Status: prepared, not rehearsed.** Written 2026-11-21, refreshed 2026-12-07 against `main`. Nothing here has run on
DigitalOcean yet: no account, cluster, droplet, DNS record or certificate was created, and no credential was used. Lines
marked **to confirm** must be checked in the rehearsal (§4.10) before go-live. DigitalOcean is "expected to work" with
the setup flow (`OWNER-LOGIN-DEPLOYMENT.md` §4a), never tested.

This is the ONE owner runbook for the move. The repository root `docs/` folder is git-ignored by owner decision
(2026-10-09), so files cited from it (`docs/DECISIONS-PENDING.md`, `docs/DEPLOY-OWN-DATABASE.md`, a local
`docs/DEPLOY-DIGITALOCEAN.md` summary) exist only on the owner's machine; this file is the committed source of truth.
Names in angle brackets (`<your-domain>`, `<api-host>`, `<console-host>`, `<droplet-ip>`) are placeholders: no real host
name, address, e-mail or secret belongs in this file.

**Where to start:** §0 (what must be merged first), then §3 (what only you can do), §4 (the steps in order), and the
go-live checklist (§11). The current Neon / OpenShip / Vercel setup is a **temporary test deploy**: the default is a
fresh install (§4.13); carrying its data over is an option with a warning (§4.13a).

| File | What it is |
|---|---|
| `packages/rab-docker/docker-compose.image.yml` | The production stack (unchanged): every hardening key, isolation enforce, the Redis ACL |
| `packages/rab-docker/digitalocean/docker-compose.digitalocean.yml` | The DigitalOcean override: bundled db pinned off; fixed default subnet for the edge |
| `packages/rab-docker/digitalocean/env/compose.env.example` | compose.env with the DigitalOcean choices made (mode b, `doadmin`, port 25060, verify-full) |
| `packages/rab-docker/digitalocean/env/database.env.example` | the cluster CA path and the database name |
| `packages/rab-docker/digitalocean/env/runtime.env.digitalocean.example` | the DigitalOcean lines to set in a copy of `env/runtime.env.example` |
| `packages/rab-docker/digitalocean/env/redis-users.acl.example` | the Redis ACL with a password-protected `default` user |
| `packages/rab-docker/digitalocean/edge/Caddyfile.example` | the TLS edge on the droplet host (Origin CA, per-hostname Authenticated Origin Pulls with our own client CA, `strict_sni_host`) |
| `packages/rab-docker/digitalocean/verify-digitalocean.cjs` | the gate: templates, the rendered shape, and lints for the real env / ACL files |
| `packages/rab-docker/scripts/compose-owner-login.cjs` | the generic env-file lint (`--lint-env-file <compose, database or runtime> <file>`) |
| `packages/rab-docker/staging/verify-image-compose.cjs` | the generic `--environment` preflight (CA file rules, database settings) |
| `packages/rab-docker/rab/db-setup.sh` | the one-shot `db-setup` (creates `crewflow_owner`) and `db-harden` (`db-setup.sh harden`, removes CREATEROLE) services |

---

## 0. Before you start: what must be in the image

The first production deploy uses one approved image digest. These open PRs must be merged (and a release image built
from `main` and approved) first; none of them is part of this runbook's PR:

| PR | Why it is needed |
|---|---|
| this PR (#332) | the DigitalOcean override, env templates, edge template and the `verify-digitalocean.cjs` gate |
| #211 | refuses the old database setting names (decision step 2); merge only after 0.6.0 is deployed and you approve. **Not needed for the 2 January release** (owner decision 2026-12-30, with H208): the first release ships without it (§4.11) |
| #312 | the two load-test indexes (§7) |
| the refresh pool-deadlock fix | HIGH, from the load test (§7) |
| #313 | the restore drill and load-test evidence this runbook cites (`docs/hardening/RESTORE-DRILL.md`, `LOAD-TEST.md`); until it merges those two files are only on its branch |
| #355 (merged 2026-12-08) | the new web front end is on `main`; build the front from the approved `main` commit (§4.8a) |

Re-check this table against `main` on the day: a PR listed here may already be merged.

## 1. What runs where

```
 browser / phone ──HTTPS──► Cloudflare (DNS, proxy, TLS edge, Full (strict))
                                │  HTTPS + per-hostname Authenticated Origin Pulls (OUR client cert, mTLS)
                                ▼
 DigitalOcean lon1 ── Cloud Firewall: 80/443 from Cloudflare only, 22 from your IP only ──────────────────────────────
 │ Droplet (Basic 4 vCPU / 8 GB, Ubuntu 24.04 LTS)                                                                    │
 │   Caddy (host) :443 ──► 127.0.0.1:3000 ──► rab-api      ┐ docker compose, network 172.16.30.0/24                   │
 │                                            rab-worker    │ (rab-api sees Caddy as 172.16.30.1 = TRUSTED_PROXY_CIDRS) │
 │                                            rab-redis     │ ACL, password, never published                          │
 │                                            db-setup / db-harden (one-shot, the only holders of the admin URL)     │
 │                         VPC (private) │ TLS verify-full, port 25060                                                │
 │ Managed PostgreSQL 16, 2 GiB / 1 vCPU, trusted source = the droplet only, daily backups + 7-day PITR               │
 ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 Files: Cloudflare R2 (or Spaces lon1). Web front end: static build on Cloudflare (Workers static assets or Pages, §4.8a).
```

The droplet holds no database. Redis holds queued jobs (AOF), so the droplet's own daily backup still matters.

## 2. Monthly cost (list prices re-checked 2026-11-21; USD, before UK VAT)

| Item | Price | Source (checked 2026-11-21) |
|---|---|---|
| Droplet, Basic Regular 4 vCPU / 8 GiB | $48.00 | digitalocean.com/pricing/droplets |
| Droplet backups, daily (30 % of the droplet) | $14.40 | same page ("20 % weekly or 30 % daily") |
| Managed PostgreSQL, 2 GiB / 1 vCPU, single node (30-60 GiB storage, 7-day PITR) | $30.45 | digitalocean.com/pricing/managed-databases; PITR: docs …/postgresql/details/limits/ |
| Spaces (250 GiB + 1 TiB transfer), or Cloudflare R2 (10 GB free) | $5.00 (or $0) | digitalocean.com/pricing/spaces-object-storage |
| Cloudflare Free (DNS, proxy, Universal SSL, Origin CA, Authenticated Origin Pulls) | $0 | developers.cloudflare.com/ssl/edge-certificates/universal-ssl/; AOP "Free: Yes" (…/authenticated-origin-pull/; per-hostname has no separate row: **to confirm** on the Free plan) |
| **Total** | **$97.85, about $98** (about $93 with R2 instead of Spaces) | matches decision 24 |

**Two findings from the re-check that change item 24-26's assumptions (owner to note):**

1. **"Add a standby later for about $30" is no longer possible on a new Standard cluster.** DigitalOcean's PostgreSQL
   pricing page (last updated 2026-09-30): "Beginning 15 October 2026 for new accounts and 30 November 2026 for all
   accounts, new Standard Edition clusters … cannot use plans with more than 4 GiB of RAM or add standby or read-only
   nodes." A new account is affected already. High availability then means an **Advanced Edition** cluster, from
   **$130.00/month** (8 GiB / 2 vCPU primary; a standby bills at the primary's rate, so about $260/month with one standby).
   Decision 26 (b, "not yet") still stands, but its "+$30" no longer does: plan for Advanced Edition (or a restore-based
   recovery with the RTO that implies) when the first paying customer goes live.
2. **The 2 GiB plan has ONE vCPU; the load test's database had two and still saturated at the 2x spike.** At the 1.0x
   peak, with the fixes, the database used a median of about 120 % CPU (1.2 cores; `LOAD-TEST.md` "Resources"). The
   1-vCPU plan would likely be saturated at the modelled peak. The modelled peak is a synthetic estimate (decision 52:
   re-measure with real traffic), so starting on 2 GiB is reasonable, but resize to **4 GiB / 2 vCPU ($60.90; 97
   connections)** before a busy period or as soon as database CPU stays above 70 %. DigitalOcean resizes upward in place
   (a short reconnect).

Other prices: Managed PostgreSQL 1 GiB / 1 vCPU $15.15 (22 connections: the API refuses to start on it, §7); extra
database storage $0.215/GiB/month; Spaces overage $0.02/GiB stored, $0.01/GiB transferred.

## 3. What only you (the owner) can do

Agents never create accounts, hold credentials, or change DNS. These steps are yours:

1. **Accounts:** create the DigitalOcean account (turn on its 2FA, add a billing alert), and confirm the Cloudflare
   account that holds `<your-domain>` (its 2FA on). Create the DigitalOcean project "Crewflow", region London.
2. **Resources:** create the VPC, the database cluster, the droplet, the Cloud Firewall, and the bucket (§4.2-4.5).
3. **Secrets:** generate every password ON THE SERVER (`openssl rand -hex 32`), write them only into
   `/etc/crewflow/` (§4.7), and keep an offline copy in your password manager. Never paste one into chat, a ticket, a PR
   or a commit. The secrets are: the `doadmin` URL, the `crewflow_owner` password, `APP_SECRET`, the two Redis passwords,
   the SMTP/Resend key, the bucket key, the Cloudflare Origin CA private key.
4. **DNS and TLS:** the Cloudflare records, SSL mode, Origin CA certificate, and per-hostname Authenticated Origin Pulls
   with a client certificate you generate (its CA key kept offline) (§4.8-4.9).
5. **Two-factor:** there is no server-wide two-factor setting (owner rules R.1, 26 Dec 2026). Two-factor is optional for
   everyone, platform admins included; an organisation's "Require two-factor" switch (set in the app by its CEO or a
   platform admin) is the only requirement. Do not put any `AUTH_MFA_ENFORCE_*` or `PLATFORM_ADMIN_MFA_*` line in an env
   file: nothing reads them, and the API only logs a warning naming them.
6. **First admin:** receive the activation email, activate, enrol your authenticator (recommended, §4.12).
7. **Cutover:** decide fresh install (default) or carrying the test data (§4.13a, with its warning); switch the `api`
   record and the front end, then turn OpenShip / Vercel off and, once happy, delete the Neon project (§4.13).
8. **Weekly:** run (or watch) the restore drill and keep its record (§5.2).

## 4. Steps, in order

### 4.1 Account and project

- DigitalOcean: project "Crewflow" (environment Production), default region **LON1**. Account 2FA on. Team members only
  as needed; nobody else gets the database's Connection Details page.
- Cloudflare: the zone `<your-domain>` is active (Full setup, Cloudflare nameservers).

### 4.2 VPC

- Networking → VPC → Create: region **LON1**, name `crewflow-lon1`, default IP range (a 10.x /20). The droplet and the
  database go into this VPC so they talk over the private network.

### 4.3 Managed PostgreSQL (decision 24 a)

1. Databases → Create: **PostgreSQL 16** (the bundled db, the load test and the restore drill all ran 16; the image also
   supports 17 and 18), datacenter **LON1**, VPC `crewflow-lon1`, **Standard Edition, 2 GiB / 1 vCPU, single node**,
   name `crewflow-db`. Encryption at rest, daily backups and 7-day PITR are included.
2. **Users & Databases → Add database `crewflow`** (never use `defaultdb` for the app). Do NOT create `crewflow_owner`
   here: db-setup creates it with the password you generate (mode b).
3. **Overview → Connection Details:** choose **VPC network**, database `crewflow`, user `doadmin`, "Connection string".
   Note it for compose.env, change `sslmode=require` to `sslmode=verify-full`. The port must be **25060** (direct).
   Never use the pool port **25061** or a "Connection pool" (db-setup refuses a pooler; the DigitalOcean lint refuses the
   port by number; #258 stays parked, decision 14).
4. **Download CA certificate** (Standard Edition provides it) → later `/etc/crewflow/secrets/do-pg-ca.crt` on the droplet
   (§4.7b "The database CA certificate").
5. **Settings → Trusted sources:** after the droplet exists, add **only the droplet** (by name). Remove any "all IPv4"
   entry. This is decision 25.4's "database reachable from the server only".
6. **Settings → Maintenance window:** a quiet hour (e.g. Sunday 03:00 UTC).
7. Optional belt and braces for the load test's JIT finding (§7): if the cluster's advanced configuration offers `jit`,
   set it off. **To confirm** it exists on Standard Edition. This is cluster configuration, not SQL, and does not touch
   the posture goldens (never use `ALTER ROLE ... SET jit`, which the semantic-posture boot gate refuses).
8. **To confirm in the rehearsal:** that verify-full succeeds against the **private** host name. If DigitalOcean's
   certificate does not cover it, db-setup refuses (fail closed); use the public host name instead, still with trusted
   sources limited to the droplet.

### 4.3a Database roles: what gets created, by whom (you create none of them by hand)

The image runs the **owner-login architecture** (owner decision 2026-11-04; `OWNER-LOGIN-DEPLOYMENT.md`, opening
section and §1). You do not run `CREATE ROLE` on DigitalOcean. You give the one-shot `db-setup` service the cluster's
admin URL (`doadmin`, compose.env `PG_ADMIN_URL`, "mode b"), and the tooling does the rest:

| Role | Created by | Shape after a good first deploy | Used for |
|---|---|---|---|
| `doadmin` | DigitalOcean | the provider admin | ONLY the one-shot `db-setup` and `db-harden` (compose pins `PG_ADMIN_URL` to `""` on rab-api and rab-worker; their entrypoints refuse any value) |
| `crewflow_owner` | `db-setup` (`rab/db-setup.sh`, mode b) with the password you put in compose.env `PG_DATABASE_APP_PASSWORD` | `LOGIN NOSUPERUSER NOBYPASSRLS NOREPLICATION NOCREATEDB`, INHERIT; CREATEROLE **removed** by `db-harden` once every migration of the image is applied | the ONE runtime login of rab-api and rab-worker, and the login that runs the migrations (the migrator). It owns the schema |
| `rab_owner`, `rab_app`, `rab_secure_owner` | the migrate child's bootstrap, as `crewflow_owner` (`scripts/migrate/owner-login/bootstrap.ts`) | `NOLOGIN NOBYPASSRLS`; `crewflow_owner` is a member (INHERIT, SET) | schema roles: object owners. `rab_secure_owner` owns the pre-auth tables and their SECURITY DEFINER functions |
| `crewflow`, `crewflow_app` | the same bootstrap | `NOBYPASSRLS`, made `NOLOGIN` with no password at the end of a fresh install (`legacy-logins.ts`, BC-17) | schema roles (grantees, SET ROLE targets). No longer runtime logins |
| `crewflow_worker` | the same bootstrap (through a throwaway role, so it has zero members) | `LOGIN` kept, **no password**, `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION`, member of `crewflow_app` | schema role the worker-dispatch definers check. Nothing logs in with it (it has no password) |

Notes:
- **This differs from the older "separated" model** (a `crewflow` migrator login, a `crewflow_app` runtime login, a
  `crewflow_worker` login) that parts of `CLAUDE.md` still describe. That model is retired for new installs; do not
  create those logins with passwords on DigitalOcean. A database still on the separated model moves with
  `postgres-init/owner-login/transition-from-separated.sql` (only relevant to §4.13a).
- **What owner-login means for RLS** (accepted by you as PT-01; read `OWNER-LOGIN-DEPLOYMENT.md` §1 before go-live):
  `crewflow_owner` is NOBYPASSRLS and the tenant tables FORCE RLS, but a schema-owning login is exempt from RLS on the
  tables that do not FORCE it and can change policies. Container isolation does not limit what the database login can
  do. The compensating controls (§1 there: off-host audit sink, private network plus verify-full, PITR, a tested
  restore) are the reason for §4.3 step 5, §5 and Q2.
- **One Crewflow deployment per cluster:** roles are cluster-wide, so a second deployment on the same cluster would share
  `crewflow_owner`. Restore drills therefore restore into a NEW cluster (§5.2).
- If DigitalOcean refuses the pre-hashed password form, db-setup has a documented plain-text fallback over verified TLS
  (**to confirm** in the rehearsal, §4.10 step 3).

Read-only check after the first deploy (as `doadmin`, e.g. from the cluster's console; it changes nothing):

```sql
SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
  FROM pg_roles
 WHERE rolname IN ('crewflow_owner','rab_owner','rab_app','rab_secure_owner','crewflow','crewflow_app','crewflow_worker')
 ORDER BY rolname;
```

Expected: `rolbypassrls`, `rolsuper`, `rolcreatedb`, `rolreplication` false on every row; `rolcreaterole` false on every
row (true on `crewflow_owner` only until `db-harden` has finished); `rolcanlogin` true only for `crewflow_owner` and
`crewflow_worker`. Anything else: stop and do not go live.

### 4.4 Droplet

1. Droplets → Create: **LON1**, VPC `crewflow-lon1`, **Ubuntu 24.04 LTS x64**, **Basic, Regular, 4 vCPU / 8 GiB**,
   **SSH key only** (no password), **daily backups ON**, monitoring ON, hostname `crewflow-prod-1`.
2. Host hardening (as root once, then never as root again):
   - a sudo user with your SSH key; `PermitRootLogin no`, `PasswordAuthentication no` in sshd; restart sshd;
   - `apt install unattended-upgrades` (security updates on);
   - timezone UTC; NTP on (the default).
3. **Docker Engine 28 or later + Compose plugin v2.24 or later** from Docker's own apt repository. Engine 28 is required:
   before it, a port published on `127.0.0.1` could still be reached by another host on the same network by routing
   packets for `127.0.0.1` at the droplet (Engine 28 drops them), which would let a neighbour in the VPC reach rab-api
   around Caddy. Compose 2.24 is needed for `env_file: required` and `depends_on: restart`. Check with
   `docker version --format '{{.Server.Version}}'`. Add nobody to the `docker` group (it is root-equivalent): use `sudo`.
4. **Caddy 2.8+** from the official Caddy apt repository (§4.9).
5. **Node.js 24** (only for the lints; nothing of the app runs on the host): the official binary or NodeSource.
6. The release checkout, read-only, at the approved commit:
   `sudo git clone https://github.com/Rabblo06/rab-recurit /opt/crewflow/release && cd /opt/crewflow/release && sudo git checkout <release-commit>`.
   Only the compose files and the gate scripts are used from it; the app runs from the image digest.

### 4.5 Cloud Firewall (decision 25.4)

Networking → Firewalls → Create `crewflow-prod`, apply to the droplet:

| Direction | Protocol / port | Sources / destinations |
|---|---|---|
| Inbound | TCP 443 | Cloudflare IPv4 + IPv6 ranges (below) |
| Inbound | TCP 80 | the same Cloudflare ranges (Caddy answers only with a redirect; you may leave 80 closed, see note) |
| Inbound | TCP 22 | **your own public IP /32 only** |
| Inbound | everything else | none (UDP 443 / HTTP/3 stays closed) |
| Outbound | all TCP/UDP | all (image pulls, the SMTP relay on its non-blocked port (§4.7a), R2, the database over the VPC, apt, NTP) |

Cloudflare ranges, snapshot 2026-11-21 (always re-copy from https://www.cloudflare.com/ips-v4 and
https://www.cloudflare.com/ips-v6 on the day):
IPv4 `173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20
188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22`;
IPv6 `2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32`.

- Note on port 80: with Cloudflare's "Always Use HTTPS" nothing legitimate reaches the origin on 80. Decision 25.4 says
  80/443; closing 80 is stricter and loses nothing. Your choice; the Caddyfile handles both.
- Docker publishes rab-api on **127.0.0.1 only**, so the firewall is the second fence, not the first. Never change
  `CREWFLOW_API_BIND`.
- When your home IP changes, update the SSH rule (or use the DigitalOcean web console).
- Re-check the Cloudflare ranges monthly (§8). A missing new range only refuses some Cloudflare traffic; it never lets
  anyone else in.

### 4.6 Redis password (decision 25.3)

Redis runs in compose (Managed Valkey is not needed, decision 24 notes). On the droplet:

```sh
sudo install -d -m 0700 -o root -g root /etc/crewflow /etc/crewflow/secrets
APP_PW="$(openssl rand -hex 32)"      # goes into REDIS_URL (runtime.env)
DEF_PW="$(openssl rand -hex 32)"      # the default user's password: hashed below, then thrown away
APP_HASH="$(printf %s "$APP_PW" | sha256sum | cut -d' ' -f1)"
DEF_HASH="$(printf %s "$DEF_PW" | sha256sum | cut -d' ' -f1)"
unset DEF_PW
```

Copy `digitalocean/env/redis-users.acl.example` to `/etc/crewflow/secrets/redis-users.acl` (root:root 0644: the Redis
container's uid 999 must read it), put `$DEF_HASH` in the `default` line and `$APP_HASH` in the `crewflow` line, then
`unset DEF_HASH APP_HASH`.

Write `$APP_PW` straight into runtime.env, never onto the screen, into a file you later copy around, or into a command
argument (`printf` is a shell builtin, so the password is not in the process list; `tee` gets only the file name). This
creates runtime.env from the generic template now; §4.7 then replaces the generic lines with the DigitalOcean ones and
keeps this `REDIS_URL` line:

```sh
R=/opt/crewflow/release/packages/rab-docker
sudo install -m 0600 -o root -g root $R/env/runtime.env.example /etc/crewflow/secrets/runtime.env
sudo sed -i '/^REDIS_URL=/d' /etc/crewflow/secrets/runtime.env
printf 'REDIS_URL=redis://crewflow:%s@rab-redis:6379\n' "$APP_PW" | sudo tee -a /etc/crewflow/secrets/runtime.env >/dev/null
unset APP_PW
```

Why the `default` user is ON with a password, not OFF: decision 25.3, and the 2026-11-02 finding that a `default` user
without command permissions makes Redis 7.4 silently drop BullMQ data replayed from the AOF on restart. The `default`
user gets exactly the app user's permissions (what replay needs, nothing more) and a password nobody uses. Lint it:

```sh
sudo node /opt/crewflow/release/packages/rab-docker/digitalocean/verify-digitalocean.cjs --lint-acl /etc/crewflow/secrets/redis-users.acl
```

### 4.7 The env files (secrets stay on the server)

| File | From | Mode |
|---|---|---|
| `/etc/crewflow/compose.env` | `digitalocean/env/compose.env.example` | root:root 0600 |
| `/etc/crewflow/secrets/do-pg-ca.crt` | the cluster's "Download CA certificate" (§4.7b) | root:root 0644 |
| `/etc/crewflow/secrets/database.env` | `digitalocean/env/database.env.example` | root:root 0600 |
| `/etc/crewflow/secrets/runtime.env` | created in §4.6 from `env/runtime.env.example` (with `REDIS_URL` already written); then **replace** each generic line with its line from `digitalocean/env/runtime.env.digitalocean.example` (and add the DigitalOcean-only ones), except `REDIS_URL`. Never leave both: the lint refuses a key set more than once | root:root 0600 |
| `/etc/crewflow/secrets/redis-users.acl` | §4.6 | root:root 0644 |

- compose.env: the `doadmin` URL (VPC host, `/crewflow`, port 25060, `sslmode=verify-full`), `PG_DATABASE_APP_PASSWORD`
  (`openssl rand -hex 32`), the same host/port/database in `PG_DATABASE_HOST` / `_PORT` / `_NAME`,
  `CREWFLOW_BUNDLED_DB=0`, the image digest, the Redis image digest.
- database.env: a deployment id (`uuidgen`). The app treats it as optional (BC-11); this runbook sets it, because the
  restore drill (§5.2) relies on it so that a restored copy can never pass as production. database.env does **not** name
  the CA: the override commits it (§4.7b).
- runtime.env: `APP_SECRET` (`openssl rand -hex 48`), `REDIS_URL` (already written in §4.6; do not retype it),
  the https URLs, email, the bucket (a key scoped to that one bucket),
  `CREWFLOW_AUDIT_SINK=stdout`. No two-factor setting (owner rules R.1). **Delete** the generic
  `TRUSTED_PROXY_CIDRS=<edge-proxy-cidr>` line: the DigitalOcean override commits `TRUSTED_PROXY_CIDRS=172.16.30.1/32` on
  rab-api and rab-worker (owner H45, 2026-12-26), and the lint refuses any other value.
- **Workspace host routing (option B).** `WORKSPACE_BASE_DOMAIN=<your-domain>` and
  `WORKSPACE_HOST_ROUTING_ENABLED=true` are accepted runtime.env values. `WORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED`, the
  third part of option B as set on OpenShip on 2026-11-20, is **refused by the env-file lint** (it is on the "separate
  owner approval" list in `compose-owner-login.cjs`). This runbook does not relax that; see open question Q1 (§10).
- **Which origins may act on a workspace address (BUG-002).** On `https://<label>.<your-domain>` a cookie-authenticated
  change (and a cookie refresh, logout or OAuth handoff) is accepted only from that workspace's own origin or from an
  origin listed in `CORS_ORIGINS`. `ACCOUNTS_URL` on its own is not enough: if the accounts page ever has to act on a
  workspace address, list its origin in `CORS_ORIGINS` too. Without that it is refused (403), which fails safe.

Lint every file (names and reasons only, never a value):

```sh
R=/opt/crewflow/release/packages/rab-docker
for k in compose database runtime; do
  f=/etc/crewflow/$([ $k = compose ] && echo compose.env || echo secrets/$k.env)
  sudo node $R/scripts/compose-owner-login.cjs --lint-env-file $k "$f"
  sudo node $R/digitalocean/verify-digitalocean.cjs --lint-env-file $k "$f"
done
```

### 4.7b The database CA certificate (owner A13, 2026-12-26)

The DigitalOcean override commits `PG_SSL_CA_CERT_PATH=/run/secrets/do-pg-ca.crt` on db-setup, db-harden, rab-api and
rab-worker and mounts `${CREWFLOW_SECRETS_DIR}/do-pg-ca.crt` there read-only; `sslmode=verify-full` checks the
cluster's certificate against it. You only place the file:

```sh
sudo install -o root -g root -m 0644 ~/ca-certificate.crt /etc/crewflow/secrets/do-pg-ca.crt   # the downloaded file
```

- Do **not** set `CREWFLOW_PG_CA_FILE` (compose.env), `PG_SSL_CA_CERT_PATH` or `PG_SSL_CA_CERT` (database.env): the lints
  refuse them. `--environment` checks the file is readable, holds only CA certificates and no private key.
- A missing file fails closed: Docker creates an empty directory at that path, the CA read fails and db-setup refuses.
- **Upgrading a server set up before 2026-12-26** (the CA was `/etc/crewflow/do-pg-ca.crt`, named by
  `CREWFLOW_PG_CA_FILE`):

  ```sh
  sudo install -o root -g root -m 0644 /etc/crewflow/do-pg-ca.crt /etc/crewflow/secrets/do-pg-ca.crt
  sudo sed -i '/^CREWFLOW_PG_CA_FILE=/d' /etc/crewflow/compose.env
  sudo sed -i '/^PG_SSL_CA_CERT_PATH=/d' /etc/crewflow/secrets/database.env
  sudo sed -i '/^TRUSTED_PROXY_CIDRS=/d' /etc/crewflow/secrets/runtime.env
  ```

  then run `sudo node /opt/crewflow/release/packages/rab-docker/digitalocean/verify-digitalocean.cjs --environment --env-file /etc/crewflow/compose.env --caddyfile /etc/caddy/Caddyfile` (§4.10) before the next deploy.

### 4.7a Environment variable NAMES, per service (values only ever on the server)

rab-api and rab-worker read the **same** `database.env` and `runtime.env` (compose `env_file`), so every runtime.env
name below reaches both. The Worker is the service that **dispatches email** (the API only queues it), so the email
settings must be right in runtime.env or the Worker sends nothing (activation, invitations, password resets).

| File | Read by | Names |
|---|---|---|
| compose.env (interpolation) | db-setup, db-harden (admin URL); compose builds the `crewflow_owner` URL for rab-api / rab-worker from the others | `CREWFLOW_BUNDLED_DB` (=0), `PG_ADMIN_URL`, `PG_DATABASE_APP_PASSWORD`, `PG_DATABASE_HOST`, `PG_DATABASE_PORT`, `PG_DATABASE_NAME`, `CREWFLOW_IMAGE_TAG`, `CREWFLOW_REDIS_IMAGE`, `CREWFLOW_SECRETS_DIR`, `CREWFLOW_API_BIND`, `CREWFLOW_API_HOST_PORT`, the `CREWFLOW_*_MEM_LIMIT` / `_CPUS` / `CREWFLOW_REDIS_MAXMEMORY` limits; one deploy only: `CREWFLOW_ROTATE_APP_PASSWORD` |
| database.env | db-setup, db-harden, rab-api, rab-worker | `PG_EXPECTED_DATABASE_NAME`, optional `CREWFLOW_DEPLOYMENT_ENVIRONMENT`, `CREWFLOW_DEPLOYMENT_ID` |
| runtime.env: secrets and URLs | rab-api, rab-worker | `APP_SECRET` (optional keyrings: `APP_ENCRYPTION_KEYRING`, `APP_ENCRYPTION_ACTIVE_KID`, `APP_JWT_SIGNING_KEYRING`, `APP_JWT_ACTIVE_KID`), `APP_URL`, `ACCOUNTS_URL`, `CORS_ORIGINS` |
| runtime.env: database budget | rab-api, rab-worker | `PG_POOL_MAX_CONNECTIONS`, `PG_EXPECTED_API_POOL_MAX`, `PG_EXPECTED_API_INSTANCES`, `PG_EXPECTED_WORKER_INSTANCES`, `PG_EXPECTED_WORKER_POOL_MAX` |
| runtime.env: Redis | rab-api, rab-worker | `REDIS_URL` |
| runtime.env: email (**the Worker sends**) | rab-api, rab-worker | `EMAIL_DRIVER=SMTP`, `EMAIL_SMTP_HOST`, `EMAIL_SMTP_PORT`, `EMAIL_SMTP_USER`, `EMAIL_SMTP_PASSWORD`, `EMAIL_FROM_ADDRESS`; optional `EMAIL_REPLY_TO`. Leave `EMAIL_SMTP_NO_TLS` unset (false). (Alternative: `EMAIL_DRIVER=RESEND` with `RESEND_API_KEY`.) |
| runtime.env: object storage (Cloudflare R2) | rab-api, rab-worker | `S3_BUCKET`, `S3_REGION` (`auto` for R2), `S3_ENDPOINT` (the account's R2 S3 endpoint), `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (an R2 API token scoped to that one bucket). `STORAGE_DRIVER=S3` is committed in compose, not set here |
| runtime.env: two-factor | rab-api, rab-worker | none. Owner rules R.1 retired the server-wide switches; the per-organisation "Require two-factor" switch lives in the app |
| runtime.env: audit and workspace hosts | rab-api, rab-worker | `CREWFLOW_AUDIT_SINK=stdout`; option B: `WORKSPACE_BASE_DOMAIN`, `WORKSPACE_HOST_ROUTING_ENABLED` |
| runtime.env: optional | as named | `SENTRY_DSN`, `CREWFLOW_STARTUP_FAILURE_DELAY_SECONDS` (rab-api), `CREWFLOW_WORKER_WATCHDOG_STALE_SECONDS` (rab-worker) |

Committed in the compose file, never set by you (the lints refuse them in env files): `PG_SSL_CA_CERT_PATH` (all four
services, §4.7b), `TRUSTED_PROXY_CIDRS=172.16.30.1/32` (rab-api / rab-worker), `PG_DATABASE_URL` and
`PG_ADMIN_URL` on rab-api / rab-worker (pinned), `NODE_ENV=production`, `STORAGE_DRIVER=S3`,
`CREWFLOW_RUNTIME_ISOLATION=enforce`, `AI_ENABLED` (compose.env only, keep it unset = off), the notification and Phase D
worker switches. The production refusals (`env.validation.ts`, `security-audit-sink.ts`): the API and the Worker refuse to boot unless
`EMAIL_DRIVER` is SMTP or RESEND, storage is S3, the URLs are https and not localhost, `CORS_ORIGINS` is https only and
`TRUSTED_PROXY_CIDRS` is set and narrow, and `CREWFLOW_AUDIT_SINK=stdout`.

**Security events reach the log shipper even when Redis fails.** Live events go through the audit queue (Redis). On
top of that, the database keeps a "to ship" list: every security audit row and every pre-sign-in failed login writes
a row into `core.audit_ship_pending` in the same transaction, and the live consumer deletes it once stdout accepted the
event. In each maintenance slot (hh:00 and hh:30 UTC by default) the Worker ships, from PostgreSQL, whatever is still
pending and at least 5 minutes old, and deletes it only after stdout accepted it. A row whose live event was refused or
lost (Redis full or down) therefore still reaches stdout, at the next slot. The re-shipped line has the same
`auditLogId` / `loginHistoryId` as the live line and says `"reshipped": true`, so set your log store to dedupe by that
id (or accept the occasional duplicate). The Worker logs `ALERT audit ship` when the oldest pending event is over 2 hours
old or an event cannot be shipped. Nothing to configure. With `CREWFLOW_AUDIT_SINK=none` (development only) nothing is
shipped and pending rows older than 24 hours are cleared.

**SMTP from a droplet: DigitalOcean blocks outbound ports 25, 465 and 587 on all droplets** (DigitalOcean docs, "Why is
SMTP blocked?" and "Droplet limits"). With `EMAIL_DRIVER=SMTP`, set `EMAIL_SMTP_PORT` to a port your relay offers that
is not blocked (many relays offer 2525; the DigitalOcean template sets `EMAIL_SMTP_PORT=2525`, check that your relay
offers it), or ask DigitalOcean support to lift the block, or use `EMAIL_DRIVER=RESEND` (HTTPS). The runtime lint
(`verify-digitalocean.cjs --lint-env-file runtime`) refuses ports 25, 465 and 587, an unset port with the SMTP driver (the
API's default is 587), and `EMAIL_SMTP_NO_TLS=true`. Since SMTP-TLS-01 (#373) the driver uses implicit TLS only on port
465 and **requires** STARTTLS on every other port (2525 included): a relay that does not offer it is refused, never used
in clear text. rab-api and rab-worker also refuse to boot in production with `EMAIL_SMTP_NO_TLS=true` (Q5, §10). Check
that your relay offers STARTTLS on the port you choose. **To confirm in the rehearsal:** the activation email of §4.12
arrives.

**The admin panel's "test SMTP" action** (`POST /rest/v1/admin/config/smtp/test`) needs a recent step-up
(`platform.smtp_config.test`) and the SMTP password typed in every time: it never uses a stored password. It tests the
values you type, not the `EMAIL_SMTP_*` settings the Worker sends with; to test those, send a real email (§4.10 step 9).

### 4.8 Cloudflare DNS

| Type | Name | Content | Proxy |
|---|---|---|---|
| A | `api` | the droplet's public IPv4 | **Proxied** (orange cloud) |
| AAAA | `api` | the droplet's IPv6 (only if you enabled IPv6 on the droplet) | Proxied |
| (wildcard) | `*` | where the **front end** serves workspace hosts (`<label>.<your-domain>`) | Proxied |

- The explicit `api` record always wins over `*` in DNS. If the front end uses a wildcard **Workers route**
  (`*.<your-domain>/*`), add an exclusion route `api.<your-domain>/*` with no Worker, so API traffic
  never reaches the front end. Reserved labels (`api`, `www`, `admin`, `app`, ...; `@rab/shared` RESERVED_SUBDOMAINS)
  are never workspaces.
- Universal SSL (free) covers the apex and first-level names (`api.` and `<label>.`), so the wildcard needs no paid
  certificate. A deeper name (`x.y.<your-domain>`) would not be covered.
- Before the cutover (§4.13) the `api` record still points where it points today; you switch it last.

### 4.8b Workspace addresses for the hand-over (BUG-002, owner plan H17): text only, do it only when the owner says so

The owner's plan (H17). Nothing here is done by an agent; the owner checks the dashboard and confirms each step.
- **Zone:** `rabworkspaceteams.co.uk`, Full setup (Cloudflare nameservers), active.
- **Workspace hosts:** `<workspace>.rabworkspaceteams.co.uk`, one first-level label per workspace (the workspace
  subdomain). Reserved labels (`api`, `www`, `platform`, `crewflow-…`, `xn--…`, the `core.reserved_host_label` list) are
  never workspaces (BUG-016).
- **Dashboard steps** (Cloudflare dashboard → the `rabworkspaceteams.co.uk` zone):
  1. DNS → Records → Add record: type as your front-end host needs (CNAME to the front end's hostname, or A/AAAA),
     **Name `*`**, **Proxy status Proxied** (orange cloud). Save. An explicit record (for example `api`) always wins over `*`.
  2. SSL/TLS → Overview: mode **Full (strict)** (same as §4.9). SSL/TLS → Edge Certificates: check that the Universal
     certificate lists `rabworkspaceteams.co.uk, *.rabworkspaceteams.co.uk` and is Active.
  3. Workers Routes (Workers & Pages → your Worker → Settings → Domains & Routes, or the zone's Workers Routes page):
     add route **`*.rabworkspaceteams.co.uk/rest/v1/*`** to the Worker that forwards API calls to the API origin
     (`api.<your-domain>`), so each workspace host's `/rest/v1/*` is same-origin for its host-only cookies. Keep the
     front end's own route for the rest of the path space. Check in the route list that `/rest/v1/*` is the more
     specific pattern.
  4. Check from a browser: `https://<an existing workspace>.rabworkspaceteams.co.uk/` serves the web console with a
     valid certificate, and `https://<that host>/rest/v1/public/workspace-host` answers JSON from the API.
- **Certificate cost: $0.** Universal SSL (Free plan) covers the apex and first-level subdomains, so it covers
  `*.rabworkspaceteams.co.uk` (Cloudflare docs: SSL/TLS → Universal SSL → Limitations, "Hostname coverage"). Only a
  deeper name (`a.b.rabworkspaceteams.co.uk`) would need Advanced Certificate Manager (paid) or Total TLS; Crewflow never
  creates one. A certificate is served only for **Proxied** records.
- **The three switches stay off** until the owner approves the L1b gate change drafted in the BUG-002 PR:
  `WORKSPACE_HOST_ROUTING_ENABLED`, `WORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED` (still refused by the env-file lint, §4.7)
  and `AUTH_LOGIN_HANDOFF_ENABLED`. The DNS and certificate steps above can be done earlier: with the switches off, a
  workspace host serves the console but signs nobody in through a hand-over.

### 4.8a Web front end (`rab-front`): build and hosting

The web console is a static Vite build; it holds no secret and talks to the API over HTTPS with cookies
(`withCredentials`). Build it from the approved `main` commit (the new web UI, #355, is on `main` since 2026-12-08), on your machine or in CI,
never on the droplet:

```sh
corepack enable && yarn install --immutable && npx nx build rab-front
# output: dist/packages/rab-front  (vite.config.ts outDir)
```

- **Build-time setting (the only one):** leave `VITE_API_URL` unset, or set `VITE_API_URL=/rest/v1`. A production
  build then calls the API on the console's own address (`/rest/v1`, `src/shared/lib/api-base-url.ts`). The edge Worker
  (`packages/rab-edge`) forwards those calls to the API host, so the session cookies stay first-party (BUG-001). The build
  refuses any other value (`packages/rab-front/production-api-url.ts`, run by `vite.config.ts`). An absolute
  `https://<api-host>/rest/v1` is accepted only for the owner-approved cross-site rollback, and only together with
  `CREWFLOW_CROSS_SITE_API_ROLLBACK_UNSAFE=<written reason>` in the build environment. The reason must be at least 20
  characters after trimming spaces (`ROLLBACK_REASON_MIN_LENGTH` in `production-api-url.ts`); a shorter one fails the build
  as if it were unset. It is not a secret.
- **Where it is hosted: Cloudflare**, in the same zone. Today (temporary test deploy) it is on Vercel
  (`packages/rab-front/vercel.json`). Two Cloudflare options:
  - **Workers static assets (recommended if you use workspace host names, option B):** a Worker serving
    `dist/packages/rab-front` with SPA fallback (`assets.not_found_handling = "single-page-application"`), on a custom
    domain for `<console-host>` and a wildcard route `*.<your-domain>/*` for workspace hosts, plus the
    `api.<your-domain>/*` exclusion of §4.8. The committed Worker is `packages/rab-edge` (`wrangler.jsonc`). It serves
    the build and forwards `/rest/v1/*` to `API_ORIGIN` (a var, `https://<api-host>`). Its `PROXY_SECRET` secret holds
    the same value as rab-api's `CREWFLOW_EDGE_PROXY_SECRET`. Today it covers the app host only; workspace hosts come
    with BUG-002. The "Workers Builds" check already connected to this
    repository fails on every PR today; fix or disconnect it before relying on it.
  - **Cloudflare Pages (simpler; no wildcard):** Direct Upload of `dist/packages/rab-front`, or a Git-connected build
    with build command `corepack enable && yarn install --immutable && npx nx build rab-front`, output directory
    `dist/packages/rab-front`, `VITE_API_URL` unset (or `/rest/v1`). Pages serves static files only, so `/rest/v1`
    on the console host still needs the edge Worker's forwarding, or every API call fails. Pages falls back to `index.html` for unknown paths
    when there is no top-level `404.html` (SPA routing works). Pages **cannot** take a wildcard custom domain, so
    workspace host names (`<label>.<your-domain>`) do not work there.
- **Security headers:** `vercel.json` sets a Content-Security-Policy (`connect-src 'self' https://<api-host>`),
  `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, HSTS and `Permissions-Policy`.
  Carry the same headers over (a `_headers` file at the root of the build output for Pages; **to confirm** for Workers
  static assets, or a Cloudflare response-header Transform Rule). Check them on the live site before go-live
  (`curl -sI https://<console-host>/`).
- `APP_URL`, `ACCOUNTS_URL` and `CORS_ORIGINS` in runtime.env must be exactly `https://<console-host>`; if the console
  host changes, change all three and rebuild nothing else (the API URL is unchanged).
- The phone apps only need the API host; they are unaffected by where the web console is hosted.

### 4.9 TLS: Cloudflare Full (strict) to Caddy

1. SSL/TLS → Overview: **Full (strict)**. Edge Certificates: **Always Use HTTPS** on, **Minimum TLS 1.2**, TLS 1.3 on.
   HSTS: turn it on only after a week of clean running (it cannot be undone quickly for browsers that saw it).
2. SSL/TLS → Origin Server → **Create Certificate** (RSA or ECC, hostnames `api.<your-domain>`, 15 years).
   Save the certificate as `/etc/caddy/tls/origin.crt` and the private key (shown once) as `/etc/caddy/tls/origin.key`,
   both `root:caddy 0640`.
3. **Per-hostname Authenticated Origin Pulls with OUR OWN client certificate** (security review of #332). Never the
   Cloudflare-provided certificate (what global and default zone-level Authenticated Origin Pulls present): it is
   SHARED by every Cloudflare customer, so trusting its CA would admit anyone who points their own proxied zone at the
   droplet IP (with a Host / SNI override) and lets them skip our zone's WAF, rate-limit and bot rules. The firewall and Caddy's `remote_ip` rule cannot tell zones apart either:
   only this certificate proves "our zone". On a trusted machine (your laptop, not the droplet):

   ```sh
   umask 077
   openssl req -x509 -new -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -days 3650 \
     -subj '/CN=Crewflow AOP CA' -addext 'basicConstraints=critical,CA:TRUE' \
     -addext 'keyUsage=critical,keyCertSign,cRLSign' -keyout crewflow-aop-ca.key -out crewflow-aop-ca.pem
   openssl req -new -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -subj '/CN=api.<your-domain> origin pull' \
     -keyout aop-client.key -out aop-client.csr
   printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\n' > aop-client.ext
   openssl x509 -req -in aop-client.csr -CA crewflow-aop-ca.pem -CAkey crewflow-aop-ca.key -CAcreateserial \
     -days 825 -extfile aop-client.ext -out aop-client.crt
   ```

   - Cloudflare → SSL/TLS → Origin Server → Authenticated Origin Pulls → **Per-hostname** → Upload certificate: paste
     `aop-client.crt` and `aop-client.key`, associate **only** `api.<your-domain>`, save. (Or the API:
     `POST /zones/{zone_id}/origin_tls_client_auth/hostnames/certificates`, then enable the hostname.) Leave zone-level
     Authenticated Origin Pulls OFF.
   - Copy only `crewflow-aop-ca.pem` (the public CA certificate) to the droplet as
     `/etc/caddy/tls/crewflow-aop-ca.pem` (root:caddy 0644). Store `crewflow-aop-ca.key` OFFLINE (password manager /
     encrypted USB); delete `aop-client.key` from the laptop after the upload (Cloudflare holds it). Never put any of
     them in the repository or chat.
   - Renewal: the client certificate expires after 825 days; Cloudflare emails 30 and 14 days before. Sign a new one
     with the same CA and upload it, then remove the old one.
4. Copy `digitalocean/edge/Caddyfile.example` to `/etc/caddy/Caddyfile`, replace `<api-host>` with
   `api.<your-domain>`, then:
   `sudo caddy validate --config /etc/caddy/Caddyfile`,
   `sudo node $R/digitalocean/verify-digitalocean.cjs --lint-caddyfile /etc/caddy/Caddyfile` (refuses a missing
   `strict_sni_host on`, any mode but `require_and_verify`, a trust pool named like or issued by Cloudflare, a non-CA
   trust pool, a non-loopback upstream), and `sudo systemctl reload caddy`.
5. Check from your laptop after the cutover: `curl -sI https://api.<your-domain>/readyz` → 200 through
   Cloudflare; and directly against the droplet IP (`curl -k --resolve api.<your-domain>:443:<droplet-ip> ...`)
   → refused by the firewall (and, if the firewall were open, by the TLS client-certificate check).

### 4.10 Rehearsal with test data (decision step 4) — before go-live

On a **test** cluster (created and destroyed by you; about one hour; DigitalOcean bills by the hour) or on the real
cluster before any real data:

1. The gate with the real files (compose.env, and through its `CREWFLOW_SECRETS_DIR` database.env, runtime.env and
   redis-users.acl, plus the Caddyfile and its trust pool):
   `sudo node $R/digitalocean/verify-digitalocean.cjs --environment --env-file /etc/crewflow/compose.env --caddyfile /etc/caddy/Caddyfile`
2. `C="sudo docker compose --env-file /etc/crewflow/compose.env -f $R/docker-compose.image.yml -f $R/digitalocean/docker-compose.digitalocean.yml"`;
   `$C config --quiet && $C pull && $C up -d`.
3. Expected: `db-setup` exits 0 (creates `crewflow_owner`, pre-hashed first; **to confirm** that DigitalOcean accepts
   the pre-hashed form, otherwise the documented plain-text fallback over verified TLS applies); rab-api migrates and
   becomes healthy; `api-prestart: runtime isolation as declared: ... mode=enforce` and
   `[worker-isolation] runtime isolation as declared: ... mode=enforce`; `db-harden` exits 0 after the ledger is
   complete (CREATEROLE removed). `$C ps -a`, `$C logs db-setup db-harden rab-api rab-worker | less`.
4. A green posture: the API starts (and `/healthz` answers at all) only if the semantic-posture and RLS boot gates pass;
   `/readyz` 200 then also says no posture drift since boot. **To confirm:** `/readyz` shows `"upgradeFailed":false`.
5. **To confirm:** the peer address rab-api logs for a request through Caddy is `172.16.30.1` (so
   `TRUSTED_PROXY_CIDRS=172.16.30.1/32` is right, and a sign-in rate limit applies per real client, not to everyone).
6. **To confirm:** the budget check passes (the API logs its connection budget; 40 of 47 expected).
7. **Must fail: a request through ANOTHER Cloudflare zone** (proves the per-hostname client certificate is what admits
   traffic, not "any Cloudflare edge"). In a second zone you control (or a free test zone), add a proxied A record, e.g.
   `aop-test.<other-zone>` → the droplet IP, and an Origin Rule on it that overrides the Host header (and, if your plan
   offers it, the SNI) to `api.<your-domain>`. Then `curl -sI https://aop-test.<other-zone>/healthz` must
   **fail** (Cloudflare 525/526: the origin refused the TLS handshake, because that zone presents Cloudflare's shared
   certificate, not ours; or 421 from `strict_sni_host` if the SNI and Host differ). It must never return 200. Delete
   the test record afterwards. Also: `curl -sI https://api.<your-domain>/healthz` → 200 (our zone works).
8. The first **restore drill** (§5.2), with its RTO and RPO recorded.
9. **To confirm:** an email actually arrives (a password reset to a test account), proving the Worker's SMTP settings and
   the non-blocked port (§4.7a).

### 4.10a What `up` does: start order and migrations (no separate migration step)

There is no `rab-migrate` service and nothing to run by hand (owner decisions O3 / C1-C5, `OWNER-LOGIN-DEPLOYMENT.md`).
One `$C up -d` runs, in this order, enforced by compose `depends_on` conditions:

1. **rab-redis** becomes healthy.
2. **db-setup** (one-shot; the only holder of `PG_ADMIN_URL` besides db-harden) waits for the cluster, creates or
   checks `crewflow_owner` (§4.3a), writes the credential-free target file, exits 0. A refusal exits non-zero (64 config,
   70 wait timeout) and nothing else starts.
3. **rab-api** (`depends_on: db-setup: service_completed_successfully`) runs `api-prestart.sh`: the refusals, the
   runtime-isolation check (`mode=enforce`), then the **migrate child as `crewflow_owner`** (the migrator) under a
   database lock, then the job-scheduler registration, and only then starts serving. A failed migration never serves
   (exit 66; the next start retries). A fresh install applies the whole chain before `/healthz` answers
   (`start_period` 900 s).
4. **rab-worker** (`depends_on: rab-api: service_healthy, restart: true`) starts only after the API is healthy, i.e.
   after the migrations. It never migrates. On a redeploy compose stops the old Worker before replacing the API.
5. **db-harden** (one-shot, no dependencies) polls read-only until the ledger holds every migration of this image, then
   removes CREATEROLE from `crewflow_owner` and exits 0 (timeout `CREWFLOW_DB_HARDEN_TIMEOUT_SECONDS`, default 1200 s).

Run ONE API and ONE Worker; deploy stop-then-start (C5). Never scale rab-api, never point a second stack at the same
database (the drill stack of §5.2 uses its own copy).

**Before every deploy after the first: back up, then start (mandatory; `OWNER-LOGIN-DEPLOYMENT.md` §3.2-3.3).** Because
`up` applies every pending migration on start with no separate review step (accepted risk G-07 / BC-11), a wrong
migration, a wrong digest or a wrong database is recovered **only by a restore**. So, in this order; a "no" at any step
is a stop:

1. **See and review what will migrate (read-only).** Put the new digest in compose.env (do not keep copies of compose.env:
   it holds the admin URL and passwords, and the previous digest is recorded in step 3), lint the env files (§4.7) and run
   the gate (§8), then download only the new API image and run its read-only check as a one-off container. It runs the
   check command instead of starting the server: the image's entrypoint and its refusals still apply, nothing migrates,
   nothing serves, and the running stack is not touched:
   ```sh
   $C pull rab-api
   $C run --rm --no-deps rab-api node packages/rab-server/dist/database/typeorm/scripts/check-pending-migrations.js
   ```
   Exit 0: nothing pending. Exit 1 whose log names pending migrations: review them (below). Exit 1 with any other
   `[migration-guard]` message (connection, TLS, role or compatibility), or any other exit or refusal: stop, do not
   deploy. Review the list as
   **expand-only** (`OWNER-LOGIN-DEPLOYMENT.md` §3.2 step 4; an automated expand-only lint is not approved yet): every
   pending migration only adds (tables, nullable or defaulted columns, indexes, functions, policies). If one drops,
   renames, retypes or narrows anything the running image uses, going back is a restore only (§4.14); you decide
   whether to go ahead.
   Then, with the same pulled image, run the read-only Redis check for old BullMQ schedules (§8.1, "Before the bullmq 6
   deploy"): `$C run --rm --no-deps rab-api node packages/rab-worker/dist/tools/check-bullmq-legacy-schedules.js`.
   Exit 0 (PASS): go on. Exit 2 (FOUND) or any other exit: stop, do not deploy, and read §8.1.
2. **Confirm the latest managed backup succeeded:** Databases → the cluster → Backups lists a daily backup from the last
   24 hours, and point-in-time restore is offered (the 7-day window, §5.1). No recent backup: stop and resolve it with
   DigitalOcean first.
3. **Record the point-in-time-restore marker:** run `SELECT now();` on the cluster as `doadmin` (read-only, the same way
   as the role check of §4.3a) and write the result as a comment in compose.env next to the new digest, together with the
   previous digest, e.g. `# <date> deploy: new sha256:<new>, previous sha256:<old>, PITR marker <now() result>`, and in
   your release notes. That marker is the restore point of §4.14 if this deploy goes wrong.
4. **Only then pull and start:** `$C pull && $C up -d` (both services, stop-then-start).

Optional, stricter: `CREWFLOW_MIGRATION_APPROVAL_MODE=token` in compose.env (the only place the gate accepts it; default
`none`, owner decision C4). Then an API start that would apply migrations to a non-fresh database also needs
`CREWFLOW_MIGRATION_APPROVED=<token>` for exactly the pending set, given to that one start and never written to a file
(`OWNER-LOGIN-DEPLOYMENT.md` §3, step 1). It makes step 1 a hard gate instead of a habit; it is your choice.

### 4.10b Health checks

| What | How | Healthy means |
|---|---|---|
| rab-api (compose) | `wget -qO- http://localhost:3000/healthz` every 30 s, 15 retries, `start_period` 900 s | the process answers HTTP and the posture monitor has seen no drift (memory only: no database, no Redis; it only listens after the boot gates passed); 503 `security-posture-drift` after drift |
| rab-api readiness | `GET /readyz` (not a container check) | the database ping, a NEW `crewflow_owner` login, Redis PING (all three cached 15-30 s per process, `HEALTH_READYZ_CACHE_SECONDS`), the security posture unchanged since boot, and the upgrade status (always `up`; `upgradeFailed` true or false); 503 otherwise |
| rab-worker (compose) | `worker-bundle-health.cjs` every 30 s, 3 retries, `start_period` 120 s | the Worker's own health probe |
| rab-redis (compose) | PING as the PING-only `healthcheck` ACL user | Redis answers |
| on the droplet | `$C ps -a` (db-setup and db-harden `Exited (0)`; the others `healthy`), `curl -s http://127.0.0.1:3000/readyz` | HTTP 200, `"status":"ok"` |
| through Cloudflare | `curl -sI https://<api-host>/readyz` | 200 (and the direct-to-IP and other-zone requests of §4.9 step 5 and §4.10 step 7 fail) |
| web console | `curl -sI https://<console-host>/` and a deep link such as `https://<console-host>/login` | 200 with the security headers (§4.8a) |
| outside monitoring | a frequent uptime check (every 1-5 min) on `https://<api-host>/healthz`, which never touches the database (process alive; 503 on posture drift), plus a `https://<api-host>/readyz` check no more often than every 10-15 min for database and Redis reachability (Cloudflare Health Checks, or any external monitor) | alert on two consecutive failures |

A `/readyz` that turns unready after boot because of `security-posture-drift` stays unready until a restart passes
the boot checks again: treat it as an incident (someone changed database security objects), not a flake. The running
posture check runs every 30 minutes by default (`SECURITY_POSTURE_MONITOR_INTERVAL_MINUTES`, 1-60; above 30 is warned
about at start; below 15 keeps the database awake), so a change is seen within that interval. The container check
(`/healthz`) turns unhealthy on drift too (from memory, no query), so compose marks rab-api unhealthy after 15 failed
probes (about 7.5 minutes).
Each `/readyz` request can wake the database (at most once per 15-30 s per API process). A managed database that scales
to zero cannot sleep if `/readyz` is polled every minute, so point frequent monitors at `/healthz` and poll `/readyz`
only as often as database alerting needs.

### 4.11 First production deploy

Requires: the image digest approved, and the load-test fixes in the image (§7). Then the same commands as §4.10
steps 1-3 on the production values. On this first deploy there is no previous digest: record the new digest in a
comment in compose.env with its date and `enforce=yes`. From the second deploy on, keep the previous digest in that
comment too: every later deploy follows "Before every deploy after the first" (§4.10a) and adds the new and previous
digest and its PITR marker.

Two earlier preconditions do **not** apply to the first release (owner decision H208, 2026-12-30):
- "#211 merged" (old database setting names refused): not needed for this release.
- "0.7.0 shipped (item 16)": no 0.7.0 was ever published, and none is needed. A fresh DigitalOcean database has no
  earlier version to upgrade from, and 0.8.0 accepts an upgrade from 0.6.0 (owner H37).

There is no earlier production release to roll back to. If the first release goes wrong, the way back is to fix
forward with a new image, or to restore the database from backup (point-in-time restore into a new cluster, §4.14 and
§5.1).

### 4.12 First platform admin

1. **Sign up first, before sharing the address.** Straight after the first start, open the site yourself (keep it behind
   your firewall or a private network until this is done, before you point a public domain at it) and create the first
   account at `/first-run` (your name, your email, a strong password, your organisation's name). The first account on an
   empty install becomes the platform admin; the page then closes for good. No two-factor setting is needed in
   runtime.env (owner rules R.1).
2. Sign in on the normal sign-in page.
3. Two-factor is optional (R.1); enrolling your authenticator is recommended, and you need it before you can manage
   platform admins or issue recovery codes. Store your backup codes offline.
4. Check Admin panel → Admins shows only you. If anyone else is listed, stop: wipe the database and start again.
5. Nothing to remove afterwards: there is no first-admin variable (`BOOTSTRAP_ADMIN_*` is retired; the API only warns if
   one is set). Operator alternative to step 1: the one-off `bootstrap-admin --email <you>` command (OWNER-LOGIN-DEPLOYMENT.md §2 step 6).
6. Requiring two-factor for an organisation is the in-app "Require two-factor" switch (its CEO or a platform admin), not
   an env setting.

### 4.13 Cutover from the temporary test deploy (decision step 7: by default a fresh install)

The current Neon / OpenShip / Vercel setup is a temporary test deploy holding test data only. The default, and the
recommended path, is a **fresh install: nothing is copied** (plan "P-fresh", `MIGRATION-AND-ROLLBACK-PLAN.md` §2.3).
If you decide to carry the data over, read §4.13a first; it replaces step 1 below.

1. DigitalOcean is up, healthy, rehearsed, first admin active (§4.10-4.12).
2. The web console build for production is ready on Cloudflare (§4.8a), built with `VITE_API_URL` unset (or `/rest/v1`) and
   served by the edge Worker (`packages/rab-edge`, `API_ORIGIN=https://<api-host>`).
3. Cloudflare: change the `api` record to the droplet IP (proxied), and point `<console-host>` (and the wildcard, if
   used) at the Cloudflare front end. Proxied records switch within seconds; clients keep the same hostname, so the phone
   apps need no new build (their API URL is unchanged).
4. Watch for 30 minutes: `$C logs -f rab-api rab-worker`, Caddy's `/var/log/caddy/api-access.log`, Cloudflare
   Analytics. Everyone signs in again (a new `APP_SECRET` and a new database).
5. **You:** turn the OpenShip services and the Vercel project off (do not delete them yet). After you are happy
   (suggest one week), delete the OpenShip project, the Vercel project and then the Neon project. Agents never touch
   any of them.

### 4.13a OPTION: carry the test deploy's data over ("P-carry") — read the warning first

> **Warning.** The test deploy is temporary and was never treated as production: its migration ledger is **unknown**
> (`MIGRATION-AND-ROLLBACK-PLAN.md` §2.2, "DO NOT MIGRATE", R4), it may still be on the retired separated role model,
> and it holds test accounts and test data. Carrying it over brings all of that into production, needs several separate
> owner approvals, and is untested end to end. **Starting fresh is simpler and safer.** Choose this only if there is
> data you genuinely need, and rehearse it on a throwaway cluster first.

If you choose it, the order is (each step is the plan's, not new tooling):

1. **Approve and run the read-only ledger inventory** on a Neon **branch** (never the pooler host, never the primary):
   `node packages/rab-docker/staging/print-ledger-inventory-sql.cjs > ledger-inventory.sql`, then `psql` with
   `default_transaction_read_only=on` as in plan §2.2. Its result decides the case: L1 (only the 64 known migrations
   pending), L2 (more missing: the role split onwards), or **unknown names (STOP: every process refuses an interleaved
   ledger)**.
2. **Back up the source** with the plan's encrypted logical dump (§5.1: `pg_dump -Fc` as the provider admin, streamed
   into `age` to an offline key, plus `pg_dumpall --roles-only --no-role-passwords`). The free-plan restore window and
   egress quota of the test deploy apply.
3. **Restore into a throwaway DigitalOcean cluster first** (plan §5.2): load the roles, new random passwords, then
   `pg_restore --exit-on-error` keeping owners and ACLs (never `--no-owner`: the security model depends on
   `rab_secure_owner` ownership). **To confirm:** `doadmin` is not a superuser on DigitalOcean, so a restore that must
   create roles and set ownership may be refused; and `RESTORE-DRILL.md` (#313) found that a logical restore can trip
   the semantic-posture boot gate. Either is a stop until fixed.
4. If the copy is on the separated model, move it to the owner login with
   `postgres-init/owner-login/transition-from-separated.sql` (`OWNER-LOGIN-DEPLOYMENT.md` §5), then give compose.env the
   resulting `crewflow_owner` URL as `PG_DATABASE_URL` (mode c) instead of `PG_ADMIN_URL`.
5. **Rebind the deployment identity** to the new host (`db:bind-identity`, audited; plan §2.3 and §5.2 step 4): the
   copy refuses every process until then. Production gets its own deployment id.
6. Start the stack (§4.10 steps 1-3): the API applies the pending set. Verify (plan §5.2 step 3): ledger count, the
   posture check, `tools/check-rls-coverage.ts`, row counts per business table against the source.
7. Only after a clean rehearsal on the throwaway copy: repeat on the production cluster, then continue with §4.13
   steps 2-5. Revoke all sessions afterwards; `APP_SECRET` must be the test deploy's value or every stored encrypted
   secret is unreadable (a security trade-off you must accept explicitly: the test secret then becomes the production
   secret).

### 4.14 Rollback

| Situation | Action |
|---|---|
| Before the DNS switch | Nothing to roll back; OpenShip keeps serving. Fix and retry. |
| After the switch, the app misbehaves, schema unchanged | Previous image digest in compose.env, `$C pull && $C up -d` (both services go back together). Only a digest whose start lines showed `mode=enforce` (`MIGRATION-AND-ROLLBACK-PLAN.md` §6, R-3). The first DigitalOcean release has no predecessor: roll forward. |
| After the switch, DigitalOcean itself fails in the first week | Point `api` back at OpenShip (still off, not deleted: turn it on first). It serves the OLD test database: anything written on DigitalOcean meanwhile is not there. A decision for you, not automatic. |
| Data loss or a bad migration | Point-in-time restore into a NEW cluster (§5.1); for a bad migration, restore to the **PITR marker recorded before that deploy** (§4.10a step 3), and put the previous digest back in compose.env. Rebind the deployment identity (R-7), set the new host in compose.env, `$C up -d`. Revoke all sessions afterwards. Writes after the marker are lost. |
| The new web console misbehaves | Cloudflare keeps previous deployments: roll back to the previous one (Pages / Workers deployment history), or point `<console-host>` back at the old front end while it is still switched on. The API is unaffected. |
| The droplet is lost | Create a droplet from its latest daily backup (or a new one plus §4.4-4.9), same firewall, same trusted source; the database is unaffected. Queued jobs since the backup are lost; the sweeps re-create the time-based ones. |

## 5. Backups (decision 53)

### 5.1 What exists

- **Managed PostgreSQL:** daily backups and **point-in-time restore over the last 7 days** (included in the plan).
  A restore always goes to a **new** cluster (Databases → the cluster → Backups → Restore / "Fork"; choose a time).
  RPO: seconds to minutes within the 7 days. The restored cluster is a copy: it carries the source's roles, including
  `crewflow_owner` with its password, and gets its own host name (download its CA too; it may be the same project CA). **To confirm:** whether its `doadmin` password
  differs (read it from the new cluster's Connection Details); the drill resets it before use either way (§5.2).
- **Droplet daily backups** (30 %): the host, Redis's AOF, the Caddy and Docker configuration. Not a database backup.
- **Secrets:** your password manager (offline copy of `/etc/crewflow/` values). Without `APP_SECRET`, stored encrypted
  secrets and every session are unrecoverable.
- Not in decision 53, so not set up here: an off-site logical dump (`MIGRATION-AND-ROLLBACK-PLAN.md` §5.1, age-encrypted
  to R2). `RESTORE-DRILL.md` §4 recommends it before real payroll data; see Q3 (§10).

### 5.2 Weekly restore drill (using `packages/rab-docker/docs/hardening/RESTORE-DRILL.md`, from PR #313; on that branch until it merges)

Every week (suggest Monday morning), about 30 minutes, about $0.05 of cluster time:

1. **Restore:** the production cluster → Backups → restore to a new cluster at "now minus 1 hour", name
   `crewflow-drill-YYYYMMDD`, same region, VPC, plan. Start the RTO clock. Trusted sources: the droplet only.
2. **Never point production at it, and never start a Worker against it** (a Worker would send real emails and
   notifications from the copy). Drill stack, separate project name, API only:
   - a drill directory `/etc/crewflow-drill/` (root 0700) with its own compose.env (a copy of production's with the
     drill cluster's host in `PG_ADMIN_URL` / `PG_DATABASE_HOST` and, in `PG_ADMIN_URL`, the drill cluster's OWN `doadmin`
     password: reset it in the drill cluster's Users page first and use that one, never production's; a NEW
     `PG_DATABASE_APP_PASSWORD` plus
     `CREWFLOW_ROTATE_APP_PASSWORD=1` so the copy never reuses the source credential (`RESTORE-DRILL.md` §2 step 2),
     `CREWFLOW_API_HOST_PORT=3900`, `CREWFLOW_SECRETS_DIR=/etc/crewflow-drill/secrets`, and the drill cluster's downloaded
     CA saved as `/etc/crewflow-drill/secrets/do-pg-ca.crt`, root:root 0644; no `CREWFLOW_PG_CA_FILE`, §4.7b);
   - **no production secret in the drill's secret files** (`/etc/crewflow-drill/secrets`, root 0700). Never copy
     production's runtime.env or ACL. Build the drill runtime.env from the same names with drill values: a NEW
     `APP_SECRET` (`openssl rand -hex 48`); a NEW Redis password pair and ACL for the drill's own rab-redis (the §4.6
     commands, pointed at the drill directory); `EMAIL_DRIVER=SMTP` (so `RESEND_API_KEY` is never copied) with the email
     settings aimed at an **unroutable** relay (`EMAIL_SMTP_HOST=smtp.drill.invalid`, the reserved `.invalid` domain never
     resolves; dummy user and password; port 2525); `APP_ENCRYPTION_KEYRING` / `APP_ENCRYPTION_ACTIVE_KID`,
     `APP_JWT_SIGNING_KEYRING` / `APP_JWT_ACTIVE_KID` and `ANTHROPIC_API_KEY` with drill values or left unset (any other
     secret name: the same rule); and the bucket names set to a **drill key**, either a read-only R2 token on the production bucket or a key for
     a separate drill bucket, never the production read-write key. **To confirm** in the first drill: rab-api reaches
     healthy with the drill `APP_SECRET` (the boot checks do not decrypt stored secrets); if it does not, stop and record
     it, do not fall back to the production value;
   - the drill database.env: a copy of production's (it holds no secret), with the deployment id. The copy refuses every
     process until it is rebound as a throwaway (`db:bind-identity`, audited; `MIGRATION-AND-ROLLBACK-PLAN.md` §5.2
     step 4). That refusal is the expected first result, and the rebind is part of the drill: never remove the
     deployment id to skip it;
   - **without** the DigitalOcean override (its fixed subnet would collide with production's network; the drill stack
     gets its own Docker subnet; compose.env's `CREWFLOW_BUNDLED_DB=0` keeps the bundled db off):
     `sudo docker compose -p crewflow-drill --env-file /etc/crewflow-drill/compose.env -f $R/docker-compose.image.yml up -d rab-redis db-setup rab-api`
     (no rab-worker, no db-harden). Check it with `curl -s http://127.0.0.1:3900/readyz` on the droplet.
3. **Verify** (`RESTORE-DRILL.md` §2 step 5 and plan §5.2 step 3): rab-api reaches healthy (that means the
   semantic-posture and RLS boot gates passed on the copy), the migration ledger count and the newest timestamp equal
   production's, and the row counts of a few business tables are within the hour's writes. Stop the clock: that is the
   **RTO**. The chosen restore time vs the newest row is the **RPO**.
4. **Destroy:** `sudo docker compose -p crewflow-drill down -v`, delete the drill cluster, `sudo rm -rf /etc/crewflow-drill`.
5. **Record** date, restore point, RTO, RPO, any refusal, in the drill log (e.g. `docs/evidence/restore-drills/`).

Notes: `RESTORE-DRILL.md` found that a **logical** (`pg_dump`) restore onto a new cluster trips the semantic-posture
boot gate (role order of one policy; MEDIUM, fix proposed there). A DigitalOcean restore is a **physical** copy, so the
stored order is preserved and it should not trip; **to confirm** in the first drill. If it does trip, the fix in
`RESTORE-DRILL.md` must land before go-live.

## 6. The DigitalOcean override, explained

`docker-compose.digitalocean.yml` changes two things and nothing else:

- `db` → `deploy.replicas: 0`. The managed cluster is the database. compose.env must also say `CREWFLOW_BUNDLED_DB=0`;
  if it forgets, db-setup waits for a db that never starts and exits 70, so rab-api never starts (fail closed).
- `networks.default` → subnet `172.16.30.0/24`, gateway `172.16.30.1`. Caddy on the host connects to `127.0.0.1:3000`;
  Docker forwards that connection from the bridge gateway, so rab-api sees `172.16.30.1`. Fixing the subnet makes
  `TRUSTED_PROXY_CIDRS=172.16.30.1/32` known before the first start; the override commits that value (H45). Only that
  peer's `CF-Connecting-IP` is believed.
  172.16.30.0/24 is outside Docker's default address pools (172.17.0.0/16-172.31.0.0/16, 192.168.0.0/16), so Docker
  never gives it to another network, and outside DigitalOcean's VPC ranges (10.x).
  **Caution:** every process on the host (and any container with `network_mode: host`, such as a monitoring agent) that
  connects to `127.0.0.1:3000` also arrives as `172.16.30.1` and is trusted the same way: it can choose the client
  address rab-api records and rate-limits on. Run nothing else on the droplet that sends requests to rab-api; install
  monitoring agents that only read metrics.

Everything else (non-root users, read-only roots, `cap_drop: ALL`, no-new-privileges, PID/memory/CPU limits, tmpfs, the
env files, the `depends_on` conditions, `CREWFLOW_RUNTIME_ISOLATION=enforce`, the Redis ACL, the loopback-only API port,
the OpenShip import guard) comes from `docker-compose.image.yml`. The gates that prove it (CI, every PR):
`compose-owner-login.cjs` (combo `digitalocean`), `compose-one-image.cjs`, and `verify-digitalocean.cjs` with its tests.

## 7. What the DigitalOcean shape carries from the M9 load test (`LOAD-TEST.md`, PR #313)

| Item | Setting | Where | Status |
|---|---|---|---|
| **JIT off** for tenant transactions | `set_config('jit','off', true)` in `TenantContextService.bindGucsSql` | application code (decision 49 a) | Proposed diff in `LOAD-TEST.md` §4.1; must be in the image before go-live. **Never** `ALTER ROLE crewflow_owner SET jit = off` (the semantic-posture boot gate refuses it). Optional extra: the cluster's `jit` setting off (§4.3 step 7). |
| API pool | `PG_POOL_MAX_CONNECTIONS=9`, `PG_EXPECTED_API_POOL_MAX=9` | runtime.env | The load test ran 10 (41 of 47); 9 is the reviewed template. The pool was not the bottleneck once JIT was off. |
| Worker pool | `PG_POOL_MAX_CONNECTIONS: "12"` | committed on rab-worker | unchanged |
| Instances | one API, one Worker (`PG_EXPECTED_*_INSTANCES=1`) | runtime.env | stop-then-start (C5) |
| Connection budget | 40 of 47 (2 GiB plan) | the API's boot check; `verify-digitalocean.cjs` | the 1 GiB plan (22) is refused; 4 GiB has 97 |
| One index | `email_outbox_attachment_file_idx` (the core.attendance index was dropped from #312 after C4: the runtime reads attendance from the workspace schemas) | #312, Batch D (owner-approved, §11) | must be in the image before go-live |
| Refresh pool-deadlock fix | `isPlatformAdminTx(manager, ...)` in `rotate()` | its own PR (HIGH) | must be in the image before go-live |
| Database CPU | 2 vCPU at the modelled peak | the cluster plan | §2 finding 2: start on 2 GiB / 1 vCPU, resize to 4 GiB / 2 vCPU early |
| API memory | 1024m (the load test's API used 0.8 GB with the fixes) | compose.env | unchanged |

## 8. Operations

- **Deploy:** gate (`--environment ... --caddyfile /etc/caddy/Caddyfile`); for every deploy after the first, the four
  steps of "Before every deploy after the first" (§4.10a: read-only pending-migration check and expand-only review,
  latest managed backup confirmed, `SELECT now()` PITR marker recorded next to the digest); only then
  `$C pull && $C up -d`. Never scale rab-api; never a second stack on the same database (except the API-only drill
  stack against a drill copy).
- **Logs:** the audit sink is `stdout`, which is compliant only with an **off-host, append-only** log shipper collecting
  rab-api and rab-worker (BC-07). Choose one before go-live (Q2, §10). Container logs are capped at 10 MB × 5.
- **Monthly:** re-check Cloudflare's IP ranges against the firewall and the Caddyfile; `apt` reboot if required; review
  the droplet and database metrics (CPU, connections, disk).
- **Certificates:** the Origin CA certificate lasts 15 years; the Cloudflare edge certificate renews itself; the
  per-hostname Authenticated Origin Pulls client certificate expires after 825 days (Cloudflare warns 30 and 14 days
  before; re-sign with the offline CA and upload, §4.9 step 3); the cluster CA comes with the cluster (a new cluster
  after a restore has its own: download it).
- **Change a runtime.env value (for example, switch a cache off in an emergency):** edit
  `/etc/crewflow/secrets/runtime.env`, then `$C up -d --force-recreate --no-deps rab-api rab-worker`. Never
  `docker compose restart`: it keeps the old environment. Four Redis caches are on by default (owner decision
  1 Jan 2027 12:30); to switch one off set its key (`USER_SESSION_CACHE_ENABLED`,
  `CORE_ENTITY_CACHE_ENABLED`, `WORKSPACE_METADATA_CACHE_ENABLED` or `NOTIFICATION_UNREAD_CACHE_ENABLED`) to `false`
  there and recreate as above. If `USER_SESSION_SNAPSHOT_CACHE_ENABLED=true`, set it to `false` too when switching the
  session cache off (otherwise both services refuse to boot). Before turning `WORKSPACE_METADATA_CACHE_ENABLED` back on,
  run `cache:flush entitycache` (§8.1). `AUTH_CONTEXT_CACHE_ENABLED` and `METADATA_L1_CACHE_ENABLED` stay unset (off; THREAT-MODEL.md, "caches on by default").
- **Rotate:** crewflow_owner (`OWNER-LOGIN-DEPLOYMENT.md` "Rotate the crewflow_owner password"), Redis (new hash in the
  ACL, new `REDIS_URL`, `$C up -d --force-recreate rab-redis rab-api rab-worker`), `doadmin` (reset it in the cluster's
  Users page, update `PG_ADMIN_URL`; only db-setup / db-harden use it).

### 8.1 Redis (Step 6)

Redis holds two kinds of data, and both are kept, never evicted: **queues** (BullMQ jobs and job schedulers) and
**correctness state** (login and invite rate limits, MFA challenges, step-up grants, AI budgets, worker leases and
heartbeats). Caches (sessions, auth context, entity and metadata snapshots) sit next to them and are always rebuilt from
PostgreSQL on a miss. So the bundled `rab-redis` runs with:

| Setting | Value | Why |
|---|---|---|
| `appendonly` / `appendfsync` | `yes` / `everysec` | queued jobs survive a restart; at most ~1 s of writes lost on a crash |
| `maxmemory-policy` | `noeviction` | a full Redis refuses new writes (visible errors) instead of silently dropping jobs or limits. Never an `*-lru` / `*-lfu` policy. With `WORKER_SCHEDULER=bullmq` the Worker's preflight refuses to start on anything else (both instances when `REDIS_QUEUE_URL` is set) |
| `maxmemory` | `CREWFLOW_REDIS_MAXMEMORY`, default `512mb` (owner decision 5c) | measured, see below. **At the limit Redis refuses writes** (an `OOM` error), it never evicts |
| container memory | `mem_limit` at least `768m` in every compose file (image compose: `1600m`) | 1.5x `maxmemory`: the AOF rewrite fork and RSS above `used_memory` |
| network | the compose network only, no published port, `protected-mode yes` | the production, qa and image compose files publish no Redis port (`tools/compose-one-image.cjs` refuses one) |
| authentication | a 32+ character password (owner decision 5a; `openssl rand -hex 32`) in every compose file. The image compose uses the ACL file of §4.6. The OpenShip production compose (`docker-compose.production.yml`) defines the same ACL users on the `redis-server` command line (decisions 25.3, R1, R2): `default` ON with a random hash generated at each start and never kept, the app user `crewflow` by a SHA-256 the Redis entrypoint makes at each start from the password in the same `REDIS_URL=redis://crewflow:<pw>@rab-redis:6379` the API and Worker receive (owner answer H52, 2026-12-26; `REDIS_URL` is removed before Redis starts, never logged), and a PING-only `healthcheck` user. The local-build, qa and development files still use `requirepass` from `CREWFLOW_REDIS_PASSWORD` | the password exists only inside `REDIS_URL` / `REDIS_QUEUE_URL` for the applications (API, Worker, CLI); the health check logs in as the PING-only user through `REDISCLI_AUTH`, never with a password on its command line; no log line prints a Redis URL (errors are masked). ioredis sends no `CLIENT SETINFO` (owner decision R7), so the restricted user needs nothing beyond the reviewed set |

**maxmemory basis (measured 2026-12-17, redis:7-alpine, AOF everysec, noeviction).** All 13 queues filled to their
retention caps (1000 completed + 1000 failed jobs each), the scan job schedulers, and the caches of 900 active users
(sessions, auth contexts, throttle buckets, 6000 entity-cache entries): `used_memory_peak` 68.2 MB (about 65 MiB), RSS
76 MB, 36 641 keys, AOF 27.9 MB after a rewrite (copy-on-write 1.7 MB). `512mb` is about 7.5 times that peak: the headroom
is for a waiting backlog while the Worker is down (jobs queue up instead of being refused) and fragmentation. Keep the
container `mem_limit` at least 1.5 times `maxmemory` (the AOF rewrite fork and RSS above `used_memory`). Raise
`CREWFLOW_REDIS_MAXMEMORY` (and the limit) when the Health tab warns: it warns at 70 % and alerts at 90 % of `maxmemory`.

**Production boot rule.** The API and the Worker refuse to start in production (any of `NODE_ENV`, `RAB_RUNTIME_ENV`,
`DB_TARGET` = production) when `REDIS_URL` (or `REDIS_QUEUE_URL`):
- carries no password, or one shorter than 32 characters, and its host is **not loopback** (owner decision R3,
  2026-12-19, replacing X1.6). This includes the compose service name `rab-redis`, RFC 1918 and link-local addresses.
  On loopback (`localhost`, 127.0.0.0/8, `::1`) it only logs a start-up warning;
- points at a **public** host over plain `redis://`, or while `NODE_TLS_REJECT_UNAUTHORIZED=0` switches certificate
  checking off;
- carries a query parameter other than `family`.

**Scope (owner decision 5b): private** means a single-label compose service name such as `rab-redis`, IPv4 loopback,
RFC 1918 (10/8, 172.16/12, 192.168/16), IPv4 link-local (169.254/16), IPv6 `::1` or link-local `fe80::/10`. Everything
else is public: any dotted host name (DNS can point it anywhere), IPv6 unique-local `fc00::/7`, and any octal
(`010.1.1.1`) or hex (`0x0a000001`) address form. A public Redis needs a password AND `rediss://` with certificate
checking (Node's default; the code never passes a `tls` option). The refusal names the variable and the rule, never the
URL.

**Optional `REDIS_QUEUE_URL`** (off by default). When set, BullMQ (consumer and scan queues, job schedulers, scan
wakes) uses it; everything else stays in `REDIS_URL` (caches, rate limits, MFA and step-up state, realtime, and the
Worker's heartbeats, stats and leases, which the API reads through `REDIS_URL`). Validated like `REDIS_URL`. Use it only
when queue traffic needs its own instance (memory or CPU); one Redis is the supported default. Both instances must be
AOF + `noeviction`: `REDIS_URL` still holds rate limits and MFA state (with `WORKER_SCHEDULER=bullmq` the Worker
refuses to start unless both are).

**Client behaviour.** Request-path caches use a fail-fast client (no offline queue, one retry, 500 ms connect and 150 ms
command timeouts): with Redis down, every request is answered from PostgreSQL, a little slower. Rate limits and MFA
fail closed. BullMQ Workers and subscribers wait for Redis (`maxRetriesPerRequest: null`, ready check on, offline
queue on).

**Health.** Platform admin → Health (the existing tab; no new endpoint; the report is cached 10 s per process): used,
peak and RSS memory against `maxmemory`, the eviction policy, evicted keys, rejected connections, command errors, AOF
state and last write, and (on the Worker card) failed jobs and the age of the oldest waiting job per queue. The Redis
card warns on any evicted key, any rejected connection, a policy other than `noeviction`, or a failing AOF write.

**Clearing a cache.** One namespace at a time, never the whole Redis (the image ACL denies `FLUSHALL` / `FLUSHDB`, and
`tools/check-no-redis-flushall.cjs` fails CI on either in non-test code: a tripwire for accidents, not a barrier):

```sh
$C run --rm --no-deps rab-api node packages/rab-server/dist/command/main.js cache:flush usersession \
  --environment production --actor-email <your platform admin e-mail> --organisation <your own organisation id>
```

The command line is the only way (no HTTP route, no admin button). `--environment` must equal the container's
`NODE_ENV` (owner decision R4), so you always say which environment you mean. It needs an ACTIVE platform admin and that
admin's own organisation, and writes one `ops.cache_flushed` audit row (shipped off-host) before it reports done, failed runs
included. It never grants access: a revoked session stays revoked after `usersession` is cleared, because the next
request re-reads the revocation from PostgreSQL.

Namespaces: `entitycache` (`engine:core-entity`: bumps every entry's epoch, deletes nothing), `usersession`
(`engine:auth-session`), `authctx` (`engine:auth-context`), `metadata` (`engine:metadata`): each deleted by SCAN of its
own `crewflow:<NODE_ENV>:<namespace>:` prefix and UNLINK in batches of 500. Anything else (`*`, `bull`, a pattern, a
rate limiter, MFA state) is refused before Redis is contacted; a key under a BullMQ prefix is never deleted, and a
`BULLMQ_PREFIX` that overlaps a cache namespace refuses the flush. Clearing `usersession` or `authctx` signs nobody
out: the next request re-reads PostgreSQL. It prints counts only, and a Redis error as its code only (never the host).
A deploy (`CREWFLOW_DEPLOY_CACHE_FLUSH`) still flushes `entitycache` only.

**Memory pressure.** Pre-auth keys (login and invite limiters, throttler buckets) are created per email or IP digest, so
a flood of distinct attempts grows Redis. Under `noeviction` a full Redis refuses writes: limiters fail closed (sign-in
answers 503 until memory is free) and new queue jobs are refused. What is not lost: e-mail, push, realtime, report and
statement work waits in its PostgreSQL outbox and is picked up by the outbox safety sweep once Redis accepts writes again;
security audit events are re-sent from PostgreSQL by the audit-ship sweep (#432). What fails visibly: an AI assistant turn
(the user sees the error and retries; owner decision 3b) and a sign-in attempt (503). The Health tab warns at 70 % and
alerts at 90 % of `maxmemory`.

**Before the bullmq 6 deploy (PR #647): check for old-style schedules (read-only, your step).** bullmq 6 no longer
supports the old "repeatable job" entries of bullmq 5 and earlier. If Redis holds one under a Crewflow prefix, the new
image refuses it or handles it unpredictably: an entry in the oldest key shape makes the scheduler verify fail (the
Worker refuses to start) and the API's scheduler registration log a WARNING, and a bullmq 6 Worker stops re-scheduling
it; a bullmq 4-5 entry is silently turned into a job scheduler the first time it runs. Crewflow itself never created
any (it uses job schedulers only), so the expected answer is PASS; a fresh Redis is always PASS. Run the check with the NEW image, after `$C pull rab-api` and before `$C up -d`. It runs in a one-off
container, so the running stack is not touched:

```sh
$C run --rm --no-deps rab-api node packages/rab-worker/dist/tools/check-bullmq-legacy-schedules.js
```

- It reads `REDIS_QUEUE_URL` (else `REDIS_URL`), `NODE_ENV` and `BULLMQ_PREFIX` from the container, and checks both
  BullMQ prefixes: `bull` (e-mail, push, statements, AI, timer triggers, audit) and the scan prefix
  (`crewflow:<NODE_ENV>:bull` unless `BULLMQ_PREFIX` is set). No database connection.
- **Read-only.** It sends SCAN, TYPE, ZSCAN and HEXISTS, nothing else: no write, no delete, no flush, no INFO or CLIENT
  command. It prints counts, prefixes and queue names only, never a key's contents, a job, the Redis URL or a password.
  It stops after 120 s.
- **Exit 0, `... PASS - no legacy repeatable-job entries; N job scheduler(s), all bullmq 6 compatible`:** deploy.
- **Exit 2, `... FOUND n legacy repeatable-job entries that bullmq 6 refuses (<prefix> <queue> <count>, ...)`:** do not
  deploy bullmq 6. Keep the running image (bullmq 5 still handles these entries). Nothing is removed automatically, and
  there is no delete command for this: what to do is your decision. Since Crewflow never writes these entries, first find
  out what wrote them (another application on the same Redis, or a manual change), and treat an unknown writer under a
  Crewflow prefix as a security event. Then either have the entries removed or moved to job schedulers deliberately (the
  bullmq v5-to-v6 migration guide describes how), or keep bullmq 5. Run the check again: deploy only on PASS.
- **Exit 1 (Redis error or timeout) or 64 (no Redis URL, or a wrong `BULLMQ_PREFIX`):** the check did not run. Fix that
  and run it again; do not deploy on anything but exit 0.

The Worker also logs the same one-line report at start (bullmq scheduler modes), before its scheduler starts:
`bullmq legacy schedule check: PASS ...` as info, or `FOUND ...` as a warning. If bullmq 6 then refuses an entry, the log
already says why. The line is a report only: it never stops a start, and a Redis problem there is a warning only (the
preflight and bullmq's own refusals still decide).

## 9. Security notes (what each fence is for)

- **Database:** reachable only from the droplet (trusted sources), only over TLS verify-full against the cluster's own
  CA, only on the direct port; the admin URL reaches only the one-shot db-setup and db-harden; rab-api and rab-worker
  run as `crewflow_owner` (NOSUPERUSER, NOBYPASSRLS, FORCE RLS on the tenant tables, CREATEROLE removed by db-harden).
  Caveat: as the schema-owning login, `crewflow_owner` is exempt from RLS on the NOT-FORCE tables and able to alter
  policies (PT-01, §4.3a). RLS does not fence the runtime login itself; the compensating controls are the off-host audit
  sink, the private network with verify-full, PITR and the tested restore.
- **Containers:** the full H1-H6 hardening plus `enforce`: if Docker ever failed to apply a control, the API and the
  Worker refuse to start rather than run weakened.
- **Redis:** never published; ACL with passwords; `noeviction` and AOF so jobs are not silently lost.
- **Edge:** what proves a request came through OUR Cloudflare zone is only the per-hostname client certificate
  (signed by our own CA; Caddy `require_and_verify` against that CA alone; `strict_sni_host on`). The Cloud Firewall and
  Caddy's `remote_ip` rule admit every Cloudflare customer and are outer filters only; Cloudflare's provided
  origin-pull certificate would be no better (it is shared by all customers). With the client certificate, `CF-Connecting-IP` is set by
  our zone, and rab-api trusts it only from `172.16.30.1`. Host processes reaching `127.0.0.1:3000` are trusted too
  (§6 caution). Docker Engine 28+ keeps the loopback-published port unreachable from neighbours (§4.4).

## 10. Open questions and assumptions (flagged, not decided here)

- **Q1 (owner):** option B on OpenShip included `WORKSPACE_SUBDOMAIN_ORIGIN_TRUST_ENABLED=true`, but the env-file lint
  refuses that name ("separate owner approval"). On DigitalOcean the lint runs, so subdomain origin trust stays off until
  a separate, reviewed PR allows it. Host routing itself is allowed.
- **Q2 (owner):** which off-host, append-only log shipper collects stdout (required by BC-07 for `CREWFLOW_AUDIT_SINK=stdout`)?
- **Q3 (owner):** an off-site, encrypted logical dump to R2 (plan §5.1) in addition to decision 53, before real payroll
  data? `RESTORE-DRILL.md` recommends it; decision 53 does not require it.
- **Q4 (owner):** high availability later now means Advanced Edition (from $130/month), not "+$30" (§2 finding 1).
- **Q5 (security finding, FIXED by SMTP-TLS-01, #373; `THREAT-MODEL.md` SMTP-TLS-01).** Was: Medium on DigitalOcean (the
  port block rules out implicit TLS on 465); anyone on the network path could strip the relay's `STARTTLS` capability, and
  the Worker then authenticated and sent in clear text (SMTP credentials, password-reset and invitation links). Now:
  `email/smtp-tls-options.ts` gives implicit TLS on port 465 only and `requireTLS` on every other port, so a relay without
  STARTTLS is refused (the send fails with `ETLS`; nothing is sent in clear text); production refuses
  `EMAIL_SMTP_NO_TLS=true` at boot (rab-api and rab-worker). The admin "test SMTP" action needs a step-up and a typed
  password every time and never uses a stored password. What stays with you: choose a relay that offers STARTTLS on a
  non-blocked port (2525 in the template), or use `EMAIL_DRIVER=RESEND` (HTTPS); the relay itself still sees every message.
- **Q6 (owner):** where the web console runs on Cloudflare (Workers static assets for workspace host names, or Pages
  without them, §4.8a), and who writes and reviews the Worker / headers configuration (not committed today).
- **A1:** PostgreSQL 16 (matches the evidence); 17 or 18 also work with the image.
- **A2:** port 80 open to Cloudflare as decision 25.4 says; closing it is allowed and stricter.
- **A3:** the web front end is a static build on Cloudflare (§4.8a). Its exact Worker / Pages configuration is not in
  this repository yet (Q6); this runbook gives the build, the one build-time setting, the headers and the DNS facts.
- **A4:** owner rules R.1 (26 Dec 2026) retired the server-wide two-factor switches; the templates carry none and the
  first-admin bootstrap no longer needs one.
- **A5:** the database role model is the owner-login architecture of `main` (§4.3a), not the older separated logins.

## 11. Go-live checklist

Tick every line; any "no" is a stop. Nothing here is done by an agent.

**Code and image**
- [ ] The PRs of §0 are merged (or consciously deferred by you); one release image built from `main`; its index digest
      approved and written to `CREWFLOW_IMAGE_TAG`; the Redis digest pinned.
- [ ] `verify-digitalocean.cjs` and `compose-owner-login.cjs` pass in CI on that commit (ci-security, deployment-config).

**DigitalOcean**
- [ ] Account 2FA on, billing alert set, project "Crewflow" in LON1.
- [ ] VPC; Managed PostgreSQL 16 (2 GiB or larger) in the VPC; database `crewflow` created; CA downloaded; trusted source
      = the droplet only; maintenance window set.
- [ ] Droplet: SSH keys only, root login and passwords off, unattended upgrades, Docker Engine 28+, Compose 2.24+,
      Caddy 2.8+, Node 24, daily backups on; release checkout at the approved commit.
- [ ] Cloud Firewall: 443 (and 80, or closed) from Cloudflare's current ranges only, 22 from your address only.

**Secrets and env files (§4.6-4.7a)**
- [ ] Every secret generated on the server, stored in `/etc/crewflow/` with the modes of §4.7, copied offline to your
      password manager; none in chat, tickets, PRs or commits.
- [ ] Every env file and the ACL pass both lints; `--environment --caddyfile` passes.
- [ ] runtime.env has `EMAIL_DRIVER=SMTP` (or RESEND) with a non-blocked port, the R2 `S3_*` names, the https URLs,
      `CREWFLOW_AUDIT_SINK=stdout`, no `AUTH_MFA_ENFORCE_*` line, and no `TRUSTED_PROXY_CIDRS` line (committed).
- [ ] `/etc/crewflow/secrets/do-pg-ca.crt` is the cluster's CA (root:root 0644); compose.env has no `CREWFLOW_PG_CA_FILE`,
      database.env no `PG_SSL_CA_CERT_PATH` (§4.7b).
- [ ] An off-host, append-only log shipper collects rab-api and rab-worker stdout (Q2).

**Cloudflare**
- [ ] DNS: `api` proxied to the droplet; console host and (if used) the wildcard proxied to the front end; Workers-route
      exclusion for `api` if a wildcard route exists.
- [ ] SSL/TLS: Full (strict), Always Use HTTPS, minimum TLS 1.2; Origin CA certificate on Caddy.
- [ ] Per-hostname Authenticated Origin Pulls with OUR client certificate on the api host only; zone-level AOP off; the
      AOP CA key offline.
- [ ] Web console deployed from the approved commit with `VITE_API_URL` unset (or `/rest/v1`); SPA deep links
      work; security headers present.
- [ ] R2: the bucket exists, the API token is scoped to that one bucket.

**Rehearsal and first deploy (§4.10-4.12)**
- [ ] db-setup and db-harden `Exited (0)`; rab-api and rab-worker healthy; both log `mode=enforce`.
- [ ] The role check of §4.3a matches; the connection budget check passes (40 of 47 on 2 GiB).
- [ ] `/readyz` 200 through Cloudflare; direct-to-IP refused; the other-zone request fails (§4.10 step 7).
- [ ] The trusted-proxy peer is `172.16.30.1` (§4.10 step 5).
- [ ] An email arrives (§4.10 step 9).
- [ ] First restore drill done, RTO and RPO recorded (§5.2).
- [ ] First platform admin signed up at `/first-run` (before the address was shared), authenticator enrolled (recommended); Admins lists only you.

**Cutover (§4.13)**
- [ ] Fresh install chosen, or §4.13a completed on a throwaway copy first and every approval it needs given.
- [ ] Rollback options of §4.14 understood; OpenShip / Vercel switched off but not deleted for the first week.
- [ ] Weekly restore drill scheduled; monthly Cloudflare-range re-check scheduled (§8).

**Every deploy after the first (§4.10a)**
- [ ] Read-only pending-migration check run and the list reviewed as expand-only; latest managed backup confirmed;
      `SELECT now()` PITR marker recorded next to the new and previous digest in compose.env and the release notes;
      only then `$C pull && $C up -d`.

## Sources (checked 2026-11-21; refreshed 2026-12-07)

- DigitalOcean: pricing pages for Droplets, Managed Databases, Spaces; docs "PostgreSQL Pricing" (updated 2026-09-30),
  "PostgreSQL Limits" (connections 22 / 47 / 97; PITR 7 days), "How to Connect to PostgreSQL" (verify-full on Standard
  and Advanced; CA download on Standard), "Regional Availability" (Managed PostgreSQL and Spaces in LON1).
- DigitalOcean (2026-12-07): "Why is SMTP blocked?" and "Droplet limits" (ports 25, 465 and 587 blocked on droplets).
- Cloudflare: "Universal SSL" (apex + first-level subdomains, free); https://www.cloudflare.com/ips-v4 and /ips-v6;
  (2026-12-07) Pages "Serving Pages" (SPA fallback without a top-level 404.html), Pages "Known issues" (no wildcard
  custom domain), Pages "Headers" (`_headers`), Workers "Static assets: single-page application"
  (`not_found_handling`).
- This repository: `docker-compose.image.yml`, `docs/release/OPENSHIP-COMPATIBILITY.md`, `OWNER-LOGIN-DEPLOYMENT.md`,
  `MIGRATION-AND-ROLLBACK-PLAN.md`, `docs/hardening/LOAD-TEST.md` and `RESTORE-DRILL.md` (PR #313),
  `packages/rab-server/src/database/runtime/connection-budget.ts`, `docs/DECISIONS-PENDING.md` items 2, 14, 24-26, 49, 52, 53
  (local-only); refreshed 2026-12-07 from `rab/db-setup.sh`, `scripts/migrate/owner-login/bootstrap.ts` and
  `legacy-logins.ts` (roles), `engine/core-modules/health/health.controller.ts`, `email-driver.factory.ts`,
  `environment-variables.ts`, `env/runtime.env.example`, `packages/rab-front/vercel.json` and `vite.config.ts`.
