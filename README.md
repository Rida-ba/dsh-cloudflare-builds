# dsh-cloudflare-builds

Recent Cloudflare Workers builds and Pages deployments in a main-area page
opened from the left sidebar, with a compact list in the Session panel.
Sign in with Cloudflare OAuth in the browser — no API keys, no env vars.

## Install

From a checkout of this package, in DSH:

```sh
dsh plugin --profile desktop add link:<path-to-this-directory>
```

The bundle's `cordis.patch.yml` inserts the `dsh-cloudflare-builds:main`
row. Restart DSH if the bundle was added while DSH was running.

## Sign in (one time, per account)

Cloudflare OAuth clients are per-account, so each user creates one public
client under their own account. The plugin's setup card walks through it:

1. Open **Manage Account → OAuth clients** in the Cloudflare dashboard
   (needs Super Administrator, Administrator, or OAuth Client Write).
2. Create a **public** OAuth client: Response Type **Code**, Grant type
   **Authorization Code + Refresh Token** (this enables the `offline_access`
   scope automatically), token authentication method **None (PKCE)**,
   PKCE enabled, redirect URI
   `http://127.0.0.1:14567/callback`, scopes
   Pages → Read, Workers CI → Read, Workers → Metadata Read,
   Account Settings → Read.
3. Copy the **client ID** from the client details page and paste it into
   the setup card's **Save client ID** field (or DSH Settings → this
   plugin's configuration, or `CLOUDFLARE_OAUTH_CLIENT_ID`).
4. Click **Sign in with Cloudflare** and consent in the browser.

Signing in from another machine (e.g. a laptop reaching the DSH host over
Tailscale) uses the same single loopback redirect URI: the consent tab's
redirect to `127.0.0.1:14567` cannot connect on that machine, so the plugin
shows a paste box — copy just the code (the long value after `code=` in
that tab's address; the full address works too) and paste it to finish.
No extra redirect URI is needed (a DSH route cannot receive the consent
redirect: DSH fences cross-site navigations, so no `/api/oauth/callback`
entry should be registered on the OAuth client).

The host runs OAuth 2.0 Authorization Code + PKCE on a loopback listener
(`127.0.0.1:14567`). The refresh token is stored host-side in DSH's
credentials store; access tokens live in memory only and never reach the
browser. **Sign out** revokes the grant.

## Configuration

`Config` (editable in DSH Settings):

| Field      | Default | Description                                                        |
| ---------- | ------- | ------------------------------------------------------------------ |
| `clientId` | `""`    | Public OAuth client ID for your Cloudflare account.                |

## Requirements

- DSH `^0.3.0-rc.3`
- A Cloudflare account with Workers Builds and Pages deployments

## License

MIT
