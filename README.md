# The Master Academy Portal — Backend API

Node.js, Express, TypeScript, Prisma, Socket.io, and **PostgreSQL** API powering The Master Academy Employees, Trainers & Students Portal.

---

## Tech Stack

- **Runtime & Framework:** Node.js `>= 20.0.0`, Express 4, TypeScript 5
- **Database:** PostgreSQL with `pg` driver and Prisma ORM (`@prisma/client` v5)
- **Auth & Security:** JWT in `HttpOnly` cookies (`tma_access_token`, `tma_refresh_token`), `bcrypt`, `helmet`, `cors`, `express-rate-limit`, account lockout (`MAX_FAILED_ATTEMPTS = 5`), role-based access control (`ADMIN`, `EMPLOYEE`, `MAIN_TRAINER`, `TRAINER`, `STUDENT`)
- **Realtime & Jobs:** Socket.io 4 (`initSocket`), `node-cron` minute-level IST reminder scheduler + `/api/internal/cron/tick`
- **Uploads, Mail & Exports:** Multer (local + optional Cloudinary), Nodemailer, ExcelJS, Zod validation, `pino` logging

---

## Directory Structure

```text
backend/
├── prisma/
│   ├── schema.prisma          # 22 PostgreSQL models & search/perf indexes
│   ├── ensure-db.ts           # Ensures target PostgreSQL database exists (UTF8)
│   ├── seed.ts                # Idempotent development seed data
│   ├── seedProd.ts            # Production first-admin bootstrap
│   └── migrations/
│       ├── 20261204105302_init_postgres/
│       ├── 20261205073950_enhanced_search_and_notice_edited_at/
│       └── 20261205103212_scheduled_class_custom_link/
├── scripts/
│   ├── restore-backup-to-pg.ts
│   ├── test-welcome-email.ts
│   └── verify-prod.mjs
├── src/
│   ├── app.ts                 # Express setup, CORS, /api/health, routes & errorHandler
│   ├── server.ts              # Binds HTTP + Socket.io to 0.0.0.0:$PORT, starts cron
│   ├── lib/prisma.ts          # PrismaClient singleton + verifyPostgresConnection
│   ├── middleware/            # auth, validate
│   ├── routes/                # auth, admin, audit, batches, courses, dashboard, employees,
│   │                          # materials, notices, notifications, profile, schedule,
│   │                          # sessions, settings, students, tracks, uploads
│   ├── services/              # access, cron, notifications, profileCompletion,
│   │                          # scheduler, smartSearch, socket, storage
│   └── utils/                 # errors, jwt, logger, mailer, time, userHelpers
└── tests/
    └── unit.test.ts           # Node test runner suite (RBAC, IST time, smartSearch, notices)
```

---

## Recent Capabilities & Database Migrations

1. **PostgreSQL Smart Search (`src/services/smartSearch.ts`):**
   - Multi-keyword tokenization, extra-whitespace & case normalization, synonym expansion (`py`/`python`, `ai`/`ml`, `aws`/`cloud`/`devops`, `holiday`/`cancelled`, etc.), bounded Damerau–Levenshtein typo tolerance, and relevance scoring (`rankSearchResults`) returning `matchedTerms` for UI highlighting.
   - Uses PostgreSQL `AND`-first intersections (`buildPrismaTokenIntersectionAnd`) + indexed B-tree & conditional `pg_trgm` GIN trigram indexes (`20261205073950_enhanced_search_and_notice_edited_at`).
   - Enforced across global `/api/search` (`/api/dashboard/search`) and `/employees`, `/students`, `/batches`, `/schedule`, `/sessions`, `/notices`, `/materials`, `/audit-logs` with strict per-role track/batch isolation.
2. **Notice Board Auto Timestamps & Edit (`src/routes/notices.ts`, `src/routes/dashboard.ts`):**
   - Automatically records UTC `createdAt` at creation.
   - `PATCH /api/notices/:id` preserves original `createdAt` and records `editedAt` separately, returning `createdDateIst`, `createdTimeIst`, `editedDateIst`, `editedTimeIst`, `isEdited`, and `isNew` (48h window).
3. **Custom Meeting Links & Cancellation Timestamps (`src/routes/schedule.ts`, `src/services/scheduler.ts`):**
   - Added nullable `ScheduledClass.classLink` (`20261205103212_scheduled_class_custom_link`), resolved as `sc.classLink || batch.classLink` across schedule, batch detail, and dashboards, plus overlap checks in `findScheduleOverlap`.
   - Cancellation stores and exposes `cancelReason`, `cancelledByLabel`, `cancelledAt`, and `cancelledAtIst` across schedule, batch detail, and dashboards.
4. **Immediate Employee Login & Password Reset (`src/routes/employees.ts`):**
   - `POST /api/employees` accepts an optional strong `password` to immediately store `passwordHash` and set status `ACTIVE` (no email dependency required), while blank passwords issue a `/set-password?token=...` invite link.
   - Added `POST /api/employees/:id/set-password` (Admin-only) and `hasPassword` / `setPasswordLink` fields on `GET /api/employees/:id`.

---

## Environment Variables (`backend/.env.example`)

| Variable | Required | Description |
| :--- | :---: | :--- |
| `PORT` | No | Server port (default `4000`, binds on `0.0.0.0`) |
| `NODE_ENV` | Yes | `development` or `production` |
| `FRONTEND_URL` | Yes | Allowed CORS origins (comma-separated URLs supported) |
| `DATABASE_URL` | Yes | PostgreSQL connection URL |
| `DB_SSL` | No | Set `true` if connecting to TLS-enforced PostgreSQL (`*.render.com` auto-enables SSL) |
| `PRISMA_CONNECTION_LIMIT` | No | Pool limit (default `10`) |
| `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` | Yes | Random secrets for signing access & refresh JWTs |
| `COOKIE_SAMESITE` / `COOKIE_SECURE` | Prod | Use `none` and `true` for cross-origin production deployments |
| `STORAGE_PROVIDER` / `ALLOW_LOCAL_UPLOADS_IN_PROD` | No | `local` or `cloudinary` (+ `CLOUDINARY_*` keys) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | No | Optional SMTP transport for emails |
| `EMAIL_DAILY_LIMIT` | No | Daily dispatch cap (default `90`) |
| `CRON_SECRET` | Prod | Bearer / `x-cron-secret` header secret for `/api/internal/cron/tick` |
| `DEMO_USER_PASSWORD` | Dev | Default password for `prisma/seed.ts` (`Demo@12345`) |

---

## Setup & Common Commands

```bash
cd backend
cp .env.example .env
npm install
npm run prisma:ensure      # Creates PostgreSQL DB if it doesn't exist
npx prisma migrate deploy  # Applies all migrations cleanly
npx prisma generate        # Generates Prisma Client
npm run prisma:seed        # Optional dev/demo seed
```

### npm Scripts
- `npm run dev` — Run API with hot reload (`tsx watch src/server.ts`)
- `npm run typecheck` — TypeScript check (`tsc --noEmit`)
- `npm run lint` — ESLint across `src/**/*.ts` and `prisma/*.ts`
- `npm run build` — Compile to `dist/` (`tsc`)
- `npm run start` — Start compiled server (`node dist/server.js`)
- `npx tsx --test tests/unit.test.ts` — Run unit test suite
- `npm run seed:prod` — Bootstrap initial production Admin from `ADMIN_SEED_EMAIL` / `ADMIN_SEED_PASSWORD`
- `npm run migrate:from-backup` — Import records into PostgreSQL from backup

### Render Deployment
Configured in `backend/render.yaml`:
- **Build:** `npm install --include=dev && npx prisma generate && npm run build`
- **Start:** `npx prisma migrate deploy && npm run start`
- **Health endpoint:** `GET /api/health`
