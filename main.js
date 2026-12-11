const { app, BrowserWindow, ipcMain, session, safeStorage, desktopCapturer, Tray, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const Store = require('electron-store');
const { fetchViaWindow, fetchMultipleViaWindow } = require('./src/fetch-via-window');
const live = require('./src/live-data');
const gpt = require('./src/gpt-accounts');
const menubar = require('./src/menubar');
const { getMediaInfoMac } = require('./src/media-mac');

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';

const store = new Store();

const CHROME_USER_AGENT = IS_MAC
  ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

let mainWindow = null;
let tray = null;
let isQuitting = false;   // true only when the user really quits (keeps the deck server alive otherwise)

app.on('ready', () => {
  session.defaultSession.setUserAgent(CHROME_USER_AGENT);
});

async function setSessionCookie(sessionKey) {
  await session.defaultSession.cookies.set({
    url: 'https://claude.ai',
    name: 'sessionKey',
    value: sessionKey,
    domain: '.claude.ai',
    path: '/',
    secure: true,
    httpOnly: true
  });
}

// ═══════════════════════════════════════════════
// Multi-account support (isolated cookie jars per account)
// ═══════════════════════════════════════════════

function partitionFor(id) { return `persist:acct_${id}`; }

function sessionFor(id) {
  const sess = session.fromPartition(partitionFor(id));
  sess.setUserAgent(CHROME_USER_AGENT);
  return sess;
}

async function setCookieOn(sess, sessionKey) {
  await sess.cookies.set({
    url: 'https://claude.ai', name: 'sessionKey', value: sessionKey,
    domain: '.claude.ai', path: '/', secure: true, httpOnly: true
  });
}

function saveAccountKey(id, key) {
  if (safeStorage.isEncryptionAvailable()) {
    store.set(`acctKey_${id}`, safeStorage.encryptString(key).toString('base64'));
    store.delete(`acctKeyPlain_${id}`);
  } else {
    store.set(`acctKeyPlain_${id}`, key);
  }
}

function getAccountKey(id) {
  if (safeStorage.isEncryptionAvailable()) {
    const enc = store.get(`acctKey_${id}`);
    if (enc) { try { return safeStorage.decryptString(Buffer.from(enc, 'base64')); } catch (e) {} }
  }
  return store.get(`acctKeyPlain_${id}`) || null;
}

function getLegacyKey() {
  if (safeStorage.isEncryptionAvailable()) {
    const enc = store.get('sessionKey_encrypted');
    if (enc) { try { return safeStorage.decryptString(Buffer.from(enc, 'base64')); } catch (e) {} }
  }
  return store.get('sessionKey') || null;
}

// Returns the account list, migrating a legacy single-account setup on first use.
function getAccounts() {
  let accounts = store.get('accounts');
  if (accounts && accounts.length) return accounts;
  const orgId = store.get('organizationId');
  const legacy = getLegacyKey();
  if (orgId && legacy) {
    saveAccountKey('primary', legacy);
    accounts = [{ id: 'primary', label: 'Account 1', organizationId: orgId }];
    store.set('accounts', accounts);
    return accounts;
  }
  return [];
}

// Serialize ALL usage fetches (UI + Stream Deck server) so two hidden windows
// never hit the same session partition at once — that file-locks the session
// storage and crashes the app ("another program is using this file").
let _fetchLock = Promise.resolve();
function fetchAccountUsage(acc) {
  const run = _fetchLock.then(async () => {
    const key = getAccountKey(acc.id);
    if (!key || !acc.organizationId) throw new Error('Missing credentials');
    await setCookieOn(sessionFor(acc.id), key);
    return fetchUsageBundle(partitionFor(acc.id), acc.organizationId);
  });
  _fetchLock = run.then(() => {}, () => {});   // keep the chain alive on error
  return run;
}

// Shared usage fetch (usage + overage + prepaid + plan) for a given partition/org
async function fetchUsageBundle(partition, organizationId) {
  const usageUrl = `https://claude.ai/api/organizations/${organizationId}/usage`;
  const overageUrl = `https://claude.ai/api/organizations/${organizationId}/overage_spend_limit`;
  const prepaidUrl = `https://claude.ai/api/organizations/${organizationId}/prepaid/credits`;
  const orgsUrl = `https://claude.ai/api/organizations`;

  let data;
  try {
    const results = await fetchMultipleViaWindow([usageUrl, overageUrl, prepaidUrl, orgsUrl], { partition });
    data = results[0];
    const overage = results[1];
    const prepaid = results[2];
    const orgs = results[3];

    data.plan = detectPlan(orgs, organizationId);

    if (overage) {
      const limit = overage.monthly_credit_limit ?? overage.spend_limit_amount_cents;
      const used = overage.used_credits ?? overage.balance_cents;
      const enabled = overage.is_enabled !== undefined ? overage.is_enabled : (limit != null);
      if (enabled && typeof limit === 'number' && typeof used === 'number') {
        data.spending = { used_cents: used, limit_cents: limit, is_enabled: true, currency: overage.currency || 'USD' };
      } else {
        data.spending = { is_enabled: false, currency: overage.currency || 'USD' };
      }
    }
    if (prepaid && typeof prepaid.amount === 'number') {
      if (!data.spending) data.spending = {};
      data.spending.balance_cents = prepaid.amount;
      if (!data.spending.currency && prepaid.currency) data.spending.currency = prepaid.currency;
    }
  } catch (err) {
    data = await fetchViaWindow(usageUrl, { partition });
  }

  if (!data || data.error) {
    const msg = data?.error?.message || data?.error || 'Unknown error';
    if (msg.includes('Cloudflare') || msg.includes('Unauthorized')) throw new Error('SessionExpired');
    throw new Error(msg);
  }
  return data;
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    frame: true,
    backgroundColor: '#000005',
    icon: path.join(__dirname, IS_MAC ? 'assets/icon-mac.png' : 'assets/icon.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  mainWindow.loadFile('src/index.html');
  mainWindow.setMenuBarVisibility(false);

  // Auto-approve display media requests for system audio capture (bass detection).
  // Windows only: macOS has no loopback audio and would prompt for Screen Recording.
  mainWindow.webContents.session.setDisplayMediaRequestHandler((request, callback) => {
    if (!IS_WIN) { callback({}); return; }
    desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
      if (sources.length > 0) {
        callback({ video: sources[0], audio: 'loopback' });
      } else {
        callback(null);
      }
    });
  });

  // Closing the window hides to tray (keeps the deck server alive) unless quitting
  mainWindow.on('close', (e) => {
    if (!isQuitting) { e.preventDefault(); mainWindow.hide(); if (IS_MAC && app.dock) app.dock.hide(); }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  if (process.env.NODE_ENV === 'development') {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }
}

function showWindow() {
  if (IS_MAC && app.dock) app.dock.show();
  if (!mainWindow) { createMainWindow(); return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  if (tray) return;
  if (IS_MAC) {
    // Menu bar item with live session % for every Claude + ChatGPT account
    tray = menubar.create({
      showWindow,
      refresh: () => { refreshDeckData(); gpt.refreshAll(); },
      openGpt: (id) => gpt.openAccount(id),
      focusSession: (id) => { live.markSeen(id || ''); focusClaudeDesktop(); },
      quit: () => { isQuitting = true; app.quit(); }
    });
    menubar.update(live.snapshot());
    return;
  }
  try {
    tray = new Tray(path.join(__dirname, 'assets/icon.png'));
  } catch (e) { return; }
  const menu = Menu.buildFromTemplate([
    { label: 'Show Claude Usage Space', click: () => showWindow() },
    { type: 'separator' },
    { label: 'Quit', click: () => { isQuitting = true; app.quit(); } }
  ]);
  tray.setToolTip('Claude Usage Space — feeding your Stream Deck');
  tray.setContextMenu(menu);
  tray.on('click', () => showWindow());
  tray.on('double-click', () => showWindow());
}

// IPC: Get credentials
ipcMain.handle('get-credentials', () => {
  let sessionKey = null;
  if (safeStorage.isEncryptionAvailable()) {
    const encrypted = store.get('sessionKey_encrypted');
    if (encrypted) {
      try {
        sessionKey = safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
      } catch (err) {}
    }
  } else {
    sessionKey = store.get('sessionKey');
  }
  return {
    sessionKey,
    organizationId: store.get('organizationId')
  };
});

// IPC: Save credentials (primary account)
ipcMain.handle('save-credentials', async (event, { sessionKey, organizationId }) => {
  if (safeStorage.isEncryptionAvailable()) {
    const encrypted = safeStorage.encryptString(sessionKey);
    store.set('sessionKey_encrypted', encrypted.toString('base64'));
    store.delete('sessionKey');
  } else {
    store.set('sessionKey', sessionKey);
  }
  if (organizationId) {
    store.set('organizationId', organizationId);
  }
  await setSessionCookie(sessionKey);

  // Upsert into the accounts model as the primary account
  let accounts = store.get('accounts') || [];
  if (!accounts.length) {
    accounts = [{ id: 'primary', label: 'Account 1', organizationId }];
  } else if (organizationId) {
    accounts[0].organizationId = organizationId;
  }
  saveAccountKey(accounts[0].id, sessionKey);
  await setCookieOn(sessionFor(accounts[0].id), sessionKey);
  store.set('accounts', accounts);
  return true;
});

// IPC: Delete ALL credentials / accounts (full logout)
ipcMain.handle('delete-credentials', async () => {
  const accounts = getAccounts();
  for (const acc of accounts) {
    store.delete(`acctKey_${acc.id}`);
    store.delete(`acctKeyPlain_${acc.id}`);
    try {
      const sess = session.fromPartition(partitionFor(acc.id));
      const cookies = await sess.cookies.get({ url: 'https://claude.ai' });
      for (const c of cookies) await sess.cookies.remove('https://claude.ai', c.name);
    } catch (e) {}
  }
  store.delete('accounts');
  store.delete('sessionKey');
  store.delete('sessionKey_encrypted');
  store.delete('organizationId');
  const cookies = await session.defaultSession.cookies.get({ url: 'https://claude.ai' });
  for (const cookie of cookies) {
    await session.defaultSession.cookies.remove('https://claude.ai', cookie.name);
  }
  return true;
});

// IPC: Validate session key
ipcMain.handle('validate-session-key', async (event, sessionKey) => {
  try {
    await setSessionCookie(sessionKey);
    const data = await fetchViaWindow('https://claude.ai/api/organizations');

    if (data && Array.isArray(data) && data.length > 0) {
      const chatOrgs = data.filter(org =>
        org.capabilities && org.capabilities.includes('chat')
      );
      if (chatOrgs.length === 0) {
        return { success: false, error: 'No chat-enabled organizations found' };
      }
      const defaultOrg = chatOrgs.find(org => org.raven_type === 'team') || chatOrgs[0];
      const orgId = defaultOrg.uuid || defaultOrg.id;
      return { success: true, organizationId: orgId };
    }
    return { success: false, error: 'No organization found' };
  } catch (error) {
    await session.defaultSession.cookies.remove('https://claude.ai', 'sessionKey');
    return { success: false, error: error.message };
  }
});

// IPC: Detect session key via login window
ipcMain.handle('detect-session-key', async () => {
  try {
    await session.defaultSession.cookies.remove('https://claude.ai', 'sessionKey');
  } catch (e) {}

  return new Promise((resolve) => {
    const loginWin = new BrowserWindow({
      width: 1000,
      height: 700,
      title: 'Claude Login',
      webPreferences: { nodeIntegration: false, contextIsolation: true }
    });

    let resolved = false;
    const allowedDomains = ['claude.ai', 'accounts.google.com', 'appleid.apple.com', 'login.microsoftonline.com'];

    loginWin.webContents.on('will-navigate', (event, url) => {
      try {
        const hostname = new URL(url).hostname;
        const isAllowed = allowedDomains.some(d => hostname === d || hostname.endsWith('.' + d));
        if (!isAllowed) event.preventDefault();
      } catch { event.preventDefault(); }
    });

    const onCookieChanged = (event, cookie, cause, removed) => {
      if (cookie.name === 'sessionKey' && cookie.domain.includes('claude.ai') && !removed && cookie.value) {
        resolved = true;
        session.defaultSession.cookies.removeListener('changed', onCookieChanged);
        loginWin.close();
        resolve({ success: true, sessionKey: cookie.value });
      }
    };

    session.defaultSession.cookies.on('changed', onCookieChanged);

    loginWin.on('closed', () => {
      session.defaultSession.cookies.removeListener('changed', onCookieChanged);
      if (!resolved) resolve({ success: false, error: 'Login window closed' });
    });

    loginWin.loadURL('https://claude.ai/login');
  });
});

// IPC: Fetch usage data for the primary account (single-view / backward compat)
ipcMain.handle('fetch-usage-data', async () => {
  const accounts = getAccounts();
  if (!accounts.length) throw new Error('Missing credentials');
  return await fetchAccountUsage(accounts[0]);
});

// IPC: List accounts (no secrets)
ipcMain.handle('list-accounts', () =>
  getAccounts().map(a => ({ id: a.id, label: a.label, organizationId: a.organizationId })));

// IPC: Fetch usage for every account (multi-account split view)
ipcMain.handle('fetch-all-usage', async () => {
  const accounts = getAccounts();
  const out = [];
  for (const acc of accounts) {
    try {
      const data = await fetchAccountUsage(acc);
      out.push({ id: acc.id, label: acc.label, ok: true, data });
    } catch (e) {
      out.push({ id: acc.id, label: acc.label, ok: false, error: (e && e.message) || 'error' });
    }
  }
  return out;
});

// IPC: Add a new account — logs in on an isolated session partition
ipcMain.handle('add-account', async () => {
  const id = 'a' + Date.now().toString(36);
  const partition = partitionFor(id);
  const sess = sessionFor(id);
  try { await sess.cookies.remove('https://claude.ai', 'sessionKey'); } catch (e) {}

  const sessionKey = await new Promise((resolve) => {
    const loginWin = new BrowserWindow({
      width: 1000, height: 700, title: 'Add Claude Account',
      webPreferences: { nodeIntegration: false, contextIsolation: true, partition }
    });
    let resolved = false;
    const allowed = ['claude.ai', 'accounts.google.com', 'appleid.apple.com', 'login.microsoftonline.com'];
    loginWin.webContents.on('will-navigate', (event, url) => {
      try {
        const h = new URL(url).hostname;
        if (!allowed.some(d => h === d || h.endsWith('.' + d))) event.preventDefault();
      } catch { event.preventDefault(); }
    });
    const onChanged = (event, cookie, cause, removed) => {
      if (cookie.name === 'sessionKey' && cookie.domain.includes('claude.ai') && !removed && cookie.value) {
        resolved = true;
        sess.cookies.removeListener('changed', onChanged);
        loginWin.close();
        resolve(cookie.value);
      }
    };
    sess.cookies.on('changed', onChanged);
    loginWin.on('closed', () => {
      sess.cookies.removeListener('changed', onChanged);
      if (!resolved) resolve(null);
    });
    loginWin.loadURL('https://claude.ai/login');
  });

  if (!sessionKey) return { success: false, error: 'Login window closed' };

  try {
    await setCookieOn(sess, sessionKey);
    const orgsData = await fetchViaWindow('https://claude.ai/api/organizations', { partition });
    if (!Array.isArray(orgsData) || orgsData.length === 0) return { success: false, error: 'No organization found' };
    const chatOrgs = orgsData.filter(o => o.capabilities && o.capabilities.includes('chat'));
    if (chatOrgs.length === 0) return { success: false, error: 'No chat-enabled organizations found' };
    const defaultOrg = chatOrgs.find(o => o.raven_type === 'team') || chatOrgs[0];
    const orgId = defaultOrg.uuid || defaultOrg.id;

    saveAccountKey(id, sessionKey);
    const accounts = getAccounts();
    let label = `Account ${accounts.length + 1}`;
    try {
      const boot = await fetchViaWindow('https://claude.ai/api/bootstrap', { partition });
      const name = boot?.account?.display_name || boot?.account?.full_name || boot?.account?.email_address;
      if (name) label = name;
    } catch (e) {}
    accounts.push({ id, label, organizationId: orgId });
    store.set('accounts', accounts);
    return { success: true, account: { id, label, organizationId: orgId } };
  } catch (e) {
    return { success: false, error: (e && e.message) || 'Validation failed' };
  }
});

// IPC: Remove an account
ipcMain.handle('remove-account', async (event, id) => {
  const accounts = getAccounts().filter(a => a.id !== id);
  store.set('accounts', accounts);
  store.delete(`acctKey_${id}`);
  store.delete(`acctKeyPlain_${id}`);
  try {
    const sess = session.fromPartition(partitionFor(id));
    const cookies = await sess.cookies.get({ url: 'https://claude.ai' });
    for (const c of cookies) await sess.cookies.remove('https://claude.ai', c.name);
  } catch (e) {}
  return { success: true, accounts: accounts.map(a => ({ id: a.id, label: a.label, organizationId: a.organizationId })) };
});

// IPC: Rename an account
ipcMain.handle('rename-account', (event, { id, label }) => {
  const accounts = getAccounts();
  const a = accounts.find(x => x.id === id);
  if (a) { a.label = label; store.set('accounts', accounts); }
  return { success: true, accounts: accounts.map(x => ({ id: x.id, label: x.label, organizationId: x.organizationId })) };
});

// IPC: Fetch the real Claude account name for an account (for default labels)
ipcMain.handle('enrich-account-name', async (event, id) => {
  const accounts = getAccounts();
  const acc = accounts.find(a => a.id === id);
  if (!acc) return { success: false };
  const key = getAccountKey(id);
  if (!key) return { success: false };
  try {
    await setCookieOn(sessionFor(id), key);
    const boot = await fetchViaWindow('https://claude.ai/api/bootstrap', { partition: partitionFor(id) });
    const name = boot?.account?.display_name || boot?.account?.full_name || boot?.account?.email_address;
    if (name) { acc.label = name; store.set('accounts', accounts); return { success: true, label: name }; }
  } catch (e) {}
  return { success: false };
});

// Derive the subscription plan + a usage multiplier relative to Pro (×1),
// from the org's rate_limit_tier / capabilities. Used to scale cost/token
// estimates, since the API exposes utilization % but not absolute budgets.
function detectPlan(orgs, organizationId) {
  const list = Array.isArray(orgs) ? orgs : [];
  const org = list.find(o => (o.uuid || o.id) === organizationId)
    || list.find(o => (o.capabilities || []).includes('chat'))
    || list[0];
  const tier = (org && org.rate_limit_tier) || '';
  const caps = (org && org.capabilities) || [];

  let key = 'unknown', label = 'Unknown', factor = 1;
  if (/max[_-]?20x/i.test(tier)) { key = 'max_20x'; label = 'Max 20x'; factor = 20; }
  else if (/max[_-]?5x/i.test(tier)) { key = 'max_5x'; label = 'Max 5x'; factor = 5; }
  else if (/max/i.test(tier) || caps.includes('claude_max')) { key = 'max'; label = 'Max'; factor = 5; }
  else if (/pro/i.test(tier) || caps.includes('claude_pro')) { key = 'pro'; label = 'Pro'; factor = 1; }
  else if (/free/i.test(tier)) { key = 'free'; label = 'Free'; factor = 0.2; }
  else if (caps.includes('raven') || org?.raven_type) { key = 'team'; label = 'Team'; factor = 1; }
  else if (caps.includes('chat')) { key = 'pro'; label = 'Pro'; factor = 1; }

  return { key, label, factor, tier };
}

// IPC: Quit app
ipcMain.on('quit-app', () => {
  isQuitting = true;
  app.quit();
});

// IPC: Toggle fullscreen
ipcMain.on('toggle-fullscreen', () => {
  if (mainWindow) {
    mainWindow.setFullScreen(!mainWindow.isFullScreen());
  }
});

ipcMain.handle('is-fullscreen', () => {
  return mainWindow ? mainWindow.isFullScreen() : false;
});

// IPC: live data (Claude sessions + system stats) for the in-app panel
ipcMain.handle('get-live', () => live.snapshot());

// IPC: ChatGPT accounts (separate from Claude)
ipcMain.handle('gpt-add', () => gpt.addAccount());
ipcMain.handle('gpt-remove', (e, id) => gpt.removeAccount(id));
ipcMain.handle('gpt-rename', (e, { id, label }) => gpt.renameAccount(id, label));
ipcMain.handle('gpt-refresh', () => gpt.refreshAll());
ipcMain.on('gpt-open', (e, id) => gpt.openAccount(id));
ipcMain.on('live-focus', (e, id) => { live.markSeen(id || ''); focusClaudeDesktop(); });

// IPC: Launch at PC startup
ipcMain.handle('get-launch-at-login', () => app.getLoginItemSettings().openAtLogin);
ipcMain.handle('set-launch-at-login', (event, enabled) => {
  app.setLoginItemSettings({
    openAtLogin: !!enabled,
    openAsHidden: true,
    // start minimized-ish on boot; the app opens its own window
    args: ['--startup']
  });
  return app.getLoginItemSettings().openAtLogin;
});

// ═══════════════════════════════════════════════
// Music Detection - Persistent PowerShell SMTC
// ═══════════════════════════════════════════════

let psProcess = null;
let psReady = false;
let psPendingResolve = null;
let psBuffer = '';

const SMTC_SCRIPT = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  [void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]
  $at = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
  })[0]
  function AwaitOp($op, $type) {
    $t = $at.MakeGenericMethod($type).Invoke($null, @($op))
    $t.Wait(-1) | Out-Null
    return $t.Result
  }
  $mgr = AwaitOp ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
  Write-Output 'READY'
  while ($true) {
    $cmd = [Console]::In.ReadLine()
    if ($cmd -eq $null -or $cmd -eq 'EXIT') { break }
    if ($cmd -ne 'GET') { continue }
    try {
      $s = $mgr.GetCurrentSession()
      if (-not $s) { Write-Output '{"status":"None"}'; continue }
      $mp = AwaitOp ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
      $ps2 = $s.GetPlaybackInfo().PlaybackStatus.ToString()
      $r = @{ title=[string]$mp.Title; artist=[string]$mp.Artist; album=[string]$mp.AlbumTitle; status=$ps2; thumb=''; thumbType='' }
      try {
        $tb = $mp.Thumbnail
        if ($tb) {
          $sr = AwaitOp ($tb.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
          $ns = [Windows.Storage.Streams.WindowsRuntimeStreamExtensions]::AsStream($sr)
          $ms2 = New-Object System.IO.MemoryStream
          $ns.CopyTo($ms2)
          $r.thumb = [Convert]::ToBase64String($ms2.ToArray())
          $r.thumbType = $sr.ContentType
          $ms2.Dispose(); $ns.Dispose(); $sr.Dispose()
        }
      } catch { }
      Write-Output ($r | ConvertTo-Json -Compress)
    } catch { Write-Output '{"status":"Error"}' }
  }
} catch {
  Write-Output 'READY'
  while ($true) {
    $cmd = [Console]::In.ReadLine()
    if ($cmd -eq $null -or $cmd -eq 'EXIT') { break }
    Write-Output '{"status":"Error","error":"SMTC not available"}'
  }
}
`;

function startSmtcProcess() {
  if (!IS_WIN) return;   // macOS uses AppleScript (src/media-mac.js)
  const scriptPath = path.join(os.tmpdir(), 'claude-usage-smtc.ps1');
  fs.writeFileSync(scriptPath, SMTC_SCRIPT, 'utf8');

  psProcess = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', scriptPath
  ], { stdio: ['pipe', 'pipe', 'pipe'] });

  psProcess.stdout.on('data', (data) => {
    psBuffer += data.toString();
    const lines = psBuffer.split('\n');
    psBuffer = lines.pop();
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed === 'READY') { psReady = true; continue; }
      if (psPendingResolve) {
        try { psPendingResolve(JSON.parse(trimmed)); }
        catch { psPendingResolve({ status: 'Error', error: 'Parse error' }); }
        psPendingResolve = null;
      }
    }
  });

  psProcess.stderr.on('data', () => {});
  psProcess.on('exit', () => { psProcess = null; psReady = false; });
}

ipcMain.handle('get-media-info', async () => {
  if (IS_MAC) return getMediaInfoMac();
  if (!psProcess || !psReady) return { status: 'None' };
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      if (psPendingResolve === resolveHandler) { psPendingResolve = null; resolve({ status: 'Error', error: 'Timeout' }); }
    }, 4000);
    const resolveHandler = (result) => { clearTimeout(timeout); resolve(result); };
    psPendingResolve = resolveHandler;
    psProcess.stdin.write('GET\n');
  });
});

// IPC: Fetch album art fallback - multi-source: Deezer → iTunes → MusicBrainz
ipcMain.handle('fetch-album-art', async (event, title, artist) => {
  const { net } = require('electron');

  // Clean search terms: remove feat., (remix), [live], etc.
  function cleanQuery(str) {
    if (!str) return '';
    return str
      .replace(/\s*[\(\[][^)\]]*[\)\]]\s*/g, ' ')  // remove (anything) and [anything]
      .replace(/\s*(feat\.?|ft\.?|featuring)\s+.*/i, '')  // remove feat. X
      .replace(/\s*[-–]\s*(official|music|lyric|audio|video).*/i, '')  // remove - Official Video etc.
      .replace(/[^\w\s]/g, ' ')  // remove special chars
      .replace(/\s+/g, ' ')
      .trim();
  }

  const cleanTitle = cleanQuery(title);
  const cleanArtist = cleanQuery(artist);

  // 1. Try Deezer (best coverage, no API key needed)
  try {
    const q = encodeURIComponent(`${cleanArtist} ${cleanTitle}`);
    const resp = await net.fetch(`https://api.deezer.com/search?q=${q}&limit=3`);
    if (resp.ok) {
      const data = await resp.json();
      if (data && data.data && data.data.length > 0) {
        // Find best match - prefer exact artist match
        const lowerArtist = cleanArtist.toLowerCase();
        const match = data.data.find(r =>
          r.artist && r.artist.name.toLowerCase().includes(lowerArtist)
        ) || data.data[0];
        const artUrl = match.album && (match.album.cover_xl || match.album.cover_big || match.album.cover_medium);
        if (artUrl) return { url: artUrl };
      }
    }
  } catch {}

  // 2. Fallback: iTunes
  try {
    const q = encodeURIComponent(`${cleanArtist} ${cleanTitle}`);
    const resp = await net.fetch(`https://itunes.apple.com/search?term=${q}&media=music&limit=3`);
    if (resp.ok) {
      const data = await resp.json();
      if (data && data.results && data.results.length > 0) {
        const lowerArtist = cleanArtist.toLowerCase();
        const match = data.results.find(r =>
          r.artistName && r.artistName.toLowerCase().includes(lowerArtist)
        ) || data.results[0];
        const artUrl = match.artworkUrl100;
        if (artUrl) return { url: artUrl.replace('100x100bb', '600x600bb') };
      }
    }
  } catch {}

  // 3. Last resort: try with just the title (handles cases where artist name is different)
  if (cleanArtist) {
    try {
      const q = encodeURIComponent(cleanTitle);
      const resp = await net.fetch(`https://api.deezer.com/search?q=${q}&limit=1`);
      if (resp.ok) {
        const data = await resp.json();
        if (data && data.data && data.data.length > 0) {
          const artUrl = data.data[0].album && (data.data[0].album.cover_xl || data.data[0].album.cover_big);
          if (artUrl) return { url: artUrl };
        }
      }
    } catch {}
  }

  return null;
});

// ═══════════════════════════════════════════════
// Stream Deck local data server (127.0.0.1:37587)
// Serves all accounts' usage so a Stream Deck plugin can render them.
// ═══════════════════════════════════════════════

const DECK_PORT = 37587;
let deckCache = { accounts: [], ts: 0 };
let deckRefreshing = false;
let deckLastClient = 0;

async function refreshDeckData() {
  if (deckRefreshing) return;
  deckRefreshing = true;
  try {
    const accounts = getAccounts();
    const out = [];
    for (const acc of accounts) {
      try {
        const d = await fetchAccountUsage(acc);
        out.push({
          id: acc.id,
          label: acc.label,
          session: Math.round(d.five_hour?.utilization || 0),
          week: Math.round(d.seven_day?.utilization || 0),
          sessionResets: d.five_hour?.resets_at || null,
          weekResets: d.seven_day?.resets_at || null,
          plan: d.plan?.label || ''
        });
      } catch (e) {
        out.push({ id: acc.id, label: acc.label, error: (e && e.message) || 'error' });
      }
    }
    deckCache = { accounts: out, ts: Date.now() };
    live.emit();
  } finally {
    deckRefreshing = false;
  }
}

// Bring the Claude desktop window to the front (its process is "claude" with a visible window)
function focusClaudeDesktop() {
  if (IS_MAC) { try { spawn('open', ['-a', 'Claude']); } catch (e) {} return; }
  if (!IS_WIN) return;
  const ps = "$p = Get-Process claude -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1; if ($p) { $w = New-Object -ComObject WScript.Shell; [void]$w.AppActivate($p.Id) }";
  try { spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true }); } catch (e) {}
}

const sseClients = new Set();
function pushLive(snap) {
  const msg = 'data: ' + JSON.stringify(snap) + '\n\n';
  for (const res of sseClients) { try { res.write(msg); } catch (e) {} }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('live-update', snap);
  menubar.update(snap);
}

function startDeckServer() {
  const http = require('http');
  live.setAccountsProvider(() => deckCache.accounts);
  live.setGptProvider(() => gpt.snapshot());
  live.onChange(pushLive);

  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Cache-Control', 'no-store');
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (url.pathname === '/usage') {
      deckLastClient = Date.now();
      if (Date.now() - deckCache.ts > 28000) refreshDeckData(); // refresh async, serve current
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(live.snapshot()));
    } else if (url.pathname === '/events') {
      // Server-sent events: instant pushes, not subject to the plugin page's timer throttling
      deckLastClient = Date.now();
      if (Date.now() - deckCache.ts > 28000) refreshDeckData();
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Connection': 'keep-alive' });
      res.write('data: ' + JSON.stringify(live.snapshot()) + '\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
    } else if (url.pathname === '/seen') {
      live.markSeen(url.searchParams.get('id') || '');
      res.statusCode = 204; res.end();
    } else if (url.pathname === '/focus') {
      live.markSeen(url.searchParams.get('id') || '');
      focusClaudeDesktop();
      res.statusCode = 204; res.end();
    } else if (url.pathname === '/gpt-open') {
      gpt.openAccount(url.searchParams.get('id') || '');
      res.statusCode = 204; res.end();
    } else if (url.pathname === '/show') {
      showWindow();
      res.statusCode = 204; res.end();
    } else {
      res.statusCode = 404;
      res.end('not found');
    }
  });

  // SSE keep-alive comments so idle connections aren't dropped
  setInterval(() => { for (const r of sseClients) { try { r.write(': ping\n\n'); } catch (e) {} } }, 20000);
  server.on('error', (e) => {
    console.log('[deck] server error: ' + e.message);
    if (e.code === 'EADDRINUSE') {
      // A stale instance may still hold the port — retry shortly
      setTimeout(() => { try { server.close(); } catch (x) {} server.listen(DECK_PORT, '127.0.0.1'); }, 1500);
    }
  });
  server.listen(DECK_PORT, '127.0.0.1', () => console.log('[deck] serving on 127.0.0.1:' + DECK_PORT));

  // Keep the cache warm while a Stream Deck client is actively polling
  // On macOS the menu bar is always a client
  setInterval(() => {
    if (IS_MAC || sseClients.size > 0 || Date.now() - deckLastClient < 120000) refreshDeckData();
  }, IS_MAC ? 60000 : 30000);
}

// App lifecycle
app.whenReady().then(async () => {
  let sessionKey = null;
  if (safeStorage.isEncryptionAvailable()) {
    const encrypted = store.get('sessionKey_encrypted');
    if (encrypted) {
      try {
        sessionKey = safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
      } catch (err) {}
    }
  } else {
    sessionKey = store.get('sessionKey');
  }
  if (sessionKey) await setSessionCookie(sessionKey);

  startSmtcProcess();
  live.start();
  startDeckServer();
  gpt.start({ store, logDir: app.getPath('userData'), onUpdate: () => live.emit() });
  refreshDeckData();
  // Dock icon when running unpackaged (`npm start`); the built .app uses icon.icns
  if (IS_MAC && app.dock && !app.isPackaged) app.dock.setIcon(path.join(__dirname, 'assets/icon-mac.png'));
  // Launched at login on macOS → stay in the menu bar only
  const hiddenStart = IS_MAC && (process.argv.includes('--startup') || app.getLoginItemSettings().wasOpenedAsHidden);
  if (hiddenStart) { if (app.dock) app.dock.hide(); } else createMainWindow();
  createTray();
});

// macOS: clicking the Dock icon re-opens the window
app.on('activate', () => showWindow());

app.on('window-all-closed', () => {
  // Keep running in the tray so the Stream Deck server stays alive.
  // Only quit if the user explicitly chose Quit.
  if (isQuitting) app.quit();
});

app.on('before-quit', () => { isQuitting = true; });

app.on('will-quit', () => {
  live.stop();
  gpt.stop();
  if (psProcess) {
    try { psProcess.stdin.write('EXIT\n'); } catch {}
    psProcess.kill();
    psProcess = null;
  }
});

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    // Launching again just re-shows the existing instance (which keeps the server up)
    showWindow();
  });
}
