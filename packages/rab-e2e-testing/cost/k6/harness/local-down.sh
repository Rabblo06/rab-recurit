#!/usr/bin/env bash
# local-down.sh: removes the two local-up.sh containers, by exact name only (never a prune, never another container),
# and the per-run password files local-up.sh wrote.
set -euo pipefail
# Git Bash on Windows would rewrite the "^/name$" filters below as paths.
export MSYS_NO_PATHCONV=1
prefix="${HARNESS_CONTAINER_PREFIX:-crewflow-k6}"
[[ "$prefix" =~ ^[a-z0-9][a-z0-9-]*$ ]] || { echo "local-down: bad HARNESS_CONTAINER_PREFIX" >&2; exit 1; }
for n in "$prefix-k6" "$prefix-pg" "$prefix-redis"; do
  if [ -n "$(docker ps -a --filter "name=^/${n}\$" --format '{{.Names}}')" ]; then docker rm -f "$n" >/dev/null && echo "local-down: removed $n"; fi
done
secrets="${HARNESS_SECRETS_DIR:-$(node -p "require('path').join(require('os').tmpdir(), '$prefix')")}"
rm -f "$secrets/su-pw" "$secrets/harness.env"
