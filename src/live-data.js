// Live data for the Stream Deck + in-app panel:
//   • system stats  — CPU / RAM (Node), GPU (nvidia-smi, falls back to perf counters)
//   • Claude sessions — read straight from Claude Code's own files, no hooks needed:
//       ~/.claude/sessions/<pid>.json            → name, busy/idle, pid
//       ~/.claude/projects/<slug>/<id>.jsonl     → tail only: pending AskUserQuestion / plan approval
//       ~/.claude/projects/<slug>/<id>/subagents → running sub-agents (+ their descriptions)
//   • Claude Desktop's own per-session record (…/claude-code-sessions/<acct>/<org>/local_<id>.json):
//       lastFocusedAt vs lastTurnEdgeAt → unread ("done") exactly like the Desktop sidebar,
//       postTurnSummary → what the session needs from you (blocked / needs_action) + a one-line status
// Files are only ever opened briefly for reading (Node shares read/write), so
// Claude's own writes are never blocked.

const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const SESS_DIR = path.join(CLAUDE_DIR, 'sessions');
const PROJ_DIR = path.join(CLAUDE_DIR, 'projects');

const QUESTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);
const NEEDS_WINDOW_MS = 12 * 60 * 60 * 1000;    // a seen "blocked" chat stays yellow this long

// Where Claude Desktop keeps its session records (MSIX install, then classic install)
function desktopSessionRoots() {
  const roots = [];
  const local = process.env.LOCALAPPDATA, roaming = process.env.APPDATA;
  if (local) {
    const base = path.join(local, 'Claude-Data');
    try { for (const d of fs.readdirSync(base)) roots.push(path.join(base, d, 'claude-code-sessions')); } catch (e) {}
  }
  if (roaming) roots.push(path.join(roaming, 'Claude', 'claude-code-sessions'));
  if (process.platform === 'darwin') roots.push(path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions'));
  return roots;
}
const AGENT_ACTIVE_MS = 90 * 1000;      // a subagent transcript written this recently = running
const UNSEEN_EXPIRE_MS = 60 * 60 * 1000; // "done" badge fades after an hour

const listeners = new Set();
let emitTimer = null;
function emit() {
  if (emitTimer) return;
  emitTimer = setTimeout(() => {
    emitTimer = null;
    const snap = snapshot();
    for (const fn of listeners) { try { fn(snap); } catch (e) {} }
  }, 250);
}
function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

// ═══════════════ System stats ═══════════════

const sys = {
  cpu: 0, cores: os.cpus().length,
  ram: 0, ramUsedGB: 0, ramTotalGB: +(os.totalmem() / 1073741824).toFixed(1),
  gpu: null, gpuName: '', vramUsedGB: null, vramTotalGB: null, gpuTemp: null
};
let lastCpu = null;

function sampleCpuRam() {
  let idle = 0, total = 0;
  for (const c of os.cpus()) { for (const k in c.times) total += c.times[k]; idle += c.times.idle; }
  if (lastCpu) {
    const di = idle - lastCpu.idle, dt = total - lastCpu.total;
    sys.cpu = dt > 0 ? Math.max(0, Math.min(100, Math.round(100 * (1 - di / dt)))) : 0;
  }
  lastCpu = { idle, total };
  const tot = os.totalmem(), free = os.freemem();
  sys.ram = Math.round(100 * (tot - free) / tot);
  sys.ramUsedGB = +((tot - free) / 1073741824).toFixed(1);
}

let gpuProc = null;
function lineReader(stream, onLine) {
  let buf = '';
  stream.on('data', (d) => {
    buf += d.toString();
    const lines = buf.split(/\r?\n/);
    buf = lines.pop();
    for (const l of lines) if (l.trim()) onLine(l.trim());
  });
}

function startGpu() {
  if (process.platform === 'darwin') return;   // no nvidia-smi / perf counters on macOS
  gpuProc = spawn('nvidia-smi', [
    '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu',
    '--format=csv,noheader,nounits', '-l', '2'
  ], { windowsHide: true });
  gpuProc.on('error', () => { gpuProc = null; startGpuCounters(); }); // no NVIDIA driver
  lineReader(gpuProc.stdout, (l) => {
    const p = l.split(',').map(s => s.trim());
    if (p.length < 5) return;
    sys.gpuName = p[0];
    sys.gpu = Math.round(+p[1] || 0);
    sys.vramUsedGB = +((+p[2] || 0) / 1024).toFixed(1);
    sys.vramTotalGB = +((+p[3] || 0) / 1024).toFixed(1);
    sys.gpuTemp = Math.round(+p[4] || 0);
    emit();
  });
}

// Fallback for non-NVIDIA GPUs: Windows GPU Engine counters (what Task Manager shows)
function startGpuCounters() {
  if (process.platform !== 'win32') return;
  const script = "while($true){ try { $s=(Get-Counter '\\GPU Engine(*engtype_3D)\\Utilization Percentage' -ErrorAction Stop).CounterSamples; [Console]::WriteLine([math]::Round(($s|Measure-Object CookedValue -Sum).Sum)) } catch { [Console]::WriteLine('-1') }; Start-Sleep -Seconds 2 }";
  gpuProc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
  gpuProc.on('error', () => { gpuProc = null; });
  lineReader(gpuProc.stdout, (l) => {
    const n = parseInt(l, 10);
    if (isNaN(n) || n < 0) return;
    sys.gpu = Math.min(100, n);
    emit();
  });
}

// ═══════════════ Claude sessions ═══════════════

const track = {};       // sessionId -> { wasBusy, unseen, unseenAt, seenAt, tailMtime, question }
const desktop = {};     // desktop record id (local_…) -> { mtime, file, rec }
const agentMeta = {};   // meta.json path -> description
let sessions = [];      // last computed list

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Claude Code names project folders after the cwd with every non-alphanumeric → '-'
function slug(cwd) { return String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-'); }

function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}

// A question is pending when the last AskUserQuestion / ExitPlanMode tool_use has no tool_result yet
function pendingQuestion(text) {
  const pending = new Map();
  const lines = text.split('\n');
  lines.shift(); // first line is probably cut in half
  for (const line of lines) {
    if (line.indexOf('"tool_use"') < 0 && line.indexOf('"tool_result"') < 0) continue;
    let d; try { d = JSON.parse(line); } catch (e) { continue; }
    if (d.isSidechain) continue;
    const c = d.message && d.message.content;
    if (!Array.isArray(c)) continue;
    for (const x of c) {
      if (!x || typeof x !== 'object') continue;
      if (d.type === 'assistant' && x.type === 'tool_use' && QUESTION_TOOLS.has(x.name)) pending.set(x.id, x.name);
      else if (d.type === 'user' && x.type === 'tool_result') pending.delete(x.tool_use_id);
    }
  }
  return pending.size ? [...pending.values()].pop() : null;
}

function activeAgents(projDir, sessionId) {
  const dir = path.join(projDir, sessionId, 'subagents');
  let files;
  try { files = fs.readdirSync(dir); } catch (e) { return []; }
  const now = Date.now();
  const out = [];
  for (const f of files) {
    if (!f.endsWith('.jsonl')) continue;
    let mtime;
    try { mtime = fs.statSync(path.join(dir, f)).mtimeMs; } catch (e) { continue; }
    if (now - mtime > AGENT_ACTIVE_MS) continue;
    const metaPath = path.join(dir, f.replace(/\.jsonl$/, '.meta.json'));
    if (!(metaPath in agentMeta)) {
      try { agentMeta[metaPath] = JSON.parse(fs.readFileSync(metaPath, 'utf8')).description || ''; }
      catch (e) { agentMeta[metaPath] = ''; }
    }
    out.push(agentMeta[metaPath] || 'agent');
  }
  return out;
}

// Index Claude Desktop's session records (re-read a file only when it changes)
function scanDesktopRecords() {
  const alive = new Set();
  for (const root of desktopSessionRoots()) {
    let accts; try { accts = fs.readdirSync(root); } catch (e) { continue; }
    for (const a of accts) {
      let orgs; try { orgs = fs.readdirSync(path.join(root, a)); } catch (e) { continue; }
      for (const o of orgs) {
        let files; try { files = fs.readdirSync(path.join(root, a, o)); } catch (e) { continue; }
        for (const f of files) {
          if (!f.startsWith('local_') || !f.endsWith('.json')) continue;
          const file = path.join(root, a, o, f);
          const id = f.slice(0, -5);
          alive.add(id);
          let mtime; try { mtime = fs.statSync(file).mtimeMs; } catch (e) { continue; }
          const cur = desktop[id];
          if (cur && cur.mtime === mtime) continue;
          try {
            const d = JSON.parse(fs.readFileSync(file, 'utf8'));
            const sum = d.postTurnSummary || {};
            desktop[id] = { mtime, rec: {
              lastFocusedAt: d.lastFocusedAt || 0,
              lastTurnEdgeAt: d.lastTurnEdgeAt || 0,
              title: d.title || '',
              archived: !!d.isArchived,
              // only trust the summary if it describes the latest turn
              summaryFresh: !!d.postTurnSummaryFor && d.postTurnSummaryFor === d.lastAssistantUuid,
              category: sum.status_category || '',
              needs: (sum.needs_action || '').trim(),
              detail: (sum.status_detail || '').trim()
            } };
          } catch (e) { /* mid-write — keep the previous copy */ }
        }
      }
    }
  }
  for (const id in desktop) if (!alive.has(id)) delete desktop[id];
}

const STATE_RANK = { question: 0, done: 1, running: 2, idle: 3 };

function scanSessions() {
  scanDesktopRecords();
  let files;
  try { files = fs.readdirSync(SESS_DIR).filter(f => f.endsWith('.json')); } catch (e) { files = []; }
  const now = Date.now();
  const out = [];
  const seenIds = new Set();

  for (const f of files) {
    let s;
    try { s = JSON.parse(fs.readFileSync(path.join(SESS_DIR, f), 'utf8')); } catch (e) { continue; }
    if (!s || !s.sessionId || !s.pid || !alive(s.pid)) continue;
    const id = s.sessionId;
    seenIds.add(id);
    const busy = s.status === 'busy';

    const t = track[id] || (track[id] = { wasBusy: busy, unseen: false, unseenAt: 0, seenAt: 0, tailMtime: 0, question: null });
    if (t.wasBusy && !busy) { t.unseen = true; t.unseenAt = now; }   // just finished → new
    if (busy) t.unseen = false;
    if (t.unseen && now - t.unseenAt > UNSEEN_EXPIRE_MS) t.unseen = false;
    t.wasBusy = busy;

    const projDir = path.join(PROJ_DIR, slug(s.cwd));
    const transcript = path.join(projDir, id + '.jsonl');
    try {
      const mtime = fs.statSync(transcript).mtimeMs;
      if (mtime !== t.tailMtime) {
        t.tailMtime = mtime;
        t.question = pendingQuestion(readTail(transcript, 262144));
      }
    } catch (e) { /* transcript not there yet */ }

    const agents = activeAgents(projDir, id);
    const dk = s.hostSessionId && desktop[s.hostSessionId] ? desktop[s.hostSessionId].rec : null;
    if (dk && dk.archived) continue;

    // unread: the Desktop's own rule — the last turn ended after you last looked at it
    let unread = t.unseen;
    let needs = null, detail = null;
    if (dk) {
      unread = !busy && dk.lastTurnEdgeAt > dk.lastFocusedAt && dk.lastTurnEdgeAt > t.seenAt;
      if (dk.summaryFresh) {
        detail = dk.detail || null;
        const blocked = dk.category === 'blocked' || !!dk.needs;
        if (!busy && blocked && (unread || now - dk.lastTurnEdgeAt < NEEDS_WINDOW_MS)) needs = dk.needs || dk.detail || 'needs you';
      }
    }
    if (t.question) needs = t.question === 'ExitPlanMode' ? 'approve the plan' : 'answer the question';

    let state = 'idle';
    if (needs && !busy) state = 'question';
    else if (busy || agents.length) state = 'running';
    else if (unread) state = 'done';

    out.push({
      id,
      name: s.name || (dk && dk.title) || path.basename(s.cwd || '') || 'Claude',
      project: path.basename(s.cwd || ''),
      state,
      question: t.question,
      needs,
      detail,
      agents,
      since: s.statusUpdatedAt || s.updatedAt || s.startedAt || now,
      entrypoint: s.entrypoint || ''
    });
  }

  for (const id in track) if (!seenIds.has(id)) delete track[id];

  out.sort((a, b) => (STATE_RANK[a.state] - STATE_RANK[b.state]) || (b.since - a.since));
  const before = JSON.stringify(sessions);
  sessions = out;
  if (JSON.stringify(out) !== before) emit();
}

function markSeen(id) {
  const t = track[id];
  if (t) { t.unseen = false; t.seenAt = Date.now(); scanSessions(); }
}

// ═══════════════ Public API ═══════════════

let accountsRef = () => [];
function setAccountsProvider(fn) { accountsRef = fn; }
let gptRef = () => [];
function setGptProvider(fn) { gptRef = fn; }

function snapshot() {
  return { accounts: accountsRef(), gpt: gptRef(), sessions, sys: { ...sys }, ts: Date.now() };
}

let timers = [];
function start() {
  sampleCpuRam();
  scanSessions();
  startGpu();
  timers.push(setInterval(() => { sampleCpuRam(); emit(); }, 2000));
  timers.push(setInterval(scanSessions, 2000));
}

function stop() {
  timers.forEach(clearInterval);
  timers = [];
  if (gpuProc) { try { gpuProc.kill(); } catch (e) {} gpuProc = null; }
}

module.exports = { start, stop, snapshot, onChange, markSeen, emit, setAccountsProvider, setGptProvider };
