#!/usr/bin/env bash
# Nightly database backup (docs/DEPLOY.md). Keeps 14 days on this server; copies each dump off
# the server when RCLONE_REMOTE is set (for example "b2:nudgely-backups" or "gdrive:nudgely").
# Cron (as the deploy user):  15 2 * * *  /home/deploy/Nudgely/deploy/backup.sh >> /home/deploy/backup.log 2>&1
#
# Needs: DATABASE_ADMIN_URL (postgres://postgres:...@localhost:5432/nudgely) in ~/.nudgely-backup.env
set -euo pipefail
[ -f "$HOME/.nudgely-backup.env" ] && . "$HOME/.nudgely-backup.env"
: "${DATABASE_ADMIN_URL:?set DATABASE_ADMIN_URL in ~/.nudgely-backup.env}"
DIR="${BACKUP_DIR:-$HOME/backups}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
mkdir -p "$DIR" && chmod 700 "$DIR"
FILE="$DIR/nudgely-$(date -u +%Y%m%dT%H%M%SZ).dump"

pg_dump --format=custom --no-owner --file="$FILE.part" "$DATABASE_ADMIN_URL"
mv "$FILE.part" "$FILE"
chmod 600 "$FILE"
echo "$(date -u +%FT%TZ) backup ok: $FILE ($(du -h "$FILE" | cut -f1))"

if [ -n "${RCLONE_REMOTE:-}" ]; then
  rclone copy "$FILE" "$RCLONE_REMOTE/" && echo "copied to $RCLONE_REMOTE"
fi
find "$DIR" -name 'nudgely-*.dump' -mtime "+$KEEP_DAYS" -delete
