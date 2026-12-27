#!/usr/bin/env bash
# Local watchdog (docs/DEPLOY.md §7). An outside uptime service tells you when the whole server is
# unreachable; this script catches what it cannot see from outside, and posts to
# ALERT_WEBHOOK_URL (Slack or Discord) when something is wrong:
#   - the web app, ingress or worker not answering on this server
#   - the service status saying "degraded" (worker stalled, webhooks or messages piling up,
#     data clean-up failing)
#   - the disk over 85% full, the HTTPS certificate expiring within 14 days
#   - the last backup older than 26 hours
# The same problem is posted at most once every 6 hours; a "recovered" note follows when it clears.
#
# Cron (as the deploy user), every 5 minutes:
#   */5 * * * *  /home/deploy/Nudgely/deploy/uptime-check.sh >> /home/deploy/uptime.log 2>&1
# Settings in ~/.nudgely-uptime.env:
#   ALERT_WEBHOOK_URL=https://hooks.slack.com/services/...   (required)
#   HEALTH_TOKEN=...            same value as the web app's HEALTH_TOKEN (for the status check)
#   APP_DOMAIN=app.example.com  for the certificate check (optional)
#   WEB_URL=http://127.0.0.1:3000  INGRESS_URL=http://127.0.0.1:3001  WORKER_URL=http://127.0.0.1:3002
#   BACKUP_DIR=$HOME/backups
set -uo pipefail
[ -f "$HOME/.nudgely-uptime.env" ] && . "$HOME/.nudgely-uptime.env"
: "${ALERT_WEBHOOK_URL:?set ALERT_WEBHOOK_URL in ~/.nudgely-uptime.env}"
WEB_URL="${WEB_URL:-http://127.0.0.1:3000}"
INGRESS_URL="${INGRESS_URL:-http://127.0.0.1:3001}"
WORKER_URL="${WORKER_URL:-http://127.0.0.1:3002}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/backups}"
STATE_DIR="${UPTIME_STATE_DIR:-$HOME/.nudgely-uptime}"
mkdir -p "$STATE_DIR" && chmod 700 "$STATE_DIR"
HOST="$(hostname -s)"

post() {
  local text="[nudgely $HOST] $1"
  local body
  body=$(printf '%s' "$text" | python3 -c 'import json,sys; t=sys.stdin.read(); print(json.dumps({"text": t, "content": t}))')
  # The webhook URL is a secret: give it to curl on stdin, not on the command line (ps shows that).
  printf 'url = "%s"\n' "$ALERT_WEBHOOK_URL" |
    curl -fsS -m 10 -K - -H 'content-type: application/json' -d "$body" >/dev/null || true
  echo "$(date -u +%FT%TZ) alert: $text"
}

# problem <key> <message>: alert once per 6 hours while it lasts.
problem() {
  local f="$STATE_DIR/$1"
  if [ ! -f "$f" ] || [ -n "$(find "$f" -mmin +360 2>/dev/null)" ]; then
    post "PROBLEM: $2"
    touch "$f"
  fi
}
# ok <key> <what>: if it was a problem, say it recovered.
ok() {
  local f="$STATE_DIR/$1"
  if [ -f "$f" ]; then
    rm -f "$f"
    post "RECOVERED: $2"
  fi
}

check_url() { # key, label, url
  if curl -fsS -m 10 -o /dev/null "$3"; then ok "$1" "$2 answers again"; else problem "$1" "$2 is not answering ($3)"; fi
}

check_url web 'web app' "$WEB_URL/api/health/ready"
check_url ingress 'ingress (links, webhooks)' "$INGRESS_URL/healthz?ready=1"
check_url worker 'worker' "$WORKER_URL/health"

if [ -n "${HEALTH_TOKEN:-}" ]; then
  status_json=$(printf 'header = "Authorization: Bearer %s"\n' "$HEALTH_TOKEN" |
    curl -sS -m 15 -K - "$WEB_URL/api/health/status" || true)
  problems=$(printf '%s' "$status_json" | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin)
  print("; ".join(d.get("problems") or []) if d.get("status")!="ok" else "")
except Exception:
  print("status check gave no answer")' 2>/dev/null)
  if [ -n "$problems" ]; then problem status "$problems"; else ok status 'service status is ok'; fi
fi

disk=$(df -P / | awk 'NR==2 {gsub("%",""); print $5}')
if [ "${disk:-0}" -ge 85 ]; then problem disk "disk is ${disk}% full"; else ok disk "disk is back under 85% (${disk}%)"; fi

if [ -n "${APP_DOMAIN:-}" ]; then
  end=$(echo | openssl s_client -servername "$APP_DOMAIN" -connect "$APP_DOMAIN:443" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
  if [ -n "$end" ]; then
    days=$(( ($(date -d "$end" +%s) - $(date +%s)) / 86400 ))
    if [ "$days" -lt 14 ]; then problem cert "HTTPS certificate for $APP_DOMAIN expires in $days days"; else ok cert 'HTTPS certificate renewed'; fi
  fi
fi

if [ -d "$BACKUP_DIR" ]; then
  latest=$(find "$BACKUP_DIR" -name 'nudgely-*.dump' -mmin -1560 | head -1)
  if [ -z "$latest" ]; then problem backup "no database backup in the last 26 hours ($BACKUP_DIR)"; else ok backup 'backups are running again'; fi
fi
