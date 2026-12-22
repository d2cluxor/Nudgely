#!/usr/bin/env bash
# Deploy the latest code on the server (docs/DEPLOY.md):  ./deploy/update.sh [branch]
# Backs up first, applies migrations (all safe to re-run), builds, then reloads with no downtime
# for web and ingress.
set -euo pipefail
cd "$(dirname "$0")/.."
BRANCH="${1:-$(git rev-parse --abbrev-ref HEAD)}"
[ -f "$HOME/.nudgely-backup.env" ] && . "$HOME/.nudgely-backup.env"

./deploy/backup.sh
git fetch origin "$BRANCH" && git checkout "$BRANCH" && git pull --ff-only origin "$BRANCH"
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm build
pm2 reload deploy/ecosystem.config.cjs --update-env
pm2 save
echo "Deployed $(git rev-parse --short HEAD)"
