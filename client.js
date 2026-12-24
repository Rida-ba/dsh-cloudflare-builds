// Cloudflare Builds — client half (browser bundle, hand-written, no build step).
//
// Boot contract: window.__ModuleLoader__.load({ id, factory }); the factory
// receives `require` with the baseline module table (react here). Registers:
//   - the `main`-slot page listing recent Cloudflare Workers builds and Pages
//     deployments, and
//   - the matching `sidebar.panellist` entry that opens it,
//   - a `conversation.session.panel.section` entry that lists recent
//     deployments inside the Session panel next to the built-in sections —
//     only in sessions whose workspace is the Cloudflare project's own repo
//     (the Host route `/session-workspace` decides; the page stays global),
//   - and its title count in `conversation.session.panel.section.actions`.
//
// All Cloudflare traffic runs through the package's authenticated Host route
// (`/cloudflare-builds/api/...`, see index.js); sign-in is OAuth PKCE run
// host-side, and tokens never reach the browser.

window.__ModuleLoader__.load({
  id: 'dsh-cloudflare-builds',
  factory: (require) => {
    'use strict';
    const module = { exports: {} };
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useRef } = React;
    // Store hook for the section title count, with a state/effect fallback in
    // case the React table ever lacks useSyncExternalStore.
    const useCount = React.useSyncExternalStore || function (subscribe, getSnapshot) {
      const [value, setValue] = useState(getSnapshot);
      useEffect(() => subscribe(() => setValue(getSnapshot())), [subscribe, getSnapshot]);
      return value;
    };

    const PANEL_ID = 'dsh-cloudflare-builds';
    const NS = 'cloudflareBuilds';
    const API_ROOT = 'cloudflare-builds/api';
    // True when the GUI is not served from this host: the loopback OAuth
    // redirect cannot complete here (127.0.0.1 is this browser's machine),
    // and the DSH web server fences cross-site navigations, so no DSH route
    // can receive the consent redirect either. Sign-in then falls back to
    // pasting the failed callback address into /oauth/finish.
    const REMOTE_GUI = !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(location.hostname);

    const DICTS = {
      en: {
        panelTitle: 'Cloudflare Builds',
        title: 'Cloudflare Builds',
        refresh: 'Refresh',
        refreshing: 'Refreshing…',
        notConfiguredTitle: 'Sign in to Cloudflare',
        notConfiguredBody: 'Sign in with your Cloudflare account in the browser — no API key or token is ever entered here. The host exchanges the sign-in for a refresh token it keeps on this machine; the browser never sees it.',
        setupStep1: 'Create a public OAuth client in the Cloudflare dashboard (Manage Account → OAuth clients): Response Type “Code”, Grant type “Authorization Code”, Token Authentication Method “None (PKCE)”, PKCE enabled.',
        setupStep2: 'Register redirect URI http://127.0.0.1:14567/callback, then in “Select permission scopes” use the search box: Pages → Read, Workers CI → Read, Workers → Metadata Read, Account Settings → Read (Grant type: add Refresh Token alongside Authorization Code — offline_access is added automatically and without it there is no refresh token).',
        setupStep3: 'Copy the client ID from the client details page and paste it below, then click Save client ID. The plugin restarts with it automatically — then sign in.',
        clientIdMissing: 'No OAuth client ID is configured yet.',
        openDashboard: 'Open OAuth clients in the Cloudflare dashboard',
        copy: 'Copy',
        copied: 'Copied',
        redirectUri: 'Redirect URI',
        scopesLabel: 'Scopes',
        clientIdPlaceholder: 'Paste your OAuth client ID here',
        saveClientId: 'Save client ID',
        clientIdSaved: 'Client ID saved. The plugin is restarting with it — try signing in again.',
        signIn: 'Sign in with Cloudflare',
        signingIn: 'Waiting for the browser sign-in…',
        remoteBody: 'A new tab opened the Cloudflare authorization page — approve it there. You will then land on a page this browser cannot open (it tries to reach 127.0.0.1 on this machine). Copy the full address of that tab (it contains code= and state=) and paste it below to finish.',
        pastePlaceholder: 'http://127.0.0.1:14567/callback?code=…',
        pasteFinish: 'Finish sign-in',
        pasteMissing: 'Paste the callback link first.',
        signInFailed: 'Sign-in did not complete. Try again.',
        signOut: 'Sign out',
        signedInAs: 'Signed in to Cloudflare',
        account: 'Account',
        configuredViaEnv: 'Signed in with Cloudflare OAuth.',
        loadingSettings: 'Checking settings…',
        loading: 'Loading deployments…',
        loadError: 'Couldn\u2019t load the deployments.',
        retry: 'Retry',
        empty: 'No recent deployments.',
        updated: 'Updated {time}',
        countOne: '{n} deployment',
        countMany: '{n} deployments',
        warningsTitle: 'Some sources could not be read:',
        statusInProgress: 'In progress',
        statusReady: 'Ready',
        statusFailed: 'Failed',
        statusSkipped: 'Skipped',
        kindWorker: 'Worker',
        kindPages: 'Pages',
        openUrl: 'Open',
        filterEnv: 'Environment',
        filterBranch: 'Branch',
        allEnvironments: 'All environments',
        allBranches: 'All branches',
        envProduction: 'Production',
        envPreview: 'Preview',
        filterEmpty: 'No deployments match the filters.',
        showMore: 'Show {n} more',
        showLess: 'Show less',
        warningsAny: '{n} sources could not be read. Open Cloudflare Builds for details.',
      },
      zh: {
        panelTitle: 'Cloudflare 构建',
        title: 'Cloudflare 构建',
        refresh: '刷新',
        refreshing: '正在刷新…',
        notConfiguredTitle: '登录 Cloudflare',
        notConfiguredBody: '在浏览器中登录你的 Cloudflare 账户——此处从不输入 API 密钥或令牌。主机用登录换取一个保存在本机的刷新令牌，浏览器永远看不到它。',
        setupStep1: '在 Cloudflare 控制台创建公开 OAuth 客户端（管理账户 → OAuth 客户端）：Response Type 为 “Code”，Grant type 为 “Authorization Code”，Token Authentication Method 为 “None (PKCE)”，启用 PKCE。',
        setupStep2: '注册回调地址 http://127.0.0.1:14567/callback，然后在 “Select permission scopes” 中用搜索框：Pages → Read、Workers CI → Read、Workers → Metadata Read、Account Settings → Read（Grant type 需同时勾选 Refresh Token，offline_access 会自动加入；否则没有刷新令牌）。',
        setupStep3: '从客户端详情页复制客户端 ID 并粘贴到下方，点击“保存客户端 ID”。插件会自动用它重启——然后登录。',
        clientIdMissing: '尚未配置 OAuth 客户端 ID。',
        openDashboard: '在 Cloudflare 控制台打开 OAuth 客户端',
        copy: '复制',
        copied: '已复制',
        redirectUri: '回调地址',
        scopesLabel: '作用域',
        clientIdPlaceholder: '在此粘贴你的 OAuth 客户端 ID',
        saveClientId: '保存客户端 ID',
        clientIdSaved: '客户端 ID 已保存，插件正在用它重启——请再次尝试登录。',
        signIn: '使用 Cloudflare 登录',
        signingIn: '等待浏览器登录…',
        remoteBody: '已在新标签页打开 Cloudflare 授权页，请在该页完成授权。随后浏览器会跳到一个打不开的页面（它要访问本机的 127.0.0.1）。请复制该标签页地址栏的完整地址（含 code= 与 state=）粘贴到下方完成登录。',
        pastePlaceholder: 'http://127.0.0.1:14567/callback?code=…',
        pasteFinish: '完成登录',
        pasteMissing: '请先粘贴回调链接。',
        signInFailed: '登录未完成，请重试。',
        signOut: '退出登录',
        signedInAs: '已登录 Cloudflare',
        account: '账户',
        configuredViaEnv: '已通过 Cloudflare OAuth 登录。',
        loadingSettings: '正在检查设置…',
        loading: '正在加载部署…',
        loadError: '无法加载部署列表。',
        retry: '重试',
        empty: '没有最近的部署。',
        updated: '更新于 {time}',
        countOne: '{n} 个部署',
        countMany: '{n} 个部署',
        warningsTitle: '部分数据源读取失败：',
        statusInProgress: '进行中',
        statusReady: '就绪',
        statusFailed: '失败',
        statusSkipped: '已跳过',
        kindWorker: 'Worker',
        kindPages: 'Pages',
        openUrl: '打开',
        filterEnv: '环境',
        filterBranch: '分支',
        allEnvironments: '全部环境',
        allBranches: '全部分支',
        envProduction: '生产',
        envPreview: '预览',
        filterEmpty: '没有符合筛选条件的部署。',
        showMore: '显示其余 {n} 条',
        showLess: '收起',
        warningsAny: '有 {n} 个数据源读取失败。详情见 Cloudflare 构建页面。',
      },
    };

    const STATUS_LABEL_KEY = {
      in_progress: 'statusInProgress',
      ready: 'statusReady',
      failed: 'statusFailed',
      skipped: 'statusSkipped',
    };

    // ---- styles --------------------------------------------------------------

    const CSS = `
.cfb-page { display: flex; flex-direction: column; width: 100%; height: 100%; min-width: 0; min-height: 0; overflow: hidden; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); font-size: 14px; line-height: 1.6; }
.cfb-scroll { flex: 1; min-height: 0; overflow: auto; scrollbar-gutter: stable; }
.cfb-content { max-width: calc(960px + 2 * clamp(24px, 4vw, 48px)); margin: 0 auto; padding: 0 clamp(24px, 4vw, 48px) 48px; display: flex; flex-direction: column; box-sizing: border-box; min-height: 100%; }
.cfb-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px; padding-top: 28px; margin-bottom: 20px; }
[data-platform='darwin'] .cfb-heading { padding-top: calc(28px + var(--dsh-frame-top-clearance, 0px)); }
.cfb-heading h1 { flex: 0 1 auto; min-width: 0; margin: 0; font-size: 20px; line-height: 28px; font-weight: 500; }
.cfb-actions { display: flex; gap: 8px; }
.cfb-button { display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); padding: 6px 12px; font-size: 13px; line-height: 20px; cursor: pointer; }
.cfb-button:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.cfb-button:disabled { opacity: 0.55; cursor: default; }
.cfb-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.cfb-buttonPrimary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); font-weight: 500; }
.cfb-buttonPrimary:hover:not(:disabled) { filter: brightness(1.06); background: var(--dsw-alias-brand-primary); }
.cfb-buttonDanger { color: var(--dsw-alias-state-error-primary); }
.cfb-card { border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); padding: 16px; margin-bottom: 16px; }
.cfb-cardTitle { margin: 0 0 6px; font-size: 15px; line-height: 22px; font-weight: 600; }
.cfb-cardBody { margin: 0 0 12px; color: var(--dsw-alias-label-secondary); }
.cfb-steps { margin: 0 0 4px 20px; padding: 0; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; }
.cfb-steps li { margin: 6px 0; }
.cfb-code { margin: 6px 0 2px; padding: 8px 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); font-size: 12px; line-height: 18px; white-space: pre-wrap; word-break: break-all; }
.cfb-copyRow { display: flex; align-items: center; gap: 10px; margin: 8px 0; flex-wrap: wrap; }
.cfb-copyRow code { padding: 6px 10px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); font-size: 12px; line-height: 18px; }
.cfb-note { margin: 0 0 12px; color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
.cfb-field { margin-bottom: 12px; }
.cfb-label { display: block; margin-bottom: 4px; font-size: 12.5px; font-weight: 500; color: var(--dsw-alias-label-secondary); }
.cfb-remotePanel { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; }
.cfb-input { width: 100%; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); padding: 7px 10px; font-size: 13px; line-height: 20px; }
.cfb-input:focus { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -1px; border-color: var(--dsw-alias-brand-primary); }
.cfb-formActions { display: flex; gap: 8px; margin-top: 4px; }
.cfb-errorText { margin: 0 0 12px; color: var(--dsw-alias-state-error-primary); font-size: 13px; }
.cfb-okText { margin: 0 0 12px; color: var(--dsw-alias-state-success-primary); font-size: 13px; }
.cfb-muted { color: var(--dsw-alias-label-secondary); margin: 0 0 12px; }
.cfb-statusLine { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; color: var(--dsw-alias-label-secondary); font-size: 12.5px; margin-bottom: 10px; }
.cfb-warnings { border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); padding: 10px 14px; margin-bottom: 16px; }
.cfb-warningsTitle { color: var(--dsw-alias-state-warn-primary); font-size: 12.5px; font-weight: 600; margin-bottom: 4px; }
.cfb-warnings ul { margin: 0; padding-left: 18px; color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
.cfb-progress { height: 3px; border-radius: 2px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; margin-bottom: 14px; }
.cfb-progressBar { width: 40%; height: 100%; border-radius: 2px; background: var(--dsw-alias-brand-primary); animation: cfb-slide 1.2s ease-in-out infinite; }
@keyframes cfb-slide { 0% { transform: translateX(-100%); } 100% { transform: translateX(280%); } }
.cfb-list { list-style: none; margin: 0; padding: 0; }
.cfb-row { display: flex; gap: 12px; align-items: flex-start; padding: 12px 4px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.cfb-row:last-child { border-bottom: none; }
.cfb-badge { flex: none; margin-top: 2px; border: 1px solid currentColor; border-radius: 999px; padding: 1px 8px; font-size: 11px; font-weight: 600; line-height: 16px; white-space: nowrap; }
.cfb-badge-ready { color: var(--dsw-alias-state-success-primary); }
.cfb-badge-failed { color: var(--dsw-alias-state-error-primary); }
.cfb-badge-in_progress { color: var(--dsw-alias-state-warn-primary); }
.cfb-badge-skipped { color: var(--dsw-alias-state-idle-primary); }
.cfb-rowBody { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.cfb-rowTitle { display: flex; align-items: center; gap: 8px; min-width: 0; }
.cfb-rowName { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cfb-kindTag { flex: none; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; padding: 0 6px; font-size: 11px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.cfb-filters { display: flex; flex-wrap: wrap; gap: 8px 16px; margin-bottom: 12px; }
.cfb-filter { display: flex; align-items: center; gap: 6px; font-size: 12.5px; color: var(--dsw-alias-label-secondary); }
.cfb-select { border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); padding: 4px 8px; font-size: 12.5px; line-height: 18px; max-width: 280px; }
.cfb-select:focus { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.cfb-rowMeta { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; min-width: 0; color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
.cfb-commit { font-family: var(--dsw-font-mono, ui-monospace, monospace); font-size: 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 5px; padding: 0 5px; background: var(--dsw-alias-bg-layer-2); }
.cfb-message { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.cfb-rowSub { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
.cfb-urlLink { color: var(--dsw-alias-brand-primary); text-decoration: none; }
.cfb-urlLink:hover { text-decoration: underline; }
.cfb-empty { color: var(--dsw-alias-label-secondary); padding: 32px 4px; }
.cfb-sec { list-style: none; margin: 0; padding: 0; }
.cfb-sec-row { display: flex; flex-direction: column; gap: 2px; padding: 7px 2px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.cfb-sec-row:last-child { border-bottom: none; }
.cfb-sec-top { display: flex; align-items: center; gap: 8px; min-width: 0; }
.cfb-sec-dot { flex: none; width: 8px; height: 8px; border-radius: 50%; }
.cfb-sec-dot-ready { background: var(--dsw-alias-state-success-primary); }
.cfb-sec-dot-failed { background: var(--dsw-alias-state-error-primary); }
.cfb-sec-dot-in_progress { background: var(--dsw-alias-state-warn-primary); }
.cfb-sec-dot-skipped { background: var(--dsw-alias-state-idle-primary); }
.cfb-sec-name { flex: 1; min-width: 0; font-size: 13px; font-weight: 500; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-decoration: none; }
a.cfb-sec-name:hover { text-decoration: underline; }
.cfb-sec-time { flex: none; color: var(--dsw-alias-label-secondary); font-size: 11.5px; white-space: nowrap; }
.cfb-sec-sub { color: var(--dsw-alias-label-secondary); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cfb-sec-note { color: var(--dsw-alias-label-secondary); font-size: 12.5px; padding: 4px 2px; }
.cfb-sec-error { color: var(--dsw-alias-state-error-primary); font-size: 12.5px; }
.cfb-sec-more { border: none; background: none; padding: 2px; margin-top: 2px; color: var(--dsw-alias-brand-primary); font-size: 12px; cursor: pointer; }
.cfb-sec-more:hover { text-decoration: underline; }
.cfb-sec-count { color: var(--dsw-alias-label-secondary); font-size: 12.5px; font-variant-numeric: tabular-nums; }
.cfb-sec-srOnly { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
@media (max-width: 767px) { .cfb-content { padding-inline: 20px; } }
`;

    // ---- helpers -------------------------------------------------------------

    function apiUrl(path) {
      return new URL(API_ROOT + '/' + path, document.baseURI);
    }

    /** One call to the package's Host route, normalized to `{ ok, value|error }`. */
    async function api(path, init) {
      try {
        const response = await fetch(apiUrl(path), init);
        let json = null;
        try { json = await response.json(); } catch { json = null; }
        if (json && typeof json === 'object' && json.ok === true) return json;
        const error = json && json.error && typeof json.error === 'object'
          ? json.error
          : { code: 'http-' + response.status, message: 'The DSH host returned HTTP ' + response.status + '.' };
        return { ok: false, error };
      } catch (err) {
        if (err && err.name === 'AbortError') return { ok: false, error: { code: 'aborted', message: 'aborted' } };
        return { ok: false, error: { code: 'network', message: err && err.message ? err.message : 'Network error.' } };
      }
    }

    /** Map a route error to localized copy where the code is known. */
    function errorText(error, t) {
      if (!error || typeof error !== 'object') return t('loadError');
      if (error.code === 'not-configured') return t('notConfiguredBody');
      if (error.code === 'aborted') return t('loadError');
      if (typeof error.message === 'string' && error.message !== '') return error.message;
      return t('loadError');
    }

    function formatDuration(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null;
      const totalSeconds = Math.round(ms / 1000);
      if (totalSeconds < 60) return totalSeconds + 's';
      const minutes = Math.floor(totalSeconds / 60);
      const seconds = totalSeconds % 60;
      if (minutes < 60) return seconds > 0 ? minutes + 'm ' + seconds + 's' : minutes + 'm';
      const hours = Math.floor(minutes / 60);
      const restMinutes = minutes % 60;
      return restMinutes > 0 ? hours + 'h ' + restMinutes + 'm' : hours + 'h';
    }

    function formatWhen(iso) {
      if (typeof iso !== 'string') return null;
      try {
        return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));
      } catch {
        return iso;
      }
    }

    /** Relative age for the compact panel rows ("2 hours ago"), full form as fallback. */
    function formatAgo(iso) {
      if (typeof iso !== 'string') return null;
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return null;
      const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
      try {
        const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
        if (seconds < 60) return rtf.format(-seconds, 'second');
        if (seconds < 3600) return rtf.format(-Math.round(seconds / 60), 'minute');
        if (seconds < 86400) return rtf.format(-Math.round(seconds / 3600), 'hour');
        return rtf.format(-Math.round(seconds / 86400), 'day');
      } catch {
        return formatWhen(iso);
      }
    }

    /** Only http(s) deployment URLs become links. */
    function safeUrl(url) {
      return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
    }

    // ---- sidebar icon --------------------------------------------------------

    /** Decorative occupant for the sidebar entry; the shell owns the row label.
     *  Geometry is lucide's `cloud-upload` icon (24x24 viewBox, stroke-width 2). */
    function BuildsIcon({ size }) {
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size,
        fill: 'none', stroke: 'currentColor', strokeWidth: 2,
        strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { display: 'block', pointerEvents: 'none' },
      },
        h('path', { d: 'M12 13v8' }),
        h('path', { d: 'M5 16.75A7 7 0 1 1 15.71 9h1.79a4.5 4.5 0 0 1 1.5 8.742' }),
        h('path', { d: 'm9 16 3-3 3 3' }),
      );
    }

    // ---- deployment row ------------------------------------------------------

    function DeploymentRow({ row, t }) {
      const duration = formatDuration(row.durationMs);
      const when = formatWhen(row.createdOn);
      const url = safeUrl(row.url);
      const hasMeta = row.branch || row.commit || row.message;
      return h('li', { className: 'cfb-row' },
        h('span', { className: 'cfb-badge cfb-badge-' + (STATUS_LABEL_KEY[row.status] ? row.status : 'skipped') },
          t(STATUS_LABEL_KEY[row.status] || 'statusSkipped')),
        h('div', { className: 'cfb-rowBody' },
          h('div', { className: 'cfb-rowTitle' },
            h('span', { className: 'cfb-rowName', title: row.name }, row.name),
            h('span', { className: 'cfb-kindTag' }, t(row.kind === 'worker' ? 'kindWorker' : 'kindPages')),
            (row.env === 'production' || row.env === 'preview') && h('span', { className: 'cfb-kindTag' }, t(row.env === 'production' ? 'envProduction' : 'envPreview')),
          ),
          hasMeta && h('div', { className: 'cfb-rowMeta' },
            row.branch && h('span', null, row.branch),
            row.commit && h('code', { className: 'cfb-commit', title: row.commit }, row.commit.slice(0, 7)),
            row.message && h('span', { className: 'cfb-message', title: row.message }, row.message),
          ),
          h('div', { className: 'cfb-rowSub' },
            duration && h('span', null, duration),
            when && h('span', null, when),
            url && h('a', {
              className: 'cfb-urlLink', href: url, target: '_blank', rel: 'noreferrer noopener', title: url,
            }, t('openUrl')),
          ),
        ),
      );
    }

    // ---- session panel section ------------------------------------------------

    const SECTION_ID = 'cloudflare-builds';
    const SECTION_MAX_ROWS = 6;
    const SECTION_TTL_MS = 120_000;
    // While the section is open, re-scan on this cadence so a merge's new
    // build and its status flips show up without a manual refresh.
    const SECTION_POLL_MS = 30_000;

    // Result cache shared by every mounted panel, so opening the panel
    // repeatedly reuses one scan instead of re-reading the Cloudflare API.
    const sectionCache = { at: 0, value: null, promise: null };

    function invalidateSectionCache() {
      sectionCache.at = 0;
      sectionCache.value = null;
    }

    /** The deployments result, from cache when fresh, else one shared scan.
     *  `force` skips the cache so a poll re-reads Cloudflare. */
    function loadSectionData(force = false) {
      if (!force && sectionCache.value && Date.now() - sectionCache.at < SECTION_TTL_MS) {
        return Promise.resolve(sectionCache.value);
      }
      if (!sectionCache.promise) {
        sectionCache.promise = api('deployments').then((result) => {
          sectionCache.promise = null;
          if (result.ok) {
            sectionCache.at = Date.now();
            sectionCache.value = result;
          }
          return result;
        });
      }
      return sectionCache.promise;
    }

    // Workspace gate: the section belongs to one project's repo, so it only
    // renders in sessions registered to that workspace. The Host answers from
    // its workspace registry; results cache briefly per session id so the
    // section body and the title badge share one check.
    const GATE_TTL_MS = 120_000;
    const workspaceGate = new Map(); // sessionId -> { at, promise }

    function loadWorkspaceGate(sessionId) {
      const hit = workspaceGate.get(sessionId);
      if (hit && Date.now() - hit.at < GATE_TTL_MS) return hit.promise;
      const promise = api(`session-workspace?sessionId=${encodeURIComponent(sessionId)}`)
        .then((result) => Boolean(result && result.ok && result.value && result.value.inWorkspace === true))
        .catch(() => false); // fail closed: hide outside the target workspace
      workspaceGate.set(sessionId, { at: Date.now(), promise });
      return promise;
    }

    /** True while the current session lives in the target workspace. */
    function useInTargetWorkspace(sessionId) {
      const [inWorkspace, setInWorkspace] = useState(false);
      useEffect(() => {
        let live = true;
        if (!sessionId) return undefined;
        void loadWorkspaceGate(sessionId).then((value) => { if (live) setInWorkspace(value); });
        return () => { live = false; };
      }, [sessionId]);
      return inWorkspace;
    }

    // The title badge count, pushed by whichever section body loaded last.
    const sectionCount = { value: null, listeners: new Set() };

    function setSectionCount(next) {
      if (sectionCount.value === next) return;
      sectionCount.value = next;
      for (const listener of Array.from(sectionCount.listeners)) listener();
    }

    function subscribeSectionCount(listener) {
      sectionCount.listeners.add(listener);
      return () => { sectionCount.listeners.delete(listener); };
    }

    function getSectionCount() {
      return sectionCount.value;
    }

    /** One compact row: status dot, name, age, then environment · branch · commit. */
    function SectionRow({ row, t }) {
      const url = safeUrl(row.url);
      const sub = [];
      if (row.env === 'production' || row.env === 'preview') {
        sub.push(t(row.env === 'production' ? 'envProduction' : 'envPreview'));
      }
      if (row.branch) sub.push(row.branch);
      if (row.commit) sub.push(row.commit.slice(0, 7));
      const age = formatAgo(row.createdOn);
      const statusKey = STATUS_LABEL_KEY[row.status] || 'statusSkipped';
      return h('li', { className: 'cfb-sec-row' },
        h('div', { className: 'cfb-sec-top' },
          h('span', {
            className: 'cfb-sec-dot cfb-sec-dot-' + (STATUS_LABEL_KEY[row.status] ? row.status : 'skipped'),
            title: t(statusKey), 'aria-label': t(statusKey),
          }),
          url
            ? h('a', { className: 'cfb-sec-name', href: url, target: '_blank', rel: 'noreferrer noopener', title: url }, row.name)
            : h('span', { className: 'cfb-sec-name', title: row.name }, row.name),
          age && h('span', { className: 'cfb-sec-time' }, age),
        ),
        sub.length > 0 && h('div', { className: 'cfb-sec-sub', title: sub.join(' · ') }, sub.join(' · ')),
      );
    }

    /**
     * The Session panel's Cloudflare Builds section: recent deployments beside
     * the built-in sections. Renders nothing while access is unconfigured — or
     * outside the target workspace — so the panel hides the title with it.
     * While open it re-scans every 30 s (and when the tab regains focus), so
     * merged builds appear and change status on their own.
     */
    function BuildsSection(props) {
      const t = typeof props.t === 'function' ? props.t : ((key) => (DICTS.en[key] || key));
      const inWorkspace = useInTargetWorkspace(props.sessionId);
      const [state, setState] = useState(() => (sectionCache.value
        ? { status: 'ready', data: sectionCache.value }
        : { status: 'loading' }));
      const [attempt, setAttempt] = useState(0);
      const [expanded, setExpanded] = useState(false);
      const mounted = useRef(true);

      useEffect(() => {
        if (!inWorkspace) return undefined; // no Cloudflare scan outside the target workspace
        mounted.current = true;
        const fresh = sectionCache.value !== null && Date.now() - sectionCache.at < SECTION_TTL_MS;
        if (attempt > 0 || !fresh) setState({ status: 'loading' });
        void loadSectionData().then((result) => {
          if (!mounted.current) return;
          if (result.ok) {
            setState({ status: 'ready', data: result.value });
            setSectionCount(Array.isArray(result.value.deployments) ? result.value.deployments.length : 0);
          } else if (result.error && result.error.code === 'not-configured') {
            setState({ status: 'unconfigured' });
            setSectionCount(null);
          } else {
            setState({ status: 'error', error: result.error });
            setSectionCount(null);
          }
        });
        return () => { mounted.current = false; };
      }, [attempt, inWorkspace]);

      // Auto-refresh while open: re-scan every SECTION_POLL_MS so a merged
      // PR's build appears and flips status on its own, and refresh at once
      // when the tab becomes visible again. A failed poll keeps the last good
      // data on screen; the next tick retries.
      useEffect(() => {
        if (!inWorkspace) return undefined;
        const tick = () => {
          if (typeof document !== 'undefined' && document.hidden) return;
          void loadSectionData(true).then((result) => {
            if (!mounted.current || !result.ok) return;
            setState({ status: 'ready', data: result.value });
            setSectionCount(Array.isArray(result.value.deployments) ? result.value.deployments.length : 0);
          });
        };
        const timer = setInterval(tick, SECTION_POLL_MS);
        const onVisible = () => { if (!document.hidden) tick(); };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
          clearInterval(timer);
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, [inWorkspace]);

      if (!inWorkspace || state.status === 'unconfigured') return null;
      if (state.status === 'loading') {
        return h('div', { className: 'cfb-sec-note', role: 'status', 'aria-busy': true }, t('loading'));
      }
      if (state.status === 'error') {
        return h('div', { className: 'cfb-sec-note', role: 'alert' },
          h('span', { className: 'cfb-sec-error' }, errorText(state.error, t)),
          ' ',
          h('button', {
            type: 'button', className: 'cfb-sec-more',
            onClick: () => setAttempt((current) => current + 1),
          }, t('retry')),
        );
      }
      const rows = Array.isArray(state.data.deployments) ? state.data.deployments : [];
      const warnings = Array.isArray(state.data.warnings) ? state.data.warnings : [];
      if (rows.length === 0) {
        return h('div', { className: 'cfb-sec-note', role: 'status' },
          warnings.length > 0 ? t('warningsAny', { n: warnings.length }) : t('empty'));
      }
      const visible = expanded ? rows : rows.slice(0, SECTION_MAX_ROWS);
      return h(React.Fragment, null,
        h('ul', { className: 'cfb-sec' },
          visible.map((row) => h(SectionRow, { key: row.id, row, t })),
        ),
        rows.length > SECTION_MAX_ROWS && h('button', {
          type: 'button', className: 'cfb-sec-more',
          onClick: () => setExpanded((current) => !current),
        }, expanded ? t('showLess') : t('showMore', { n: rows.length - SECTION_MAX_ROWS })),
        warnings.length > 0 && h('div', { className: 'cfb-sec-note' }, t('warningsAny', { n: warnings.length })),
      );
    }

    /** The count after the section title, pushed by the section body's load. */
    function BuildsSectionCount(props) {
      const t = typeof props.t === 'function' ? props.t : ((key) => (DICTS.en[key] || key));
      const inWorkspace = useInTargetWorkspace(props.sessionId);
      const count = useCount(subscribeSectionCount, getSectionCount);
      if (!inWorkspace || typeof count !== 'number') return null;
      return h('span', { className: 'cfb-sec-count' },
        h('span', { 'aria-hidden': true }, count),
        h('span', { className: 'cfb-sec-srOnly' }, t(count === 1 ? 'countOne' : 'countMany', { n: count })),
      );
    }

    // ---- page ----------------------------------------------------------------

    function BuildsPage(props) {
      const { t } = props;
      // settings: undefined = loading, null = load failed, else { configured, accountId }
      const [settings, setSettings] = useState(undefined);
      const [branchFilter, setBranchFilter] = useState('');
      const [envFilter, setEnvFilter] = useState('');
      const [data, setData] = useState(null);
      // loadState: idle | loading | ready | error | unconfigured
      const [loadState, setLoadState] = useState('idle');
      const [loadError, setLoadError] = useState(null);
      const mounted = useRef(true);
      const inflight = useRef(null);

      const refresh = useCallback(async () => {
        if (inflight.current) inflight.current.abort();
        const controller = new AbortController();
        inflight.current = controller;
        setLoadState('loading');
        setLoadError(null);
        const result = await api('deployments', { signal: controller.signal });
        if (!mounted.current || inflight.current !== controller) return;
        inflight.current = null;
        if (result.ok) {
          setData(result.value);
          setLoadState('ready');
          invalidateSectionCache();
        } else {
          setLoadError(result.error);
          setLoadState(result.error && result.error.code === 'not-configured' ? 'unconfigured' : 'error');
        }
      }, []);
      const refreshRef = useRef(refresh);
      useEffect(() => { refreshRef.current = refresh; }, [refresh]);

      const loadSettings = useCallback(async (skipRefresh = false) => {
        setSettings(undefined);
        const result = await api('settings');
        if (!mounted.current) return;
        if (result.ok) {
          setSettings(result.value);
          if (result.value.configured && !skipRefresh) void refreshRef.current();
        } else {
          setSettings(null);
        }
      }, []);

      const [signInState, setSignInState] = useState('idle'); // idle | waiting | remote | error
      const [remoteUrl, setRemoteUrl] = useState('');
      const [remoteError, setRemoteError] = useState(null);
      const pollTimer = useRef(null);
      // Handle of the sign-in popup. The OAuth callback page posts
      // 'dsh-cloudflare-builds-signed-in' to its opener once the grant is
      // stored, letting us close the window immediately instead of waiting
      // for the next status poll or relying on the popup's own window.close()
      // (which some browsers refuse after cross-origin navigations).
      const activePopupRef = useRef(null);
      // Stylish waiting page painted into the popup the moment it opens
      // (about:blank still belongs to this origin), so the consent window
      // never shows a bare white flash while the auth URL is fetched.
      const POPUP_HOLDING_HTML = '<!doctype html><html><head><meta charset="utf-8"><title>Cloudflare sign-in</title>'
        + '<style>html,body{margin:0;height:100%;background:#0f1115;color:#e8eaee;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}'
        + 'body{display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box}'
        + '.card{max-width:420px;width:100%;background:#171a21;border:1px solid #262b36;border-radius:14px;padding:28px;text-align:center}'
        + '.ring{width:34px;height:34px;margin:0 auto 16px;border-radius:50%;border:3px solid #2a2f3a;border-top-color:#f6821f;animation:spin .9s linear infinite}'
        + '@keyframes spin{to{transform:rotate(360deg)}}'
        + 'h1{font-size:17px;margin:0 0 8px;font-weight:600}p{margin:0;color:#a6adbb}'
        + '</style></head><body><div class="card"><div class="ring"></div>'
        + '<h1>Waiting for sign-in…</h1><p>Opening the Cloudflare authorization page. Complete the consent there; this window closes itself when you are done.</p>'
        + '</div></body></html>';

      // Poll oauth/status until the grant lands host-side — whichever carrier
      // completed it: the loopback popup, a pasted remote link, or another tab.
      const pollForSignedIn = useCallback(() => {
        const deadline = Date.now() + 15 * 60 * 1000;
        const closePopup = () => {
          const popup = activePopupRef.current;
          activePopupRef.current = null;
          if (popup && !popup.closed) { try { popup.close(); } catch { /* gone */ } }
        };
        const poll = async () => {
          if (!mounted.current) return;
          const status = await api('oauth/status');
          if (!mounted.current) return;
          if (status.ok && status.value.signedIn) {
            clearTimeout(pollTimer.current);
            closePopup();
            setSignInState('idle');
            // Start the deployments scan immediately instead of waiting for
            // the settings round-trip; the settings card catches up in
            // parallel without re-triggering the scan.
            void refresh();
            void loadSettings(true);
            return;
          }
          if (Date.now() >= deadline) {
            closePopup();
            setSignInState('error');
            return;
          }
          pollTimer.current = setTimeout(() => void poll(), 1000);
        };
        pollTimer.current = setTimeout(() => void poll(), 1000);
      }, [loadSettings, refresh]);

      const startSignIn = useCallback(async () => {
        setSignInState('waiting');
        setRemoteError(null);
        if (REMOTE_GUI) {
          // Remote device: open the consent page in a new tab inside the
          // click gesture. Its redirect back to 127.0.0.1 fails on this
          // machine; the user pastes that address below and /oauth/finish
          // completes it.
          const tab = window.open('about:blank', 'cfb-signin-remote');
          let started = null;
          try {
            started = await api('oauth/start', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ returnTo: location.origin }),
            });
          } catch { /* surface as error below */ }
          if (!mounted.current) return;
          if (!started || !started.ok || !started.value || typeof started.value.authUrl !== 'string') {
            setSignInState('error');
            if (tab && !tab.closed) { try { tab.close(); } catch { /* gone */ } }
            return;
          }
          if (tab && !tab.closed) tab.location.replace(started.value.authUrl);
          else window.open(started.value.authUrl, '_blank', 'noopener');
          setSignInState('remote');
          pollForSignedIn();
          return;
        }
        // Open the popup synchronously inside the click gesture so browser
        // popup blockers allow it, then navigate it once the URL arrives.
        const popup = window.open('about:blank', 'cfb-signin', 'popup=yes,width=520,height=640');
        // Some browsers ignore the size features above; force the geometry
        // (allowed because this window was opened by script) and center it.
        const sizePopup = (w) => {
          if (!w || w.closed) return;
          try {
            w.resizeTo(560, 720);
            w.moveTo(Math.max(0, Math.round((window.screen.width - 560) / 2)),
              Math.max(0, Math.round((window.screen.height - 720) / 2)));
          } catch { /* browser refused */ }
        };
        sizePopup(popup);
        activePopupRef.current = popup;
        try {
          popup.document.open();
          popup.document.write(POPUP_HOLDING_HTML);
          popup.document.close();
        } catch { /* navigation already underway */ }
        const result = await api('oauth/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ returnTo: location.origin }),
        });
        if (!mounted.current) return;
        if (!result.ok || !result.value || typeof result.value.authUrl !== 'string') {
          setSignInState('error');
          activePopupRef.current = null;
          if (popup && !popup.closed) { try { popup.close(); } catch { /* gone */ } }
          return;
        }
        if (popup && !popup.closed) {
          try { popup.location.replace(result.value.authUrl); } catch { /* user navigated */ }
          sizePopup(popup);
        } else {
          window.open(result.value.authUrl, '_blank', 'noopener');
        }
        pollForSignedIn();
      }, [loadSettings, refresh, pollForSignedIn]);

      // Remote completion: post the failed callback address the user copied
      // from the consent tab; the host exchanges it with the pending PKCE
      // state and stores the grant.
      const finishRemoteSignIn = useCallback(async () => {
        const value = remoteUrl.trim();
        if (value === '') {
          setRemoteError(t('pasteMissing'));
          return;
        }
        const result = await api('oauth/finish', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ url: value }),
        });
        if (!mounted.current) return;
        if (result.ok) {
          setRemoteUrl('');
          setRemoteError(null);
          setSignInState('idle');
          void refresh();
          void loadSettings(true);
        } else {
          setRemoteError(result.error && typeof result.error.message === 'string' ? result.error.message : t('signInFailed'));
        }
      }, [remoteUrl, loadSettings, refresh, t]);

      const signOut = useCallback(async () => {
        await api('oauth/signout', { method: 'POST' });
        setSettings(undefined);
        await loadSettings();
      }, [loadSettings]);

      const [clientIdInput, setClientIdInput] = useState('');
      const [clientIdSaved, setClientIdSaved] = useState(false);
      const [copiedKey, setCopiedKey] = useState(null);
      const copyValue = useCallback(async (key, value) => {
        try { await navigator.clipboard?.writeText(value); } catch { return; }
        setCopiedKey(key);
        setTimeout(() => setCopiedKey((current) => (current === key ? null : current)), 1500);
      }, []);
      const saveClientId = useCallback(async () => {
        const value = clientIdInput.trim();
        if (value === '') return;
        const result = await api('oauth/client-id', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clientId: value }),
        });
        if (result.ok) {
          setClientIdSaved(true);
          setTimeout(() => void loadSettings(), 1500);
        }
      }, [clientIdInput, loadSettings]);

      const selectAccount = useCallback(async (accountId) => {
        const result = await api('oauth/account', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ accountId }),
        });
        if (result.ok) await loadSettings();
      }, [loadSettings]);

      useEffect(() => () => {
        if (pollTimer.current) clearTimeout(pollTimer.current);
      }, []);

      useEffect(() => {
        const onCallbackSignedIn = (event) => {
          if (!event.data || event.data.type !== 'dsh-cloudflare-builds-signed-in') return;
          if (typeof event.origin !== 'string' || !event.origin.startsWith('http://127.0.0.1:')) return;
          const popup = activePopupRef.current;
          if (popup && !popup.closed) { try { popup.close(); } catch { /* gone */ } }
        };
        window.addEventListener('message', onCallbackSignedIn);
        return () => window.removeEventListener('message', onCallbackSignedIn);
      }, []);

      useEffect(() => {
        mounted.current = true;
        void loadSettings();
        return () => {
          mounted.current = false;
          if (inflight.current) inflight.current.abort();
        };
      }, [loadSettings]);

      const configured = Boolean(settings && settings.configured);

      const allRows = data && Array.isArray(data.deployments) ? data.deployments : [];
      const branches = [];
      for (const row of allRows) {
        if (typeof row.branch === 'string' && row.branch !== '' && !branches.includes(row.branch)) branches.push(row.branch);
      }
      branches.sort();
      const effectiveBranch = branchFilter !== '' && branches.includes(branchFilter) ? branchFilter : '';
      const visibleRows = allRows.filter((row) => (envFilter === '' || row.env === envFilter)
        && (effectiveBranch === '' || (typeof row.branch === 'string' ? row.branch : '') === effectiveBranch));

      const filterBar = loadState === 'ready' && allRows.length > 0 && h('div', { className: 'cfb-filters', key: 'filters' },
        h('label', { className: 'cfb-filter' },
          h('span', null, t('filterEnv')),
          h('select', {
            className: 'cfb-select', value: envFilter,
            onChange: (event) => setEnvFilter(event.target.value),
          },
            h('option', { value: '' }, t('allEnvironments')),
            h('option', { value: 'production' }, t('envProduction')),
            h('option', { value: 'preview' }, t('envPreview')),
          ),
        ),
        h('label', { className: 'cfb-filter' },
          h('span', null, t('filterBranch')),
          h('select', {
            className: 'cfb-select', value: effectiveBranch,
            onChange: (event) => setBranchFilter(event.target.value),
          },
            h('option', { value: '' }, t('allBranches')),
            branches.map((branch) => h('option', { key: branch, value: branch }, branch)),
          ),
        ),
      );

      const statusLine = data && h('div', { className: 'cfb-statusLine' },
        h('span', null, t('updated', { time: formatWhen(data.fetchedAt) || '' })),
        h('span', null, t(
          visibleRows.length === 1 ? 'countOne' : 'countMany',
          { n: visibleRows.length },
        )),
      );

      // Sign-in card: no credentials are ever entered here. The Host runs
      // the OAuth PKCE flow; the browser only opens the consent page and
      // polls for completion.
      const setupCard = settings !== undefined && settings !== null && !configured && h('div', { className: 'cfb-card' },
        h('h2', { className: 'cfb-cardTitle' }, t('notConfiguredTitle')),
        h('p', { className: 'cfb-cardBody' }, t('notConfiguredBody')),
        settings.clientIdConfigured
          ? h('div', null,
              h('button', {
                type: 'button', className: 'cfb-button', disabled: signInState === 'waiting' || signInState === 'remote',
                onClick: () => void startSignIn(),
              }, signInState === 'waiting' ? t('signingIn') : t('signIn')),
              signInState === 'error' && h('p', { className: 'cfb-errorText', role: 'alert' }, t('signInFailed')),
              signInState === 'remote' && h('div', { className: 'cfb-remotePanel' },
                h('p', { className: 'cfb-cardBody' }, t('remoteBody')),
                h('div', { className: 'cfb-copyRow' },
                  h('input', {
                    className: 'cfb-select', type: 'text', value: remoteUrl,
                    placeholder: t('pastePlaceholder'), spellCheck: false, autoComplete: 'off',
                    onChange: (event) => setRemoteUrl(event.target.value),
                    onKeyDown: (event) => { if (event.key === 'Enter') void finishRemoteSignIn(); },
                  }),
                  h('button', { type: 'button', className: 'cfb-button', onClick: () => void finishRemoteSignIn() }, t('pasteFinish')),
                ),
                remoteError !== null && h('p', { className: 'cfb-errorText', role: 'alert' }, remoteError),
              ),
            )
          : h('div', null,
              h('p', { className: 'cfb-errorText' }, t('clientIdMissing')),
              h('ol', { className: 'cfb-steps' },
                h('li', null, t('setupStep1'),
                  h('br'),
                  h('a', { href: 'https://dash.cloudflare.com/?to=/:account/oauth-clients', target: '_blank', rel: 'noopener noreferrer' }, t('openDashboard')),
                ),
                h('li', null, t('setupStep2'),
                  h('div', { className: 'cfb-copyRow' },
                    h('span', null, t('redirectUri') + ':'),
                    h('code', null, 'http://127.0.0.1:14567/callback'),
                    h('button', { type: 'button', className: 'cfb-button', onClick: () => void copyValue('uri', 'http://127.0.0.1:14567/callback') }, copiedKey === 'uri' ? t('copied') : t('copy')),
                  ),
                  h('div', { className: 'cfb-copyRow' },
                    h('span', null, t('scopesLabel') + ':'),
                    h('code', null, 'workers-ci.read, page.read, workers-scripts.metadata_read, account-settings.read'),
                    h('button', { type: 'button', className: 'cfb-button', onClick: () => void copyValue('scopes', 'workers-ci.read, page.read, workers-scripts.metadata_read, account-settings.read') }, copiedKey === 'scopes' ? t('copied') : t('copy')),
                  ),
                ),
                h('li', null, t('setupStep3')),
              ),
              h('label', { className: 'cfb-filter' },
                h('span', null, t('clientIdPlaceholder')),
                h('input', {
                  className: 'cfb-select', type: 'text', value: clientIdInput,
                  placeholder: t('clientIdPlaceholder'),
                  onChange: (event) => setClientIdInput(event.target.value),
                }),
              ),
              h('button', { type: 'button', className: 'cfb-button', onClick: () => void saveClientId() }, t('saveClientId')),
              clientIdSaved && h('p', { className: 'cfb-okText', role: 'status' }, t('clientIdSaved')),
            ),
      );

      const accountCard = configured && h('div', { className: 'cfb-card' },
        h('p', { className: 'cfb-cardBody' }, t('signedInAs')),
        Array.isArray(settings.accounts) && settings.accounts.length > 1 && h('label', { className: 'cfb-filter' },
          h('span', null, t('account')),
          h('select', {
            className: 'cfb-select', value: settings.accountId || '',
            onChange: (event) => void selectAccount(event.target.value),
          }, settings.accounts.map((account) => h('option', { key: account.id, value: account.id }, account.name))),
        ),
        h('button', { type: 'button', className: 'cfb-button', onClick: () => void signOut() }, t('signOut')),
      );

      let body;
      if (settings === undefined) {
        body = h('p', { className: 'cfb-muted' }, t('loadingSettings'));
      } else if (settings === null) {
        body = h('div', { className: 'cfb-card' },
          h('p', { className: 'cfb-errorText', role: 'alert' }, t('loadError')),
          h('button', {
            type: 'button', className: 'cfb-button',
            onClick: () => void loadSettings(),
          }, t('retry')),
        );
      } else {
        const parts = [];
        if (data && Array.isArray(data.warnings) && data.warnings.length > 0) {
          parts.push(h('div', { className: 'cfb-warnings', key: 'warnings' },
            h('div', { className: 'cfb-warningsTitle' }, t('warningsTitle')),
            h('ul', null, data.warnings.map((warning, index) => h('li', { key: index }, String(warning)))),
          ));
        }
        if (filterBar) parts.push(filterBar);
        if (statusLine) parts.push(h(React.Fragment, { key: 'status' }, statusLine));
        if (loadState === 'loading') {
          parts.push(h('div', {
            className: 'cfb-progress', key: 'progress', role: 'progressbar',
            'aria-label': t('loading'), 'aria-busy': true,
          }, h('div', { className: 'cfb-progressBar' })));
        }
        if (loadState === 'error') {
          parts.push(h('div', { className: 'cfb-card', key: 'error' },
            h('p', { className: 'cfb-errorText', role: 'alert' }, errorText(loadError, t)),
            h('button', {
              type: 'button', className: 'cfb-button',
              onClick: () => void refresh(),
            }, t('retry')),
          ));
        }
        if (loadState === 'ready' && data) {
          if (allRows.length === 0) {
            parts.push(h('div', { className: 'cfb-empty', key: 'empty', role: 'status' }, t('empty')));
          } else if (visibleRows.length === 0) {
            parts.push(h('div', { className: 'cfb-empty', key: 'empty-filtered', role: 'status' }, t('filterEmpty')));
          } else {
            parts.push(h('ul', { className: 'cfb-list', key: 'list', 'aria-busy': false },
              visibleRows.map((row) => h(DeploymentRow, { key: row.id, row, t })),
            ));
          }
        }
        // An 'unconfigured' or idle state leaves the setup card above as the
        // prompt; the list area stays quiet.
        body = parts.length > 0 ? parts : (configured
          ? h('div', { className: 'cfb-empty', role: 'status' }, t('empty'))
          : null);
      }

      return h('section', {
        className: 'cfb-page', 'aria-label': t('title'), 'data-testid': 'cloudflare-builds-page',
      },
        h('div', { className: 'cfb-scroll' },
          h('div', { className: 'cfb-content' },
            h('div', { className: 'cfb-heading' },
              h('h1', null, t('title')),
              h('div', { className: 'cfb-actions' },
                h('button', {
                  type: 'button', className: 'cfb-button',
                  onClick: () => void refresh(),
                  disabled: loadState === 'loading' || settings === undefined || settings === null || !configured,
                }, loadState === 'loading' ? t('refreshing') : t('refresh')),
              ),
            ),
            accountCard,
            setupCard,
            body,
          ),
        ),
      );
    }

    // ---- plugin entry --------------------------------------------------------

    const inject = ['slots', 'locale'];

    function apply(ctx) {
      const boundT = typeof ctx.locale?.bind === 'function' ? ctx.locale.bind(NS) : null;
      const t = boundT || ((key) => (DICTS.en[key] || key));
      if (typeof ctx.locale?.register === 'function') {
        ctx.effect(() => ctx.locale.register(NS, DICTS), 'cloudflare-builds: dictionaries');
      }
      // Styles live for the plugin's whole lifetime, not just while the page
      // is mounted: the Session panel section renders beside the page and
      // must stay styled when the page was never opened or got unmounted.
      ctx.effect(() => {
        const el = document.createElement('style');
        el.setAttribute('data-cloudflare-builds-styles', NS);
        el.textContent = CSS;
        document.head.appendChild(el);
        return () => { el.remove(); };
      }, 'cloudflare-builds: styles');
      // The page and its sidebar entry are separate registrations; each is
      // scoped to this plugin's lifetime, so unloading removes both and
      // nothing else.
      ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main', key: PANEL_ID, locale: NS,
      }, BuildsPage)), 'cloudflare-builds: main page');
      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id: PANEL_ID, order: 20, locale: NS,
        label: () => t('panelTitle'),
      }, BuildsIcon)), 'cloudflare-builds: sidebar entry');
      ctx.effect(() => ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
        name: 'conversation.session.panel.section', id: SECTION_ID, order: 10, locale: NS,
        label: () => t('panelTitle'),
      }, BuildsSection)), 'cloudflare-builds: session panel section');
      ctx.effect(() => ctx.slots.inject('conversation.session.panel.section.actions', () => ctx.slots.register({
        name: 'conversation.session.panel.section.actions', key: SECTION_ID, locale: NS,
      }, BuildsSectionCount)), 'cloudflare-builds: session panel section count');
    }

    module.exports.apply = apply;
    module.exports.inject = inject;
    return module.exports;
  },
});
