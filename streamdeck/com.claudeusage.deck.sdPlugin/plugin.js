/* Claude Usage Deck — Stream Deck plugin
 * Data from Claude Usage Space (127.0.0.1:37587): pushed live over SSE, with polling as a fallback.
 *
 * Auto layout (every key can be overridden in its Property Inspector):
 *   column 1 → weekly % of the current account · CPU · RAM
 *   every other key → your active Claude chats, most urgent first, filled column by column
 *   (idle chats are hidden); GPU sits next to RAM, or in the bottom-right corner once a chat needs that key
 *   keys left over → starfield screensaver
 *
 * Session dots: yellow = asking you something · blue = finished, not seen yet
 *               green = running · grey = idle · purple ◆ = sub-agents at work
 */

const BASE = 'http://127.0.0.1:37587';
const SIZE = 144;

let ws = null;
const tiles = {};                 // context -> { column, row, settings, stars }
let data = { accounts: [], sessions: [], sys: null };
let reachable = false;
let hasData = false;
const lastImg = {};               // context -> last image sent (skip identical sends)
const hist = { cpu: [], ram: [], gpu: [] };
let lastHistAt = 0;

const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');

// ── Stream Deck entry point ──
function connectElgatoStreamDeckSocket(inPort, inUUID, inRegisterEvent) {
  ws = new WebSocket('ws://127.0.0.1:' + inPort);
  ws.onopen = () => { ws.send(JSON.stringify({ event: inRegisterEvent, uuid: inUUID })); log('registered'); poll(); };
  ws.onmessage = (e) => onMessage(JSON.parse(e.data));
}
window.connectElgatoStreamDeckSocket = connectElgatoStreamDeckSocket;

function log(m) {
  try { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ event: 'logMessage', payload: { message: '[claudeusage] ' + m } })); } catch (e) {}
}

function onMessage(msg) {
  const { event, context, payload } = msg;
  if (event === 'willAppear' || event === 'didReceiveSettings') {
    const c = (payload && payload.coordinates) || { column: 0, row: 0 };
    const prev = tiles[context];
    tiles[context] = {
      column: c.column, row: c.row,
      settings: (payload && payload.settings) || {},
      stars: prev ? prev.stars : makeStars(context)
    };
    delete lastImg[context];
    renderAll();
  } else if (event === 'willDisappear') {
    delete tiles[context];
    delete lastImg[context];
  } else if (event === 'keyDown') {
    onPress(context);
  } else if (event === 'deviceDidConnect') {
    for (const k in lastImg) delete lastImg[k];
    renderAll();
  }
}

function setImage(context, dataUrl) {
  if (!ws || ws.readyState !== 1 || lastImg[context] === dataUrl) return;
  lastImg[context] = dataUrl;
  ws.send(JSON.stringify({ event: 'setImage', context, payload: { image: dataUrl, target: 0 } }));
}

// ── Data: SSE push + polling fallback ──
function apply(j) {
  if (!j) return;
  reachable = true;
  if (Array.isArray(j.accounts) && j.accounts.length) data.accounts = j.accounts;   // keep last good on restart
  if (Array.isArray(j.sessions)) data.sessions = j.sessions;
  if (Array.isArray(j.gpt)) data.gpt = j.gpt;
  if (j.sys) {
    data.sys = j.sys;
    const now = Date.now();
    if (now - lastHistAt > 1500) {
      lastHistAt = now;
      pushHist('cpu', j.sys.cpu); pushHist('ram', j.sys.ram);
      if (typeof j.sys.gpu === 'number') pushHist('gpu', j.sys.gpu);
    }
  }
  hasData = true;
  renderAll();
}
function pushHist(k, v) { hist[k].push(v); if (hist[k].length > 40) hist[k].shift(); }

function connectEvents() {
  try {
    const es = new EventSource(BASE + '/events');
    es.onmessage = (e) => { try { apply(JSON.parse(e.data)); } catch (x) {} };
    es.onerror = () => { reachable = hasData; };   // EventSource reconnects by itself
  } catch (e) {}
}

async function poll() {
  try {
    const r = await fetch(BASE + '/usage', { cache: 'no-store' });
    apply(await r.json());
  } catch (e) {
    reachable = hasData;
    renderAll();
  }
}

connectEvents();
setInterval(poll, 5000);
setInterval(() => renderAll(true), 1000);   // timers, spinners (only changed images are sent)
setInterval(() => { for (const k in tiles) if (tiles[k].kind === 'stars') renderStarTile(k); }, 700);

// ── Layout ──
function typeOf(t) {
  const s = t.settings || {};
  if (s.type && s.type !== 'auto') return s.type;
  if (t.column === 0) return t.row === 0 ? 'account' : t.row === 1 ? 'chatgpt' : t.row === 2 ? 'ram' : 'session';
  return 'session';
}

function layout() {
  // Sessions explicitly pinned to a slot claim it; the rest fill in reading order
  const plan = {};
  const claimed = new Set();
  // only chats that need you or are working — idle ones simply aren't shown
  const active = (data.sessions || []).filter(x => x.state !== 'idle');
  const autoSession = [];
  for (const k in tiles) {
    const t = tiles[k], type = typeOf(t);
    if (type === 'session') {
      const slot = parseInt(t.settings && t.settings.slot, 10);
      if (!isNaN(slot)) { plan[k] = { type, session: active[slot] }; claimed.add(slot); }
      else autoSession.push(k);
    } else {
      plan[k] = { type };
    }
  }
  // fill column by column: top → bottom, then the next column
  autoSession.sort((a, b) => (tiles[a].column - tiles[b].column) || (tiles[a].row - tiles[b].row));
  let i = 0;
  for (const k of autoSession) {
    while (claimed.has(i)) i++;
    plan[k] = { type: 'session', session: active[i] };
    i++;
  }
  // CPU sits right of RAM, GPU right of CPU, while no chat needs those keys.
  // A chat that lands on one pushes it to the far-right column (bottom up,
  // CPU before GPU). If chats fill those keys too, chats win.
  // (A stat you pinned to a key yourself is left alone.)
  const autoKeys = autoSession.filter(k => !(tiles[k].settings && tiles[k].settings.type && tiles[k].settings.type !== 'auto'));
  const at = (col, row) => autoKeys.find(k => tiles[k].column === col && tiles[k].row === row);
  const ramKey = Object.keys(tiles).find(k => typeOf(tiles[k]) === 'ram');
  const ram = ramKey && tiles[ramKey];
  const stats = ['cpu', 'gpu'].filter(s => !Object.keys(tiles).some(k => typeOf(tiles[k]) === s));
  const used = new Set();
  const displaced = [];
  stats.forEach((s, n) => {
    const home = ram && at(ram.column + 1 + ['cpu', 'gpu'].indexOf(s), ram.row);
    if (home && !plan[home].session) { plan[home] = { type: s }; used.add(home); }
    else displaced.push(s);
  });
  // free keys from the bottom-right corner backwards; give the last one to the last stat
  const free = autoKeys.filter(k => !plan[k].session && !used.has(k));
  for (let j = displaced.length - 1, f = free.length - 1; j >= 0 && f >= 0; j--, f--) {
    plan[free[f]] = { type: displaced[j] };
  }
  return plan;
}

function renderAll() {
  const plan = layout();
  const now = Date.now();
  for (const k in tiles) {
    const t = tiles[k], p = plan[k] || { type: 'session' };
    try {
      if (!reachable && !hasData) { toStars(t, k); continue; }
      if (p.type === 'account') {
        const a = data.accounts[parseInt(t.settings && t.settings.account, 10) || 0];
        if (!a || a.error) { toStars(t, k); continue; }
        t.kind = 'account'; t.target = a.id; drawAccount(a);
      } else if (p.type === 'chatgpt') {
        const a = (data.gpt || [])[parseInt(t.settings && t.settings.gptAccount, 10) || 0];
        if (!a) { toStars(t, k); continue; }
        t.kind = 'chatgpt'; t.target = a.id; drawGpt(a);
      } else if (p.type === 'cpu' || p.type === 'ram' || p.type === 'gpu') {
        t.kind = p.type; drawStat(p.type);
      } else if (p.type === 'stars') {
        toStars(t, k); continue;
      } else {
        if (!p.session) { toStars(t, k); continue; }
        t.kind = 'session'; t.target = p.session.id; drawSession(p.session, now);
      }
      setImage(k, canvas.toDataURL('image/png'));
    } catch (e) { log('render ERR ' + (e && (e.message || e))); }
  }
}

// Star tiles are animated only by their own 700ms loop (same speed as before);
// here we just draw a tile once when it switches to stars.
function toStars(t, k) {
  const was = t.kind === 'stars';
  t.kind = 'stars';
  if (!was) renderStarTile(k);
}

function onPress(context) {
  const t = tiles[context];
  if (!t) return;
  if (t.kind === 'session' && t.target) fetch(BASE + '/focus?id=' + encodeURIComponent(t.target)).catch(() => {});
  else if (t.kind === 'account') fetch(BASE + '/show').catch(() => {});
  else if (t.kind === 'chatgpt' && t.target) fetch(BASE + '/gpt-open?id=' + encodeURIComponent(t.target)).catch(() => {});
}

// ── Drawing helpers ──
function bg(a, b) {
  const g = ctx.createLinearGradient(0, 0, 0, SIZE);
  g.addColorStop(0, a || '#12151b');
  g.addColorStop(1, b || '#090b0f');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, SIZE, SIZE);
}

function severityRGB(pct) {
  const stops = [
    [0, [52, 211, 153]], [55, [163, 230, 53]], [75, [251, 191, 36]],
    [90, [251, 146, 60]], [100, [248, 113, 113]]
  ];
  const v = Math.max(0, Math.min(100, pct));
  let A = stops[0], B = stops[stops.length - 1];
  for (let i = 0; i < stops.length - 1; i++) if (v >= stops[i][0] && v <= stops[i + 1][0]) { A = stops[i]; B = stops[i + 1]; break; }
  const tt = B[0] === A[0] ? 0 : (v - A[0]) / (B[0] - A[0]);
  return [0, 1, 2].map(i => Math.round(A[1][i] + (B[1][i] - A[1][i]) * tt));
}
const rgb = (c, a) => a === undefined ? `rgb(${c[0]},${c[1]},${c[2]})` : `rgba(${c[0]},${c[1]},${c[2]},${a})`;
function hexRGB(h) { return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]; }

function fitText(text, maxW, start, min, weight) {
  let s = start;
  ctx.font = `${weight || 700} ${s}px 'Segoe UI', sans-serif`;
  while (ctx.measureText(text).width > maxW && s > min) { s -= 1; ctx.font = `${weight || 700} ${s}px 'Segoe UI', sans-serif`; }
  return s;
}

function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function countdown(iso) {
  if (!iso) return '—';
  const diff = new Date(iso).getTime() - Date.now();
  if (diff <= 0) return 'resetting';
  const h = Math.floor(diff / 3600000), m = Math.floor((diff % 3600000) / 60000);
  if (h >= 24) return Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
  if (h > 0) return h + 'h ' + m + 'm';
  return m + 'm';
}

function ago(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  return Math.floor(s / 86400) + 'd';
}

function bigNumber(text, col, y, size) {
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `800 ${size}px 'Segoe UI', sans-serif`;
  ctx.shadowColor = rgb(col);
  ctx.shadowBlur = 22;
  ctx.fillStyle = rgb(col);
  ctx.fillText(text, SIZE / 2, y);
  ctx.shadowBlur = 0;
}

function bar(pct, col, y) {
  const bw = SIZE - 36, bx = 18;
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  roundRect(bx, y, bw, 5, 2.5); ctx.fill();
  ctx.fillStyle = rgb(col);
  roundRect(bx, y, Math.max(5, bw * Math.min(pct, 100) / 100), 5, 2.5); ctx.fill();
}

function footer(text, color) {
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.font = `600 15px 'Segoe UI', sans-serif`;
  ctx.fillStyle = color || 'rgba(255,255,255,0.5)';
  ctx.fillText(text, SIZE / 2, SIZE - 7);
}

// Account: name + weekly %
function drawAccount(a) {
  const pct = a.week || 0;
  const col = severityRGB(pct);
  bg('#141821', '#0a0c11');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const name = (a.label || 'Account').toUpperCase();
  fitText(name, SIZE - 20, 19, 11);
  ctx.fillStyle = 'rgba(255,255,255,0.88)';
  ctx.fillText(name, SIZE / 2, 11);
  bigNumber(pct + '%', col, SIZE / 2 + 4, 54);
  bar(pct, col, SIZE - 36);
  footer('7D · ' + countdown(a.weekResets));
}

// ChatGPT account: name + weekly % (Codex limit), ChatGPT-green ring
function drawGpt(a) {
  const has = typeof a.week === 'number';
  const pct = has ? a.week : 0;
  const col = has ? severityRGB(pct) : [120, 120, 130];
  bg('#0f1a17', '#080c0b');
  ctx.strokeStyle = 'rgba(16,163,127,0.55)'; ctx.lineWidth = 3;
  roundRect(2.5, 2.5, SIZE - 5, SIZE - 5, 16); ctx.stroke();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  const name = (a.label || 'ChatGPT').toUpperCase();
  fitText(name, SIZE - 24, 18, 11);
  ctx.fillStyle = 'rgba(255,255,255,0.88)';
  ctx.fillText(name, SIZE / 2, 11);
  bigNumber(has ? pct + '%' : '—', col, SIZE / 2 + 4, has ? 52 : 46);
  bar(pct, col, SIZE - 36);
  if (a.limited) footer('LIMIT · ' + countdown(a.weekResets), '#f87171');
  else if (!has) footer(a.status === 'loggedOut' ? 'signed out' : 'GPT · …', 'rgba(16,163,127,0.9)');
  else footer('GPT 7D · ' + countdown(a.weekResets), 'rgba(16,163,127,0.95)');
}

// CPU / RAM / GPU with a sparkline of the last ~minute
function drawStat(kind) {
  const s = data.sys || {};
  const label = kind.toUpperCase();
  const val = kind === 'cpu' ? s.cpu : kind === 'ram' ? s.ram : s.gpu;
  bg('#12151b', '#080a0e');

  if (typeof val !== 'number') {
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    ctx.font = `700 17px 'Segoe UI', sans-serif`; ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.fillText(label, SIZE / 2, 12);
    bigNumber('—', [120, 120, 130], SIZE / 2 + 4, 48);
    return;
  }
  const col = severityRGB(val);

  const h = hist[kind];
  if (h.length > 1) {
    const top = 46, bottom = SIZE - 30;
    const x = (i) => 8 + (SIZE - 16) * i / (h.length - 1);
    const y = (v) => bottom - (bottom - top) * Math.min(100, v) / 100;
    ctx.beginPath();
    ctx.moveTo(x(0), bottom);
    h.forEach((v, i) => ctx.lineTo(x(i), y(v)));
    ctx.lineTo(x(h.length - 1), bottom);
    ctx.closePath();
    const g = ctx.createLinearGradient(0, top, 0, bottom);
    g.addColorStop(0, rgb(col, 0.28)); g.addColorStop(1, rgb(col, 0));
    ctx.fillStyle = g; ctx.fill();
    ctx.beginPath();
    h.forEach((v, i) => (i ? ctx.lineTo(x(i), y(v)) : ctx.moveTo(x(i), y(v))));
    ctx.strokeStyle = rgb(col, 0.55); ctx.lineWidth = 2; ctx.stroke();
  }

  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.font = `700 17px 'Segoe UI', sans-serif`;
  ctx.fillStyle = 'rgba(255,255,255,0.55)';
  ctx.fillText(label, SIZE / 2, 11);
  bigNumber(val + '%', col, SIZE / 2 + 2, 52);

  let sub = '';
  if (kind === 'cpu') sub = (s.cores || '') + ' threads';
  else if (kind === 'ram') sub = s.ramUsedGB + ' / ' + Math.round(s.ramTotalGB) + ' GB';
  else sub = (s.gpuTemp != null ? s.gpuTemp + '°C' : '') + (s.vramUsedGB != null ? ' · ' + s.vramUsedGB + '/' + Math.round(s.vramTotalGB) + 'G' : '');
  footer(sub);
}

const STATE = {
  question: { color: '#fbbf24', label: 'QUESTION' },
  done:     { color: '#60a5fa', label: 'DONE' },
  running:  { color: '#34d399', label: 'RUNNING' },
  idle:     { color: '#6b7280', label: 'IDLE' }
};

function wrapLines(text, maxW, maxLines) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  wrapLines.broke = false;
  for (const w of words) {
    const tryLine = cur ? cur + ' ' + w : w;
    if (ctx.measureText(tryLine).width <= maxW) { cur = tryLine; continue; }
    if (cur) lines.push(cur);
    cur = w;
    while (ctx.measureText(cur).width > maxW && cur.length > 1) {   // break very long words
      wrapLines.broke = true;
      let cut = cur.length - 1;
      while (cut > 1 && ctx.measureText(cur.slice(0, cut)).width > maxW) cut--;
      lines.push(cur.slice(0, cut)); cur = cur.slice(cut);
    }
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    let last = lines[maxLines - 1];
    while (last.length > 1 && ctx.measureText(last + '…').width > maxW) last = last.slice(0, -1);
    lines[maxLines - 1] = last + '…';
  }
  return lines;
}

function drawSession(s, now) {
  const st = STATE[s.state] || STATE.idle;
  const c = hexRGB(st.color);
  bg('#12151b', '#08090c');

  if (s.state !== 'idle') {   // soft glow from the top in the state color
    const g = ctx.createRadialGradient(SIZE / 2, -10, 0, SIZE / 2, -10, SIZE);
    g.addColorStop(0, rgb(c, 0.30)); g.addColorStop(1, rgb(c, 0));
    ctx.fillStyle = g; ctx.fillRect(0, 0, SIZE, SIZE);
  }
  if (s.state === 'question' || s.state === 'done') {   // these need you → framed
    ctx.strokeStyle = rgb(c, 0.9); ctx.lineWidth = 4;
    roundRect(3, 3, SIZE - 6, SIZE - 6, 16); ctx.stroke();
  }

  // status dot (+ spinner while running)
  const dx = 21, dy = 22;
  ctx.shadowColor = st.color; ctx.shadowBlur = s.state === 'idle' ? 0 : 14;
  ctx.fillStyle = st.color;
  ctx.beginPath(); ctx.arc(dx, dy, 7, 0, Math.PI * 2); ctx.fill();
  ctx.shadowBlur = 0;
  if (s.state === 'running') {
    const a = (now / 1000) * 2.2 % (Math.PI * 2);
    ctx.strokeStyle = rgb(c, 0.85); ctx.lineWidth = 2.5;
    ctx.beginPath(); ctx.arc(dx, dy, 12, a, a + Math.PI * 1.25); ctx.stroke();
  }
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.font = `800 14px 'Segoe UI', sans-serif`;
  ctx.fillStyle = s.state === 'idle' ? 'rgba(255,255,255,0.4)' : st.color;
  ctx.fillText(st.label, 39, dy + 1);

  // session name, as you named it in Claude
  let size = 24, lines;
  // biggest font that fits in ≤2 lines without splitting a word; else ≤3 lines at a smaller size
  for (; size >= 14; size--) {
    ctx.font = `700 ${size}px 'Segoe UI', sans-serif`;
    lines = wrapLines(s.name, SIZE - 18, 3);
    if (!wrapLines.broke && (lines.length <= 2 || size <= 18)) break;
  }
  ctx.font = `700 ${size}px 'Segoe UI', sans-serif`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = s.state === 'idle' ? 'rgba(255,255,255,0.72)' : '#ffffff';
  const lh = size + 4;
  const y0 = 80 - (lines.length - 1) * lh / 2;
  lines.forEach((l, i) => ctx.fillText(l, SIZE / 2, y0 + i * lh));

  // footer: what it needs / agents / how long
  if (s.state === 'question') footer(s.question === 'ExitPlanMode' ? 'approve plan' : s.question ? 'needs answer' : 'needs you', st.color);
  else if (s.agents && s.agents.length) footer('◆ ' + s.agents.length + (s.agents.length === 1 ? ' agent' : ' agents'), '#a78bfa');
  else footer(ago(s.since));
}

// ── Starfield screensaver tile ──
function makeStars(seed) {
  let n = 0; for (let i = 0; i < seed.length; i++) n = (n * 31 + seed.charCodeAt(i)) & 0xffff;
  const rnd = () => { n = (n * 1103515245 + 12345) & 0x7fffffff; return n / 0x7fffffff; };
  const stars = [];
  for (let i = 0; i < 26; i++) stars.push({ x: (rnd() - 0.5) * SIZE, y: (rnd() - 0.5) * SIZE, z: rnd() * SIZE + 20, b: 0.4 + rnd() * 0.6 });
  return stars;
}

function renderStarTile(context) {
  const t = tiles[context];
  if (!t) return;
  try {
    ctx.fillStyle = '#05060a';
    ctx.fillRect(0, 0, SIZE, SIZE);
    const cx = SIZE / 2, cy = SIZE / 2;
    for (const s of t.stars) {
      s.z -= 7;
      if (s.z < 8) { s.z = SIZE + 20; s.x = (Math.random() - 0.5) * SIZE; s.y = (Math.random() - 0.5) * SIZE; }
      const k = 90 / s.z;
      const px = cx + s.x * k, py = cy + s.y * k;
      if (px < 0 || px > SIZE || py < 0 || py > SIZE) continue;
      const depth = 1 - s.z / (SIZE + 20);
      const r = Math.max(0.5, depth * 2.4);
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fillStyle = `rgba(200,214,255,${(depth * s.b).toFixed(2)})`;
      ctx.fill();
    }
    if (!reachable && !hasData) {
      ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
      ctx.font = `500 12px 'Segoe UI', sans-serif`;
      ctx.fillStyle = 'rgba(255,255,255,0.25)';
      ctx.fillText('offline', SIZE / 2, SIZE - 6);
    }
    setImage(context, canvas.toDataURL('image/png'));
  } catch (e) { log('renderStarTile ERR ' + (e && (e.message || e))); }
}
