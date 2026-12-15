# Deployment notes

The supported container layout is one web service, one worker service, and one PostgreSQL 16 database. The worker does not expose an HTTP port. `Dockerfile` installs the TypeScript runtime needed by the package scripts; provide the app environment variables to both web and worker. Keep database and signing keys in the hosting platform's secret store.

## Railway

1. Create a PostgreSQL service and a web service from this repository using the `Dockerfile`. Set the web start command to `npm start`.
2. Create a second service from the same repository/image with start command `npm run worker` and no public domain.
3. Set `DATABASE_URL` on both app services to Railway's private PostgreSQL URL. Set `PORT`, `PAYMENT_WEBHOOK_SECRET`, `ADMIN_API_KEY`, `SESSION_SECRET`, `TOKEN_SECRET`, `APP_API_KEY`, `APP_BASE_URL`, `APK_URL`, and `WORKER_POLL_SECONDS` on both services. Use the public web URL for `APP_BASE_URL`; keep the APK URL pointed at a served or otherwise reachable APK.
4. Before the first web/worker deployment, run `npm run db:init` once as a one-off command with the same database URL and app environment. The command applies `db/schema.sql` and `db/seed.sql`. Do not run `db:reset` against production data.
5. Configure the payment provider's webhook to the public `/api/webhooks/payment` route and provide the matching signing secret. The project still uses mock providers; no external message or payment integration is implemented.

## Render

Create a managed PostgreSQL database, a Web Service for this repository with Docker runtime and start command `npm start`, and a Background Worker with the same repository/image and start command `npm run worker`. Set the same environment variables on both app services, using Render's internal database URL. Run `npm run db:init` once from a one-off shell/job before the first deployment. Enable the web service health check at `/healthz`; the worker should be monitored by its process health/logs. Keep `APP_BASE_URL` on the web service set to its public HTTPS URL and set the same value for the worker so generated links are correct.

No hosted deployment is required for acceptance. The local Compose configuration initializes a fresh database through its one-shot `db-init` service, skips an already seeded schema on restarts, refuses partial schemas rather than changing them, and has separate database, web and worker health checks.
