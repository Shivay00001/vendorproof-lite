# VendorProof Lite 🛡️

Built by [VisionQuantech](https://visionquantech.com) — AI agents, apps & tools for small businesses.

Lightweight COI (certificate of insurance) renewal tracker for teams managing 10–100 vendors. No enterprise bloat.

> ⚠️ **Legal scope:** VendorProof Lite tracks certificate **dates** and sends reminders. It does **not** determine whether coverage is sufficient — a human confirms all dates.

## Features

| # | Feature | Status |
|---|---------|--------|
| 1 | Vendor directory (contact, project, policy expiry, status) | ✅ |
| 2 | PDF certificate upload + storage (Supabase Storage) | ✅ |
| 3 | Manual fields: expiry date, policy type, coverage minimums | ✅ |
| 4 | Auto reminders: 60/30/7 days before expiry + overdue follow-ups (1/7/14/30d) | ✅ |
| 5 | Vendor self-upload link (token-based, no account needed) | ✅ |
| 6 | Dashboard: current / expiring / expired / missing | ✅ |
| 7 | CSV import/export | ✅ |
| 8 | Audit log (every action recorded) | ✅ |

## Pricing tiers (enforced in code)

- **Free** — 10 vendors
- **Pro $49/mo** — 100 vendors
- **Team $99/mo** — 500 vendors

Change tier in Supabase: `update settings set value='{"tier":"pro"}' where key='plan';`

## Stack ($0)

- **Frontend:** static HTML/CSS/JS → Cloudflare Pages (or Workers Static Assets)
- **Backend:** Cloudflare Worker (`worker/worker.js`) — REST API + daily cron
- **Database:** Supabase (Postgres + Storage)
- **Email:** Resend

## Deploy

### 1. Supabase
1. Create a free project at supabase.com
2. Run `supabase/schema.sql` in the SQL editor
3. Note the project URL + `service_role` key

### 2. Resend
1. Free account at resend.com, verify your sending domain
2. Note the API key

### 3. Worker
```bash
cd worker
npm i -g wrangler
wrangler secret put SUPABASE_URL
wrangler secret put SUPABASE_SERVICE_KEY
wrangler secret put RESEND_API_KEY
wrangler secret put REMINDER_FROM     # e.g. "VendorProof <reminders@yourdomain.com>"
wrangler secret put OWNER_EMAIL       # who gets owner-side reminders
wrangler secret put APP_BASE_URL      # e.g. https://vendorproof.yourdomain.com
wrangler deploy
```

The `wrangler.toml` serves `../frontend` as static assets and schedules the
reminder cron daily at 09:00 UTC (`0 9 * * *`).

## Tests

```bash
node tests/run.js          # 42 unit tests — core logic
node tests/integration.js  # 12 integration tests — full Worker API + cron vs stubbed Supabase/Resend
```

## API

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/dashboard` | counts + disclaimer |
| GET/POST | `/api/vendors` | list / create |
| PUT/DELETE | `/api/vendors/:id` | update / delete |
| GET/POST | `/api/certificates` | list (with computed status) / create |
| DELETE | `/api/certificates/:id` | delete |
| POST | `/api/upload-links` | generate vendor self-upload link |
| GET | `/api/public/token?token=` | validate vendor link |
| POST | `/api/public/upload-url` | signed Storage upload URL |
| POST | `/api/public/submit` | vendor submits certificate |
| POST | `/api/import` | CSV import (text/csv body) |
| GET | `/api/export` | CSV download |
| GET | `/api/audit?limit=` | audit log |
| GET | `/api/plan` | current plan + usage |

## File layout

```
vendorproof-lite/
├── frontend/
│   ├── index.html    # owner dashboard SPA
│   ├── upload.html   # public vendor self-upload page (?token=)
│   ├── app.js        # dashboard logic
│   └── styles.css
├── worker/
│   ├── worker.js     # API + cron
│   ├── core.js       # pure business logic (tested)
│   └── wrangler.toml
├── supabase/
│   └── schema.sql
└── tests/
    ├── run.js         # unit tests
    └── integration.js # API + cron tests
```

## Static frontend mode (localStorage, no backend required)

`frontend/` is also a fully functional **standalone static site** — no Worker or Supabase needed:

- All data (vendors, certificates with PDFs stored as dataURLs, pending-review submissions, upload-link tokens, reminders state, audit log, settings) lives in the browser via **localStorage** (key `vpl_v1`).
- The reminder engine, status buckets (Current / Expiring ≤60d / Expiring ≤30d / Expired / Missing), tokenized vendor upload links, CSV import/export and audit log all run 100% client-side.
- Run locally: `cd frontend && python3 -m http.server 8130` → open `http://localhost:8130`. Deploy to any static host (Cloudflare Pages, Netlify, GitHub Pages).

**Limits of static mode:** upload links resolve against this browser's localStorage, so a vendor must open the link in the same browser where it was generated (the UI says this plainly). For cross-device vendor uploads, shared team data, and automatic Resend email reminders, deploy the Worker + Supabase backend described above — the date/reminder logic in the frontend mirrors `worker/core.js` exactly, so both modes compute identical statuses.