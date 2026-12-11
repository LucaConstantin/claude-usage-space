// macOS menu bar: session usage for every Claude + ChatGPT account, always visible.
//   title   →  [✦] 42% W30% · 10% W5%   ◎ 17% W40%   (session + weekly; Claude, then ChatGPT)
//   menu    →  per account: 5-hour session %, reset countdown, weekly %
//              + live Claude Code sessions, show window, launch at login, quit
const { Tray, Menu, nativeImage, app } = require('electron');
const path = require('path');

let tray = null;
let opts = null;      // { showWindow, refresh, quit }
let lastKey = '';

function pct(v) { return v == null || isNaN(v) ? '–' : Math.round(v) + '%'; }

function untilText(iso) {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - Date.now();
  if (!(ms > 0)) return 'now';
  const m = Math.round(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

function buildTitle(snap) {
  // each account: "<session> W<weekly>", e.g. "42% W30%"
  const both = (sess, week) => `${pct(sess)} W${pct(week)}`;
  const claude = (snap.accounts || []).map(a => a.error ? '!' : both(a.session, a.week));
  const gpt = (snap.gpt || []).map(g => g.status === 'loggedOut' || g.status === 'error' ? '!' : both(g.session, g.week));
  const parts = [];
  if (claude.length) parts.push(claude.join(' · '));
  if (gpt.length) parts.push('◎ ' + gpt.join(' · '));
  return parts.length ? ' ' + parts.join('   ') : '';
}

function accountItems(label, rows) {
  const items = [{ label, enabled: false }];
  for (const r of rows) items.push(r);
  return items;
}

function buildMenu(snap) {
  const tpl = [];

  const claude = snap.accounts || [];
  if (claude.length) {
    tpl.push(...accountItems('Claude', claude.map(a => {
      if (a.error) return { label: `${a.label} — ${a.error === 'SessionExpired' ? 'session expired' : a.error}`, enabled: false };
      const reset = untilText(a.sessionResets);
      return {
        label: `${a.label}   ${pct(a.session)} · week ${pct(a.week)}`,
        submenu: [
          { label: `Session: ${pct(a.session)}${reset ? '  ·  resets in ' + reset : ''}`, enabled: false },
          { label: `Week: ${pct(a.week)}${a.weekResets ? '  ·  resets in ' + untilText(a.weekResets) : ''}`, enabled: false },
          ...(a.plan ? [{ label: `Plan: ${a.plan}`, enabled: false }] : [])
        ]
      };
    })));
    tpl.push({ type: 'separator' });
  }

  const gpt = snap.gpt || [];
  if (gpt.length) {
    tpl.push(...accountItems('ChatGPT', gpt.map(g => {
      if (g.status === 'loggedOut' || g.status === 'error') return { label: `${g.label} — ${g.error || g.status}`, enabled: false };
      const reset = untilText(g.sessionResets);
      return {
        label: `${g.label}   ${pct(g.session)} · week ${pct(g.week)}`,
        submenu: [
          { label: `Session: ${pct(g.session)}${reset ? '  ·  resets in ' + reset : ''}`, enabled: false },
          { label: `Week: ${pct(g.week)}${g.weekResets ? '  ·  resets in ' + untilText(g.weekResets) : ''}`, enabled: false },
          ...(g.plan ? [{ label: `Plan: ${g.plan}`, enabled: false }] : []),
          { type: 'separator' },
          { label: 'Open ChatGPT', click: () => opts.openGpt && opts.openGpt(g.id) }
        ]
      };
    })));
    tpl.push({ type: 'separator' });
  }

  if (!claude.length && !gpt.length) {
    tpl.push({ label: 'No accounts yet — open the app to add one', enabled: false }, { type: 'separator' });
  }

  const sessions = (snap.sessions || []).filter(s => s.state !== 'idle');
  if (sessions.length) {
    const icon = { question: '🟡', done: '🟢', running: '🔵' };
    tpl.push({ label: 'Claude Code', enabled: false });
    for (const s of sessions.slice(0, 8)) {
      tpl.push({ label: `${icon[s.state] || '⚪'} ${s.name}${s.needs ? ' — ' + s.needs : ''}`.slice(0, 80), click: () => opts.focusSession && opts.focusSession(s.id) });
    }
    tpl.push({ type: 'separator' });
  }

  tpl.push(
    { label: 'Show Claude Usage Space', click: () => opts.showWindow() },
    { label: 'Refresh now', click: () => opts.refresh() },
    { type: 'separator' },
    {
      label: 'Launch at login', type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked, openAsHidden: true })
    },
    { label: 'Quit', accelerator: 'Command+Q', click: () => opts.quit() }
  );
  return Menu.buildFromTemplate(tpl);
}

function update(snap) {
  if (!tray || tray.isDestroyed()) return;
  // only rebuild when something visible changed (live data ticks every 2s)
  const minute = Math.floor(Date.now() / 60000);
  const key = JSON.stringify([minute, snap.accounts, snap.gpt, (snap.sessions || []).map(s => [s.id, s.state, s.name, s.needs])]);
  if (key === lastKey) return;
  lastKey = key;
  tray.setTitle(buildTitle(snap), { fontType: 'monospacedDigit' });
  tray.setContextMenu(buildMenu(snap));
}

function create(options) {
  opts = options;
  // Template image: macOS tints it for light/dark menu bars automatically
  const icon = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', 'trayTemplate.png'));
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('Claude Usage Space');
  tray.setTitle(' …');
  return tray;
}

module.exports = { create, update };
