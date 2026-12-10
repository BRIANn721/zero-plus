# Zero Plus staff portal

The staff attendance portal runs through the Node server so accounts, shifts, and attendance are shared in a SQLite database instead of browser storage.

## Local setup

1. Install Node.js 22.13 or newer.
2. Install dependencies with `npm install` (in Windows PowerShell, use `npm.cmd install` if script execution is restricted).
3. Copy `.env.example` to `.env` (`Copy-Item .env.example .env` in PowerShell).
4. Set `MANAGER_ID` to the manager's ID and `MANAGER_PASSWORD` to a unique password of at least 12 characters.
5. Set `SESSION_SECRET` to a random secret of at least 32 characters. Generate one with:

   ```sh
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

6. Start the server with `npm start` (or `npm.cmd start` in PowerShell) and open `http://localhost:3000`.

The initial manager account is created from `.env` on the first run. Changing the environment values later does not change an existing manager password. Staff access requests require manager approval.

## Deployment

The project includes a [Render Blueprint](./render.yaml) and [Dockerfile](./Dockerfile). To deploy on Render:

1. Push the project to a GitHub repository, excluding `.env`, `node_modules`, and `data`.
2. In Render, create a **Blueprint** from that repository and review `render.yaml`.
3. Enter a manager ID and a unique password of at least 12 characters when prompted. Render generates `SESSION_SECRET`.
4. Confirm the paid web-service and persistent-disk costs before creating the service.
5. After deployment, open the assigned `onrender.com` address and test staff and manager sign-in.

The Blueprint uses one Frankfurt instance and a persistent disk mounted at `/app/data`. Keep it to one instance: SQLite is not safe for multiple app instances. Render's persistent disks require a paid web service. The `/healthz` route is configured as the service health check.

The app must be served by its Node server on the same origin as its API; a static-only host will not work. Back up the persistent data volume securely. SQLite is intended here for one server instance, not multiple horizontally scaled instances.

The old browser-only demo records are not automatically imported into the server database.

## Google Search

The server exposes `/robots.txt` and a sitemap containing the public home page. On Render, it uses Render's service URL automatically; if you connect a custom domain, set `PUBLIC_URL` to its HTTPS origin in Render's environment settings. After the site is live, add its address to Google Search Console and submit `/sitemap.xml`. The staff portal is marked `noindex`.
