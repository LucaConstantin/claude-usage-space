// ChatGPT accounts — kept fully separate from the Claude accounts.
// Each account logs in on its own persistent partition (persist:gpt_<id>).
// A hidden chatgpt.com window per account stays loaded (passes Cloudflare once);
// usage is read from inside that page with the account's own session token.
//
// ChatGPT has no public usage API. What it does expose is the Codex rate limit
// (/backend-api/wham/usage — the same endpoint the Codex CLI uses for /status),
// which on Plus is a 5-hour window + a weekly window, both as used_percent.
const { BrowserWindow, session } = require('electron');
const fs = require('fs');
const path = require('path');

const HOME = 'https://chatgpt.com/';
const LOGIN = 'https://chatgpt.com/auth/login';
const LOGIN_HOSTS = ['chatgpt.com', 'openai.com', 'accounts.google.com', 'appleid.apple.com', 'login.microsoftonline.com', 'login.live.com'];
const REFRESH_MS = 60 * 1000;
const RELOAD_MS = 30 * 60 * 1000;

let store = null;
let onUpdate = () => {};
let logFile = null;
const workers = new Map();   // id -> { win, loadedAt, busy }
let cache = [];              // [{ id, label, email, plan, week, weekResets, session, sessionResets, status, error }]
let timer = null;

const partitionFor = (id) => `persist:gpt_${id}`;
const list = () => store.get('gptAccounts', []);
const save = (a) => store.set('gptAccounts', a);

function log(msg) {
  try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${msg}\n`); } catch (e) {}
}

// Runs inside chatgpt.com: session token -> Codex usage + plan
const PAGE_SCRIPT = `(async () => {
  const j = async (u, h) => { try { const r = await fetch(u, { headers: h || {}, credentials: 'include' }); const t = await r.text(); try { return { ok: r.ok, status: r.status, body: JSON.parse(t) }; } catch (e) { return { ok: r.ok, status: r.status, body: null }; } } catch (e) { return { ok: false, status: 0, body: null }; } };
  const s = await j('/api/auth/session');
  const sess = s.body || {};
  if (!sess.accessToken) return { loggedOut: true, status: s.status };
  const h = { Authorization: 'Bearer ' + sess.accessToken };
  if (sess.account && sess.account.id) h['ChatGPT-Account-Id'] = sess.account.id;
  const usage = await j('/backend-api/wham/usage', h);
  return { user: sess.user || null, account: sess.account || null, usage: usage.body, usageStatus: usage.status };
})()`;

function pickWindows(rl) {
  const wins = [rl && rl.primary_window, rl && rl.secondary_window].filter(Boolean);
  if (!wins.length) return { week: null, five: null };
  const len = (w) => w.limit_window_seconds || 0;
  const week = wins.find(w => len(w) >= 6 * 86400) || (wins.length > 1 ? wins.reduce((a, b) => (len(b) > len(a) ? b : a)) : null);
  const five = wins.find(w => w !== week) || null;
  return { week, five };
}

function resetIso(w) {
  if (!w) return null;
  if (w.reset_at) return new Date(w.reset_at * (w.reset_at < 1e12 ? 1000 : 1)).toISOString();
  if (w.reset_after_seconds != null) return new Date(Date.now() + w.reset_after_seconds * 1000).toISOString();
  return null;
}

function niceName(user, fallback) {
  if (!user) return fallback;
  return user.name || (user.email ? user.email.split('@')[0] : '') || fallback;
}

function getWorker(id) {
  let w = workers.get(id);
  if (w && !w.win.isDestroyed()) return w;
  const win = new BrowserWindow({
    width: 900, height: 700, show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, partition: partitionFor(id), backgroundThrottling: false }
  });
  w = { win, loadedAt: 0, ready: null };
  workers.set(id, w);
  return w;
}

function loadHome(w) {
  w.ready = new Promise((resolve) => {
    const done = () => { cleanup(); w.loadedAt = Date.now(); resolve(); };
    const t = setTimeout(done, 30000);
    const cleanup = () => { clearTimeout(t); w.win.webContents.removeListener('did-finish-load', done); };
    w.win.webContents.once('did-finish-load', done);
    w.win.loadURL(HOME).catch(() => {});
  });
  return w.ready;
}

async function readAccount(acc) {
  const w = getWorker(acc.id);
  if (!w.loadedAt || Date.now() - w.loadedAt > RELOAD_MS) await loadHome(w);
  else if (w.ready) await w.ready;
  let r = await w.win.webContents.executeJavaScript(PAGE_SCRIPT, true);
  if (r && !r.loggedOut && !r.usage && r.usageStatus === 0) {   // page was mid-navigation; retry once
    await loadHome(w);
    r = await w.win.webContents.executeJavaScript(PAGE_SCRIPT, true);
  }
  return r;
}

async function refreshOne(acc) {
  try {
    const r = await readAccount(acc);
    if (!r || r.loggedOut) return { id: acc.id, label: acc.label, status: 'loggedOut', error: 'Signed out — remove and add again' };
    if (!acc.raw) { log(`first read ${acc.id}: ${JSON.stringify({ account: r.account, usageStatus: r.usageStatus, usage: r.usage }).slice(0, 1500)}`); acc.raw = true; }
    const u = r.usage || {};
    const { week, five } = pickWindows(u.rate_limit);
    const plan = u.plan_type || (r.account && (r.account.planType || r.account.plan_type)) || acc.plan || '';
    return {
      id: acc.id,
      label: acc.label,
      email: (r.user && r.user.email) || acc.email || '',
      plan: plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : '',
      week: week ? Math.round(week.used_percent || 0) : null,
      weekResets: resetIso(week),
      session: five ? Math.round(five.used_percent || 0) : null,
      sessionResets: resetIso(five),
      limited: !!(u.rate_limit && u.rate_limit.limit_reached),
      models: Object.entries(u.model_usage || {}).map(([name, m]) => ({
        name: name.replace(/^gpt-/i, 'GPT-').replace(/-([a-z])/g, (_, c) => ' ' + c.toUpperCase()),
        available: !(m && m.available === false),
        availableAt: m && m.available_at ? new Date(m.available_at * (m.available_at < 1e12 ? 1000 : 1)).toISOString() : null
      })),
      status: week || five ? 'ok' : 'noLimits'
    };
  } catch (e) {
    log(`read ${acc.id} failed: ${e && e.message}`);
    const prev = cache.find(c => c.id === acc.id);
    return prev ? { ...prev, stale: true } : { id: acc.id, label: acc.label, status: 'error', error: (e && e.message) || 'error' };
  }
}

let refreshing = false;
async function refreshAll() {
  if (refreshing) return cache;
  refreshing = true;
  try {
    const out = [];
    for (const acc of list()) out.push(await refreshOne(acc));
    cache = out;
    onUpdate(cache);
  } finally { refreshing = false; }
  return cache;
}

function snapshot() { return cache; }

async function addAccount() {
  const id = 'g' + Date.now().toString(36);
  const partition = partitionFor(id);
  const sess = session.fromPartition(partition);

  const info = await new Promise((resolve) => {
    const win = new BrowserWindow({
      width: 1000, height: 760, title: 'Add ChatGPT account',
      webPreferences: { nodeIntegration: false, contextIsolation: true, partition }
    });
    let finished = false;
    win.webContents.on('will-navigate', (event, url) => {
      try {
        const h = new URL(url).hostname;
        if (!LOGIN_HOSTS.some(d => h === d || h.endsWith('.' + d))) event.preventDefault();
      } catch (e) { event.preventDefault(); }
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
      try {
        const h = new URL(url).hostname;
        if (LOGIN_HOSTS.some(d => h === d || h.endsWith('.' + d))) { win.loadURL(url); }
      } catch (e) {}
      return { action: 'deny' };
    });
    // Poll the session endpoint from inside the page until a token appears
    const poll = setInterval(async () => {
      if (finished || win.isDestroyed()) return;
      try {
        const host = new URL(win.webContents.getURL()).hostname;
        if (host !== 'chatgpt.com') return;
        const s = await win.webContents.executeJavaScript(
          "fetch('/api/auth/session',{credentials:'include'}).then(r=>r.json()).catch(()=>null)", true);
        if (s && s.accessToken) {
          finished = true;
          clearInterval(poll);
          win.close();
          resolve(s);
        }
      } catch (e) {}
    }, 2000);
    win.on('closed', () => { clearInterval(poll); if (!finished) resolve(null); });
    win.loadURL(LOGIN);
  });

  if (!info) {
    try { await sess.clearStorageData(); } catch (e) {}
    return { success: false, error: 'Login window closed' };
  }
  const accounts = list();
  const acc = {
    id,
    label: niceName(info.user, `ChatGPT ${accounts.length + 1}`),
    email: (info.user && info.user.email) || '',
    plan: (info.account && (info.account.planType || info.account.plan_type)) || ''
  };
  accounts.push(acc);
  save(accounts);
  refreshAll();
  return { success: true, account: acc };
}

async function removeAccount(id) {
  save(list().filter(a => a.id !== id));
  const w = workers.get(id);
  if (w && !w.win.isDestroyed()) w.win.destroy();
  workers.delete(id);
  try { await session.fromPartition(partitionFor(id)).clearStorageData(); } catch (e) {}
  cache = cache.filter(c => c.id !== id);
  onUpdate(cache);
  return { success: true };
}

function renameAccount(id, label) {
  const accounts = list();
  const a = accounts.find(x => x.id === id);
  if (a && label) { a.label = label; save(accounts); }
  const c = cache.find(x => x.id === id);
  if (c && label) c.label = label;
  onUpdate(cache);
  return { success: true };
}

// Open chatgpt.com for this account in a visible window (its own login)
function openAccount(id) {
  if (!list().some(a => a.id === id)) return;
  const win = new BrowserWindow({
    width: 1200, height: 850, title: 'ChatGPT',
    webPreferences: { nodeIntegration: false, contextIsolation: true, partition: partitionFor(id) }
  });
  win.loadURL(HOME);
}

function start(opts) {
  store = opts.store;
  onUpdate = opts.onUpdate || onUpdate;
  logFile = path.join(opts.logDir, 'gpt.log');
  cache = list().map(a => ({ id: a.id, label: a.label, email: a.email, plan: a.plan, week: null, status: 'loading' }));
  refreshAll();
  timer = setInterval(refreshAll, REFRESH_MS);
}

function stop() {
  clearInterval(timer);
  for (const w of workers.values()) { try { if (!w.win.isDestroyed()) w.win.destroy(); } catch (e) {} }
  workers.clear();
}

module.exports = { start, stop, snapshot, refreshAll, addAccount, removeAccount, renameAccount, openAccount };
