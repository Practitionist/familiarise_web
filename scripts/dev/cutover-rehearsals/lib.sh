#!/usr/bin/env bash
# Shared helpers for the cutover rehearsals 3 to 8. Source it; never run it.
# Every database is a throwaway native Postgres 17 cluster on localhost, in UTC.
# Nothing here reads a .env file or touches a hosted project.

REH_PG="${REH_PG:-/opt/homebrew/opt/postgresql@17/bin}"
REH_ROOT="$(git rev-parse --show-toplevel)"
REH_ALL=()
REH_HEAVY_LOCK="${REH_HEAVY_LOCK:-/tmp/fw-heavy.lock}"
export PRISMA_HIDE_UPDATE_MESSAGE=1 CHECKPOINT_DISABLE=1

reh_die() { echo "rehearsal: $*" >&2; exit 1; }

# A URL is local only when its host is localhost or 127.0.0.1 (or a socket directory in host=).
reh_assert_local() {
  local url="$1"
  [[ "$url" =~ ^postgres(ql)?://[^@/]*@(localhost|127\.0\.0\.1)(:[0-9]+)?/ ]] ||
    [[ "$url" =~ host=/ ]] ||
    reh_die "refusing a non-local database URL"
}

# Some rehearsals edit and commit migrations: they refuse anywhere but a wip/ branch unless forced.
reh_assert_history() {
  [[ -f "$REH_ROOT/prisma/migrations/migration_lock.toml" ]] ||
    reh_die "no history in prisma/migrations: run node_modules/.bin/tsx scripts/db/cutover-history.ts"
}

reh_assert_scratch_branch() {
  local branch
  branch="$(git -C "$REH_ROOT" rev-parse --abbrev-ref HEAD)"
  [[ "$branch" == wip/* || "${REH_ALLOW_ANY_BRANCH:-}" == 1 ]] ||
    reh_die "branch $branch is not wip/*: a rehearsal edits prisma/migrations, which must never reach a PR"
}

# reh_start_cluster [extra postgres -c settings...]: sets REH_DIR, REH_PORT; stops the cluster on exit.
reh_start_cluster() {
  [[ -x "$REH_PG/initdb" ]] || reh_die "no Postgres 17 at $REH_PG (brew install postgresql@17)"
  REH_DIR="$(mktemp -d /tmp/fw-rehearsal-XXXXXX)"
  REH_PORT=$((20000 + RANDOM % 20000))
  "$REH_PG/initdb" -D "$REH_DIR/data" -U postgres --auth=trust -E UTF8 >/dev/null || reh_die "initdb failed"
  local extra=() s
  for s in "$@"; do extra+=(-c "$s"); done
  "$REH_PG/pg_ctl" -D "$REH_DIR/data" \
    -o "-p $REH_PORT -k $REH_DIR -c listen_addresses=localhost -c timezone=UTC ${extra[*]:-}" \
    -l "$REH_DIR/log" -w start >/dev/null || { cat "$REH_DIR/log"; reh_die "pg_ctl start failed"; }
  REH_ALL+=("$REH_DIR")
  trap reh_cleanup EXIT
  # Supabase's roles: a plain server lacks them, and the lockdown migration and the grants mention them.
  [[ "${REH_NO_ROLES:-}" == 1 ]] ||
    reh_psql postgres -q -c "CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;" >/dev/null
  echo "cluster: $("$REH_PG/postgres" --version), port $REH_PORT, dir $REH_DIR"
}

# Restores the migration history and schema.prisma a rehearsal edited, then removes the cluster.
reh_cleanup() {
  if [[ -n "${REH_BACKUP:-}" && -d "$REH_BACKUP" ]]; then
    rm -rf "$REH_ROOT/prisma/migrations"
    cp -R "$REH_BACKUP/migrations" "$REH_ROOT/prisma/migrations"
    cp "$REH_BACKUP/schema.prisma" "$REH_ROOT/prisma/schema.prisma"
  fi
  reh_stop_cluster
}

# reh_backup: remember the migration history and schema.prisma so cleanup puts them back.
reh_backup() {
  REH_BACKUP="$(mktemp -d /tmp/fw-rehearsal-backup-XXXXXX)"
  cp -R "$REH_ROOT/prisma/migrations" "$REH_BACKUP/migrations"
  cp "$REH_ROOT/prisma/schema.prisma" "$REH_BACKUP/schema.prisma"
}

reh_stop_cluster() {
  local d
  for d in ${REH_ALL[@]+"${REH_ALL[@]}"}; do
    "$REH_PG/pg_ctl" -D "$d/data" -m immediate stop >/dev/null 2>&1
    rm -rf "$d"
  done
  REH_ALL=(); REH_DIR=""
  [[ -n "${REH_BACKUP:-}" ]] && rm -rf "$REH_BACKUP"
}

reh_url() { echo "postgresql://postgres:postgres@localhost:$REH_PORT/${1:-postgres}"; }
reh_psql() { local db="$1"; shift; "$REH_PG/psql" -h localhost -p "$REH_PORT" -U postgres -d "$db" -v ON_ERROR_STOP=1 "$@"; }
reh_createdb() { "$REH_PG/createdb" -h localhost -p "$REH_PORT" -U postgres "$1"; }

# reh_prisma_env <db>: every Prisma variable points at the throwaway database; the shadow database is migrations_shadow.
reh_prisma_env() {
  export DATABASE_URL DIRECT_URL SHADOW_DATABASE_URL
  DATABASE_URL="$(reh_url "$1")"; DIRECT_URL="$DATABASE_URL"
  SHADOW_DATABASE_URL="$(reh_url migrations_shadow)"
  reh_assert_local "$DATABASE_URL"; reh_assert_local "$SHADOW_DATABASE_URL"
}

# reh_prisma <args...>: the repo's pinned Prisma CLI, from the worktree root.
reh_prisma() { (cd "$REH_ROOT" && node_modules/.bin/prisma "$@"); }

# Where logs and result tables go.
REH_OUT="${REH_OUT:-/tmp/fw-rehearsals}"
mkdir -p "$REH_OUT"

# reh_case <table-file> <label> <command...>: runs it from the worktree root, keeps the full output in
# $REH_OUT/logs, and appends "| label | command | exit | message |" with the lines that carry the verdict.
reh_case() {
  local table="$1" label="$2"; shift 2
  local log slug msg rc
  mkdir -p "$REH_OUT/logs"
  slug="$(echo "$label" | tr -c 'A-Za-z0-9\n' '_' | cut -c1-60)"
  log="$REH_OUT/logs/$(basename "$table" .md)-$slug.log"
  (cd "$REH_ROOT" && "$@") >"$log" 2>&1
  rc=$?
  msg="$(grep -E "^Error|P[0-9]{4}|::error|::warn|check-migrations:|migrate-gate:|Database schema|have not yet|have failed|failed to apply|DEPLOY PREVIEW|Can't reach|not empty|diverge|modified|No migration found|inert|ok —|ERROR:" "$log" |
    sed -E 's/::error title=[^:]*:://; s/\|/\\|/g' | awk '!seen[$0]++' | head -4 | tr '\n' ' ' | cut -c1-330)"
  printf '| %s | `%s` | %s | %s |\n' "$label" "$(echo "$*" | sed -E 's#node_modules/.bin/##g; s#postgresql://[^ ]*#<url>#g' | cut -c1-90)" "$rc" "${msg:-(no verdict line)}" >>"$table"
  return 0
}

reh_case_header() { printf '| case | command | exit | message |\n|---|---|---|---|\n' >>"$1"; }

# reh_row_counts <db> [port]: "table count md5-of-rows" for every public table, sorted by name.
# Read in a UTC session unless REH_COUNT_TZ is set to something else (empty: the database's own default).
reh_row_counts() {
  local port="${2:-$REH_PORT}" db="$1" q tz="${REH_COUNT_TZ-UTC}"
  local envtz=(); [[ -n "$tz" ]] && envtz=(PGTZ="$tz")
  "$REH_PG/psql" -h localhost -p "$port" -U postgres -d "$db" -At -c "SELECT format('SELECT %L, count(*), coalesce(md5(string_agg(t::text, %L ORDER BY t::text)), %L) FROM %I.%I t', relname, '|', '-', 'public', relname) FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r' ORDER BY relname" |
    while IFS= read -r q; do env ${envtz[@]+"${envtz[@]}"} "$REH_PG/psql" -h localhost -p "$port" -U postgres -d "$db" -At -F' ' -c "$q"; done
}

# reh_seed <db> [mode]: the repo's seed (prisma/seed.ts) on a throwaway database; the seed's own host guard is satisfied for localhost only.
reh_seed() {
  reh_prisma_env "$1"
  reh_assert_local "$DATABASE_URL"
  (cd "$REH_ROOT" && UPSTASH_REDIS_REST_URL=http://localhost:9 UPSTASH_REDIS_REST_TOKEN=dummy PAN_ENCRYPTION_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef BETTER_AUTH_SECRET=dummy-secret-for-local-rehearsal-0123456789abcdef SEED_MODE="${2:-small}" SEED_TARGET_CONFIRM=localhost node_modules/.bin/tsx prisma/seed.ts)
}
