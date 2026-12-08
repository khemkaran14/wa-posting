# WhatsApp Bulk Portal

A simple, clean portal for sending **promotional WhatsApp messages to thousands of customers** using Meta's
**official WhatsApp Cloud API**. No third-party BSP needed: you connect your own Meta app and pay Meta directly.

- Node.js 22 + Express, SQLite built into Node (no separate database server), plain HTML/JS frontend
- One small process, so it runs on the smallest Hostinger VPS

---

## Features

| Area | What you get |
|---|---|
| **Login** | Single admin password (created on first visit, or set via `.env`), 14-day session, brute-force throttling |
| **Contacts** | Import **Excel (.xlsx)**, CSV or TXT, or paste numbers · auto-detects phone/name columns · extra columns (city, coupon…) saved for personalisation · auto-adds country code · removes duplicates · reports invalid numbers · tags/lists · search & filter · bulk tag / opt-out / delete · export CSV |
| **Templates** | **Create templates right inside the portal** (header text/image/video/PDF, message with variables, footer, quick-reply / link / call / coupon buttons, live preview) and submit them to Meta for approval · status auto-refreshes while pending · delete templates · one-click sync of templates made in Meta · supports text/image/video/document headers, body variables (`{{1}}` and named `{{name}}`), URL buttons, copy-coupon-code buttons, quick replies |
| **Campaigns** | Pick template → **upload the header image/video/PDF straight from your computer** (or paste a link) → fill variables (fixed text or per-customer `{name}`, `{first_name}`, `{city}`…) → live WhatsApp-style preview → send a test to yourself → pick audience (all, or by tags, with exclusions) → send now or schedule |
| **Sending engine** | Background queue · configurable speed (1–80 msg/sec) · daily cap matching your Meta tier · automatic retry with back-off on rate limits / network errors · auto-pause on account problems (expired token, payment issue, template paused) or 25 failures in a row · pause / resume / cancel · retry failed · survives restarts without double-sending |
| **Reports** | Live progress: queued → sent → delivered → read / failed · delivery & read rates · plain-English failure reasons grouped by cause · per-number log · CSV export (all or by status) · dashboard with 24h and all-time stats |
| **Opt-out compliance** | Customer replies STOP / UNSUBSCRIBE / "Stop promotions" button → automatically opted out and removed from pending sends · START re-subscribes · keywords editable · opted-out contacts are never messaged |
| **Inbox** | See customer replies to your promotions · reply with free text within WhatsApp's 24-hour window |
| **Settings** | Enter API credentials in the UI · test connection (shows business name, number, quality rating, template count) · copyable webhook URL & verify token · webhook signature verification with App Secret · change password |
| **Deploy** | PM2 config, Dockerfile + docker-compose, Nginx config, HTTPS via Certbot, daily DB backup script |

### Things to know (WhatsApp rules, not portal limits)
- **Promotions must use Meta-approved "Marketing" templates.** You create them in WhatsApp Manager; approval usually takes minutes.
- **Daily limit (messaging tier):** new numbers start at 250 unique customers / 24h. It grows automatically (1K → 10K → 100K → unlimited) as you send good-quality messages. Set your tier in *Settings → Max messages per 24h* so the portal spreads large lists across days automatically.
- **Customers must have opted in** to hear from you. Messaging people who didn't opt in gets you blocked/reported, which lowers your quality rating and can get the number restricted.
- Meta may not deliver some marketing messages to a user who has received many from businesses recently (error 131049). That is Meta's per-user cap, and retrying immediately won't help.
- Meta charges per delivered marketing message (price depends on the customer's country).

---

## 1. One-time Meta setup (≈ 30 min)

1. Go to **developers.facebook.com → My Apps → Create app → type "Business"** and add the **WhatsApp** product.
2. In **WhatsApp → API Setup**, add your real business phone number (it must *not* be in use on the WhatsApp app; delete it from the app first, or use a new number) and verify it.
   Note the **Phone Number ID** and **WhatsApp Business Account ID**.
3. Create a **permanent token**: business.facebook.com → **Settings → Users → System users** → Add (Admin) →
   **Assign assets** (your app + WhatsApp account, full control) → **Generate token** with permissions
   `whatsapp_business_messaging` and `whatsapp_business_management`. (The temporary token on API Setup expires in 24h.)
4. Add a **payment method** in WhatsApp Manager (needed for marketing messages).
5. **App settings → Basic**: copy the **App ID** (needed to create templates with an image/video/PDF header)
   and the **App secret** (used to verify webhooks).
6. That's it on the Meta side. Create your promotional templates inside the portal (**Templates → Create template**).

## 2. Run locally (to try it)

```bash
npm install
npm start            # http://localhost:3000
```
Open it, create your password, then go to **Settings** and paste the IDs + token → **Test connection** → **Templates → Sync**.

## 3. Deploy on a Hostinger VPS (Ubuntu 22.04/24.04)

Point a domain/sub-domain (e.g. `wa.yourshop.com`) **A record** to your VPS IP first.

```bash
# as root on the VPS
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs nginx certbot python3-certbot-nginx git
npm install -g pm2

git clone <your-repo-url> /opt/wa-portal
cd /opt/wa-portal
npm ci --omit=dev
cp .env.example .env          # optional: set ADMIN_PASSWORD here
pm2 start ecosystem.config.js
pm2 save && pm2 startup        # start on reboot

cp deploy/nginx.conf /etc/nginx/sites-available/wa-portal
sed -i 's/portal.example.com/wa.yourshop.com/' /etc/nginx/sites-available/wa-portal
ln -s /etc/nginx/sites-available/wa-portal /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
certbot --nginx -d wa.yourshop.com      # free HTTPS (required by Meta webhooks)

ufw allow OpenSSH && ufw allow 'Nginx Full' && ufw enable
(crontab -l 2>/dev/null; echo "0 3 * * * /opt/wa-portal/deploy/backup.sh") | crontab -
```

Docker alternative: `docker compose up -d --build` (data lives in `./data`).

**Updating later:** `cd /opt/wa-portal && git pull && npm ci --omit=dev && pm2 restart wa-portal`

## 4. Connect the webhook (delivery ticks, replies, STOP)

In the portal open **Settings**, copy the **Callback URL** (`https://wa.yourshop.com/webhook`) and **Verify token**.
In your Meta app → **WhatsApp → Configuration → Webhook → Edit**, paste both, **Verify and save**, then
**Manage → subscribe to `messages`**. Delivered/read stats and the Inbox start working right away.

## 5. Daily workflow
1. **Contacts → Import numbers**: upload your CSV and give it a tag (e.g. `diwali-2026`).
2. **New campaign**: choose template, fill variables, check the preview, **Send test** to your own number.
3. Choose audience (tag), **Launch**, and watch progress on the campaign page.
4. Download the failed list or click **Retry failed** if needed.

---

## Project layout
```
src/server.js     API routes, login, webhook
src/worker.js     sending queue (rate limit, retries, daily cap, scheduling)
src/whatsapp.js   Cloud API client, template variable builder, error explanations
src/db.js         SQLite schema + settings
src/util.js       phone normalisation, CSV parsing
src/xlsx.js       built-in Excel (.xlsx) reader (no extra dependencies)
public/           the web interface (index.html, app.js, style.css)
test/             end-to-end test against a fake WhatsApp API  (npm test)
deploy/           nginx config, backup script
```
Data is stored in `data/portal.db`. Back this file up; `deploy/backup.sh` does it safely.
