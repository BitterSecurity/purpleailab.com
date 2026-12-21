# BitterSecurity website

Marketing website for **BitterSecurity** — cybersecurity company building AI-powered deception technology.

## Overview

Production website with:
- Waitlist signup (email collection with dedup)
- Contact form (name, email, company, message)
- Optional page counts, off by default. The footer stores your choice in this browser. Do Not Track and Global Privacy Control override consent.
- Admin API for data export
- Static frontend served from `public/`

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Runtime | [Bun](https://bun.sh) |
| Framework | [Hono](https://hono.dev) |
| Database | SQLite via `bun:sqlite` |
| Frontend | HTML/CSS/JS, Three.js |
| Deployment | Docker |

## Quick Start

```bash
bun install
cp .env.example .env
bun dev
```

The server starts at `http://localhost:3000`.

## Docker Deployment

```bash
cp .env.example .env
# Edit .env — set a strong ADMIN_TOKEN

docker compose up -d
```

The container exposes port `3000`. The `data/` directory is mounted as a volume for SQLite persistence.

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PORT` | No | `3000` | HTTP listen port |
| `ADMIN_TOKEN` | Yes | — | Bearer token for admin API routes |

## API Reference

### Public Endpoints

#### `GET /api/health`
Health check. Returns `{ "status": "ok" }`.

#### `POST /api/waitlist`
Add an email to the waitlist.

**Body:**
```json
{ "email": "user@example.com" }
```

**Responses:**
- `201` — `{ "message": "Added to waitlist" }`
- `400` — invalid email
- `409` — email already registered
- `429` — rate limited

#### `POST /api/contact`
Submit a contact form.

**Body:**
```json
{
  "name": "Jane Doe",
  "email": "jane@example.com",
  "company": "Acme Corp",
  "message": "Interested in your platform."
}
```

**Responses:**
- `201` — `{ "message": "Message received" }`
- `400` — missing required fields
- `429` — rate limited

#### `POST /api/track`
Increment the UTC day's count only with explicit consent. Requests with `DNT: 1` or `Sec-GPC: 1` are ignored. The counter stores no individual visits, paths, referrers, IPs or user agents. Rate limiting still uses IPs in memory. This setting does not change form submissions or server logs.

**Body:**
```json
{ "consent": true }
```

**Response:** `204` No Content

### Admin Endpoints

All admin routes require the `Authorization: Bearer <ADMIN_TOKEN>` header.

#### `GET /api/admin/waitlist`
List all waitlist entries. Supports `?limit=` and `?offset=` query params.

#### `GET /api/admin/contacts`
List all contact form submissions. Supports `?limit=` and `?offset=`.

#### `GET /api/admin/stats`
Dashboard summary — total waitlist signups, contacts, and page views. Totals include historical `page_views` rows where present. Upgrading does not delete those records; review historical retention separately.

## Local data retention

Retention is a local operator command, never an HTTP endpoint or automatic purge. Decide which data to remove and keep a verified backup first. Stop the server and all other database writers, allowing SQLite to checkpoint and remove its `-wal`, `-shm`, and `-journal` files. Keep them stopped through preview and apply. Preview refuses databases with these sidecars; it opens the existing database read-only without creating a database or SQLite sidecars. Never manually remove sidecars: they can contain committed data.

Run from the project directory, substituting your database path, cutoff and explicit categories:

```bash
bun src/retention.ts --db data/purpleailab.db --before 2024-01-01 \
  --category analytics --category counters --category waitlist --category contacts
```

The UTC date is an **exclusive** cutoff: only timestamps strictly before midnight at the beginning of that date are eligible. Select one or more categories: `analytics` is historical `page_views`, `counters` is `daily_views`, and `waitlist` and `contacts` are form submissions. Missing tables are reported with zero counts. Invalid, null, or unsupported timestamps are counted as invalid and retained for manual review. Accepted form/analytics timestamps are SQLite's `YYYY-MM-DD HH:MM:SS` or UTC ISO `YYYY-MM-DDTHH:MM:SS[.sss]Z` format; counters require `YYYY-MM-DD`. No contents or personal data are printed.

The preview prints eligible and invalid row counts and a confirmation digest. To delete exactly that preview, repeat the identical arguments and append `--apply --confirm <digest>`. Apply obtains a write transaction, recomputes the digest against the selected tables, cutoff, database identity and contents, and aborts without deletion if anything differs. All deletions commit together; an error rolls them all back. A change even to an ineligible row in a selected table requires a fresh preview. Protect the digest as operational metadata. SQLite backups, exports, logs, filesystem snapshots and storage remnants are not purged by this command and need their own retention procedures.

## Project Structure

```
purpleailab.com/
├── src/
│   ├── index.ts          # Entry point — Bun.serve() + Hono
│   ├── db.ts             # SQLite schema & queries
│   ├── routes/
│   │   ├── health.ts     # GET /api/health
│   │   ├── waitlist.ts   # POST /api/waitlist
│   │   ├── contact.ts    # POST /api/contact
│   │   ├── track.ts      # POST /api/track
│   │   └── admin.ts      # GET /api/admin/*
│   └── middleware/
│       ├── rate-limit.ts  # Sliding window rate limiter
│       └── auth.ts        # Bearer token auth
├── public/               # Static frontend files
├── data/                 # SQLite database (gitignored)
├── Dockerfile
├── docker-compose.yml
├── package.json
├── tsconfig.json
└── .env.example
```

## License

[Apache License 2.0](LICENSE) — Copyright 2026 Purple AI LAB AS
