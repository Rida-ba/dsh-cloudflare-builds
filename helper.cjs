#!/usr/bin/env node
/**
 * DSH Cloudflare Builds — port-owning sign-in helper.
 *
 * The plugin module reloads (deploys, hot reloads, disable/enable), and every
 * reload used to leave a window where 127.0.0.1:14567 had no listener: an
 * authorize redirect landing in it rendered the browser's own "can't connect"
 * page. This detached process never reloads, so the port always has a live
 * owner. It proxies every request to the plugin over a unix socket; when the
 * plugin is unreachable (mid-reload, disabled, uninstalled) it answers with
 * the same styled holding pages the plugin serves, so a user never sees a raw
 * browser error page during a reload window.
 *
 * Lifecycle: spawned detached by the plugin on apply; heartbeats the plugin
 * every 5s and exits on its own after EXIT_SILENCE_MS without plugin contact,
 * so uninstalling the plugin cleans it up. A second helper that cannot bind
 * the port within BIND_RETRY_MAX attempts exits, keeping the port single-owned.
 */
'use strict';

const { createServer } = require('node:http');
const net = require('node:net');
const { appendFileSync } = require('node:fs');

const PORT = 14567;
const SOCK = process.argv[2] || `/tmp/dsh-cf-callback-${typeof process.getuid === 'function' ? process.getuid() : 0}.sock`;
const LOG = '/tmp/dsh-cloudflare-signin.log';
const HB_EVERY_MS = 5000;
const PROXY_TIMEOUT_MS = 8000;
const EXIT_SILENCE_MS = 300000;
const BIND_RETRY_MS = 1000;
const BIND_RETRY_MAX = 30;

function log(message) {
  try { appendFileSync(LOG, `${new Date().toISOString()} helper ${message}\n`); } catch { /* diagnostics only */ }
}

let lastPluginContact = Date.now();

/** Styled fallback pages, mirroring the plugin's holding pages: inline CSS
 *  only, dark card, so a redirect during a plugin reload window never looks
 *  like a browser error. */
function holdingPage({ spinner = false, title, body }) {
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
    + '<button onclick="window.close()">Close window</button>'
    + '</div></body></html>';
}

function fallbackResponse(req, res) {
  if (res.headersSent) return;
  const isCallback = String(req.url ?? '').startsWith('/callback');
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'x-dsh-cf': 'helper',
    'cache-control': 'no-store',
  });
  res.end(isCallback
    ? holdingPage({
      title: 'Sign-in interrupted',
      body: 'The Cloudflare sign-in window closed before the redirect arrived. '
        + 'Go back to DSH and press <strong>Sign in</strong> to retry.',
    })
    : holdingPage({
      spinner: true,
      title: 'Waiting for sign-in…',
      body: 'Opening the Cloudflare authorization page. Complete the consent there; this window closes itself when you are done.',
    }));
}

/** Forward one HTTP request to the plugin over the unix socket; on any failure
 *  (plugin reloading, socket missing, timeout) answer with the styled page. */
function proxyToPlugin(req, res) {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    let done = false;
    const sock = net.connect(SOCK);
    const fail = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* closed */ }
      fallbackResponse(req, res);
    };
    const timer = setTimeout(fail, PROXY_TIMEOUT_MS);
    sock.on('connect', () => {
      lastPluginContact = Date.now();
      sock.write(`${JSON.stringify({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('base64'),
      })}\n`);
    });
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        const reply = JSON.parse(buf.slice(0, nl));
        const headers = { ...(reply.headers || {}), 'x-dsh-cf': 'plugin' };
        if (!res.headersSent) res.writeHead(Number(reply.status) || 502, headers);
        res.end(Buffer.from(reply.body || '', 'base64'));
      } catch {
        fallbackResponse(req, res);
      }
      try { sock.end(); } catch { /* closed */ }
    });
    sock.on('error', fail);
    sock.on('timeout', fail);
    sock.setTimeout(PROXY_TIMEOUT_MS);
  });
}

/** Heartbeat: keeps lastPluginContact fresh while the plugin is alive and is
 *  how the helper notices that the plugin (and thus this port's owner) is
 *  gone for good. */
function heartbeat() {
  const sock = net.connect(SOCK);
  let settled = false;
  const finish = (ok) => {
    if (settled) return;
    settled = true;
    if (ok) lastPluginContact = Date.now();
    try { sock.end(); } catch { /* closed */ }
  };
  sock.setTimeout(3000, () => finish(false));
  sock.on('connect', () => sock.write('{"hb":1}\n'));
  sock.on('data', () => finish(true));
  sock.on('error', () => finish(false));
}

setInterval(() => {
  heartbeat();
  if (Date.now() - lastPluginContact > EXIT_SILENCE_MS) {
    log('exiting after prolonged plugin silence');
    process.exit(0);
  }
}, HB_EVERY_MS).unref();

function bind(attempt) {
  const server = createServer((req, res) => proxyToPlugin(req, res));
  server.on('error', (error) => {
    if (error && error.code === 'EADDRINUSE' && attempt < BIND_RETRY_MAX) {
      log(`bind busy (pid=${process.pid}), retry ${attempt + 1}/${BIND_RETRY_MAX}`);
      setTimeout(() => bind(attempt + 1), BIND_RETRY_MS);
      return;
    }
    log(`bind failed (pid=${process.pid}) ${error && error.message ? error.message : error}`);
    process.exit(1);
  });
  server.listen(PORT, '127.0.0.1', () => {
    log(`listening on 127.0.0.1:${PORT} (pid=${process.pid})`);
    // Announce ourselves immediately: the plugin's startup wait only lasts a
    // few seconds, so a helper that waited for the first interval tick would
    // look dead even though it owns the port.
    heartbeat();
  });
}

bind(0);
