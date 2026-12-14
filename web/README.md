# TeaFlow web system

- `frontend/views/`: EJS pages and partials rendered by Express.
- `frontend/public/`: browser JavaScript and CSS, served at `/assets`.
- `backend/src/`: server routes, security, business rules, database access and schema.
- `backend/scripts/`: database initialization.
- `backend/test/`: isolated web, database and relay integration tests.
- `backend/.env`: private configuration; keep it out of shared copies.

From the TeaFlow root, run `teaflow.cmd serve` or `teaflow.cmd test`. For npm commands, work in `web/backend/`. Express serves the frontend; no separate frontend build is required.

Password recovery sends an 8-digit, 10-minute, one-time code through Gmail SMTP. Configure `GMAIL_USER` and `GMAIL_APP_PASSWORD` in the private `web/backend/.env` file. Create an App Password for the Gmail account (Google requires 2-Step Verification); use that 16-character App Password, not your normal Google password. The From address is the same Gmail account. The server creates the password recovery table automatically when it starts. Recovery cannot send email until these values are configured.
