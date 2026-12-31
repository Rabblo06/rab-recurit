#!/usr/bin/env bash
# Adds what the C1 polling screens need on top of the harness's deterministic seed (seed/seed.js), deterministically:
#   1. Venue requests: the base seed creates no venue-requested shifts, so Sent Shifts (VM), Venue Offers and the venue
#      offer pipeline would be empty. Every second non-draft shift at each Venue Manager's venue (ordered by start, id)
#      becomes that VM's request (`requested_by`), keeping its manager1 owner (`created_by`), its offers and assignments.
#      About half of each venue's 31 days of shifts, i.e. a busy venue's history plus its upcoming requests.
#   2. Platform admins for the admin panel Health tab: ceo@org01 (load generator; the API has no onboarding gate) and
#      manager1@org05 (the real web client: a CEO without an own workspace is sent to /onboarding by the web shell).
# Runs as the bootstrap superuser INSIDE costaudit-pg (never a host client, never another database), only after the
# disposable-database marker check. Idempotent.
set -euo pipefail
. "$(dirname "$0")/../lib/common.sh"
OUT="${OUT:?OUT not set}"; assert_outside_main "the results directory (OUT)" "$OUT"; mkdir -p "$OUT"
[ "$(q "select shobj_description(oid,'pg_database') from pg_database where datname='rab'")" = "crewflow-cost disposable measurement database" ] ||
  die "costaudit-pg does not carry the disposable marker; refusing"
[ "$(q "select count(*) from core.organisation where slug like 'costaudit-%'")" -ge 5 ] || die "seed the harness first (at least orgs 1-5)"

# §84 C5: shifts and venue-manager links are in each workspace's own schema (the old core copies are dropped), so the
# update runs once per READY workspace schema.
psql_su <<'SQL' > "$OUT/seed-screen-traffic.log"
BEGIN;
CREATE TEMP TABLE screen_counts (k text, n bigint) ON COMMIT PRESERVE ROWS;
DO $seed$
DECLARE w text; n bigint;
BEGIN
  FOR w IN SELECT schema_name FROM core.workspace_schema_registry WHERE status = 'READY' AND schema_name ~ '^workspace_[0-9a-f]{32}$' ORDER BY 1 LOOP
    EXECUTE format($q$
      WITH vm AS (
        SELECT u.id AS user_id, mv.venue_id
          FROM core."user" u
          JOIN core.manager_profile mp ON mp.user_id = u.id AND mp.type = 'venue'
          JOIN %1$I.manager_venue mv ON mv.manager_profile_id = mp.id
         WHERE u.email LIKE 'venuemanager%%@org%%.example.test'
      ), ranked AS (
        SELECT s.id, vm.user_id, row_number() OVER (PARTITION BY s.venue_id ORDER BY s.starts_at, s.id) AS n
          FROM %1$I.shift s JOIN vm ON vm.venue_id = s.venue_id
         WHERE s.status <> 'draft'
      )
      UPDATE %1$I.shift s SET requested_by = r.user_id FROM ranked r WHERE s.id = r.id AND r.n %% 2 = 0 AND s.requested_by IS DISTINCT FROM r.user_id$q$, w);
    EXECUTE format('SELECT count(*) FROM %I.shift WHERE requested_by IS NOT NULL', w) INTO n;
    INSERT INTO screen_counts VALUES ('requested_shifts', n);
    EXECUTE format('SELECT count(*) FROM %I.shift WHERE requested_by IS NOT NULL AND ends_at > now()', w) INTO n;
    INSERT INTO screen_counts VALUES ('requested_upcoming', n);
  END LOOP;
END
$seed$;
INSERT INTO core.platform_admin (user_id, granted_at)
  SELECT id, now() FROM core."user" WHERE email IN ('ceo@org01.example.test', 'manager1@org05.example.test')
  ON CONFLICT (user_id) DO NOTHING;
COMMIT;
SELECT k || '=' || sum(n) FROM screen_counts GROUP BY k ORDER BY k;
SELECT 'platform_admins=' || count(*) FROM core.platform_admin WHERE revoked_at IS NULL;
SQL
for w in $(q "select schema_name from core.workspace_schema_registry where status = 'READY' and schema_name ~ '^workspace_[0-9a-f]{32}\$' order by 1"); do
  q "vacuum analyze \"$w\".shift" >/dev/null
done
log "screen-traffic seed: $(tr '\n' ' ' < "$OUT/seed-screen-traffic.log")"
