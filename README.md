# ComplaintHub — MongoDB migration

The Vite/React pages use the Node/Express API in `server/`. MongoDB stores accounts, profiles, complaints, timelines, departments, categories, sessions and files. Socket.IO delivers complaint changes to the owner and admins. File links remain accessible to anyone holding the URL, as in the source app's public storage setup.

## Windows local setup

Use Node.js 22 or newer. Extract this ZIP and open PowerShell in the folder containing `package.json`.

```powershell
npm ci
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
notepad .env
```

Set `MONGODB_URI` to your local MongoDB URI or Atlas connection string. Use an empty database named `complainthub` for the first migration. Keep all secret values in local or hosted backend environment settings.

## Move existing data before starting the server

1. Back up Supabase. For the final import, pause writes to the old app and keep the original project available until verification and cutover.
2. In the project folder, create a local file named `.env.migration`:

```dotenv
SUPABASE_DATABASE_URL=postgresql://...
SUPABASE_URL=https://your-project-ref.supabase.co
SUPABASE_SERVICE_ROLE_KEY=...
```

Use the Supabase direct PostgreSQL URI or session pooler URI, with TLS enabled. The PostgreSQL user needs read access to the app tables and `auth.users`. The service-role key is used only to download linked source attachments. The script supports both public and private objects in the source project. Files larger than 15 MiB stop the import and need separate handling.

```powershell
npm run import:supabase
```

The script copies source IDs, timestamps, roles, complaint records, timelines, lookups and linked files. It keeps compatible bcrypt hashes for existing confirmed email/password accounts. The old browser sessions expire at migration and users sign in again. OAuth/phone-only or unverified accounts may need separate account setup. New sign-ups use local email/password registration without the Supabase email-confirmation flow.

The import leaves source data untouched. It skips already imported IDs when rerun. A failed migration can resume against the same frozen source. If the source changes after a trial import, run the final import into a different empty target database to receive the current values. Check the printed per-collection counts and `needsPasswordSetup` count, then verify existing student/admin logins, complaint IDs and attachments before removing any old service configuration.

For a brand-new demo with no prior accounts, set `ADMIN_EMAIL` and `ADMIN_PASSWORD` privately in `.env` and run `npm run create-admin`. An imported admin retains their existing role.

## Start frontend and backend

Run these from the same PowerShell window. The backend runs in the new terminal.

```powershell
Start-Process powershell -WorkingDirectory (Get-Location).Path -ArgumentList '-NoExit','-Command','npm run server'
npm run dev
```

Open http://localhost:5173. Check http://localhost:3006/api/health for the database connection. Run `npm run build` and `npm test` to check the frontend.

## Keep the current Vercel site

Deploy `npm run server` to a persistent Node host that supports WebSockets. Set `MONGODB_URI`, `MONGODB_DB` and `APP_ORIGINS` on that host. Set `APP_ORIGINS` to your exact Vercel frontend origin (no trailing slash). If the Node host terminates HTTPS through a reverse proxy, configure `TRUST_PROXY_HOPS` to its documented proxy hop count for per-IP authentication rate limits. Configure Atlas network access for the backend.

In the existing Vercel project set `VITE_API_URL=https://your-backend-host/api` and redeploy the updated source. Keep the existing Vercel project to keep its current URL. Test student login, complaint submission with attachment, admin login, status update, and the live update in the student dashboard before removing the Supabase variables or decommissioning the old project.
