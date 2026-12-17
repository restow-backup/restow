#!/bin/sh
# Collects the figures of a performance measurement from a running installation and prints
# them as Markdown: how long jobs and agent runs take and wait, where the database spends its
# time and space, and what the containers use. It only reads: every query runs in a read-only
# transaction, nothing is written, no setting is changed, nothing is restarted.
#
#   sh scripts/perf/collect.sh [compose directory] > perf-report.md
#
# Run it on the installation's host, in (or naming) the directory with its docker-compose.yml
# and .env (default: the current directory). RESTOW_PERF_PSQL replaces the psql command
# (default: `docker compose exec -T postgres psql -U <POSTGRES_USER> -d <POSTGRES_DB>`), for a
# database reached another way. RESTOW_PERF_DAYS sets the window of the job figures (30).
set -eu

dir=${1:-.}
days=${RESTOW_PERF_DAYS:-30}
case "$days" in
  '' | *[!0-9]*) echo "collect: RESTOW_PERF_DAYS must be a whole number of days" >&2; exit 64 ;;
esac

setting() {
  value=""
  if [ -f "$dir/.env" ]; then
    value=$(grep "^$1=" "$dir/.env" | tail -n 1 | cut -d= -f2- | tr -d "\"'\r")
  fi
  printf '%s' "${value:-$2}"
}

if [ -n "${RESTOW_PERF_PSQL:-}" ]; then
  psql_cmd=$RESTOW_PERF_PSQL
else
  psql_cmd="docker compose --project-directory $dir exec -T postgres psql -U $(setting POSTGRES_USER restow) -d $(setting POSTGRES_DB restow)"
fi

# One query, read-only, as a Markdown table (header from the column names).
table() {
  # shellcheck disable=SC2086 # psql_cmd is a command line
  { printf 'SET default_transaction_read_only = on;\nBEGIN READ ONLY;\n%s\nCOMMIT;\n' "$1"; } |
    $psql_cmd -X -q -A -F '|' -v ON_ERROR_STOP=1 -P footer=off 2>&1 |
    grep -v '^SET$\|^BEGIN$\|^COMMIT$' |
    awk -F'|' 'NR == 1 { print "| " $0 " |"; s = "|"; for (i = 1; i <= NF; i++) s = s " --- |"; print s; next }
               { print "| " $0 " |" }' |
    sed 's/|/ | /g; s/  */ /g; s/^ //; s/ $//'
  echo
}

# The number a query returns (one value), or nothing when the query fails.
value() {
  # shellcheck disable=SC2086
  printf 'BEGIN READ ONLY;\n%s\nCOMMIT;\n' "$1" | $psql_cmd -X -q -A -t 2>/dev/null | grep -v '^BEGIN$\|^COMMIT$' | head -n 1
}


echo "# Restow performance figures"
echo
echo "Collected $(date -u '+%Y-%m-%d %H:%M UTC'), window $days days, read-only."
echo

echo "## Installation"
echo
table "SELECT current_setting('server_version') AS postgres,
  pg_size_pretty(pg_database_size(current_database())) AS database_size,
  (SELECT count(*) FROM tenants) AS tenants,
  (SELECT count(*) FROM protected_objects) AS protected_objects,
  (SELECT count(*) FROM endpoints) AS machines;"

if [ -z "${RESTOW_PERF_PSQL:-}" ]; then
  echo "## Containers (one sample)"
  echo
  echo '```'
  docker compose --project-directory "$dir" ps --format '{{.Service}}' 2>/dev/null |
    while read -r service; do
      docker compose --project-directory "$dir" ps -q "$service" 2>/dev/null
    done | xargs -r docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.BlockIO}}\t{{.NetIO}}' 2>/dev/null || echo "(docker stats not available)"
  echo '```'
  echo
fi

echo "## Jobs by queue (last $days days)"
echo
echo "Run: started to completed. Wait: created to started. Durations in seconds."
echo
table "WITH j AS (
  SELECT queue::text AS queue, status::text AS status,
    extract(epoch FROM completed_at - started_at) AS run,
    extract(epoch FROM started_at - created_at) AS wait
  FROM jobs WHERE created_at > now() - interval '$days days')
SELECT queue, count(*) AS jobs, count(*) FILTER (WHERE status = 'failed') AS failed,
  round(percentile_disc(0.5) WITHIN GROUP (ORDER BY run)::numeric, 1) AS run_p50,
  round(percentile_disc(0.95) WITHIN GROUP (ORDER BY run)::numeric, 1) AS run_p95,
  round(max(run)::numeric, 1) AS run_max,
  round(percentile_disc(0.5) WITHIN GROUP (ORDER BY wait)::numeric, 1) AS wait_p50,
  round(percentile_disc(0.95) WITHIN GROUP (ORDER BY wait)::numeric, 1) AS wait_p95
FROM j GROUP BY queue ORDER BY sum(run) DESC NULLS LAST;"

echo "## The slowest jobs (last $days days)"
echo
table "SELECT queue::text AS queue, status::text AS status, left(tenant_id::text, 8) AS tenant,
  round(extract(epoch FROM completed_at - started_at)::numeric) AS seconds, started_at
FROM jobs WHERE created_at > now() - interval '$days days' AND completed_at IS NOT NULL
ORDER BY completed_at - started_at DESC LIMIT 10;"

echo "## Agent runs by kind (last $days days)"
echo
table "WITH r AS (
  SELECT kind::text AS kind, status::text AS status, extract(epoch FROM finished_at - started_at) AS d
  FROM endpoint_runs WHERE started_at > now() - interval '$days days' AND finished_at IS NOT NULL)
SELECT kind, count(*) AS runs, count(*) FILTER (WHERE status = 'failed') AS failed,
  round((percentile_disc(0.5) WITHIN GROUP (ORDER BY d))::numeric, 1) AS p50,
  round((percentile_disc(0.95) WITHIN GROUP (ORDER BY d))::numeric, 1) AS p95,
  round(max(d)::numeric, 1) AS max
FROM r GROUP BY kind ORDER BY sum(d) DESC;"

echo "## Largest tables"
echo
table "SELECT relname AS table_name, n_live_tup AS rows,
  pg_size_pretty(pg_total_relation_size(relid)) AS total, pg_size_pretty(pg_relation_size(relid)) AS data,
  pg_size_pretty(pg_indexes_size(relid)) AS indexes
FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 15;"

echo "## Tables read by sequential scans"
echo
echo "Many rows read by sequential scans on a large table can mean a missing index."
echo
table "SELECT relname AS table_name, seq_scan, seq_tup_read, idx_scan, n_live_tup AS rows
FROM pg_stat_user_tables WHERE seq_tup_read > 0 ORDER BY seq_tup_read DESC LIMIT 15;"

echo "## Statements by total time"
echo
if [ "$(value "SELECT count(*) FROM pg_extension WHERE extname = 'pg_stat_statements';")" = "1" ]; then
  table "SELECT round(total_exec_time::numeric / 1000, 1) AS total_s, calls,
    round(mean_exec_time::numeric, 1) AS mean_ms, rows,
    left(regexp_replace(query, '\\s+', ' ', 'g'), 140) AS query
  FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 20;"
else
  echo "pg_stat_statements is not active in this database, so there are no per-statement figures."
  echo "It needs \`shared_preload_libraries = 'pg_stat_statements'\` (a Postgres restart) and"
  echo "\`CREATE EXTENSION pg_stat_statements\`; this script changes neither."
  echo
fi

echo "## Cache hit ratio"
echo
table "SELECT round(100.0 * sum(blks_hit) / nullif(sum(blks_hit) + sum(blks_read), 0), 2) AS cache_hit_percent,
  sum(xact_commit) AS commits, sum(deadlocks) AS deadlocks, sum(temp_files) AS temp_files,
  pg_size_pretty(sum(temp_bytes)) AS temp_bytes
FROM pg_stat_database WHERE datname = current_database();"
