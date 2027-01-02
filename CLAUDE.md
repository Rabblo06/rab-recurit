# rab — working agreements for AI-assisted development

Before modifying code, read `docs/HANDOFF.md` completely, inspect git status/diff,
and verify the handoff against current code. Continue relevant pending work;
do not trust stale text over repository evidence. Update that same canonical
handoff after substantial changes, including important new production modules.

Workforce staffing platform: one NestJS backend (`rab-server`, with the
`rab-worker` background process), one PostgreSQL database, three clients
(`rab-front` web console + venue portal, `rab-mobile` Flutter staff app,
`rab-iphone` native Swift app). Full
architecture, ERD, permission matrix, API structure, schema and milestone plan
live in `rab-workforce-architecture.md` at the repo root — read it before making
structural changes.

## Non-negotiable rules

- **Five enforcement layers on every sensitive operation, not one:** guard →
  service → org-scope query → **RLS policy** → (staff/venue-scoped tables) a
  second, tighter RLS predicate. A control that exists at only one layer is
  not implemented. Layer 2 (the service-level check) is the one people skip —
  put it in the service, not only the resolver/controller, because jobs, CLI
  commands and other services call services directly and never pass through a
  guard. See `rab-workforce-architecture.md` §5.2 and §5.7.
- **`organisationId` never comes from the client.** It is read from the
  verified session/token and bound into the DB session via `SET LOCAL`
  (`TenantContextService`). A request body containing `organisationId` is a
  validation failure (400), not a hint, and never a silent override.
- **One runtime login: the owner login `crewflow_owner`** (owner's final
  decision 2026-11-04, Option A, permanent; THREAT-MODEL.md PT-01). The API,
  the Worker, the CLI and the short-lived migration child all connect as it
  through one `PG_DATABASE_URL`. Its shape is fixed (M0 §5.1): NOSUPERUSER,
  NOBYPASSRLS, NOREPLICATION, NOCREATEDB; it INHERITs
  `rab_secure_owner` and `crewflow`, so it **owns every table**. CREATEROLE
  is needed only until the first start has created the schema roles: an
  admin marks the role with an expiring comment (24 h grace), the one-shot
  `db-setup` job (or the operator, for a `crewflow_owner` made by hand)
  removes CREATEROLE and the mark once the schema is complete (H250: in the
  same run, before rab-api and rab-worker start), and in production the
  boot gate refuses a CREATEROLE `crewflow_owner` without a valid, unexpired
  mark (`assertCreateRoleGate`, `owner-login-posture.ts`). The legacy
  roles `rab_owner`, `rab_app`, `rab_secure_owner`, `crewflow`,
  `crewflow_app` and `crewflow_worker` remain as **schema roles** that
  historical migrations and SECURITY DEFINER functions need. None of them is
  a runtime login, and a process connecting as one of them is refused. The
  boot gates, `assertRuntimeDbRole` and `tools/check-rls-coverage.ts` enforce
  the exact owner-login shape through ONE shared rule set
  (`database/boot-checks/owner-login-posture.ts`): the login itself (no SET
  ROLE); a MEMBER-semantics reachability walk that may reach nothing
  SUPERUSER, BYPASSRLS, CREATEDB, REPLICATION, dangerous-predefined or
  provider-admin; the exact role inventory; FORCE everywhere; and the
  expected ownership. Never add a second validator or a mode switch.
  Every protection the former restricted login gave and this one cannot
  keep is in the reviewed behaviour-change catalogue
  (`owner-login-behaviour-catalogue.ts`), with a severity and a reproducing
  test. A catalogue difference is never "fixed" by flipping a test to pass.
- **Database versions, URLs and TLS** (#227, #228, #230).
  - Supported PostgreSQL is **16–18**: one list, `SUPPORTED_POSTGRES_MAJORS`
    (`database/postgres/supported-majors.ts`), read by db-setup, the migrate
    child and boot gate 2. 15 cannot be added (the role model needs 16);
    19+ only once its fingerprints and goldens exist and are reviewed.
  - The database admin URL reaches only the one-shot `db-setup` job, as its
    `PG_DATABASE_URL` (H250, like Twenty's Helm chart). Everywhere else
    `PG_DATABASE_URL` means `crewflow_owner`; an admin login there is
    refused (exit 64), never used.
  - rab-api and rab-worker start only after db-setup succeeded and build
    the `crewflow_owner` URL themselves: db-setup writes a credential-free
    hand-over (the database address only) to the `crewflow-db-target`
    volume, mounted read-only on both, and the password is derived from
    `APP_SECRET`. Compose pins `PG_DATABASE_URL` and `PG_ADMIN_URL` (and
    `PG_ADMIN_DIRECT_URL`) to `""` on both, and both entrypoints refuse
    (exit 64) an admin URL, a missing or malformed hand-over, a second
    database URL and a role password (`PG_DATABASE_PASSWORD`, the retired
    `PG_DATABASE_APP_PASSWORD`) (`api-prestart.sh`, `worker-start.sh`,
    `never-in-runtime-env.ts`).
  - Production TLS accepts exactly `sslmode=require`, `verify-ca` or
    `verify-full`, and all three are enforced as full verification (chain
    and host name, `PG_PRODUCTION_SSLMODES` in `pg-tls.ts`); any other
    sslmode, or none, is refused. A private CA is given as PEM text in
    `PG_SSL_CA_CERT` or as a file in `PG_SSL_CA_CERT_PATH`, never both. It is
    validated at boot (`validatePgCaPem`) and never logged; it only picks the
    trusted root, and the chain and host-name checks stay on.
- **Every tenant-scoped table gets `organisation_id` + an RLS policy
  (`ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` + `USING` +
  `WITH CHECK`) in the *same* migration that creates it.** No exceptions, no
  "add the policy later" follow-up PR. **FORCE is now mandatory on every
  table without exception**: the runtime login is the owner, so a NOT FORCE
  table is unscoped for every query it runs, with no injection needed (G-01).
  `tools/check-rls-coverage.ts` enforces this; its `NOT_FORCED_ALLOWLIST` is
  empty and must stay empty.
  - **Pre-auth lookups** need to find a row before any tenant context exists
    (by email, slug or presented token hash). They use the M-T1 pattern
    (PreAuthTablesForceOwnerOnly1786721400000), never NOT FORCE:
    - the table is owned by the NOLOGIN `rab_secure_owner`;
    - it has FORCE, plus one PERMISSIVE policy `<table>_secure_owner_definer`
      TO rab_secure_owner USING / WITH CHECK
      `(CURRENT_USER = 'rab_secure_owner'::name)`;
    - the lookup is a narrow SECURITY DEFINER function owned by
      `rab_secure_owner`, with a pinned `search_path`.
  - Sixteen tables use this pattern today. The authoritative list is
    `PREAUTH_FORCE_TABLES` (`preauth-force-sql.ts`):
    - `user`, `login_history`, `refresh_token`, `password_reset_token`,
      `manager_workspace`, `worker_due_work`, `account_invite`,
      `user_session`, `user_auth_identity`, `member_invitation`,
      `email_change_request`, `released_host_label`, `login_handoff`,
      `organisation_invitation`;
    - `organisation` and `platform_admin` (no `organisation_id`, so they are
      checked in a separate pass).
  - A migration or script that reads or writes one of these tables as the
    owner login must `SET LOCAL ROLE rab_secure_owner` or go through a
    definer. Otherwise it sees zero rows: an "is the database empty?" check
    must never count these rows as the owner login.
  - Three `core` tables have no RLS at all because they hold no tenant data
    and no `organisation_id`: `migrations`, `permission` (global reference
    data) and `oauth_transaction_state` (pre-identity OIDC state, justified in
    OAuthTransactionState1786680300000).
  - RLS binds the owner login on **normal code paths only**. An injected
    statement can `SET ROLE`, rewrite a policy or drop FORCE. The owner
    accepted this (final prompt §2; THREAT-MODEL.md PT-01). The semantic
    posture monitor detects the change afterwards; it does not prevent it.
- **Write invariants that used to rest on a missing grant need a
  grant-parity guard.** The owner login inherits every privilege of the
  table owner. So "crewflow_app has no UPDATE/DELETE here" no longer
  protects anything on its own. Payroll immutability, definer-only writes
  and retention are examples (PAY-1).
  - In the same migration that creates such a table, attach
    `core.owner_login_grant_parity_guard()`
    (OwnerLoginGrantParityGuards1786721420000).
  - Add the table to `GRANT_PARITY_TARGETS`.
  - Writes then go through a SECURITY DEFINER function owned by `crewflow`
    or `rab_secure_owner`, or after `SET LOCAL ROLE crewflow` (migrator,
    provisioner).
- **Never change the session role at session level.** Use only `SET LOCAL
  ROLE` / `set_config('role', …, true)` inside a transaction, and restore it
  where the caller's transaction continues. A session-level SET ROLE
  survives COMMIT and would poison the pooled connection (G-09). Pools reset
  the role on checkout and `TenantContextService` asserts `current_user =
  session_user` (`database/postgres/session-role-reset.ts`). Never use
  `DISCARD ALL` inside a transaction.
  - **One reviewed exception (2026-11-04):** the Worker's workspace
    daily-check (drift and orphan) connections
    (`rab-worker/.../workspace-daily-checks.loops.ts`,
    `actAsProvisioningRole`) run a session-level `SET ROLE crewflow`. This
    is allowed only because each one is a dedicated `pg.Client`, never a
    pool. It is private to that module, runs only that module's fixed
    statements (no request input), verifies `current_user` after the SET,
    and repeats the SET on every reconnect. It is not a privilege
    boundary: the owner login can act as `crewflow` anyway. Any other
    session-level SET ROLE needs its own SECURITY TRADE-OFF review and an
    entry here.
  - **TO-1 (owner decision 2026-12-17, auth-cache layer 1):** G-09 layer 2,
    the per-transaction role reset, is folded into the binding statement
    instead of a separate `RESET ROLE`. Every TenantContextService binder
    and the auth snapshot's membership bind still reset and check the role.
    ```
    SECURITY TRADE-OFF (TO-1)
    Decision:   G-09 layer 2 is set_config('role', NULL, true) inside the
                binding SELECT (a fenced OFFSET 0 subquery). The outer query
                then reads current_user / session_user, and the transaction
                fails closed (TenantSessionRoleError) if they differ. NULL
                is set_config's reset request: the role returns to its
                DEFAULT exactly as RESET ROLE did, so a login started with
                another role (-c role=..., ALTER ROLE ... SET role) is still
                refused ('none' would have run it as the login itself).
    Reason:     Saves one round trip per tenant transaction (two per request).
    Risk:       The reset is transaction-local. A poisoned session-level role
                is back on the connection after COMMIT or ROLLBACK. Layer 1
                (RESET ROLE on every pool checkout) is what cleans the
                connection. Each tenant transaction resets again. If
                PostgreSQL ever read current_user before the inner
                set_config, the check sees the un-reset role and refuses
                (availability, never escalation).
    Mitigation: Layer 1 (session-role-reset.ts) still resets on every
                checkout and now fails closed: if that reset fails, the
                client is ended before the caller's first statement and
                dropped by the pool (lead decision 2026-12-17). The
                current_user = session_user check is unchanged.
                Poisoned-connection tests (tenant-context-framing,
                auth-security-snapshot, checkout-role-reset-fail-closed
                integration specs) run in CI on PG 16, 17 and 18
                (ci-twenty-tests "TO-1 role reset" step). They cover every binder
                shape, the M2 statement, and the reverts after COMMIT and
                ROLLBACK. Measured identical on PG 16.15, 17.12 and 18.6. If a
                version behaves differently, that version keeps the separate
                statement.
    Reversal:   Send RESET_ROLE_SQL before the bind again and drop
                TX_ROLE_RESET_ITEM (tenant-context.service.ts).
    ```
- **New database objects are owned by a schema role, never by the login.**
  - Tables, functions and schemas belong to `crewflow` (through
    `withCrewflowCoreCreate`) or `rab_secure_owner`.
  - The boot gate refuses anything in `core`, `public` or a workspace schema
    that `crewflow_owner` owns directly.
  - A change to a policy, function body, trigger, RLS flag or the audit_log
    ACL also changes the semantic posture golden (`posture-drift/`). Regenerate
    the golden for each PG major from a migrations-only database and review it
    like code. Never regenerate it from a database under investigation.
- **Fail closed.** A permission check that throws denies. Missing config
  refuses to boot (env is validated on process start). An unknown state
  transition is rejected, never silently accepted. A query run with no tenant
  context bound returns zero rows, never all rows.
  - **Upgrade failures (OWNER-DB-ULTIMATE Part B3; replaces the earlier C3
    "continue on migration failure" exception):** a failed migration, or a
    version too old to upgrade from, refuses to start (exit 66 or 65) and
    retries on the next start. Only a failed upgrade COMMAND, after every
    migration applied and the post-checks passed, starts degraded (exit 70):
    the API serves, `/healthz` shows `upgradeFailed: true`, and the affected
    workspaces are blocked ("Workspace is being upgraded"). `--force` exists
    only on the manual `upgrade` command. Do not widen this: no other gate
    may be downgraded (`migrate-on-start.ts`, `api-prestart.sh`).
- **404, not 403, for a record outside the caller's tenant, venue, or own
  scope.** A 403 confirms the row exists, which is itself a disclosure. 403 is
  reserved for "this exists and you may see it exists, but you categorically
  lack the permission" (e.g. a `MANAGER` hitting `payroll:approve`).
- **No raw `status` value ever accepted from a client.** Mutations name the
  action (`publishShift`, `acceptOffer`), not the target state
  (`updateShift({status: 'PUBLISHED'})`). Transitions are validated against the
  tables in `rab-workforce-architecture.md` §1.1 via `assertTransition`, which
  throws `InvalidTransitionError` (409) on anything not explicitly listed.
- **`engine/` never imports from `modules/`.** `engine/` is platform machinery
  (auth, permissions, secrets, audit, file storage, email, queue, tenant
  context). `modules/` is the staffing domain (staff, venue, scheduling,
  attendance, payroll). The dependency only flows one way.
- **Import boundaries only shrink** (#191, `tools/check-import-boundaries.cjs`,
  in the required ci-security gate). Four rules are counted per file:
  engine→modules, Worker→rab-server outside `engine/worker-shared/`,
  rab-front feature→feature and rab-mobile feature→feature. Today's
  violations are `tools/import-boundaries.baseline.json`. It must match the
  tree exactly and may only shrink against the PR's base branch. A new
  violation means importing through the owning surface instead. Growth is
  allowed only by an exact, owner-dated entry in
  `tools/import-boundaries.approved.json` (rule, file, from, to, optional
  target). CI reads that file **from the base branch (main)** (#225), so an
  approval works only after it has merged in its own PR, and a diff that
  changes it together with any `tools/*.baseline.json` fails. Remove the
  entry once it is used. Never edit the tool's logic to let a change through.
- **Money is always integer pence.** The database column is `bigint`; in code
  `Pence` is a JS `number` that must stay a safe integer (`assertSafePence`
  refuses anything else, and the server's `bigintAsNumber` column transformer
  calls it on every read and write). Never a float, never a string used for
  arithmetic. Use `@rab/shared`'s `money.ts`.
- **Worked-minutes calculation lives in exactly one place**: `@rab/shared`'s
  `duration.ts` (`computeWorkedMinutes`). Its callers are the server's
  attendance and offer services, which store the result as `worked_minutes`;
  payroll and the Worker's reports read that stored value, and the web and
  iPhone clients display the server's `workedMinutes` (rab-mobile and
  rab-iphone are Dart and Swift and cannot import it). Do not reimplement it
  anywhere.
- **Permissions are resolved server-side per request**, never read off the JWT.
  Use the `PermissionGuard(flag)` mixin factory declaratively on the
  handler — never an inline `if` check in a resolver/controller body.
- **Every service method that a guard protects re-checks the same flag
  itself** (layer 2, SF-2): call `PermissionsService.assertPermissionTx(flag)`
  inside the method's own transaction, before reading any row. It only ever
  throws 403, so a missing permission never reveals whether a record exists.
  Records outside the caller's scope still get 404 after the check. Jobs,
  CLI commands and other services call services directly, so a check that
  lives only in the guard is not implemented.
- **`audit_log` is insert-only.**
  - No update or delete route may ever be added for it, at the application
    layer or in the database grants. `UPDATE`, `DELETE` and `TRUNCATE` are
    revoked from `crewflow` (the owner) and from `crewflow_app` in the same
    migration that creates the table.
  - Since the owner login, the database can no longer guarantee this against
    injected SQL: the owner can re-grant itself (BC-07, owner-accepted).
    Security-relevant events are therefore also emitted to the external
    append-only audit sink (`engine/core-modules/audit-sink`).
  - In production an unset sink (`CREWFLOW_AUDIT_SINK`) falls back to the
    stdout sink with a boot warning, `none` and `file` are refused, and the
    process fails closed when a write to the sink fails.
- **Rate resolution is snapshotted at confirmation** (`assignment → staff role
  rate → venue role rate → org default`), never recalculated later. A rate
  change must not reprice historical work.
- **Passwords hash with argon2id** (`m=19456, t=2, p=1` minimum), never
  bcrypt/MD5/SHA/custom crypto. Login responses are timing- and
  message-uniform for wrong-email vs wrong-password — run the hash even when
  the account doesn't exist.
- **Migrations only.** `synchronize: false` always. Every schema change is a
  versioned TypeORM migration, never edited after merge.
- **Upgrade commands and structure levels belong to a minor release only**
  (#219). The registries stay keyed by major-minor
  (`upgrade-commands/registry.ts`). A patch release (0.6.1) carries no
  upgrade command, workspace command or structure level: its only step is
  its TypeORM migrations, and a patch-keyed registry entry is refused
  (exit 64, `upgrade-registry-key.ts`). A patch upgrades only from earlier
  published versions of its own minor line, whose `.0` must be in
  `CREWFLOW_PREVIOUS_VERSIONS`; any other jump is refused (exit 65,
  `upgrade-version.ts`). A fix that needs an upgrade command or a structure
  change ships as the next minor. Images are published only by
  `publish-image.yaml` (a published GitHub release, or a manual run with
  mode=publish), after the owner approves the `release` environment, and
  are deployed by digest
  (`CREWFLOW_IMAGE_TAG=sha256:…`), never by tag.
- **Production upgrades need no deployment ID or approval token** (owner
  decision 2026-11-05, BC-11, like Twenty). Both stay available as an opt-in
  and are off by default. Do not reintroduce them as a requirement, and do
  not describe them as a production control. What protects an upgrade is the
  migration lock, the identity and refusal gates, the posture and semantic
  goldens, RLS, and the mandatory pre-upgrade backup in the runbook. A
  mistaken upgrade is recovered by restore-from-backup only.
- **The API migrates on start in production** (owner decision 2026-11-05,
  "EXACTLY LIKE TWENTY", G-07 accepted). There is no `rab-migrate` release
  step; the Worker never migrates (`DISABLE_DB_MIGRATIONS`). Run one API
  server and deploy stop-then-start, never rolling or blue-green (C5).
- **Every value reaches SQL as a bound parameter; every identifier comes from
  an allow-list.** One injected statement runs with the schema owner's
  privileges (PT-01).
  - `tools/check-sql-injection.cjs` fails CI on any template-literal SQL with
    `${…}`, any dynamic WHERE / ORDER BY builder and any DDL identifier
    template unless it carries a reviewed `// sql-injection-reviewed: <why>`
    comment.
  - The lint is a text scan, not a complete defence. The adversarial tests
    and the reviews remain required.
- **No mock production logic.** No fake login, fake timer, fake sync between
  web and mobile, or seeded dashboard numbers. A running-shift timer renders
  `serverNow − clockInAt` from the attendance record, never client-local
  elapsed time — a client-driven timer both fakes progress and lets a changed
  device clock inflate paid hours.
- **Never invent a business rule silently where it touches payroll, compliance,
  permissions, attendance, or data retention.** Flag the assumption explicitly
  instead — see `rab-workforce-architecture.md` §1 for the assumptions already
  agreed (A1–A12).

## When you find a security gap

Use the **security finding** format in `rab-workforce-architecture.md` §5.8 —
severity, actor→action→consequence, file:line, root cause, fix, regression
test. Never write "consider improving security" as a substitute for a finding.

## When you choose convenience over a stricter control

Stop and write the **security trade-off** block from §5.8 in your response so
it can be vetoed before it ships.

## Commands

```bash
yarn start   # server + front concurrently, worker after server is healthy
yarn mobile  # flutter run in packages/rab-mobile (extra args pass through)
yarn build   # nx run-many build across the workspace
yarn lint    # nx run-many lint
yarn test    # nx run-many test
```

## Resolved gotchas (read before you hit them again)

- **`@rab/shared`/`@rab/ui` are dual-published (CJS + ESM).** Each builds
  twice — `tsconfig.lib.json` (ESM, → `dist-esm`) for Vite/browser consumers,
  `tsconfig.lib.cjs.json` (CommonJS, → `dist-cjs`) for Node/`rab-server`
  consumers — selected via `package.json`'s `exports` map
  (`import`/`require` conditions). `dist-cjs/package.json` (`{"type":
  "commonjs"}`, written by the build) overrides the package-level `"type":
  "module"` for just that directory — without it Node treats every `.js`
  under the package as ESM regardless of which build produced it. If you add
  a third workspace library that's imported from both `rab-server` and
  `rab-front`/`rab-mobile`, copy this pattern, don't reinvent it.
- **`rab-server`'s dev/migration/command entrypoints run on `ts-node`
  (`--transpile-only`), never `tsx`.** `tsx` is esbuild-based and does not
  implement TypeScript's `emitDecoratorMetadata` — any file with a
  TypeORM/NestJS decorator that relies on reflected property types (e.g.
  `@PrimaryGeneratedColumn()`, `@Column()` with no explicit `type`) throws
  `Cannot read properties of undefined ('constructor')` under `tsx`, silently
  works under `ts-node`. `rab-front`'s Vite dev server is unaffected (esbuild
  there only ever transpiles plain React/TS, no runtime-reflected decorators).
- **Every `@Column()` on a property typed with a `@rab/shared` string-union
  alias (`UserStatusType`, `PayrollRecordStatusType`, ...) needs an explicit
  `type: 'text'`.** TS type aliases don't exist at runtime, so
  `emitDecoratorMetadata` reflects them as `Object`, and TypeORM rejects
  `Object` as an unsupported column type. Plain `string`/`boolean`/`Date`
  properties don't need this — only alias types.
- **Nx in a git worktree writes to the MAIN checkout's cache.** Nx 22 points
  the cache and task database of any git worktree at the main worktree
  (`getMainWorktreeRoot`), whatever `NX_WORKSPACE_ROOT_PATH` says. In an
  agent worktree, set all three of `NX_WORKSPACE_ROOT_PATH`,
  `NX_CACHE_DIRECTORY` and `NX_WORKSPACE_DATA_DIRECTORY` to the worktree
  before any `nx` command, or you will write into the owner's checkout.
- **Required checks are the five gate jobs** (`ci-security gate`,
  `ci-server gate`, `ci-worker gate`, `ci-e2e gate`, `ci-pdf-equality
  gate`). They always report, even when the path filters skip the suites,
  so a skipped suite counts as a pass only when its files did not change.
  A green push run on main tests only the last push's diff. A batch of
  merges is proven by the batch PR's run, not by the final main run.
- **`ci-e2e gate` on a PR proves the live e2e in Chrome only** (owner
  decision 2026-12-24, plan §6g; THREAT-MODEL.md 2026-12-25 entry). Firefox
  and Safari (WebKit) run on every push to `main`, nightly
  (`ci-e2e-cross-browser.yaml`), before every release (`publish-image.yaml`
  refuses a commit without a green three-browser run) and on PRs labelled
  `e2e-all-browsers` — use that label for sign-in, cookies, the edge Worker,
  file downloads, PDFs or the realtime client. This is the only loosened
  check; nothing else is skipped or narrowed.

  ```
  SECURITY TRADE-OFF
  Decision:   Chrome-only live e2e on PRs.
  Risk:       a Firefox- or Safari-only break can reach main and is caught
              within one push or one night.
  Mitigation: three browsers on main, nightly and before release, plus the
              e2e-all-browsers label.
  Reversal:   restore the three-browser install and projects on PRs
              (ci-e2e.yaml: `browsers: all` for every event).
  ```

## Conventions

- Prettier: `singleQuote`, `trailingComma: all`, `endOfLine: lf`.
- Every domain module under `modules/` follows the same internal shape:
  `*.module.ts`, `controllers/`, `resolvers/`, `services/`, `entities/`, `dto/`,
  `jobs/`, `listeners/`, `constants/`, `exceptions/`, `__tests__/`.
- **Client apps (`rab-front`, `rab-mobile`) are feature-per-folder, not
  type-per-folder.** New code goes inside its feature's folder — never in a
  top-level `pages/`, `components/`, or `lib/` bucket sorted by file kind;
  those don't exist in `rab-front` anymore, on purpose. Each feature folder
  owns its own page(s), drawers/modals, and feature-local styles, and should
  be self-contained: importable on its own, without another feature reaching
  into it.
  - `rab-front`: `src/features/<domain>/` — currently `ai`, `audit`, `auth`,
    `dashboard`, `errors`, `help`, `notifications`, `offers`, `onboarding`,
    `payroll`, `scheduling`, `settings`, `users`, `venues`,
    `workspace-host`.
  - `rab-mobile`: `lib/features/<domain>/` — the same rule, already in place
    before `rab-front` adopted it; match its shape for new mobile domains.
  - `src/shared/` (`rab-front` only) is for code used by **three or more**
    features — the `api` client, `theme`/`timeAgo` utils, generic UI
    primitives (`Drawer`, `ViewBar`, `TableFooter`, `RightSidePanel`). Used
    by only one or two features → it belongs in those features' folders, not
    `shared/`. Don't pre-emptively generalize a component just because it
    might be reused someday.
  - `src/shell/` (`rab-front` only) is the app chrome that composes
    features (`Layout`, `AdminDropdown`, `GlobalSearch`, `CommandPalette`).
    It may import from any feature; no feature may import from `shell/`.
  - This is the same underlying rule as `modules/<domain>/` above, just
    shaped differently per runtime (NestJS module vs. React feature vs.
    Flutter feature) — find code by domain, never by file type.
- Resolvers and controllers are transport adapters only — business logic lives
  in `services/`, called identically from both, so a rule enforced on the
  console can never be missing on mobile or vice versa.
- `class-validator` DTOs use `forbidNonWhitelisted: true` globally (already
  wired in `main.ts`) — the anti-mass-assignment control. A body carrying
  `organisationId`, `status`, or any field the DTO doesn't declare gets a 400,
  not a silently-ignored or silently-applied field. Never spread a client
  object into an entity update; map allowed fields explicitly with
  `pickFields(dto, ALLOW_LIST)` and a typed allow-list per site (SF-7), plus a
  spec that keeps the allow-list in step with the DTO.

## Testing floor

From M1 onward (the moment auth + tenancy exist), every PR touching
authorisation, tenancy, or a state machine needs the matching **abuse-case**
test from `rab-workforce-architecture.md` §1.2 — the denial, not just the
happy path. Every new tenant-scoped table needs an integration test that runs
a query with no tenant context bound **as the owner login `crewflow_owner`**
and asserts zero rows back. Run as the owner login, this proves FORCE; run as
a non-owner, it proves nothing.
`THREAT-MODEL.md` gets a new entry, in the same PR, for any feature touching
auth, money, or another person's data — not written after the fact.

- **Spec files are type-checked** (#217). `rab-server:lint` and
  `rab-worker:lint` also run `tsc --noEmit -p tsconfig.spec.json`, because
  ts-jest with `isolatedModules` reports no type errors. Fix a spec type
  error properly, never with `any` or `@ts-ignore`.
- **The `rab.actor_type = 'worker'` marker opens the `*_worker_*` RLS
  policies**, so only trusted server code may set it.
  `__tests__/static/worker-actor-type-trusted-only.spec.ts` pins the exact
  sites per file in rab-server and rab-worker (any `actorType` assignment,
  any raw `set_config('rab.actor_type'` / `SET rab.actor_type` outside
  `TenantContextService`). A new site needs review and a spec change in the
  same PR; never set it from a JWT, request body, queue payload or Redis.
