#!/usr/bin/env bash
# Restore drill (docs/DEPLOY.md): restores the newest backup into a throwaway database, checks
# that the main tables came back, then drops it. Run monthly; a backup that was never restored
# is not a backup.
set -euo pipefail
[ -f "$HOME/.nudgely-backup.env" ] && . "$HOME/.nudgely-backup.env"
: "${DATABASE_ADMIN_URL:?set DATABASE_ADMIN_URL in ~/.nudgely-backup.env}"
DIR="${BACKUP_DIR:-$HOME/backups}"
LATEST="$(ls -1t "$DIR"/nudgely-*.dump 2>/dev/null | head -1)"
[ -n "$LATEST" ] || { echo "no backup found in $DIR"; exit 1; }
SCRATCH="nudgely_restore_check"
# Same server and login, another database name (keeps any ?query such as sslmode).
BASE="${DATABASE_ADMIN_URL%%\?*}"
QUERY="${DATABASE_ADMIN_URL#"$BASE"}"
url_for() { echo "${BASE%/*}/$1$QUERY"; }
ADMIN_DB_URL="$(url_for postgres)"

psql "$ADMIN_DB_URL" -qc "drop database if exists $SCRATCH" -c "create database $SCRATCH"
trap 'psql "$ADMIN_DB_URL" -qc "drop database if exists $SCRATCH"' EXIT
pg_restore --no-owner --dbname="$(url_for $SCRATCH)" "$LATEST"
psql "$(url_for $SCRATCH)" -At -c "
  select 'workspaces=' || count(*) from workspaces
  union all select 'contacts=' || count(*) from contacts
  union all select 'orders=' || count(*) from orders
  union all select 'messages=' || count(*) from messages"
echo "restore check ok: $LATEST"
