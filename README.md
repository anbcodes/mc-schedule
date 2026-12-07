# Minecraft Schedule

Mobile-first single-page scheduling app for Minecraft servers.  
Players choose an avatar + name, paint 1-hour availability slots, and view who is available over the next 12 days.

## Stack

- **Frontend:** Vite + Preact + TypeScript
- **Backend API:** Cloudflare Worker (TypeScript)
- **State storage:** Cloudflare Durable Object (SQLite-backed)

## Features

- First-run profile modal (avatar + display name)
- Canvas-rendered condensed grid with no main-page scrolling
- 12-day schedule with 1-hour slots
- Local-time rendering for dates/hours with UTC-backed slot storage
- 3-day page view with next-arrow paging across 4 total pages
- 12x6 block grid (12 time rows, 3 days with AM/PM columns)
- Drag-to-paint selection behavior:
  - Start on unselected slot => select all touched slots
  - Start on selected slot => unselect all touched slots
- Interpolated drag path to avoid skipped cells during fast drags
- Swipe left/right gesture for page navigation
- Installable PWA (Android install prompt + iOS home screen support)
- Safe-area-aware layout for iOS browser/standalone UI insets
- Per-slot avatar markers showing who marked availability
- Long press a slot for detailed slot/player dialog
- Admin mode (Ctrl+E) for password-protected edits across all users
- Help icon and instructions modal
- Mobile-first full-screen layout, desktop-friendly scaling

## Local development

Install dependencies:

```bash
npm install
```

Run the Worker API (port 8787):

```bash
npm run dev:worker
```

To enable admin mode, set a Worker secret:

```bash
npx wrangler secret put ADMIN_PASSWORD
```

For local development, you can also define `ADMIN_PASSWORD=...` in `.dev.vars`.

### One-time legacy slot migration (production)

If existing slots appear shifted after the UTC/local update, deploy once with:

```bash
npx wrangler secret put LEGACY_SLOT_SHIFT_HOURS
```

Use `8` for the first correction (v2). If this secret is not set, v2 defaults to `8`.

If data is still shifted by +12h after v2 (e.g. Monday 8pm shown as Tuesday 8am), deploy v3 correction:

```bash
npx wrangler secret put LEGACY_SLOT_SHIFT_HOURS_V3
```

Set it to `12` (default is `12` if unset). Durable Object state migrates once per version and will not rerun after version `3`.

In another terminal, run the Vite frontend (port 5173):

```bash
npm run dev
```

Vite proxies `/api/*` to `http://127.0.0.1:8787`, so no frontend env vars are required for local use.

## Build and quality checks

```bash
npm run lint
npm run build
```

## Deploy to Cloudflare

1. Authenticate Wrangler:

```bash
npx wrangler login
```

2. Deploy:

```bash
npm run deploy
```

The deploy script builds the frontend and deploys the Worker using `wrangler.jsonc`.
The Worker serves the built SPA for non-`/api` routes and uses `/api/*` for schedule endpoints.
