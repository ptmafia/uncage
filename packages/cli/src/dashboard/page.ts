/**
 * The `uncage dashboard` page: static markup, one stylesheet and one script, both under the
 * response's CSP nonce. No external assets, no inline event handlers, no secrets in the markup (the
 * script reads the link's `k` from its own address). Everything from the API is rendered as text.
 */

/** Uncage / Kumi look (as the 0.4 page): warm paper, ink text, ink primary buttons, brand blue only for focus. */
const CSS = `
:root{--canvas:#faf8f4;--surface:#fff;--surface-2:#f3efe7;--border:#e2dccf;--border-soft:#ebe5da;--ink:#2b2926;--ink-2:#5f5a52;--ink-3:#736b60;--ink-hover:#403d39;--accent:#3b5bdb;--ring:rgb(59 91 219/.16);--ok-bg:#e9f1ea;--ok-fg:#2f6b3f;--warn-bg:#fbf1e1;--warn-fg:#94621a;--err-bg:#fbece8;--err-fg:#a33a2a;--err-border:#f0d3cc;--neutral-bg:#eeeae2;--neutral-fg:#6d665c;
--sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,system-ui,sans-serif;--serif:Georgia,"Times New Roman",serif;--mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root{--canvas:#1f1e1c;--surface:#272523;--surface-2:#2f2d2a;--border:#3d3a36;--border-soft:#35322e;--ink:#ece8e1;--ink-2:#c3bdb3;--ink-3:#a39c91;--ink-hover:#d9d4cc;--accent:#8ea2ff;--ring:rgb(142 162 255/.22);--ok-bg:#25352a;--ok-fg:#9fd0ab;--warn-bg:#3a3122;--warn-fg:#e3bf7f;--err-bg:#3d2723;--err-fg:#f0a597;--err-border:#5a3630;--neutral-bg:#33302c;--neutral-fg:#b9b2a7}}
*{box-sizing:border-box}
body{margin:0;background:var(--canvas);color:var(--ink);font:14px/24px var(--sans)}
main{max-width:880px;margin:0 auto;padding:40px 24px 64px}
header{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;flex-wrap:wrap}
.brand{font:600 13px/20px var(--sans);letter-spacing:.02em;color:var(--ink-3);text-transform:uppercase}
h1{font:400 28px/36px var(--serif);margin:6px 0 4px}
h2{font:600 15px/22px var(--sans);margin:36px 0 4px}
h3{font:600 14px/22px var(--sans);margin:0 0 4px}
.lead{color:var(--ink-2);margin:0 0 16px;max-width:640px}
.facts{font-size:13px;color:var(--ink-2);text-align:right}
.card{background:var(--surface);border:1px solid var(--border-soft);border-radius:12px;padding:18px 20px;margin:12px 0}
.row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.actions{display:flex;gap:8px;align-items:center}
.name{font:600 15px/22px var(--sans);word-break:break-all}
.domain{font-family:var(--mono);font-size:13px;color:var(--ink-2)}
.pill{display:inline-block;font-size:12px;line-height:18px;padding:1px 8px;border-radius:999px;background:var(--neutral-bg);color:var(--neutral-fg);white-space:nowrap}
.pill.connected,.pill.ok,.pill.allow{background:var(--ok-bg);color:var(--ok-fg)}
.pill.pending,.pill.warn{background:var(--warn-bg);color:var(--warn-fg)}
.pill.revoked,.pill.fail,.pill.deny{background:var(--err-bg);color:var(--err-fg)}
dl{display:grid;grid-template-columns:max-content 1fr;gap:2px 16px;margin:12px 0 0;font-size:13px}
dt{color:var(--ink-3)}dd{margin:0;word-break:break-all}
ul.lines{margin:6px 0 0;padding-left:18px;font-size:13px;color:var(--ink-2)}
ul.lines li.new{color:var(--ink);font-weight:500}
ul.warnings{margin:6px 0 0;padding-left:18px;font-size:13px;color:var(--warn-fg)}
.box{margin-top:14px;padding:14px 16px;border-radius:10px;background:var(--surface-2)}
.box.warn{background:var(--warn-bg)}
.box.danger{background:var(--err-bg)}
label{display:block;font-size:13px;color:var(--ink-2);margin:10px 0 6px}
input{font:13px/20px var(--mono);padding:5px 10px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--ink);min-width:240px}
input:focus-visible{outline:none;box-shadow:0 0 0 3px var(--ring);border-color:var(--accent)}
button{font:500 13px/20px var(--sans);border-radius:8px;padding:5px 12px;cursor:pointer;border:1px solid var(--border);background:var(--surface);color:var(--ink)}
button:hover{background:var(--surface-2)}
button:focus-visible{outline:none;box-shadow:0 0 0 3px var(--ring);border-color:var(--accent)}
button.primary{background:var(--ink);color:var(--canvas);border-color:var(--ink)}button.primary:hover{background:var(--ink-hover)}
button.danger{color:var(--err-fg);border-color:var(--err-border)}button.danger:hover{background:var(--err-bg)}
button:disabled{opacity:.55;cursor:default}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;font-weight:500;color:var(--ink-3);padding:4px}
td{padding:6px 4px;border-top:1px solid var(--border-soft);vertical-align:top}
table.log td{font-family:var(--mono);font-size:12px;line-height:18px;color:var(--ink-2);word-break:break-all}
.muted{color:var(--ink-3);font-size:13px}
.section-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:36px 0 4px}.section-head h2{margin:0}
#runtimes tr:first-child td{border-top:0}
#notice{white-space:pre-wrap;font-size:13px;border-radius:10px;padding:10px 14px;margin:12px 0;background:var(--ok-bg);color:var(--ok-fg)}
#notice.err{background:var(--err-bg);color:var(--err-fg)}
#notice[hidden]{display:none}
`;

/** The page script (plain text, no template substitutions). */
const SCRIPT = String.raw`
'use strict';
const KEY = new URLSearchParams(location.search).get('k') || '';
const $ = (s) => document.querySelector(s);
const el = (tag, attrs, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c !== null && c !== undefined && c !== false) e.append(c);
  return e;
};
const api = (path) => path + (path.includes('?') ? '&' : '?') + 'k=' + encodeURIComponent(KEY);
const when = (iso) => { const t = new Date(iso); return isNaN(t) ? iso : t.toLocaleString(); };

/** Forms that are open (a site key -> 'accept' | 'revoke'): polling waits while one is. */
const open = new Map();
let state = null;
let stopped = false;

function notice(text, isErr) {
  const n = $('#notice');
  n.textContent = text;
  n.className = isErr ? 'err' : '';
  n.hidden = !text;
}

async function call(method, path, body) {
  let res;
  try {
    res = await fetch(api(path), method === 'POST'
      ? { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }
      : { method });
  } catch {
    throw Object.assign(new Error('The dashboard has stopped. Run "uncage dashboard" again.'), { gone: true });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data.error && data.error.message) || 'HTTP ' + res.status);
  return data;
}

const STATUS = { connected: 'Connected', pending: 'Permissions pending', offline: 'Offline', revoked: 'Revoked' };

function agentLine(a) {
  if (a.running) return 'Agent running (pid ' + a.pid + (a.version ? ', ' + a.version : '') + ')';
  if (a.silent) return 'Agent not answering (pid ' + a.pid + '): uncage service stop';
  return 'Agent not running: uncage agent, or uncage service install';
}

function linkLine(s) {
  if (!s.link) return 'no agent running';
  let t = s.link.state + (s.link.transport ? ' over ' + (s.link.transport === 'ws' ? 'WebSocket' : 'HTTP') : '');
  if (s.link.activeRuns) t += ', ' + s.link.activeRuns + ' run' + (s.link.activeRuns === 1 ? '' : 's') + ' active';
  if (s.link.lastError) t += ' (' + s.link.lastError + ')';
  return t;
}

/** A "type the domain" form: the confirm button only works once the domain is typed exactly. */
function typedForm(o) {
  const input = el('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', 'aria-label': o.label, 'data-testid': o.testid + '-domain' });
  const go = el('button', { type: 'submit', class: o.danger ? 'danger' : 'primary', disabled: true, 'data-testid': o.testid + '-confirm' }, o.button);
  input.addEventListener('input', () => { go.disabled = input.value.trim().toLowerCase() !== o.domain.toLowerCase(); });
  const cancel = el('button', { type: 'button', onclick: o.cancel }, 'Cancel');
  const form = el('form', { onsubmit: async (ev) => {
    ev.preventDefault();
    if (go.disabled) return;
    go.disabled = true; input.disabled = true;
    try { await o.submit(input.value.trim()); }
    catch (e) { notice(e.message, true); go.disabled = false; input.disabled = false; }
  } }, el('label', {}, o.label), el('div', { class: 'actions' }, input, go, cancel));
  setTimeout(() => input.focus(), 0);
  return form;
}

function closeForm(site) { open.delete(site); render(); }

async function review(s, holder) {
  holder.replaceChildren(el('p', { class: 'muted' }, 'Loading what ' + s.domain + ' asks for…'));
  let p;
  try { p = await call('GET', '/api/sites/' + encodeURIComponent(s.site) + '/pending'); }
  catch (e) { notice(e.message, true); return closeForm(s.site); }
  const kids = [el('h3', {}, p.title)];
  if (p.warnings.length) kids.push(el('ul', { class: 'warnings' }, p.warnings.map((w) => el('li', {}, w))));
  kids.push(el('ul', { class: 'lines', 'data-testid': 'pending-lines' }, p.lines.map((l) => el('li', { class: l.startsWith('New:') ? 'new' : '' }, l))));
  if (p.refused) kids.push(el('p', { class: 'muted' }, p.refused), el('button', { type: 'button', onclick: () => closeForm(s.site) }, 'Close'));
  else kids.push(typedForm({
    label: 'Type ' + p.domain + ' to accept these permissions',
    domain: p.domain, button: 'Accept', testid: 'accept',
    cancel: () => closeForm(s.site),
    submit: async (domain) => {
      await call('POST', '/api/sites/' + encodeURIComponent(s.site) + '/accept', { manifestHash: p.manifestHash, domain });
      open.delete(s.site);
      notice('Accepted. ' + p.origin + ' can now use this computer with these permissions.');
      await load();
    },
  }));
  holder.replaceChildren(...kids);
}

function siteCard(s) {
  const mode = open.get(s.site);
  const card = el('article', { class: 'card site', 'data-site': s.site, 'aria-label': s.origin });
  const buttons = el('div', { class: 'actions' },
    el('span', { class: 'pill ' + s.status, 'data-testid': 'site-status' }, STATUS[s.status] || s.status),
    s.pending && !mode ? el('button', { type: 'button', class: 'primary', 'data-testid': 'review', onclick: () => { open.set(s.site, 'accept'); render(); } }, 'Review and accept') : null,
    !mode ? el('button', { type: 'button', class: 'danger', 'data-testid': 'disconnect', onclick: () => { open.set(s.site, 'revoke'); render(); } }, 'Disconnect') : null);
  card.append(
    el('div', { class: 'row' }, el('div', {}, el('div', { class: 'name' }, s.origin), el('div', { class: 'domain' }, s.site)), buttons),
    el('dl', {},
      el('dt', {}, 'Connected'), el('dd', {}, when(s.connectedAt)),
      el('dt', {}, 'Machine id'), el('dd', {}, s.machineId),
      el('dt', {}, 'Agent link'), el('dd', {}, linkLine(s)),
      el('dt', {}, 'Accepted'), el('dd', {}, s.grant ? when(s.grant.acceptedAt) + ' (manifest ' + s.grant.manifestHash.slice(0, 12) + '…)' : 'nothing yet')),
    s.grant ? el('ul', { class: 'lines', 'data-testid': 'grant-lines' }, s.grant.lines.map((l) => el('li', {}, l))) : null);
  if (s.pending && mode !== 'accept') card.append(el('div', { class: 'box warn' }, s.domain + ' asks for new permissions. Until you accept them it keeps the ones above.'));
  if (mode === 'accept') {
    const holder = el('div', { class: 'box warn', 'data-testid': 'pending' });
    card.append(holder);
    void review(s, holder);
  }
  if (mode === 'revoke') card.append(el('div', { class: 'box danger' },
    el('p', { class: 'muted' }, 'Disconnect this computer from ' + s.origin + '? The site is told, its permissions and machine token are deleted here and its runs stop. Its folder ~/Uncage/' + s.site + ' is kept.'),
    typedForm({
      label: 'Type ' + s.domain + ' to disconnect', domain: s.domain, button: 'Disconnect', danger: true, testid: 'revoke',
      cancel: () => closeForm(s.site),
      submit: async (domain) => {
        await call('POST', '/api/sites/' + encodeURIComponent(s.site) + '/revoke', { domain });
        open.delete(s.site);
        notice('Disconnected this computer from ' + s.origin + '.');
        await load();
      },
    })));
  return card;
}

function render() {
  if (!state) return;
  $('#agent').textContent = agentLine(state.agent);
  $('#sandbox').textContent = 'Sandbox: ' + state.sandbox.kind;
  $('#sandbox').title = state.sandbox.label;
  $('#sandbox-label').textContent = state.sandbox.label;
  $('#sites').replaceChildren(...(state.sites.length ? state.sites.map(siteCard)
    : [el('p', { class: 'card muted' }, 'This computer is not connected to any site. Connect one with: uncage connect <site>')]));
  const rows = state.activity.map((e) => el('tr', {},
    el('td', {}, when(e.at)), el('td', {}, e.site), el('td', {}, e.action),
    el('td', {}, el('span', { class: 'pill ' + e.decision }, e.decision)), el('td', {}, e.runId || '-')));
  $('#activity').replaceChildren(rows.length
    ? el('table', { class: 'log' }, el('thead', {}, el('tr', {}, ['Time', 'Site', 'Action', 'Decision', 'Run'].map((h) => el('th', {}, h)))), el('tbody', {}, rows))
    : el('p', { class: 'muted' }, 'No activity yet.'));
}

let loadFailed = false;
async function load() {
  try {
    state = await call('GET', '/api/state');
    if (loadFailed) { loadFailed = false; notice(''); }
    render();
  } catch (e) {
    if (e.gone) { stopped = true; notice(e.message, true); return; }
    loadFailed = true;
    notice('Could not refresh (' + e.message + '); trying again.', true);
  }
}

async function loadRuntimes() {
  const box = $('#runtimes');
  const again = $('#runtimes-again');
  again.disabled = true;
  box.replaceChildren(el('p', { class: 'muted' }, 'Checking the runtimes…'));
  try {
    const { runtimes } = await call('GET', '/api/runtimes');
    box.replaceChildren(runtimes.length ? el('table', {}, el('tbody', {}, runtimes.map((r) => el('tr', { 'data-runtime': r.id },
      el('td', {}, r.name), el('td', {}, el('span', { class: 'pill ' + (r.available ? 'ok' : 'warn') }, r.available ? 'available' : 'unavailable')),
      el('td', { class: 'muted' }, r.available ? [r.version, r.login === 'missing' ? 'not signed in' : null].filter(Boolean).join(', ') : r.why)))))
      : el('p', { class: 'muted' }, 'No runtime is configured. Add one with: uncage runtimes add <id>'));
  } catch (e) {
    box.replaceChildren(el('p', { class: 'muted' }, 'Could not check the runtimes: ' + e.message));
  } finally { again.disabled = false; }
}

$('#runtimes-again').addEventListener('click', () => void loadRuntimes());
setInterval(() => { if (!stopped && open.size === 0 && document.visibilityState === 'visible') void load(); }, 5000);
void load();
void loadRuntimes();
`;

export function dashboardPage(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<link rel="icon" href="data:,">
<title>Uncage dashboard</title>
<style nonce="${nonce}">${CSS}</style>
</head>
<body>
<main>
<header>
<div><div class="brand">Uncage</div><h1>This computer</h1></div>
<div class="facts"><div id="agent"></div><div id="sandbox"></div></div>
</header>
<p class="lead">The sites connected to this computer, what they may do here, and what they did. This page only answers on 127.0.0.1 with the link "uncage dashboard" printed; it stops when you press Ctrl-C there.</p>
<div id="notice" role="status" hidden></div>
<h2>Sites</h2>
<section id="sites" aria-label="Sites"></section>
<h2>Sandbox</h2>
<p class="lead" id="sandbox-label"></p>
<div class="section-head"><h2>Runtimes</h2><button type="button" id="runtimes-again">Check again</button></div>
<p class="lead">The coding agents runs can use on this computer (detected only; nothing is started).</p>
<section class="card" id="runtimes" aria-label="Runtimes"></section>
<h2>Recent activity</h2>
<p class="lead">The newest entries of this computer's audit log (all of it: uncage activity).</p>
<section class="card" id="activity" aria-label="Recent activity"></section>
</main>
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>`;
}
