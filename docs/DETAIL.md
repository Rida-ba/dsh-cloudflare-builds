# Cloudflare Builds

Cloudflare Builds adds a **Cloudflare Builds** entry to the left sidebar. It opens a main-area page listing recent Cloudflare Workers builds and Pages deployments, fetched live from the Cloudflare REST API.

## What the page shows

Each row carries:

- **Status** — in progress, ready, failed, or skipped, mapped from the Worker build outcome (`success` / `fail` / `cancelled` / `terminated` / `skipped`) and the Pages deployment stage state (`active` / `success` / `failure` / `canceled` / skipped flag).
- **Branch, commit, and message** — from the build trigger metadata (Worker `build_trigger_metadata`, Pages `deployment_trigger.metadata`).
- **Duration** — created-to-ended span for finished records, elapsed time for in-progress ones, plus the created timestamp.
- The live URL of the environment the row belongs to: for Workers, the worker's workers.dev URL (production rows) or the branch's Preview alias URL (preview rows, built from the account's `preview_url_suffix`); for Pages, the deployment URL the API returns. Hovering a link shows the destination; rows whose environment has no resolvable URL (e.g. Preview URLs disabled, or a branch name too long for Cloudflare's alias rules) stay unlinked.

The **Refresh** button re-fetches the list on demand; the page also loads once when it is opened. There is no background polling.

## Session panel

A compact version of the same list appears as a **Cloudflare Builds** section in the Session panel, beside the built-in sections such as Change requests and Background jobs. Each row shows a status dot, the deployment name (linked to its URL when the API returns one), a relative age, and environment · branch · commit. The title carries the total deployment count, and the section shows the six most recent rows with a **Show more** button for the rest. It reuses the page's cached result — refreshed by the page's Refresh button, automatically every 30 seconds while the section is open and whenever the tab becomes visible again, or after two minutes — and stays hidden until you sign in with Cloudflare OAuth. It also appears **only in sessions whose workspace is the Cloudflare project's repo** (`/Users/ridabaoudene/Sites/crypto-tracker`, the `TARGET_WORKSPACE_PATH` constant in `index.js`): the Host checks the session against the DSH workspace registry via `GET /cloudflare-builds/api/session-workspace`, and the section hides itself outside that workspace. The full page behind the sidebar entry stays available everywhere. Like the other sections, its position in the panel can be dragged.

## Setup

Sign-in is **OAuth 2.0 Authorization Code + PKCE** against Cloudflare's dashboard OAuth server — the same browser-consent flow `wrangler login` uses, not an API key. Self-managed OAuth clients only support this flow (no device flow, no client secret: public clients use `token_endpoint_auth_method: "none"`).

1. In the Cloudflare dashboard (**Manage Account → OAuth clients**), create a **public** OAuth client: Response Type **Code**, Grant type **Authorization Code + Refresh Token** (the refresh grant is what makes Cloudflare add `offline_access` automatically — without it there is no refresh token), Token Authentication Method **None (PKCE)**, PKCE enabled, redirect URI `http://127.0.0.1:14567/callback`, scopes Pages → Read, Workers CI → Read, Workers → Metadata Read, Account Settings → Read. Creation needs the Super Administrator / Administrator / OAuth Client Write role.
2. Give the plugin the **client ID** (a public identifier, not a secret) from the plugin's setup card — it links to the dashboard, shows the redirect URI and scopes to copy, and saves the ID through DSH's config editor. Alternatively, set it in DSH Settings under the plugin's configuration, in the profile `cordis.patch.yml` (`- id: 'dsh-cloudflare-builds:main'`, `config: clientId: …`), or via `CLOUDFLARE_OAUTH_CLIENT_ID`.
3. Click **Sign in with Cloudflare** on the page. The host binds a loopback listener on `127.0.0.1:14567`, opens the consent page, and exchanges the code host-side. The refresh token is stored host-side in the DSH credentials store as a grant record; access tokens live in memory only and never cross to the browser. **Sign out** revokes the grant. If you have several accounts, pick one in the signed-in card.

   **Signing in from another machine** (a laptop reaching the DSH host over Tailscale, say): the consent tab's redirect to `127.0.0.1:14567` lands on the *browser's* machine, where nothing listens — the browser shows its own "can't connect" page. The plugin detects a non-loopback GUI origin and shows a paste box instead: copy just the code (the long value after `code=` in that tab's address; the full address or query string works too) and paste it; `POST /cloudflare-builds/api/oauth/finish` completes the pending PKCE flow host-side, same as the loopback callback. A bare code is safe to accept because the code is single-use and the `state`/PKCE verifier stay server-side. No additional redirect URI is needed — DSH's web server rejects cross-site navigations before route dispatch (anonymous routes included), so a GUI-origin callback route can never receive the consent redirect. Only the loopback redirect URI belongs on the OAuth client.

## Limits

- One refresh scans up to 10 Workers (most recently deployed first) and up to 10 Pages projects, reading the 10 most recent records per Worker or project, and merges the newest 30 rows. Workers and projects beyond those bounds are not listed.
- A Worker or project whose per-source request fails is skipped with a warning on the page; an authentication or authorization failure (HTTP 401/403) fails the whole refresh with the API message.
- The plugin is read-only: it never creates, cancels, or retries Cloudflare builds or deployments.

## Endpoints

- `GET /accounts/{account_id}/workers/workers` — Worker discovery, ordered by `deployed_on`.
- `GET /accounts/{account_id}/builds/workers/{script_id}/builds` — Worker build records.
- `GET /accounts/{account_id}/pages/projects` — Pages project discovery.
- `GET /accounts/{account_id}/pages/projects/{project}/deployments` — Pages deployment records.

Because the Cloudflare API sends no CORS headers, requests run on the DSH Host behind an authenticated local route (`/cloudflare-builds/api/...`) rather than in the browser.
