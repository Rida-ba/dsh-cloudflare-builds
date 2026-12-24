/**
 * Host half of the Cloudflare Builds bundle.
 *
 * The Client half renders a main-area page behind a left-sidebar entry. The
 * Cloudflare REST API sends no CORS headers, so every Cloudflare request runs
 * here, behind an authenticated DSH route (the same carrier pattern the
 * basalt-monitor bundle uses in this profile):
 *
 *   GET    /cloudflare-builds/api/settings     -> sign-in state summary (never tokens)
 *   GET    /cloudflare-builds/api/deployments  -> live merged Worker builds + Pages deployments
 *   GET    /cloudflare-builds/api/session-workspace?sessionId=… -> whether a
 *                                                session belongs to the target workspace
 *   POST   /cloudflare-builds/api/oauth/start  -> begin a browser sign-in (PKCE)
 *   POST   /cloudflare-builds/api/oauth/finish -> complete a sign-in from a
 *                                                pasted callback link (remote browsers)
 *   GET    /cloudflare-builds/api/oauth/status -> sign-in state for polling
 *   POST   /cloudflare-builds/api/oauth/account -> select the account to list
 *   POST   /cloudflare-builds/api/oauth/signout -> revoke and forget the grant
 *
 * Sign-in is OAuth 2.0 Authorization Code + PKCE against Cloudflare's
 * dashboard OAuth server (the only flow self-managed third-party clients
 * get; there is no client secret — public clients use
 * token_endpoint_auth_method "none"). The host opens a loopback listener on
 * 127.0.0.1:14567 for the redirect, exchanges the code host-side, and keeps
 * the refresh token in the DSH credentials store as a GrantRecord. Access
 * tokens live in memory only and are never returned to the browser. The
 * client ID is a public identifier, supplied as plugin config
 * (`clientId`) or CLOUDFLARE_OAUTH_CLIENT_ID; register a public OAuth
 * client with redirect URI http://127.0.0.1:14567/callback and scopes
 * workers-ci.read, page.read, workers-scripts.metadata_read,
 * account-settings.read (dashboard: Workers CI Read, Pages Read,
 * Workers Metadata Read, Account Settings Read).
 *
 * Remote-device sign-in: the DSH web server rejects cross-site navigations
 * (Sec-Fetch-Site: cross-site -> 403, before route dispatch, anonymous
 * routes included), so the consent redirect can never land on a DSH route
 * from dash.cloudflare.com. A browser on another machine therefore uses the
 * loopback redirect, which fails to connect there; the user pastes the
 * resulting address-bar URL into the GUI, and /oauth/finish completes the
 * same pending PKCE flow host-side as a same-origin request.
 */

import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { appendFileSync, existsSync, openSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createNetServer } from 'node:net';
import z from '@deepseek-ai/schemastery';

export const name = 'dsh-cloudflare-builds';
export const inject = ['webServer', 'credentials'];

/**
 * Plugin configuration. `clientId` is a public OAuth client identifier (not
 * a secret): each Cloudflare account registers its own public OAuth client
 * and supplies its ID here, or via CLOUDFLARE_OAUTH_CLIENT_ID. Editable in
 * DSH Settings, or saved from the page through the config editor.
 */
export const Config = z.object({
  clientId: z.string().default(''),
});

const API_PREFIX = '/cloudflare-builds/api';
const CF_BASE = 'https://api.cloudflare.com/client/v4';
// Credential record keys must be exactly two lowercase-hyphenated segments
// (<scope>/<id>); the scoped package name above is not a valid scope (it
// carries '@' and '/'), so sanitize it into one. Keep this derivation stable:
// renaming it would orphan stored grants.
const RECORD_SCOPE = name.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
const RECORD_KEY = `${RECORD_SCOPE}/cloudflare`;

// Scan bounds: "recent" stays a bounded handful of calls per refresh.
const MAX_WORKERS = 10; // Workers scanned for builds (list ordered by deployed_on desc)
const MAX_PROJECTS = 10; // Pages projects scanned (the project list caps per_page at 10)
const PER_SOURCE = 10; // records read per Worker / project
const MAX_PREVIEWS_PER_WORKER = 5; // per-branch Preview scans per Worker
const PER_PREVIEW_BUILDS = 3; // build records read per Preview
const MAX_ROWS = 30; // rows handed to the page after merging
const CALL_TIMEOUT_MS = 15_000; // per Cloudflare call
const COLLECT_TIMEOUT_MS = 45_000; // whole-refresh deadline
const CONCURRENCY = 3;

// ---- small helpers ---------------------------------------------------------

function writeJson(res, status, payload, headOnly) {
  const body = headOnly ? undefined : JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(body !== undefined ? { 'content-length': Buffer.byteLength(body) } : {}),
  });
  res.end(body);
}

/** Cloudflare API failure carrying the HTTP status and API error code. */
class CloudflareError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Whether a failure means the configured token cannot work at all. */
function isFatalCloudflareError(error) {
  return error instanceof CloudflareError
    && (error.status === 401 || error.status === 403 || error.code === 10000 || error.code === 10001 || error.code === 10023);
}

/**
 * Parse a Cloudflare timestamp. The API emits microseconds and sometimes no
 * zone suffix (e.g. Pages `latest_stage.ended_on`); normalize to millisecond
 * UTC so Date.parse is unambiguous.
 * @returns epoch milliseconds, or NaN when unparseable.
 */
function parseCloudflareTime(value) {
  if (typeof value !== 'string') return NaN;
  let text = value.trim();
  if (text === '') return NaN;
  text = text.replace(/(\.\d{3})\d+(Z?)$/, '$1$2');
  if (!/(?:Z|z|[+-]\d{2}:?\d{2})$/.test(text)) text += 'Z';
  const ms = Date.parse(text.replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : NaN;
}

function isoOrNaN(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Run `worker` over `items` with at most `limit` promises in flight. */
async function mapPool(items, limit, worker) {
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index;
      index += 1;
      await worker(items[current], current);
    }
  });
  await Promise.all(runners);
}

// ---- OAuth sign-in (Authorization Code + PKCE) ----------------------------
//
// Host-only. The PKCE verifier and the state nonce live in memory for the
// duration of one sign-in attempt; the refresh token is stored in the DSH
// credentials store as a GrantRecord and never crosses to the browser. The
// access token is cached in memory and refreshed on demand.

const OAUTH_AUTH_URL = 'https://dash.cloudflare.com/oauth2/auth';
const OAUTH_TOKEN_URL = 'https://dash.cloudflare.com/oauth2/token';
const OAUTH_REVOKE_URL = 'https://dash.cloudflare.com/oauth2/revoke';
const OAUTH_SCOPES = ['workers-ci.read', 'page.read', 'workers-scripts.metadata_read', 'account-settings.read', 'offline_access'];
const OAUTH_CALLBACK_PORT = 14567;
const OAUTH_CALLBACK_URI = `http://127.0.0.1:${OAUTH_CALLBACK_PORT}/callback`;
const OAUTH_PENDING_TTL_MS = 15 * 60 * 1000;

function resolveClientId(config) {
  const fromConfig = config && typeof config.clientId === 'string' ? config.clientId.trim() : '';
  if (fromConfig !== '') return fromConfig;
  const fromEnv = typeof process.env.CLOUDFLARE_OAUTH_CLIENT_ID === 'string'
    ? process.env.CLOUDFLARE_OAUTH_CLIENT_ID.trim() : '';
  return fromEnv;
}

function base64url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

function pkceChallenge(verifier) {
  return base64url(createHash('sha256').update(verifier).digest());
}

function buildAuthUrl(clientId, state, challenge) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: OAUTH_CALLBACK_URI,
    scope: OAUTH_SCOPES.join(' '),
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return `${OAUTH_AUTH_URL}?${params.toString()}`;
}

/** Read the stored grant, or undefined. Never exposes the payload elsewhere. */
async function readGrant(ctx) {
  try {
    const record = await ctx.credentials.readRecord(RECORD_KEY);
    if (record && record.kind === 'grant' && record.payload && typeof record.payload === 'object'
      && typeof record.payload.refreshToken === 'string' && record.payload.refreshToken !== '') {
      return record.payload;
    }
  } catch {
    // A broken store read is treated as signed out; refresh paths re-check.
  }
  return undefined;
}

async function storeGrant(ctx, payload) {
  try {
    await ctx.credentials.modifyRecord(RECORD_KEY, () => ({ kind: 'grant', payload }));
  } catch (error) {
    // Diagnostics: log the payload's key/type shape (never the values) so a
    // store rejection can be traced without exposing the grant in any log.
    const shape = payload && typeof payload === 'object'
      ? Object.keys(payload).map((key) => {
          const value = payload[key];
          const tag = value === null ? 'null' : Object.prototype.toString.call(value);
          return `${key}:${typeof value}:${tag}`;
        }).join(',')
      : `${typeof payload}:${payload === undefined ? 'undefined' : 'not-object'}`;
    const detail = `cloudflare-builds: storeGrant failed keys=[${shape}] error=${error && error.message ? error.message : String(error)}`;
    console.error(detail);
    ctx.logger?.warn?.(detail);
    throw error;
  }
}

/** One form-encoded POST to Cloudflare's token/revoke endpoints. */
async function oauthPost(url, fields) {
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(fields).toString(),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch (error) {
    throw new CloudflareError(0, 0, `Network error reaching Cloudflare OAuth: ${error && error.message ? error.message : String(error)}`);
  }
  let json = null;
  try { json = await response.json(); } catch { json = null; }
  if (!response.ok || json === null || typeof json !== 'object') {
    const message = json && typeof json.error_description === 'string' && json.error_description !== ''
      ? json.error_description
      : `Cloudflare OAuth returned HTTP ${response.status}.`;
    throw new CloudflareError(response.status, 0, message);
  }
  return json;
}

async function exchangeCode(clientId, code, verifier) {
  const json = await oauthPost(OAUTH_TOKEN_URL, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: OAUTH_CALLBACK_URI,
    client_id: clientId,
    code_verifier: verifier,
  });
  if (typeof json.access_token !== 'string' || json.access_token === '') {
    throw new CloudflareError(502, 0, 'Cloudflare OAuth did not return an access token.');
  }
  if (typeof json.refresh_token !== 'string' || json.refresh_token === '') {
    throw new CloudflareError(502, 0, 'Cloudflare OAuth did not return a refresh token (offline_access may be missing).');
  }
  return json;
}

async function refreshAccessToken(clientId, refreshToken) {
  const json = await oauthPost(OAUTH_TOKEN_URL, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
  });
  if (typeof json.access_token !== 'string' || json.access_token === '') {
    throw new CloudflareError(502, 0, 'Cloudflare OAuth did not return an access token.');
  }
  return json;
}

/** In-memory access-token cache; cleared when the plugin unloads. */
let accessTokenCache = null;

async function getAccessToken(ctx, clientId) {
  if (accessTokenCache && accessTokenCache.clientId === clientId && Date.now() < accessTokenCache.expiresAt - 60_000) {
    return accessTokenCache.token;
  }
  const grant = await readGrant(ctx);
  if (!grant) {
    const error = new CloudflareError(409, 0, 'Cloudflare access is not signed in yet.');
    error.code = 'not-configured';
    throw error;
  }
  let json;
  try {
    json = await refreshAccessToken(clientId, grant.refreshToken);
  } catch (error) {
    if (error instanceof CloudflareError && error.status >= 400 && error.status < 500) {
      // The grant is dead (revoked / expired). Forget it so the UI shows the
      // sign-in card again instead of a permanent error.
      try { await ctx.credentials.deleteRecord(RECORD_KEY); } catch { /* best effort */ }
      accessTokenCache = null;
    }
    throw error;
  }
  if (typeof json.refresh_token === 'string' && json.refresh_token !== '' && json.refresh_token !== grant.refreshToken) {
    console.error('cloudflare-builds: rotating stored refresh token');
    await storeGrant(ctx, { ...grant, refreshToken: json.refresh_token });
  }
  const expiresIn = typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in : 3600;
  accessTokenCache = { clientId, token: json.access_token, expiresAt: Date.now() + expiresIn * 1000 };
  return json.access_token;
}

async function listAccounts(accessToken, signal) {
  let result;
  try {
    result = await cfRequest(accessToken, '/accounts', signal);
  } catch {
    result = await cfRequest(accessToken, '/user/accounts', signal);
  }
  if (!Array.isArray(result)) return [];
  return result
    .filter((account) => account && typeof account.id === 'string' && account.id !== '')
    .map((account) => ({ id: account.id, name: typeof account.name === 'string' ? account.name : account.id }));
}

/**
 * Pending sign-in attempt: one at a time, host-side only. The loopback
 * server serves only the callback; the verifier never leaves this process.
 */
let pendingSignIn = null;
let callbackCtx = null;
let callbackClientId = null;

// The loopback port is owned by a detached helper process (helper.cjs), not by
// this module. Plugin reloads (deploys, hot reloads, disable/enable) used to
// leave sub-second windows where 127.0.0.1:14567 had no listener and an
// authorize redirect landing in one rendered the browser's own "can't connect"
// page. The helper never reloads: it proxies callbacks here over a unix socket
// and serves the styled holding pages itself whenever this module is away.
// One helper per uid; it exits on its own after prolonged plugin silence.
const CALLBACK_SOCK = join(tmpdir(), `dsh-cf-callback-${typeof process.getuid === 'function' ? process.getuid() : 0}.sock`);
let callbackSocketServer = null;
let helperLastSeen = 0;
let helperSpawnAt = 0;
const HELPER_STALE_MS = 15_000;

/** Close the plugin side of the helper bridge (plugin dispose only). The
 *  helper keeps the port and answers with styled pages while this module is
 *  away, so disposing must not touch it. */
function closeCallbackSocketServer() {
  if (!callbackSocketServer) return;
  const server = callbackSocketServer;
  callbackSocketServer = null;
  try { server.close(); } catch { /* already closed */ }
  try { unlinkSync(CALLBACK_SOCK); } catch { /* never created */ }
}

function signinLog(message) {
  try { appendFileSync('/tmp/dsh-cloudflare-signin.log', `${new Date().toISOString()} ${message}\n`); } catch { /* diagnostics only */ }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Unix socket the helper dials to reach this module (requests + heartbeats,
 *  one JSON object per line). Re-created on every apply: a stale socket file
 *  from a disposed instance must not keep the helper dialing into nothing. */
function ensureCallbackSocketServer() {
  if (callbackSocketServer) return;
  try { unlinkSync(CALLBACK_SOCK); } catch { /* none */ }
  const server = createNetServer((sock) => {
    helperLastSeen = Date.now();
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line !== '') void handleHelperMessage(line, sock);
      }
    });
    sock.on('error', () => { /* helper gone */ });
  });
  server.on('error', (error) => signinLog(`helper socket error ${error && error.message ? error.message : error}`));
  server.listen(CALLBACK_SOCK);
  callbackSocketServer = server;
  signinLog(`helper socket listening ${CALLBACK_SOCK}`);
}

async function handleHelperMessage(line, sock) {
  let msg = null;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg && msg.hb) {
    try { sock.end(`${JSON.stringify({ hb: 1 })}\n`); } catch { /* closed */ }
    return;
  }
  try {
    const result = await runCallbackRequest(msg ?? {});
    sock.end(`${JSON.stringify(result)}\n`);
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    try {
      sock.end(`${JSON.stringify({ status: 502, headers: { 'content-type': 'text/plain' }, body: Buffer.from(message).toString('base64') })}\n`);
    } catch { /* closed */ }
  }
}

/** Spawn the port-owning helper if none answered recently. Throttled so a
 *  reload storm cannot fork helpers; extras exit on their own when the port
 *  stays busy (see helper.cjs bind retry). */
function ensureCallbackHelper() {
  const now = Date.now();
  if (now - helperLastSeen < HELPER_STALE_MS) return;
  if (now - helperSpawnAt < 5_000) return;
  helperSpawnAt = now;
  try {
    const helperPath = fileURLToPath(new URL('./helper.cjs', import.meta.url));
    // The plugin package is "type": "module", so the helper must carry a .cjs
    // extension; stdio goes to a log file so a helper crash is diagnosable.
    let helperStdio = 'ignore';
    try {
      const fd = openSync('/tmp/dsh-cf-helper.log', 'a');
      helperStdio = [fd, fd, fd];
    } catch { /* fall back to ignore */ }
    const child = spawn(process.execPath, [helperPath, CALLBACK_SOCK], {
      detached: true,
      stdio: helperStdio,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    child.unref();
    signinLog(`helper spawned pid=${child.pid}`);
  } catch (error) {
    signinLog(`helper spawn failed ${error && error.message ? error.message : error}`);
  }
}

function closePendingSignIn(reason = 'unknown') {
  if (!pendingSignIn) return;
  const pending = pendingSignIn;
  pendingSignIn = null;
  clearTimeout(pending.timer);
  clearTimeout(pending.graceTimer);
  signinLog(`close reason=${reason} expiresAt=${pending.expiresAt}`);
}

/** Keep only sane http(s) origins for the post-authorize redirect. */
function safeReturnTo(value) {
  if (typeof value !== 'string' || value === '') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
  } catch {
    return null;
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

/** Dark-theme chrome shared by every page this plugin serves in the consent
 *  popup, so a stale, mismatched or failed redirect never looks like a bare
 *  browser error page. Self-contained: inline CSS only, no external assets. */
function holdingPageHtml({ spinner = false, title, body, closable = true }) {
  return '<!doctype html><html><head><meta charset="utf-8"><title>Cloudflare sign-in</title>'
    + '<style>html,body{margin:0;height:100%;background:#0f1115;color:#e8eaee;'
    + 'font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}'
    + 'body{display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box}'
    + '.card{max-width:420px;width:100%;background:#171a21;border:1px solid #262b36;'
    + 'border-radius:14px;padding:28px;text-align:center}'
    + '.ring{width:34px;height:34px;margin:0 auto 16px;border-radius:50%;'
    + 'border:3px solid #2a2f3a;border-top-color:#f6821f;animation:spin .9s linear infinite}'
    + '@keyframes spin{to{transform:rotate(360deg)}}'
    + 'h1{font-size:17px;margin:0 0 8px;font-weight:600}'
    + 'p{margin:0 0 18px;color:#a6adbb}'
    + 'button{font:inherit;padding:8px 18px;border-radius:8px;border:1px solid #333a47;'
    + 'background:#1d222c;color:#e8eaee;cursor:pointer}button:hover{background:#242a36}'
    + '</style></head><body><div class="card">'
    + (spinner ? '<div class="ring"></div>' : '')
    + `<h1>${title}</h1><p>${body}</p>`
    + (closable ? '<button onclick="window.close()">Close window</button>' : '')
    + '</div></body></html>';
}

/** Bring up the bridge: socket server, then helper. Called at plugin load and
 *  awaited again by startSignIn so a failed helper surfaces as a sign-in
 *  error instead of a silent dead port. */
async function ensureCallbackServer() {
  // Fail fast with a diagnosable message when the install is missing the
  // port-owning helper (e.g. an older package whose "files" omitted it):
  // without it there is no listener on 127.0.0.1:14567 and the consent
  // redirect renders the browser's own "can't connect" page.
  if (!existsSync(fileURLToPath(new URL('./helper.cjs', import.meta.url)))) {
    throw new Error('The sign-in helper (helper.cjs) is missing from this plugin install. Reinstall the plugin, then try again.');
  }
  ensureCallbackSocketServer();
  ensureCallbackHelper();
  // A surviving helper from a previous instance heartbeats every 5s, so the
  // wait has to outlast one interval; a freshly spawned one announces
  // immediately (see helper.cjs).
  for (let i = 0; i < 16 && Date.now() - helperLastSeen > HELPER_STALE_MS; i++) await sleep(500);
  if (Date.now() - helperLastSeen > HELPER_STALE_MS) {
    throw new Error(`The sign-in helper on 127.0.0.1:${OAUTH_CALLBACK_PORT} is not answering. Please try again.`);
  }
}

async function startSignIn(ctx, clientId, returnTo = null) {
  if (pendingSignIn) {
    if (pendingSignIn.completed) closePendingSignIn('replaced');
    else {
    if (returnTo !== null) pendingSignIn.returnTo = returnTo;
    return { authUrl: pendingSignIn.authUrl, expiresAt: pendingSignIn.expiresAt };
    }
  }
  const verifier = base64url(randomBytes(32));
  const state = base64url(randomBytes(32));
  const authUrl = buildAuthUrl(clientId, state, pkceChallenge(verifier));
  // One persistent listener for the whole plugin lifetime; later sign-ins
  // reuse the already-bound port instead of rebinding it.
  callbackCtx = ctx;
  callbackClientId = clientId;
  await ensureCallbackServer();
  const expiresAt = Date.now() + OAUTH_PENDING_TTL_MS;
  const timer = setTimeout(() => {
    if (pendingSignIn && pendingSignIn.expiresAt === expiresAt) {
      pendingSignIn = null;
      signinLog('pending expired (ttl)');
    }
  }, OAUTH_PENDING_TTL_MS);
  timer.unref?.();
  pendingSignIn = { authUrl, expiresAt, timer, returnTo, state, verifier };
  return { authUrl, expiresAt };
}

/**
 * Keep the callback listener alive for a short grace window after a success
 * so duplicate consent tabs, Back/Forward revisits, or manual reloads of the
 * callback URL get the success page again instead of a dead-port error.
 */
function finishSignInPending(pending) {
  pending.completed = true;
  const grace = setTimeout(() => {
    // Expire the pending flow but keep the listener open: late redirects
    // still get a friendly page instead of a dead-port error.
    if (pendingSignIn === pending) {
      pendingSignIn = null;
      signinLog('pending expired (grace)');
    }
  }, 60_000);
  grace.unref?.();
  pending.graceTimer = grace;
}

function oauthCallbackPage(kind, message, returnTo = null) {
  if (kind === 'success') {
    // Content-free success page on purpose: the callback redirect must not
    // show the user anything. The inline script runs during parse, before
    // first paint — it tells the opener (the DSH tab) to close this window
    // via postMessage and also tries window.close() itself. The opener's
    // 1s status poll is the backstop. No visible heading, text or button.
    return '<!doctype html><html><head><meta charset="utf-8"><title> </title></head>'
      + '<body style="margin:0"><script>'
      + "try { if (window.opener) window.opener.postMessage({ type: 'dsh-cloudflare-builds-signed-in' }, '*'); } catch (e) {}"
      + 'try { window.close(); } catch (e) {}'
      + '</script><noscript><p>Sign-in succeeded. You can close this window.</p></noscript></body></html>';
  }
  if (kind === 'stale') {
    return holdingPageHtml({
      title: 'Sign-in link expired',
      body: 'This sign-in window is no longer active. Close it, then go back to DSH and press <strong>Sign in</strong> to start a new one.',
    });
  }
  if (kind === 'mismatch') {
    // A redirect arrived while a flow is in flight but its state does not
    // match (stale consent tab, duplicate authorize): show the calm waiting
    // page instead of an error.
    return holdingPageHtml({
      spinner: true,
      title: 'Waiting for sign-in…',
      body: 'The sign-in in progress is finishing in another DSH window. You can close this one, or return to DSH and try again.',
    });
  }
  return holdingPageHtml({
    title: 'Sign-in failed',
    body: `${escapeHtml(message)} Go back to DSH and press <strong>Sign in</strong> to retry.`,
  });
}

/** Shared completion tail of both callback carriers (the loopback helper
 *  listener and the /oauth/finish pasted-link route). Returns
 *  {ok:true, returnTo} or {ok:false, kind:'stale'|'mismatch'|'failed', message?}. */
async function completePendingSignIn(state, code, oauthError) {
  const pending = pendingSignIn;
  if (!pending) {
    signinLog('callback without pending sign-in');
    return { ok: false, kind: 'stale' };
  }
  if (state !== pending.state || code === '' || oauthError !== '') {
    signinLog(`callback rejected stateMatch=${state === pending.state} hasCode=${code !== ''} oauthError=${oauthError}`);
    return { ok: false, kind: 'mismatch' };
  }
  if (pendingSignIn && pendingSignIn.completed === true) {
    // Grace window: this sign-in already succeeded; answer repeat visits
    // (duplicate tabs, Back/refresh) without re-exchanging.
    signinLog('repeat callback served from grace window');
    return { ok: true, returnTo: pendingSignIn.returnTo };
  }
  try {
    const tokens = await exchangeCode(callbackClientId ?? '', code, pending.verifier);
    signinLog(`exchange ok hasRefresh=${typeof tokens.refresh_token === 'string' && tokens.refresh_token !== ''} hasAccess=${typeof tokens.access_token === 'string'}`);
    await storeGrant(callbackCtx, { refreshToken: tokens.refresh_token });
    signinLog('grant stored');
    accessTokenCache = null;
  } catch (error) {
    const message = error && error.message ? error.message : 'unknown error';
    signinLog(`exchange failed ${message}`);
    closePendingSignIn('callback');
    return { ok: false, kind: 'failed', message };
  }
  const returnTo = pendingSignIn ? pendingSignIn.returnTo : null;
  if (pendingSignIn) finishSignInPending(pendingSignIn);
  return { ok: true, returnTo };
}

/** Handle one proxied callback request (helper.cjs dials the unix socket with
 *  the request as JSON). Returns {status, headers, body: base64} for the
 *  helper to write back; no sockets or res objects cross the boundary. */
async function runCallbackRequest(msg) {
  const rawUrl = typeof msg.url === 'string' ? msg.url : '/';
  signinLog(`callback hit path=${rawUrl.split('?')[0]} hasCode=${rawUrl.includes('code=')} hasError=${rawUrl.includes('error=')}`);
  const html = (status, body) => ({
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body: Buffer.from(body, 'utf8').toString('base64'),
  });
  const plain = (status, text) => ({
    status,
    headers: { 'content-type': 'text/plain' },
    body: Buffer.from(text, 'utf8').toString('base64'),
  });
  const url = new URL(rawUrl, `http://127.0.0.1:${OAUTH_CALLBACK_PORT}`);
  if (url.pathname !== '/callback') return plain(404, 'not found');
  const state = url.searchParams.get('state') ?? '';
  const code = url.searchParams.get('code') ?? '';
  const oauthError = url.searchParams.get('error') ?? '';
  if (state === '' && code === '' && oauthError === '') {
    // Bare probe (browser prefetch, health check): answer without
    // destroying the pending sign-in.
    return plain(404, 'not found');
  }
  const result = await completePendingSignIn(state, code, oauthError);
  if (result.ok) return html(200, oauthCallbackPage('success', 'Your Cloudflare account is connected.', result.returnTo));
  // No sign-in in flight (expired, replaced, or plugin restarted): a stale
  // or orphaned authorize redirect still gets a friendly page here.
  if (result.kind === 'stale') return html(200, oauthCallbackPage('stale'));
  if (result.kind === 'mismatch') return html(400, oauthCallbackPage('mismatch'));
  return html(502, oauthCallbackPage('failed', `Cloudflare rejected the sign-in: ${result.message}`));
}

/** Sign-in state for the UI: booleans and account ids only, never tokens. */
async function oauthStatus(ctx, clientId) {
  const grant = await readGrant(ctx);
  const base = { signedIn: Boolean(grant), accountId: grant && typeof grant.accountId === 'string' ? grant.accountId : null, accounts: [], clientIdConfigured: clientId !== '' };
  if (!grant || clientId === '') return base;
  try {
    const token = await getAccessToken(ctx, clientId);
    const accounts = await listAccounts(token, AbortSignal.timeout(CALL_TIMEOUT_MS));
    base.accounts = accounts;
    if (base.accountId === null && accounts.length > 0) base.accountId = accounts[0].id;
  } catch {
    // Status stays signed-in; deployments will surface the real error.
  }
  return base;
}

// ---- Cloudflare reads ------------------------------------------------------

/**
 * One authenticated Cloudflare API GET, unwrapping the v4 envelope.
 * @param signal - combined deadline/abort signal for the call.
 * @returns the envelope's `result` value.
 */
async function cfRequest(token, path, signal) {
  let response;
  try {
    response = await fetch(CF_BASE + path, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal,
    });
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new CloudflareError(0, 0, 'The request to the Cloudflare API timed out.');
    }
    const cause = error && error.cause;
    const causeDetail = cause && (cause.code || cause.message)
      ? ` [${cause.code || 'error'}: ${cause.message || cause.code}]`
      : '';
    throw new CloudflareError(0, 0, `Network error reaching the Cloudflare API: ${error && error.message ? error.message : String(error)}${causeDetail}`);
  }
  let json = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  if (!response.ok || json === null || json.success !== true) {
    const first = json && Array.isArray(json.errors) && json.errors.length > 0 ? json.errors[0] : null;
    const code = first && typeof first.code === 'number' ? first.code : 0;
    const message = first && typeof first.message === 'string' && first.message !== ''
      ? first.message
      : `The Cloudflare API returned HTTP ${response.status}.`;
    throw new CloudflareError(response.status, code, message);
  }
  return json.result;
}

/**
 * The stable per-branch Preview URL Cloudflare assigns to a Worker's branch
 * builds: `<branch>-<worker>.<subdomain>.workers.dev`, where everything from
 * the dash after the branch name comes from the worker's
 * `subdomain.preview_url_suffix` (e.g. `-crypto-tracker.r-baoudene.workers.dev`).
 * Branch names carry characters hostnames cannot hold (`/` in `feat/x`), so
 * runs of invalid characters collapse to single dashes. When
 * `<branch>-<worker>` would exceed the 63-character DNS label limit,
 * Cloudflare substitutes a generated hash we cannot reproduce, so we return
 * null instead of guessing a dead URL.
 */
function workerPreviewUrl(previewSuffix, branch, workerName) {
  if (typeof previewSuffix !== 'string' || previewSuffix === '') return null;
  if (typeof branch !== 'string' || branch === '') return null;
  if (typeof workerName !== 'string' || workerName === '') return null;
  const slug = branch.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (slug === '') return null;
  if (slug.length + workerName.length > 63) return null;
  return `https://${slug}${previewSuffix}`;
}

/** Map one Worker build record to a display row. */
function normalizeWorkerBuild(workerName, build, nowMs, env = 'production', url = null) {
  const meta = build && build.build_trigger_metadata && typeof build.build_trigger_metadata === 'object'
    ? build.build_trigger_metadata
    : null;
  const status = typeof build.status === 'string' ? build.status : '';
  const outcome = typeof build.build_outcome === 'string' ? build.build_outcome : '';
  const createdMs = parseCloudflareTime(build.created_on);
  let state = 'in_progress';
  if (outcome === 'success') state = 'ready';
  else if (outcome === 'fail' || outcome === 'cancelled' || outcome === 'terminated') state = 'failed';
  else if (outcome === 'skipped') state = 'skipped';
  else if (status === 'stopped') state = 'failed';
  const ongoing = state === 'in_progress';
  const stoppedMs = parseCloudflareTime(build.stopped_on);
  let durationMs = null;
  if (!ongoing && Number.isFinite(stoppedMs) && Number.isFinite(createdMs)) {
    durationMs = Math.max(0, stoppedMs - createdMs);
  } else if (ongoing && Number.isFinite(createdMs)) {
    durationMs = Math.max(0, nowMs - createdMs);
  }
  return {
    id: typeof build.build_uuid === 'string' ? build.build_uuid : `worker:${workerName}:${String(build.created_on ?? '')}`,
    kind: 'worker',
    env,
    name: workerName,
    status: state,
    ongoing,
    branch: meta && typeof meta.branch === 'string' ? meta.branch : null,
    commit: meta && typeof meta.commit_hash === 'string' ? meta.commit_hash : null,
    message: meta && typeof meta.commit_message === 'string' ? meta.commit_message : null,
    createdOn: isoOrNaN(createdMs),
    durationMs,
    url,
  };
}

/** Map one Pages deployment record to a display row. */
function normalizePagesDeployment(deployment, nowMs) {
  const meta = deployment.deployment_trigger && deployment.deployment_trigger.metadata
    && typeof deployment.deployment_trigger.metadata === 'object'
    ? deployment.deployment_trigger.metadata
    : null;
  const stage = deployment.latest_stage && typeof deployment.latest_stage === 'object' ? deployment.latest_stage : null;
  const stageStatus = stage && typeof stage.status === 'string' ? stage.status : '';
  let state;
  if (deployment.is_skipped === true) state = 'skipped';
  else if (stageStatus === 'success') state = 'ready';
  else if (stageStatus === 'failure' || stageStatus === 'canceled') state = 'failed';
  else state = 'in_progress'; // active, idle, or an unfinished stage
  const ongoing = state === 'in_progress';
  const createdMs = parseCloudflareTime(deployment.created_on);
  const endedMs = parseCloudflareTime(stage ? stage.ended_on : null);
  let durationMs = null;
  if (!ongoing && Number.isFinite(endedMs) && Number.isFinite(createdMs)) {
    durationMs = Math.max(0, endedMs - createdMs);
  } else if (ongoing && Number.isFinite(createdMs)) {
    durationMs = Math.max(0, nowMs - createdMs);
  }
  return {
    id: typeof deployment.id === 'string' ? deployment.id : `pages:${String(deployment.project_name ?? '')}:${String(deployment.short_id ?? deployment.created_on ?? '')}`,
    kind: 'pages',
    env: typeof deployment.environment === 'string' ? deployment.environment : null,
    name: typeof deployment.project_name === 'string' && deployment.project_name !== ''
      ? deployment.project_name
      : '(project)',
    status: state,
    ongoing,
    branch: meta && typeof meta.branch === 'string' ? meta.branch : null,
    commit: meta && typeof meta.commit_hash === 'string' ? meta.commit_hash : null,
    message: meta && typeof meta.commit_message === 'string' ? meta.commit_message : null,
    createdOn: isoOrNaN(createdMs),
    durationMs,
    url: typeof deployment.url === 'string' && deployment.url !== '' ? deployment.url : null,
  };
}

/**
 * Fetch the merged recent-deployment list: Worker builds and Pages
 * deployments, newest first, within the scan bounds.
 * @returns `{ ok, value }` or `{ ok: false, status, error }`.
 */
async function collectDeployments(ctx, clientId) {
  const grant = await readGrant(ctx);
  if (!grant || clientId === '') {
    return { ok: false, status: 409, error: { code: 'not-configured', message: 'Cloudflare access is not signed in yet.' } };
  }
  let accessToken;
  let accountId = typeof grant.accountId === 'string' ? grant.accountId : null;
  try {
    accessToken = await getAccessToken(ctx, clientId);
    if (accountId === null) {
      const accounts = await listAccounts(accessToken, AbortSignal.timeout(CALL_TIMEOUT_MS));
      if (accounts.length === 0) {
        return { ok: false, status: 409, error: { code: 'not-configured', message: 'No Cloudflare account is available for this sign-in.' } };
      }
      accountId = accounts[0].id;
    }
  } catch (error) {
    if (error && error.code === 'not-configured') {
      return { ok: false, status: 409, error: { code: 'not-configured', message: 'Cloudflare access is not signed in yet.' } };
    }
    throw error;
  }
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => deadline.abort(), COLLECT_TIMEOUT_MS);
  const accountPath = (suffix) => `/accounts/${encodeURIComponent(accountId)}${suffix}`;
  const call = (suffix) => cfRequest(accessToken, accountPath(suffix), AbortSignal.any([deadline.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]));
  const warnings = [];
  const rows = [];
  const nowMs = Date.now();
  try {
    // 1. Workers (newest deployments first) and their build records.
    const workersTask = (async () => {
    let workers = [];
    try {
      const result = await call(`/workers/workers?per_page=${MAX_WORKERS}&order_by=deployed_on&order=desc`);
      workers = Array.isArray(result) ? result.filter((w) => w && typeof w.id === 'string').slice(0, MAX_WORKERS) : [];
    } catch (error) {
      if (isFatalCloudflareError(error)) throw error;
      warnings.push(`Worker list: ${error.message}`);
    }
    await mapPool(workers, CONCURRENCY, async (worker) => {
      const workerLabel = worker.name || worker.id;
      // Live URLs: production rows point at the worker's workers.dev URL;
      // preview rows get the branch's Preview alias built from the suffix.
      const subdomain = worker.subdomain && typeof worker.subdomain === 'object' ? worker.subdomain : null;
      const productionUrl = subdomain && subdomain.enabled === true && typeof subdomain.url === 'string' && subdomain.url !== ''
        ? subdomain.url
        : null;
      const previewSuffix = subdomain && subdomain.enabled === true && subdomain.previews_enabled !== false
        && typeof subdomain.preview_url_suffix === 'string' && subdomain.preview_url_suffix !== ''
        ? subdomain.preview_url_suffix
        : null;
      try {
        const builds = await call(`/builds/workers/${encodeURIComponent(worker.id)}/builds?per_page=${PER_SOURCE}`);
        if (Array.isArray(builds)) {
          for (const build of builds) rows.push(normalizeWorkerBuild(workerLabel, build, nowMs, 'production', productionUrl));
        }
      } catch (error) {
        if (isFatalCloudflareError(error)) throw error;
        warnings.push(`Worker ${worker.name || worker.id}: ${error.message}`);
      }
      // Per-branch builds live under the Previews resource, not the build list.
      try {
        const previews = await call(`/builds/workers/${encodeURIComponent(worker.id)}/previews?per_page=${MAX_PREVIEWS_PER_WORKER}`);
        const previewList = (Array.isArray(previews) ? previews : []).slice(0, MAX_PREVIEWS_PER_WORKER);
        await mapPool(previewList, CONCURRENCY, async (preview) => {
          if (!preview || typeof preview.preview_id !== 'string') return;
          try {
            const builds = await call(`/builds/workers/${encodeURIComponent(worker.id)}/previews/${encodeURIComponent(preview.preview_id)}/builds?per_page=${PER_PREVIEW_BUILDS}`);
            if (Array.isArray(builds)) {
              for (const build of builds) {
                const row = normalizeWorkerBuild(workerLabel, build, nowMs, 'preview');
                if (row.branch === null && typeof preview.branch === 'string') row.branch = preview.branch;
                row.url = workerPreviewUrl(previewSuffix, row.branch, workerLabel);
                rows.push(row);
              }
            }
          } catch (error) {
            if (isFatalCloudflareError(error)) throw error;
            warnings.push(`Preview builds ${worker.name || worker.id} (${preview.branch || preview.preview_id}): ${error.message}`);
          }
        });
      } catch (error) {
        if (isFatalCloudflareError(error)) throw error;
        warnings.push(`Previews for ${worker.name || worker.id}: ${error.message}`);
      }
    });
    })();

    // 2. Pages projects and their deployment records.
    const pagesTask = (async () => {
    let projects = [];
    try {
      const result = await call(`/pages/projects?per_page=${MAX_PROJECTS}`);
      projects = Array.isArray(result) ? result.filter((p) => p && typeof p.name === 'string').slice(0, MAX_PROJECTS) : [];
    } catch (error) {
      if (isFatalCloudflareError(error)) throw error;
      warnings.push(`Pages project list: ${error.message}`);
    }
    await mapPool(projects, CONCURRENCY, async (project) => {
      try {
        const deployments = await call(`/pages/projects/${encodeURIComponent(project.name)}/deployments?per_page=${PER_SOURCE}`);
        if (Array.isArray(deployments)) {
          for (const deployment of deployments) rows.push(normalizePagesDeployment(deployment, nowMs));
        }
      } catch (error) {
        if (isFatalCloudflareError(error)) throw error;
        warnings.push(`Pages project ${project.name}: ${error.message}`);
      }
    });
    })();
    // Workers and Pages are independent sources: fetch them concurrently so
    // the list lands when the slower one finishes, not after both in series.
    await Promise.all([workersTask, pagesTask]);
  } finally {
    clearTimeout(deadlineTimer);
  }
  rows.sort((a, b) => {
    const at = a.createdOn === null ? 0 : Date.parse(a.createdOn);
    const bt = b.createdOn === null ? 0 : Date.parse(b.createdOn);
    return bt - at;
  });
  return {
    ok: true,
    value: {
      fetchedAt: new Date(nowMs).toISOString(),
      deployments: rows.slice(0, MAX_ROWS),
      warnings,
    },
  };
}

// ---- session workspace gate ------------------------------------------------

// The Session-panel section lists builds of one project, so it only appears in
// sessions whose workspace is that project's own repo. The full page behind
// the sidebar entry stays available in every workspace.
const TARGET_WORKSPACE_PATH = '/Users/ridabaoudene/Sites/crypto-tracker';

/**
 * True when `sessionId` is listed under the target workspace in the DSH
 * workspace registry ($DSH_HOME/storages/workspace.json). Registry read
 * errors surface as route failures; the client hides the section on any
 * failure (fail closed), so a missing file can never error inside the panel.
 */
async function sessionInTargetWorkspace(sessionId) {
  const base = process.env.DSH_HOME && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh');
  const doc = JSON.parse(await readFile(join(base, 'storages', 'workspace.json'), 'utf8'));
  const workspaces = doc && doc.tables && doc.tables.workspaces;
  if (!workspaces || typeof workspaces !== 'object') return false;
  for (const id of Object.keys(workspaces)) {
    const workspace = workspaces[id];
    if (!workspace || typeof workspace !== 'object' || workspace.path !== TARGET_WORKSPACE_PATH) continue;
    const sessionIds = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [];
    if (sessionIds.includes(sessionId)) return true;
  }
  return false;
}

// ---- route -----------------------------------------------------------------

async function handleRequest(req, res, peer, ctx, clientId) {
  // The carrier admits the request; fail closed when no Peer arrives.
  if (!peer) {
    writeJson(res, 503, { ok: false, error: { code: 'forbidden', message: 'forbidden' } });
    return;
  }
  const url = new URL(req.url ?? '/', 'http://dsh.internal');
  const sub = url.pathname.slice(API_PREFIX.length);
  const method = req.method ?? 'GET';
  const headOnly = method === 'HEAD';
  try {
    if (sub === '' || sub === '/settings') {
      if (method === 'GET' || headOnly) {
        const status = await oauthStatus(ctx, clientId);
        writeJson(res, 200, { ok: true, value: { configured: status.signedIn, signedIn: status.signedIn, accountId: status.accountId, accounts: status.accounts, clientIdConfigured: status.clientIdConfigured, source: 'oauth' } }, headOnly);
        return;
      }
      writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } });
      return;
    }
    if (sub === '/oauth/client-id') {
      if (method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } });
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      let parsed = null;
      try { parsed = JSON.parse(body); } catch { parsed = null; }
      const clientId = parsed && typeof parsed.clientId === 'string' ? parsed.clientId.trim() : '';
      if (clientId === '') {
        writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'clientId is required' } });
        return;
      }
      const editor = typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined;
      const entry = ctx.fiber && ctx.fiber.entry;
      if (!editor || !entry) {
        writeJson(res, 503, { ok: false, error: { code: 'config-unavailable', message: 'The config editor is not available in this profile.' } });
        return;
      }
      await editor.edit(entry, (current) => ({ ...current, clientId }));
      writeJson(res, 200, { ok: true, value: { saved: true } });
      return;
    }
    if (sub === '/oauth/finish') {
      // Remote-device completion: the GUI posts what the user copied from
      // the consent tab's failed loopback redirect — the full address-bar
      // URL, the query string, or just the code. Unlike the redirect itself
      // this is a same-origin, authenticated request, so it passes the web
      // server's cross-site fence.
      if (method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } });
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      let parsed = null;
      try { parsed = JSON.parse(body); } catch { parsed = null; }
      const raw = parsed && typeof parsed.url === 'string' ? parsed.url.trim()
        : parsed && typeof parsed.code === 'string' ? parsed.code.trim() : '';
      if (raw === '') {
        writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Paste the code (or the full callback link) first.' } });
        return;
      }
      let state = '';
      let code = '';
      let oauthError = '';
      let bareCode = false;
      if (raw.includes('=') || raw.includes('?')) {
        const qIndex = raw.indexOf('?');
        const params = new URLSearchParams(qIndex === -1 ? raw : raw.slice(qIndex + 1));
        state = params.get('state') ?? '';
        code = params.get('code') ?? '';
        oauthError = params.get('error') ?? '';
        if (state === '' && code === '' && oauthError === '') {
          writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'No OAuth callback parameters in what was pasted.' } });
          return;
        }
      } else if (!/\s/.test(raw)) {
        // Bare code: the single-use authorization code is itself the secret,
        // so the state check can safely fall back to the pending flow's
        // stored state (completePendingSignIn still rejects when no flow
        // is pending, and the PKCE verifier is held server-side).
        bareCode = true;
        code = raw;
        state = pendingSignIn ? pendingSignIn.state : '';
      } else {
        writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'That does not look like a sign-in code or callback link.' } });
        return;
      }
      signinLog(`finish from pasted ${bareCode ? 'bare code' : 'url'} hasCode=${code !== ''} hasState=${state !== ''} oauthError=${oauthError}`);
      const result = await completePendingSignIn(state, code, oauthError);
      if (result.ok) {
        writeJson(res, 200, { ok: true, value: { signedIn: true } });
        return;
      }
      if (result.kind === 'stale') {
        writeJson(res, 409, { ok: false, error: { code: 'sign-in-expired', message: 'That sign-in window is no longer active. Press Sign in to start a new one.' } });
        return;
      }
      if (result.kind === 'mismatch') {
        writeJson(res, 400, { ok: false, error: { code: 'state-mismatch', message: 'That code does not match the sign-in in progress. Press Sign in and paste the new code.' } });
        return;
      }
      writeJson(res, 502, { ok: false, error: { code: 'exchange-failed', message: `Cloudflare rejected the sign-in: ${result.message}` } });
      return;
    }
    if (sub === '/oauth/start') {
      if (method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } });
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      let parsed = null;
      try { parsed = JSON.parse(body); } catch { parsed = null; }
      if (clientId === '') {
        writeJson(res, 409, { ok: false, error: { code: 'client-not-configured', message: 'No Cloudflare OAuth client ID is configured.' } });
        return;
      }
      const started = await startSignIn(ctx, clientId, safeReturnTo(parsed && parsed.returnTo));
      writeJson(res, 200, { ok: true, value: started });
      return;
    }
    if (sub === '/oauth/status') {
      if (method !== 'GET' && !headOnly) {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } });
        return;
      }
      const status = await oauthStatus(ctx, clientId);
      writeJson(res, 200, { ok: true, value: { ...status, pending: Boolean(pendingSignIn) } }, headOnly);
      return;
    }
    if (sub === '/oauth/account') {
      if (method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } });
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      let parsed = null;
      try { parsed = JSON.parse(body); } catch { parsed = null; }
      const accountId = parsed && typeof parsed.accountId === 'string' ? parsed.accountId : '';
      if (accountId === '') {
        writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'accountId is required' } });
        return;
      }
      const accessToken = await getAccessToken(ctx, clientId);
      const accounts = await listAccounts(accessToken, AbortSignal.timeout(CALL_TIMEOUT_MS));
      if (!accounts.some((account) => account.id === accountId)) {
        writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'accountId is not available for this sign-in' } });
        return;
      }
      const grant = await readGrant(ctx);
      if (grant) await storeGrant(ctx, { ...grant, accountId });
      writeJson(res, 200, { ok: true, value: { accountId } });
      return;
    }
    if (sub === '/oauth/signout') {
      if (method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } });
        return;
      }
      const grant = await readGrant(ctx);
      if (grant) {
        try {
          await oauthPost(OAUTH_REVOKE_URL, { token: grant.refreshToken, client_id: clientId });
        } catch { /* best effort: the local record is removed regardless */ }
      }
      closePendingSignIn();
      accessTokenCache = null;
      try { await ctx.credentials.deleteRecord(RECORD_KEY); } catch { /* already gone */ }
      writeJson(res, 200, { ok: true, value: { signedIn: false } });
      return;
    }
    if (sub === '/deployments') {
      if (method !== 'GET' && !headOnly) {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } });
        return;
      }
      const result = await collectDeployments(ctx, clientId);
      writeJson(res, result.ok ? 200 : result.status, result, headOnly);
      return;
    }
    if (sub === '/session-workspace') {
      if (method !== 'GET' && !headOnly) {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'method not allowed' } });
        return;
      }
      const sessionId = url.searchParams.get('sessionId') ?? '';
      if (sessionId === '') {
        writeJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'sessionId is required' } });
        return;
      }
      const inWorkspace = await sessionInTargetWorkspace(sessionId);
      writeJson(res, 200, { ok: true, value: { inWorkspace } }, headOnly);
      return;
    }
    writeJson(res, 404, { ok: false, error: { code: 'not-found', message: 'unknown cloudflare-builds route' } });
  } catch (error) {
    const status = error && typeof error.status === 'number' && error.status >= 400 && error.status < 600
      ? error.status
      : 500;
    const message = error && error.message ? error.message : 'Unexpected error.';
    console.error(`cloudflare-builds: request failed (${status}): ${message}`);
    ctx.logger?.warn?.(`cloudflare-builds: request failed (${status}): ${message}`);
    writeJson(res, status, {
      ok: false,
      error: {
        code: error && typeof error.code === 'number' ? String(error.code) : 'error',
        message,
      },
    });
  }
}

export function apply(ctx, config) {
  const clientId = resolveClientId(config);
  ctx.effect(() => {
    // Bring up the helper bridge at load, not at first sign-in: the port
    // is owned by the helper process and answers from the moment the plugin
    // is enabled, so an authorize click on a stale tab or mid-reload always
    // lands on a styled holding page instead of a browser error page.
    void ensureCallbackServer().catch((error) => {
      signinLog(`startup bridge failed ${error && error.message ? error.message : error}`);
    });
    const unregister = ctx.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      // Session-auth fence: the carrier applies Host/Origin checks and
      // credential verification and passes the admitted Peer to the handler,
      // which fails closed when no Peer arrives.
      auth: 'required',
      handler: (req, res, peer) => handleRequest(req, res, peer, ctx, clientId),
    });
    // Unloading the plugin must unregister the route (register returns a
    // disposer; dropping it leaves a duplicate prefix on re-enable) and drop
    // the helper bridge. The helper process itself keeps the port and serves
    // styled pages while this module is away; it exits on its own once the
    // plugin has been silent for longer than its grace window.
    return () => {
      try { unregister?.(); } catch { /* already unregistered */ }
      closePendingSignIn();
      closeCallbackSocketServer();
    };
  }, 'cloudflare-builds: api route');
}
