# TeaFlow web system

- `frontend/views/`: EJS pages and partials rendered by Express.
- `frontend/public/`: browser JavaScript and CSS, served at `/assets`.
- `backend/src/`: server routes, security, business rules, database access and schema.
- `backend/scripts/`: database initialization.
- `backend/test/`: isolated web, database and relay integration tests.
- `backend/.env`: private configuration; keep it out of shared copies.

From the TeaFlow root, run `teaflow.cmd serve` or `teaflow.cmd test`. For npm commands, work in `web/backend/`. Express serves the frontend; no separate frontend build is required.

Staff can view cashier and kitchen terminal connectivity and reported telemetry at `/staff/devices`. The page refreshes every 10 seconds and marks devices stale after 30 seconds without a successful authenticated queue request. Recent API contact does not prove that the terminal display or Wi-Fi is currently functioning.

Admins and cashiers can view today's service totals, actionable order/stock/device alerts, and paid-sales reports at `/staff/overview`. Alerts link to the kitchen queue, inventory, or IoT status page and refresh with the dashboard. Reports support 7-day, 30-day, and custom date ranges (up to 366 days), use Philippines time, exclude orders awaiting payment, compare with the preceding equal-length period, and include daily sales, website versus walk-in totals, and top drinks. The dashboard also shows payment-to-ready timing, queued/preparing orders waiting more than 15 minutes, and stock runway alerts estimated from order-linked ingredient consumption during the last 30 days. A CSV export follows the selected report period; inventory runway remains unknown when there is no recorded consumption.

Password recovery sends an 8-digit, 10-minute, one-time code through Gmail SMTP. Configure `GMAIL_USER` and `GMAIL_APP_PASSWORD` in the private `web/backend/.env` file. Create an App Password for the Gmail account (Google requires 2-Step Verification); use that 16-character App Password, not your normal Google password. The From address is the same Gmail account. The server creates the password recovery table automatically when it starts. Recovery cannot send email until these values are configured.
