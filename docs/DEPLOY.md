# Deploying Nudgely on one server

This guide puts Nudgely on a single Ubuntu server: the dashboard, the link and webhook server, the
background worker and PostgreSQL. That is enough for the first few hundred stores. Each step can
be copied as it is; replace `app.example.com`, `go.example.com` and the passwords with your own.

## What you need

| Thing                 | Why                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------- |
| A VPS, Ubuntu 24.04   | 4 vCPU / 8 GB RAM / 100 GB disk to start (for example a Hostinger KVM 2 or 4 VPS).    |
| Two subdomains        | `app.` for the dashboard, `go.` for short links, payment pages and incoming webhooks. |
| A Resend account      | Sign-up verification, password reset and invitation emails.                           |
| Meta and Shopify apps | Only when you connect real WhatsApp numbers and stores (see README).                  |

**Shared hosting does not work** (for example Hostinger "Web hosting" or "Business hosting"). It
cannot run the background worker or PostgreSQL. You need a VPS.

## 1. Point the domains

At your DNS provider add two **A records** to the server's IP address: `app` and `go`. Wait until
`ping app.example.com` answers from that IP.

## 2. Prepare the server (as root, once)

```bash
apt update && apt upgrade -y
```

```bash
apt install -y git curl ufw nginx certbot python3-certbot-nginx postgresql-16 postgresql-client-16
```

If Ubuntu does not offer `postgresql-16`, add the PostgreSQL apt repository first:
`apt install -y postgresql-common && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh`.

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt install -y nodejs
```

```bash
corepack enable && npm install -g pm2
```

Firewall: only SSH and the web ports are open. PostgreSQL and the apps listen on localhost only.

```bash
ufw allow OpenSSH && ufw allow 'Nginx Full' && ufw --force enable
```

A user to run Nudgely (never run it as root):

```bash
adduser --disabled-password --gecos "" deploy && usermod -aG sudo deploy
```

Set a password for the `postgres` database user:

```bash
sudo -u postgres psql -c "alter user postgres password 'CHOOSE-A-LONG-PASSWORD'"
```

## 3. Get the code and set it up (as `deploy`)

```bash
su - deploy
```

```bash
git clone https://github.com/d2cluxor/Nudgely.git && cd Nudgely && git checkout claude/lucid-bell-dacjwx
```

```bash
pnpm install --frozen-lockfile
```

This one command creates the database, applies every migration, creates the three database logins
the apps use and writes `apps/web/.env.local`, `apps/ingress/.env.local` and
`apps/worker/.env.local` with fresh secrets and your two addresses:

```bash
pnpm setup:local -- postgres://postgres:CHOOSE-A-LONG-PASSWORD@localhost:5432/postgres --production --app-url=https://app.example.com --link-url=https://go.example.com
```

Now open each file and fill in the empty settings. At least:

- `RESEND_API_KEY` and `MAIL_FROM` (web). Without them sign-up cannot send the verification email.
- Brand email (campaigns and journeys): the same `RESEND_API_KEY` in **web and worker**, and `RESEND_WEBHOOK_SECRET` in **ingress** (from the Resend webhook below). Each brand adds and verifies its own sending domain in Settings → Channels → Email.
- `LEGAL_BUSINESS_NAME`, `LEGAL_CONTACT_EMAIL`, `LEGAL_ADDRESS`, `LEGAL_GRIEVANCE_OFFICER` (web):
  shown on `/privacy`, `/terms` and `/refund-policy`. Have a lawyer read those pages before launch.
- `PLATFORM_OWNER_EMAILS` (web): your own email. Keep an authenticator app on your phone ready: the console asks you to set up two-step sign-in first. After sign-up, open `https://app.example.com/admin`
  and you become the platform owner (only the first time; later owners are added in the console).
- `ALERT_WEBHOOK_URL` (all three): a Slack or Discord incoming-webhook URL for error alerts.
- Meta and Shopify keys when you have the apps (see `.env.example` for each one).

```bash
nano apps/web/.env.local
```

**Back up the three `.env.local` files somewhere safe** (a password manager). `LOCAL_KEK_BASE64`
encrypts every stored WhatsApp, Shopify and Razorpay token; if it is lost, every store has to
reconnect. (Later, AWS KMS can hold this key instead: set `KMS_TENANT_KEK_ID` and
`KMS_ERASURE_HMAC_KEY_ID`.)

Build and start:

```bash
pnpm build
```

```bash
pm2 start deploy/ecosystem.config.cjs && pm2 save
```

Start again after a reboot (run the command PM2 prints):

```bash
pm2 startup
```

Check: `pm2 status` shows `nudgely-web`, `nudgely-ingress` and `nudgely-worker` online, and
`curl -s localhost:3002/health` says `"status":"ok"`.

## 4. Nginx and HTTPS

Edit the two names in `deploy/nginx/nudgely.conf` first, then:

```bash
sudo cp deploy/nginx/nudgely-proxy.conf /etc/nginx/snippets/nudgely-proxy.conf
```

```bash
sudo cp deploy/nginx/nudgely.conf /etc/nginx/sites-available/nudgely && sudo ln -sf /etc/nginx/sites-available/nudgely /etc/nginx/sites-enabled/nudgely && sudo rm -f /etc/nginx/sites-enabled/default
```

```bash
sudo nginx -t && sudo systemctl reload nginx
```

```bash
sudo certbot --nginx -d app.example.com -d go.example.com
```

Certbot renews the certificates by itself. Open `https://app.example.com`, sign up, and check that
the verification email arrives.

## 5. Connect the outside services

| Where                                  | Set                                                                                                                                                                                                                                                                                      |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Meta app → WhatsApp → Webhook          | Callback `https://go.example.com/webhooks/whatsapp`, verify token = `META_WEBHOOK_VERIFY_TOKEN`; fields `messages`, `message_template_status_update`, `phone_number_quality_update`, `account_update`, `template_category_update`, `smb_message_echoes`, `history`, `smb_app_state_sync` |
| Meta app → Facebook Login for Business | A configuration for WhatsApp Embedded Signup; its id goes in `META_ES_CONFIG_ID` (web), with `META_APP_ID` and `META_APP_SECRET`. Allowed domain `app.example.com`. For ad purchase reporting add the `whatsapp_business_manage_events` permission (Advanced Access)                     |
| Shopify Partner app                    | App URL `https://app.example.com/shopify`, redirect `https://app.example.com/api/shopify/callback`                                                                                                                                                                                       |
| Razorpay (stores)                      | Nothing on the server: each store pastes its keys in Settings → Payments                                                                                                                                                                                                                 |
| Razorpay (Nudgely's own)               | Live keys in `NUDGELY_RAZORPAY_KEY_ID` / `_SECRET` (web and worker) and `BILLING_GSTIN`, so brands can pay for plans; no webhook needed                                                                                                                                                  |
| Resend → Webhooks                      | Endpoint `https://go.example.com/webhooks/email/resend`, all `email.*` events; copy the signing secret into `RESEND_WEBHOOK_SECRET` (ingress)                                                                                                                                            |
| Meta, Shopify, Razorpay forms          | Privacy `https://app.example.com/privacy`, terms `/terms`, refunds `/refund-policy`                                                                                                                                                                                                      |

## 6. Backups (do not skip)

Put the admin database address in a private file:

```bash
echo "DATABASE_ADMIN_URL='postgres://postgres:CHOOSE-A-LONG-PASSWORD@localhost:5432/nudgely'" > ~/.nudgely-backup.env && chmod 600 ~/.nudgely-backup.env
```

Take a backup now, then every night at 02:15:

```bash
./deploy/backup.sh
```

```bash
(crontab -l 2>/dev/null; echo "15 2 * * * $HOME/Nudgely/deploy/backup.sh >> $HOME/backup.log 2>&1") | crontab -
```

Backups stay 14 days on the server. **Copy them off the server too**: install
[rclone](https://rclone.org), connect it to Backblaze B2, Google Drive or S3 (`rclone config`), and
add `RCLONE_REMOTE=yourremote:nudgely-backups` to `~/.nudgely-backup.env`.

Photos, voice notes and PDFs from WhatsApp chats are stored in the database (up to 16 MB each,
cleared after 180 days by default), so backups grow with chat volume. Keep an eye on disk space
(`df -h`) and the backup size in the first weeks.

Once a month, prove a backup restores (it restores into a throwaway database and counts rows):

```bash
./deploy/restore-check.sh
```

## 7. Know when something breaks

- **Error alerts**: with `ALERT_WEBHOOK_URL` set, server errors in the dashboard and the link
  server, and jobs that fail for good in the worker, post one line to your Slack or Discord
  channel. The same alert is sent at most once per 10 minutes.
- **Uptime**: add two HTTPS monitors in a free uptime service (for example UptimeRobot or Better
  Stack): `https://app.example.com/api/health` and `https://go.example.com/healthz`.
- **Worker heartbeat**: the worker's health endpoint is on localhost only. Create a check in
  healthchecks.io (free) and ping it from cron every 5 minutes only while the worker is healthy:

```bash
(crontab -l 2>/dev/null; echo "*/5 * * * * curl -fsS localhost:3002/health >/dev/null && curl -fsS https://hc-ping.com/YOUR-CHECK-ID >/dev/null") | crontab -
```

- **Logs**: `pm2 logs nudgely-worker` (or `nudgely-web`, `nudgely-ingress`). Install log rotation:
  `pm2 install pm2-logrotate`.

## 8. Updating

```bash
./deploy/update.sh
```

It backs up, pulls the branch, installs, applies migrations, builds and reloads the apps.

## Security checklist before the first real store

- [ ] Sign-up verification email arrives (unverified users cannot connect WhatsApp or send).
- [ ] `ENABLE_SANDBOX_CHANNEL` is not set in production.
- [ ] The three `.env.local` files are `chmod 600` and backed up off the server.
- [ ] SSH: key login only (`PasswordAuthentication no` in `/etc/ssh/sshd_config`).
- [ ] `ufw status` shows only OpenSSH and Nginx.
- [ ] Backups copied off the server; one restore check passed.
- [ ] Uptime monitors and the alert channel tested (stop the worker for 10 minutes once).
- [ ] Legal pages filled in and read by a lawyer.

## Troubleshooting

| Symptom                                  | Look at                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------ |
| 502 Bad Gateway                          | `pm2 status`; `pm2 logs nudgely-web`. A failed build leaves the old version running. |
| Sign-up says the email could not be sent | `RESEND_API_KEY`, `MAIL_FROM` and the domain verified in Resend.                     |
| WhatsApp replies do not show             | Meta webhook URL and verify token; `pm2 logs nudgely-ingress`.                       |
| Nothing is sent                          | `curl localhost:3002/health`; `pm2 logs nudgely-worker`.                             |
| `LOCAL_KEK_BASE64 is for dev/test only`  | `ALLOW_LOCAL_KEK=1` is missing from the web or worker file.                          |
