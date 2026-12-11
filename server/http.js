'use strict';
// Localhost HTTP + SSE server for both the Delta Dialogue Council UI and
// Milestone v0.1 Coding Factory control plane. Zero npm dependencies.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const providers = require('./providers');
const { createCouncil, DEFAULT_CWD: COUNCIL_CWD, PERSON } = require('./council');
const { isValidEffort } = require('./providers/common');
const { COMMAND_DEFS, createDiscourseState, applyCommand, parseCommand, explicitCommand, addressedSeats } = require('./commands');
const { createReportBoard, DEFAULT_REPORTS_DIR } = require('./report-board');
const { DEFAULT_FACTORY_ROLES, PRIVACY_TIERS, isForbiddenModel, validateRoute } = require('./factory/router');
const { createFactoryStore, DEFAULT_FACTORY_DIR } = require('./factory/store');
const { factoryWorkDir } = require('./providers/workspace');
const { createPoolMcpServer } = require('./factory/mcp');
const { runFactoryGoal, createApprovalGate, defaultRunCommand } = require('./factory/pipeline');
const { branchExists, sweepOrphans } = require('./factory/worktrees');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const DEFAULT_WORKHORSE_LOG = path.join(__dirname, '..', 'data', 'workhorse', 'live.log');
const DEFAULT_COUNCILS_DIR = path.join(__dirname, '..', 'data', 'councils');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 2 * 1024 * 1024) { reject(new Error('Body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) { resolve({}); return; }
      try { resolve(JSON.parse(text)); } catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(reqPath, res, publicDir) {
  let decoded;
  try { decoded = decodeURIComponent(reqPath); } catch { sendJson(res, 400, { error: 'Bad path' }); return true; }
  const clean = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const baseDir = path.resolve(publicDir);
  const resolved = path.resolve(baseDir, clean);
  if (resolved !== baseDir && !resolved.startsWith(baseDir + path.sep)) {
    sendJson(res, 403, { error: 'Forbidden' });
    return true;
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return false;
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(resolved).pipe(res);
  return true;
}

// This API can start agents and run shell commands, so only the app's own page
// may call it. A web page on another site could otherwise POST here (a "simple"
// request skips CORS) or read it through DNS rebinding. Returns an error
// message, or '' when the request is allowed.
function rejectForeignRequest(req, port, host) {
  const names = new Set(['127.0.0.1', 'localhost', '[::1]']);
  if (host && host !== '0.0.0.0' && host !== '::') names.add(host.includes(':') ? `[${host}]` : host);
  const allowed = new Set([...names].map(n => `${n}:${port}`));
  const hostHeader = String(req.headers.host || '').toLowerCase();
  if (!allowed.has(hostHeader)) return `Host "${hostHeader}" is not allowed.`;
  // Opening the UI itself from a link on another site is fine; only the API is guarded.
  const isApi = String(req.url || '').startsWith('/api/');
  if (!isApi && (req.method === 'GET' || req.method === 'HEAD')) return '';

  const origin = req.headers.origin;
  if (origin !== undefined && !allowed.has(String(origin).toLowerCase().replace(/^http:\/\//, ''))) {
    return `Origin "${origin}" is not allowed.`;
  }
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return `Cross-site request (${site}) refused.`;

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    // Requiring JSON forces a CORS preflight for any cross-origin caller, and
    // this server never answers preflights.
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') return 'Requests that change state must be sent as application/json.';
  }
  return '';
}

function attachSse(req, res, clients, history) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });
  for (const ev of history) res.write(`data: ${JSON.stringify(ev)}\n\n`);
  clients.add(res);
  req.on('close', () => clients.delete(res));
}

// Streaming text events carry the whole reply so far, so keeping them would
// store each long reply hundreds of times. They go to open tabs only; a tab
// that joins later gets the finished turns.
// Live thinking is sent only while it streams too. Steps ("activity") are
// small and kept, so a page that reconnects still sees what each seat did.
const LIVE_ONLY = new Set(['text', 'agent_text', 'thinking', 'council_busy']);

// A council's log: one JSON line per event (never the streaming text), written
// as it happens so a crash or restart loses nothing.
function appendLog(file, ev) {
  // council_done repeats the whole transcript; the log already has every turn.
  const line = ev.type === 'council_done' ? { ...ev, transcript: undefined } : ev;
  try { fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`); } catch {}
}

const COUNCIL_ID_RE = /^c-[0-9a-f]{8}$/;

// Rebuilds a past council from its log file. `restore` is what the seats need
// to pick the conversation up again: each seat's session and how far it has
// read, and the shared transcript in order. Seats from logs that kept no
// session start fresh and are given the whole conversation on their next turn.
function readCouncilLog(file) {
  const out = { id: '', topic: '', rounds: 0, members: [], createdAt: '', workspace: '', folder: '', status: 'interrupted', turns: [], transcript: [], notes: [], report: null, events: [] };
  const restore = { seats: {}, replies: [], chatRounds: 0, ran: false };
  const seat = id => (restore.seats[id] ||= { session: '', cursor: 0, turns: 0 });
  let lines;
  try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return null; }
  for (const line of lines) {
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    out.events.push(ev);
    if (ev.type === 'council_started') Object.assign(out, { id: ev.id, topic: ev.topic, rounds: ev.rounds, members: ev.members || [], createdAt: ev.createdAt, workspace: ev.workspace || '', folder: ev.folder || '' });
    else if (ev.type === 'run_started') { if (ev.topic) out.topic = ev.topic; out.rounds = ev.rounds || out.rounds; }
    else if (ev.type === 'seats_changed') { out.members = ev.members || out.members; if (typeof ev.folder === 'string') out.folder = ev.folder; }
    else if (ev.type === 'turn_done') {
      out.turns.push(ev);
      out.transcript.push(ev);
      restore.replies.push({ member: ev.member, text: ev.text });
      const s = seat(ev.member);
      s.cursor = restore.replies.length;
      s.turns++;
    } else if (ev.type === 'turn_error') out.turns.push(ev);
    else if (ev.type === 'user_message') out.turns.push(ev);
    else if (ev.type === 'chat_round_start') {
      restore.chatRounds = Math.max(restore.chatRounds, ev.chatRound || 0);
      for (const m of ev.messages || []) restore.replies.push({ member: PERSON, person: true, text: m.text, to: m.to || [] });
    } else if (ev.type === 'seat_session') seat(ev.member).session = ev.session;
    else if (ev.type === 'run_done') restore.ran = true;
    else if (ev.type === 'report_updated' && ev.board) out.report = ev.board;
    else if (ev.type === 'note' || ev.type === 'command') out.notes.push(ev);
    else if (ev.type === 'council_done') {
      out.status = ev.status || 'done';
      // Logs from before chat had a council_done only after a full run.
      if (out.status === 'done') restore.ran = true;
    } else if (ev.type === 'council_error') out.status = 'error';
  }
  for (const id of Object.keys(restore.seats)) if (!restore.seats[id].session) restore.seats[id].cursor = 0;
  out.restore = restore;
  return out.id ? out : null;
}

function pushSse(record, ev) {
  if (!LIVE_ONLY.has(ev.type)) {
    record.events.push(ev);
    if (record.logFile) appendLog(record.logFile, ev);
  }
  const payload = `data: ${JSON.stringify(ev)}\n\n`;
  for (const client of record.sseClients) {
    try { client.write(payload); } catch { record.sseClients.delete(client); }
  }
}

function detectVerifyCmd(repoDir) {
  if (!repoDir || !path.isAbsolute(repoDir)) return '';
  let st = null;
  try { st = fs.statSync(repoDir); } catch {}
  if (!st || !st.isDirectory()) return '';

  const has = rel => fs.existsSync(path.join(repoDir, rel));
  if (has('package.json')) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'));
      if (pkg?.scripts?.test && !/no test specified/i.test(pkg.scripts.test)) return 'npm test';
    } catch {}
  }
  if (has('Cargo.toml')) return 'cargo test';
  if (has('go.mod')) return 'go test ./...';
  if (has('pytest.ini') || has('pyproject.toml') || has('setup.py')) return 'pytest';
  if (has('Makefile')) {
    try {
      const mk = fs.readFileSync(path.join(repoDir, 'Makefile'), 'utf8');
      if (/^test\s*:/m.test(mk)) return 'make test';
    } catch {}
  }
  try {
    const testsDir = path.join(repoDir, 'tests');
    if (fs.existsSync(testsDir) && fs.statSync(testsDir).isDirectory()) {
      // Only plain file names go into a command line: a name with spaces or
      // shell characters would run as something else.
      const luaTests = fs.readdirSync(testsDir).filter(f => /^[\w.-]+\.lua$/.test(f)).sort();
      if (luaTests.length) return `nvim --headless -u NONE -i NONE -n -l tests/${luaTests[0]}`;
    }
  } catch {}
  return '';
}

// The command that installs a repo's dependencies in a fresh worktree, so
// its tests can run there. Only JavaScript package managers are detected,
// from the lock file the repo commits; they install into the worktree
// itself. Python and others are left blank: installing would change an
// environment outside the worktree, so the operator types that command.
function detectSetupCmd(repoDir) {
  if (!repoDir || !path.isAbsolute(repoDir)) return '';
  const has = rel => fs.existsSync(path.join(repoDir, rel));
  if (!has('package.json')) return '';
  let pkg = null;
  try { pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8')); } catch { return ''; }
  const deps = ['dependencies', 'devDependencies', 'optionalDependencies']
    .some(k => pkg && pkg[k] && typeof pkg[k] === 'object' && Object.keys(pkg[k]).length);
  if (!deps) return '';
  if (has('pnpm-lock.yaml')) return 'pnpm install --frozen-lockfile';
  if (has('bun.lock') || has('bun.lockb')) return 'bun install --frozen-lockfile';
  if (has('yarn.lock')) return has('.yarnrc.yml') ? 'yarn install --immutable' : 'yarn install --frozen-lockfile';
  if (has('package-lock.json') || has('npm-shrinkwrap.json')) return 'npm ci';
  return 'npm install --no-package-lock';
}

function createAppServer({
  factoryDir = DEFAULT_FACTORY_DIR,
  // Where agents work. The app's own data folder sits inside this repo, so by
  // default the work goes to a folder outside it; a custom factoryDir keeps
  // its work inside unless a work dir is given too.
  workDir = path.resolve(factoryDir) === path.resolve(DEFAULT_FACTORY_DIR) ? factoryWorkDir() : factoryDir,
  reportsDir = DEFAULT_REPORTS_DIR,
  councilsDir = DEFAULT_COUNCILS_DIR,
  publicDir = PUBLIC_DIR,
  workhorseLogPath = DEFAULT_WORKHORSE_LOG,
  runTurn = providers.runTurn,
  statusFn = providers.status,
  openSignInFn = providers.openSignIn,
  listModelsFn = providers.listModels,
  runCommand = defaultRunCommand,
} = {}) {
  const store = createFactoryStore({ dir: factoryDir });
  const mcp = createPoolMcpServer({ store });
  const reportBoard = createReportBoard({ dir: reportsDir });
  const councilReports = new Map();
  const councils = new Map();
  const factoryRuns = new Map();

  function getCouncilReportBoard(councilId, defaultTitle = 'Collective Report') {
    const live = councils.get(councilId);
    if (live?.reportBoard) return live.reportBoard;
    if (councilReports.has(councilId)) return councilReports.get(councilId);
    if (!COUNCIL_ID_RE.test(String(councilId || ''))) return null;
    const past = readCouncilLog(path.join(councilsDir, `${councilId}.jsonl`));
    const board = createReportBoard({
      title: past?.topic ? `Collective Report: ${past.topic.slice(0, 80)}` : defaultTitle,
      dir: reportsDir,
      baseName: councilId,
    });
    if (!board.snapshot().sections.length && past?.report) board.loadSnapshot(past.report);
    councilReports.set(councilId, board);
    return board;
  }

  // Councils running now, plus past ones read back from their log files.
  function listCouncils() {
    const byId = new Map();
    let files = [];
    try { files = fs.readdirSync(councilsDir).filter(f => /^c-[0-9a-f]{8}\.jsonl$/.test(f)); } catch {}
    for (const f of files) {
      const id = path.basename(f, '.jsonl');
      if (councils.has(id)) continue;
      const past = readCouncilLog(path.join(councilsDir, f));
      if (past) byId.set(id, past);
    }
    for (const rec of councils.values()) byId.set(rec.id, rec);
    return [...byId.values()].map(c => ({
      id: c.id,
      topic: c.topic,
      folder: c.folder || '',
      status: c.status,
      createdAt: c.createdAt,
      members: (c.members || []).map(m => ({ id: m.id, provider: m.provider, model: m.model || '', effort: m.effort || '' })),
      replies: (c.turns || []).filter(t => t.type === 'turn_done').length,
      errors: (c.turns || []).filter(t => t.type === 'turn_error').length,
    })).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }
  // ---- Council records ----
  // Checks the seats a request names; returns { members } or { error }.
  function councilSeats(list) {
    const members = (Array.isArray(list) ? list : [])
      .filter(m => m && typeof m === 'object')
      .map((m, i) => ({
        id: String(m.id || `seat-${i + 1}`).trim() || `seat-${i + 1}`,
        provider: String(m.provider || ''),
        model: String(m.model || '').trim(),
        effort: String(m.effort || '').trim(),
        personaMode: m.personaMode ? String(m.personaMode) : undefined,
        selfPersona: Boolean(m.selfPersona),
        persona: String(m.persona || ''),
      }));
    for (const m of members) {
      if (!Object.prototype.hasOwnProperty.call(providers.PROVIDERS, m.provider)) return { error: `Seat "${m.id}" has an unknown CLI "${m.provider}".` };
      if (isForbiddenModel(m.model)) return { error: `Blocked model "${m.model}": OpenRouter and unverified free auto-routers are disallowed.` };
      const conflict = providers.PROVIDERS[m.provider].effortConflict?.(m.model, m.effort);
      if (conflict) return { error: `Seat "${m.id}": ${conflict}` };
      if (m.effort && !isValidEffort(m.effort)) return { error: `Seat "${m.id}" has an invalid thinking level "${m.effort}".` };
    }
    return { members };
  }

  // An optional folder the seats can read (never change); returns { folder } or { error }.
  function councilFolder(value) {
    let folder = String(value || '').trim();
    if (!folder) return { folder: '' };
    if (!path.isAbsolute(folder)) return { error: `Folder must be a full path, such as C:\\Users\\you\\project. Got "${folder}".` };
    folder = path.resolve(folder);
    let st = null;
    try { st = fs.statSync(folder); } catch {}
    if (!st) return { error: `Folder not found: ${folder}` };
    if (!st.isDirectory()) return { error: `${folder} is a file, not a folder.` };
    return { folder };
  }

  const seatView = m => ({ id: m.id, provider: m.provider, model: m.model, effort: m.effort, personaMode: m.personaMode || '', persona: m.persona });

  // A council the page can talk to. New ones are logged from their first
  // event; one read back from its log (`past`) keeps its seats' sessions and
  // the shared transcript, so the conversation carries on where it stopped.
  function liveCouncil({ id, members, topic, folder, reportOn = true, createdAt, past = null }) {
    const board = past
      ? getCouncilReportBoard(id)
      : createReportBoard({ title: `Collective Report: ${(topic || 'Council').slice(0, 80)}`, dir: reportsDir, baseName: id });
    const rec = {
      id,
      status: past ? (past.restore.ran ? 'done' : past.status === 'interrupted' ? 'interrupted' : 'idle') : 'idle',
      topic,
      folder,
      rounds: past?.rounds || 0,
      members,
      discourse: createDiscourseState(topic),
      reportBoard: board,
      pauseWaiters: [],
      events: past ? past.events.filter(ev => !LIVE_ONLY.has(ev.type)) : [],
      transcript: past ? past.transcript.slice() : [],
      turns: past ? past.turns.slice() : [],
      sseClients: new Set(),
      createdAt,
      logFile: path.join(councilsDir, `${id}.jsonl`),
      failed: false,
    };
    councils.set(id, rec);
    councilReports.set(id, board);
    try { fs.mkdirSync(councilsDir, { recursive: true }); } catch {}
    if (!past) {
      pushSse(rec, { type: 'council_started', id, topic, rounds: 0, members: members.map(seatView), workspace: COUNCIL_CWD, folder, createdAt });
    }
    rec.council = createCouncil({
      members,
      topic,
      folder,
      reportBoard: reportOn ? board : null,
      runTurn,
      restore: past ? past.restore : null,
      getContext: () => ({ topic: rec.discourse.topic, directive: rec.discourse.activeDirective }),
      waitIfPaused: () => (rec.discourse.paused ? new Promise(resolve => rec.pauseWaiters.push(resolve)) : Promise.resolve()),
      onEvent: ev => {
        if (ev.type === 'council_busy') { rec.status = 'running'; rec.failed = false; }
        if (ev.type === 'council_error') rec.failed = true;
        if (ev.type === 'idle') {
          rec.status = rec.failed ? 'error' : ev.aborted ? 'stopped' : rec.council.ran ? 'done' : 'idle';
          pushSse(rec, { type: 'council_done', status: rec.status, transcript: rec.transcript });
          return;
        }
        if (ev.type === 'turn_done') { const { type, ...entry } = ev; rec.transcript.push(entry); }
        if (ev.type === 'turn_done' || ev.type === 'turn_error' || ev.type === 'user_message') rec.turns.push(ev);
        pushSse(rec, ev);
      },
    });
    return rec;
  }

  // A council running now, or a past one brought back from its log.
  function councilFor(id) {
    const live = councils.get(id);
    if (live) return live;
    if (!COUNCIL_ID_RE.test(String(id || ''))) return null;
    const past = readCouncilLog(path.join(councilsDir, `${id}.jsonl`));
    if (!past) return null;
    return liveCouncil({ id, members: past.members, topic: past.topic, folder: past.folder, createdAt: past.createdAt, past });
  }

  function startCouncilRun(rec, topic, rounds) {
    rec.topic = topic;
    rec.rounds = rounds;
    rec.discourse.topic = topic;
    rec.council.start({ rounds, topic });
  }

  // Applies a discourse command and shows it in the feed with what was typed.
  function councilCommand(rec, parsed, raw) {
    if (parsed.name === 'RESUME') {
      rec.discourse.paused = false;
      while (rec.pauseWaiters.length) rec.pauseWaiters.shift()();
      const ev = { type: 'command', name: 'RESUME', input: raw, systemReply: 'Resumed council.', discourse: rec.discourse };
      pushSse(rec, ev);
      return ev;
    }
    const applied = applyCommand(rec.discourse, parsed);
    if (!applied.parsed) return null;
    rec.discourse = applied.state;
    if (!rec.discourse.paused) while (rec.pauseWaiters.length) rec.pauseWaiters.shift()();
    const ev = { type: 'command', name: applied.parsed.name, input: raw, systemReply: applied.systemReply, discourse: rec.discourse };
    pushSse(rec, ev);
    return ev;
  }

  const runsDir = path.join(factoryDir, 'runs');

  // Finished runs are saved so the runs list, and any candidate still waiting
  // for approval, survive a server restart.
  function saveRun(rec) {
    const r = rec.result || {};
    const data = {
      runId: rec.runId,
      goal: rec.goal,
      sourceRepo: rec.sourceRepo,
      privacyTier: rec.privacyTier,
      seats: rec.seats,
      verifyCmd: rec.verifyCmd,
      noTests: rec.noTests,
      setupCmd: rec.setupCmd,
      status: rec.status,
      stage: rec.stage,
      reason: rec.reason || '',
      createdAt: rec.createdAt,
      tasks: r.tasks || [],
      builderResults: r.builderResults || [],
      candidate: r.candidate || null,
      review: r.review || null,
      resume: rec.status === 'awaiting_approval' && r.resume ? { ...r.resume, owned: [...r.resume.owned] } : null,
      retry: r.retry || null,
      retriedBy: rec.retriedBy || '',
      retryOf: rec.retryOf || '',
    };
    try {
      fs.mkdirSync(runsDir, { recursive: true });
      const file = path.join(runsDir, `${rec.runId}.json`);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 1));
      fs.renameSync(`${file}.tmp`, file);
    } catch {}
  }

  async function restoreRuns() {
    let saved = [];
    try {
      saved = fs.readdirSync(runsDir).filter(f => f.endsWith('.json')).map(f => {
        try { return JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8')); } catch { return null; }
      }).filter(d => d && d.runId);
    } catch {}
    saved.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));

    const keepWorktrees = [];
    const keepBranches = [];
    for (const data of saved) {
      if (factoryRuns.has(data.runId)) continue;
      const rec = {
        runId: data.runId,
        goal: data.goal || '',
        sourceRepo: data.sourceRepo || '',
        privacyTier: data.privacyTier,
        seats: data.seats,
        verifyCmd: data.verifyCmd,
        noTests: data.noTests === true,
        setupCmd: data.setupCmd,
        status: data.status,
        stage: data.stage,
        reason: data.reason || '',
        controller: new AbortController(),
        events: [],
        sseClients: new Set(),
        result: { tasks: data.tasks || [], builderResults: data.builderResults || [], candidate: data.candidate, review: data.review, retry: data.retry || null },
        retriedBy: data.retriedBy || '',
        retryOf: data.retryOf || '',
        createdAt: data.createdAt,
      };
      // Work kept from a failed run waits for a retry.
      for (const k of data.retry?.kept || []) keepBranches.push(k.branch);
      if (data.status === 'awaiting_approval') {
        const resume = data.resume;
        if (resume && await branchExists(resume.factoryRepo, resume.candidateBranch)) {
          const gate = createApprovalGate({
            runId: rec.runId,
            goal: rec.goal,
            tasks: rec.result.tasks,
            review: data.review || {},
            diffStat: data.candidate?.diffStat || '',
            resume: { ...resume, owned: [...(resume.owned || [])] },
            store,
            onEvent: ev => pushSse(rec, ev),
          });
          rec.result.decideMerge = gate.decideMerge;
          rec.result.resume = resume;
          for (const o of resume.owned || []) {
            if (o.worktreePath) keepWorktrees.push(o.worktreePath);
            if (o.branch) keepBranches.push(o.branch);
          }
        } else {
          rec.status = 'expired';
          rec.reason = 'Its candidate branch no longer exists; start a new run.';
          saveRun(rec);
        }
      }
      factoryRuns.set(rec.runId, rec);
    }
    await sweepOrphans({ factoryDir, workDir, keepWorktrees, keepBranches });
  }
  // Starts a factory run with checked settings and tracks it.
  function startRun({ goal, sourceRepo, privacyTier, verifyCmd, noTests, setupCmd, planner, builders, reviewer, retryFrom = null, retryOf = '' }) {
    const runId = `run-${crypto.randomUUID().slice(0, 8)}`;
    const controller = new AbortController();
    const rec = {
      runId,
      goal,
      sourceRepo,
      privacyTier,
      seats: { planner, builders, reviewer: reviewer || null },
      verifyCmd,
      noTests,
      setupCmd,
      retryOf,
      status: 'running',
      stage: 'starting',
      reason: '',
      controller,
      events: [],
      sseClients: new Set(),
      result: null,
      createdAt: new Date().toISOString(),
    };
    factoryRuns.set(runId, rec);

    rec.done = runFactoryGoal({
      runId,
      goal,
      sourceRepo,
      factoryDir,
      workDir,
      privacyTier,
      verifyCmd,
      setupCmd,
      planner,
      builders,
      reviewer,
      store,
      mcp,
      runTurn,
      runCommand,
      retryFrom,
      signal: controller.signal,
      onEvent: ev => {
        if (ev.type === 'stage') rec.stage = ev.stage;
        pushSse(rec, ev);
      },
    }).then(result => {
      rec.result = result;
      rec.status = result.status;
      rec.reason = result.reason || '';
      pushSse(rec, {
        type: 'run_finished',
        runId,
        status: result.status,
        reason: result.reason || '',
        diffStat: result.candidate?.diffStat || '',
        review: result.review || null,
      });
      saveRun(rec);
    }).catch(err => {
      rec.status = 'error';
      rec.reason = err.message;
      pushSse(rec, { type: 'run_error', runId, error: err.message });
      saveRun(rec);
    });

    return rec;
  }

  let server = null;
  let boundPort = 0;
  let boundHost = '127.0.0.1';

  async function handleRequest(req, res) {
    const refused = rejectForeignRequest(req, boundPort, boundHost);
    if (refused) {
      sendJson(res, 403, { error: refused });
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    const method = req.method;

    if (method === 'GET' && !p.startsWith('/api/')) {
      if (serveStatic(p, res, publicDir)) return;
      sendJson(res, 404, { error: 'Not found' });
      return;
    }

    if (method === 'GET' && p === '/api/status') {
      const rows = await Promise.all(Object.keys(providers.PROVIDERS).map(id => statusFn(id)));
      sendJson(res, 200, {
        providers: rows,
        commands: COMMAND_DEFS,
        privacyTiers: PRIVACY_TIERS,
        defaults: DEFAULT_FACTORY_ROLES,
      });
      return;
    }

    if (method === 'GET' && p === '/api/models') {
      const provider = url.searchParams.get('provider') || '';
      if (!Object.prototype.hasOwnProperty.call(providers.PROVIDERS, provider)) {
        sendJson(res, 400, { error: `Unknown provider "${provider}".` });
        return;
      }
      const out = await listModelsFn(provider, { refresh: url.searchParams.get('refresh') === '1' });
      sendJson(res, 200, out);
      return;
    }

    if (method === 'POST' && p === '/api/sign-in') {
      const body = await readJson(req);
      sendJson(res, 200, openSignInFn(body.provider));
      return;
    }

    // ---- Report Board ----
    if (method === 'GET' && p === '/api/report') {
      sendJson(res, 200, reportBoard.snapshot());
      return;
    }
    if (method === 'POST' && p === '/api/report/start') {
      const body = await readJson(req);
      sendJson(res, 200, reportBoard.start(body.title));
      return;
    }
    if (method === 'POST' && p === '/api/report/add') {
      const body = await readJson(req);
      const entry = reportBoard.addContribution(body);
      if (!entry) { sendJson(res, 400, { error: 'Contribution content cannot be empty.' }); return; }
      sendJson(res, 201, { entry, board: reportBoard.snapshot() });
      return;
    }
    if (method === 'POST' && p === '/api/report/clear') {
      const body = await readJson(req);
      sendJson(res, 200, reportBoard.clear(body.title));
      return;
    }
    const delSec = p.match(/^\/api\/report\/([^/]+)$/);
    if (method === 'DELETE' && delSec) {
      sendJson(res, 200, { removed: reportBoard.removeSection(delSec[1]), board: reportBoard.snapshot() });
      return;
    }

    // ---- Council ----
    if (method === 'GET' && p === '/api/councils') {
      sendJson(res, 200, { councils: listCouncils() });
      return;
    }

    if (method === 'POST' && p === '/api/councils') {
      const body = await readJson(req);
      const seats = councilSeats(body.members);
      const topic = String(body.topic || '').trim();
      const rounds = Math.max(1, Math.min(10, Number(body.rounds) || 2));
      // start: false sets the seats up without a discussion, so the person can
      // talk with them first; the conversation carries into the run.
      const startNow = body.start !== false;
      if (!seats.error && (!seats.members.length || (startNow && !topic))) {
        sendJson(res, 400, { error: startNow ? 'Council requires at least one member and a non-empty topic.' : 'Add at least one seat.' });
        return;
      }
      const where = councilFolder(body.folder);
      if (where.error) { sendJson(res, 400, { error: where.error }); return; }
      if (seats.error) { sendJson(res, 400, { error: seats.error }); return; }
      const rec = liveCouncil({
        id: `c-${crypto.randomUUID().slice(0, 8)}`,
        members: seats.members,
        topic,
        folder: where.folder,
        reportOn: body.collectiveReport !== false,
        createdAt: new Date().toISOString(),
      });
      if (startNow) startCouncilRun(rec, topic, rounds);
      sendJson(res, 201, { id: rec.id, status: rec.status });
      return;
    }

    // Starts the discussion on a council the person has been talking to, so
    // the seats keep what was said. Seats or a folder sent with it replace
    // the council's; seats that are unchanged keep their sessions.
    const councilStart = p.match(/^\/api\/councils\/([^/]+)\/start$/);
    if (method === 'POST' && councilStart) {
      const rec = councilFor(councilStart[1]);
      if (!rec) { sendJson(res, 404, { error: 'Council not found' }); return; }
      const body = await readJson(req);
      if (rec.council.running) { sendJson(res, 409, { error: 'This council is already running a discussion.' }); return; }
      const topic = String(body.topic || '').trim() || rec.topic;
      if (!topic) { sendJson(res, 400, { error: 'Write what the seats should discuss first.' }); return; }
      const rounds = Math.max(1, Math.min(10, Number(body.rounds) || 2));
      let members = rec.members;
      if (body.members !== undefined) {
        const seats = councilSeats(body.members);
        if (seats.error) { sendJson(res, 400, { error: seats.error }); return; }
        if (!seats.members.length) { sendJson(res, 400, { error: 'Add at least one seat.' }); return; }
        members = seats.members;
      }
      let folder = rec.folder;
      if (body.folder !== undefined) {
        const where = councilFolder(body.folder);
        if (where.error) { sendJson(res, 400, { error: where.error }); return; }
        folder = where.folder;
      }
      const changed = JSON.stringify(members.map(seatView)) !== JSON.stringify(rec.members.map(seatView)) || folder !== rec.folder;
      if (changed) {
        if (rec.council.busy) { sendJson(res, 409, { error: 'The seats are still answering you. Start once they finish, or keep the same seats.' }); return; }
        rec.members = members;
        rec.folder = folder;
        rec.council.configure({ members, folder });
        pushSse(rec, { type: 'seats_changed', members: members.map(seatView), folder });
      }
      startCouncilRun(rec, topic, rounds);
      sendJson(res, 200, { id: rec.id, status: rec.status });
      return;
    }

    // The chat box. Plain words go to the seats, who answer in table order
    // (only the seats named with @ at the start, if any). A command written
    // as one ("REFRAME: ...", "/split") still works.
    const councilMsg = p.match(/^\/api\/councils\/([^/]+)\/message$/);
    if (method === 'POST' && councilMsg) {
      const rec = councilFor(councilMsg[1]);
      if (!rec) { sendJson(res, 404, { error: 'Council not found' }); return; }
      const body = await readJson(req);
      const raw = String(body.text ?? body.input ?? '').trim();
      if (!raw) { sendJson(res, 400, { error: 'Type a message first.' }); return; }
      const cmd = explicitCommand(raw);
      if (cmd) {
        const ev = councilCommand(rec, cmd, raw);
        if (!ev) { sendJson(res, 400, { error: 'Unrecognized discourse command.' }); return; }
        sendJson(res, 200, ev);
        return;
      }
      const ids = rec.council.members.map(m => m.id);
      const { to, unknown } = addressedSeats(raw, ids);
      if (unknown) { sendJson(res, 400, { error: `No seat is named "${unknown}". Seats: ${ids.join(', ')}.` }); return; }
      rec.council.say(raw, { to });
      sendJson(res, 202, { ok: true, to, status: rec.status });
      return;
    }

    const councilGet = p.match(/^\/api\/councils\/([^/]+)$/);
    if (method === 'GET' && councilGet) {
      const rec = councils.get(councilGet[1]);
      if (rec) {
        sendJson(res, 200, {
          id: rec.id, status: rec.status, topic: rec.topic, folder: rec.folder || '', rounds: rec.rounds,
          members: rec.members, discourse: rec.discourse, transcript: rec.transcript,
          turns: rec.turns, createdAt: rec.createdAt, logFile: rec.logFile, live: true,
          busy: rec.council.busy, running: rec.council.running, ran: rec.council.ran,
          report: rec.reportBoard ? rec.reportBoard.snapshot() : null,
        });
        return;
      }
      // A past council (from before a restart) comes back from its log file.
      const past = COUNCIL_ID_RE.test(councilGet[1]) ? readCouncilLog(path.join(councilsDir, `${councilGet[1]}.jsonl`)) : null;
      if (!past) { sendJson(res, 404, { error: 'Council not found' }); return; }
      const board = getCouncilReportBoard(past.id);
      const { events, restore, ...summary } = past;
      sendJson(res, 200, { ...summary, ran: restore.ran, report: board ? board.snapshot() : past.report, logFile: path.join(councilsDir, `${past.id}.jsonl`), live: false });
      return;
    }

    // ---- Per-Council Collective Report ----
    const cRepBase = p.match(/^\/api\/councils\/([^/]+)\/report(?:\/([^/]+))?$/);
    if (cRepBase) {
      const cid = cRepBase[1];
      const sub = cRepBase[2] || '';
      const board = getCouncilReportBoard(cid);
      if (!board) { sendJson(res, 404, { error: 'Council not found' }); return; }
      const liveRec = councils.get(cid);
      const notifyBoard = (summary = 'Updated by operator') => {
        if (liveRec) {
          pushSse(liveRec, { type: 'report_updated', member: 'human', summary, board: board.snapshot() });
        }
      };

      if (method === 'GET' && !sub) {
        sendJson(res, 200, board.snapshot());
        return;
      }
      if (method === 'POST' && sub === 'start') {
        const body = await readJson(req);
        const snap = board.start(body.title);
        notifyBoard('Renamed report');
        sendJson(res, 200, snap);
        return;
      }
      if (method === 'POST' && sub === 'add') {
        const body = await readJson(req);
        const entry = board.addContribution(body);
        if (!entry) { sendJson(res, 400, { error: 'Contribution content cannot be empty.' }); return; }
        notifyBoard(`Added "${entry.heading}"`);
        sendJson(res, 201, { entry, board: board.snapshot() });
        return;
      }
      if (method === 'POST' && sub === 'patch') {
        const body = await readJson(req);
        const out = board.applyPatch(body, { author: 'Human', force: true });
        if (out.changed) notifyBoard(out.summary || 'Edited report');
        sendJson(res, 200, out);
        return;
      }
      if (method === 'POST' && sub === 'revert') {
        const body = await readJson(req);
        const snap = board.revertTo(body.revision, { author: 'Human' });
        if (!snap) { sendJson(res, 404, { error: `Revision ${body.revision} not found.` }); return; }
        notifyBoard(`Reverted to rev ${body.revision}`);
        sendJson(res, 200, snap);
        return;
      }
      if (method === 'POST' && sub === 'clear') {
        const body = await readJson(req);
        const snap = board.clear(body.title);
        notifyBoard('Cleared report');
        sendJson(res, 200, snap);
        return;
      }
      if (method === 'PATCH' && sub) {
        const body = await readJson(req);
        const updated = board.updateSection(sub, body, { author: 'Human' });
        if (!updated) { sendJson(res, 404, { error: 'Section not found or empty.' }); return; }
        notifyBoard(`Edited "${updated.heading}"`);
        sendJson(res, 200, { section: updated, board: board.snapshot() });
        return;
      }
      if (method === 'DELETE' && sub) {
        const removed = board.removeSection(sub);
        if (removed) notifyBoard('Removed section');
        sendJson(res, 200, { removed, board: board.snapshot() });
        return;
      }
    }

    const councilEvents = p.match(/^\/api\/councils\/([^/]+)\/events$/);
    if (method === 'GET' && councilEvents) {
      const rec = councils.get(councilEvents[1]);
      if (!rec) { sendJson(res, 404, { error: 'Council not found' }); return; }
      attachSse(req, res, rec.sseClients, rec.events);
      return;
    }

    const councilCmd = p.match(/^\/api\/councils\/([^/]+)\/command$/);
    if (method === 'POST' && councilCmd) {
      const rec = councilFor(councilCmd[1]);
      if (!rec) { sendJson(res, 404, { error: 'Council not found' }); return; }
      const body = await readJson(req);
      const raw = String(body.input || '').trim();
      const parsed = /^\/?RESUME\b/i.test(raw) ? { name: 'RESUME', arg: '', raw } : parseCommand(raw);
      const ev = parsed && councilCommand(rec, parsed, raw);
      if (!ev) { sendJson(res, 400, { error: 'Unrecognized discourse command.' }); return; }
      sendJson(res, 200, ev);
      return;
    }

    const councilStop = p.match(/^\/api\/councils\/([^/]+)\/stop$/);
    if (method === 'POST' && councilStop) {
      const rec = councils.get(councilStop[1]);
      if (!rec) { sendJson(res, 404, { error: 'Council not found' }); return; }
      rec.discourse.paused = false;
      rec.council.stop();
      while (rec.pauseWaiters.length) rec.pauseWaiters.shift()();
      sendJson(res, 200, { ok: true });
      return;
    }

    // ---- Coding Factory v0.1 ----
    if (method === 'GET' && p === '/api/factory/detect') {
      const repo = String(url.searchParams.get('repo') || '').trim();
      sendJson(res, 200, { verifyCmd: detectVerifyCmd(repo), setupCmd: detectSetupCmd(repo) });
      return;
    }

    if (method === 'GET' && p === '/api/factory/runs') {
      const list = [...factoryRuns.values()].map(r => ({
        runId: r.runId,
        goal: r.goal,
        sourceRepo: r.sourceRepo,
        privacyTier: r.privacyTier,
        status: r.status,
        stage: r.stage,
        reason: r.reason || '',
        createdAt: r.createdAt,
        seats: r.seats,
        diffStat: r.result?.candidate?.diffStat || '',
      })).reverse();
      sendJson(res, 200, { runs: list });
      return;
    }

    if (method === 'POST' && p === '/api/factory/runs') {
      const body = await readJson(req);
      const goal = String(body.goal || '').trim();
      const sourceRepo = String(body.sourceRepo || '').trim();
      const privacyTier = body.privacyTier || 'private';
      // A blank test command is looked up in the repo. Running with no tests
      // at all is allowed only when the operator says so (noTests).
      const noTests = body.noTests === true;
      const verifyCmd = noTests ? '' : String(body.verifyCmd || '').trim() || detectVerifyCmd(sourceRepo);
      const setupCmd = String(body.setupCmd || '').trim();
      const toSeat = (s, id) => (s && typeof s === 'object' && s.provider
        ? { id: String(s.id || id), provider: String(s.provider), model: String(s.model || '').trim(), effort: String(s.effort || '').trim() }
        : null);
      const planner = toSeat(body.planner, 'planner') || DEFAULT_FACTORY_ROLES.planner;
      if (Array.isArray(body.builders) && body.builders.length > 2) {
        sendJson(res, 400, { error: `${body.builders.length} builders were sent; the factory runs at most 2.` });
        return;
      }
      const builders = Array.isArray(body.builders) && body.builders.length
        ? body.builders.map((b, i) => toSeat(b, `builder-${i + 1}`)).filter(Boolean)
        : DEFAULT_FACTORY_ROLES.builders;
      // No reviewer means "pick automatically": Claude, or Codex when Claude wrote the code.
      const reviewer = toSeat(body.reviewer, 'reviewer') || undefined;

      if (!goal || !sourceRepo) {
        sendJson(res, 400, { error: 'Factory run requires goal and sourceRepo.' });
        return;
      }
      if (!verifyCmd && !noTests) {
        sendJson(res, 400, { error: 'No test command was given and none could be found in the repo. Type the command that runs its tests, or tick "No tests" to run without any.' });
        return;
      }
      if (!builders.length) {
        sendJson(res, 400, { error: 'Factory run requires at least one builder.' });
        return;
      }
      const seats = [['planner', planner], ...builders.map(b => ['builder', b])];
      if (reviewer) seats.push(['reviewer', reviewer]);
      for (const [roleName, seat] of seats) {
        const chk = validateRoute({ provider: seat.provider, model: seat.model, privacyTier, role: roleName });
        if (!chk.ok) { sendJson(res, 400, { error: chk.reason }); return; }
        if (seat.effort && !isValidEffort(seat.effort)) { sendJson(res, 400, { error: `The ${roleName}'s thinking level "${seat.effort}" is not valid.` }); return; }
        const seatConflict = providers.PROVIDERS[seat.provider]?.effortConflict?.(seat.model, seat.effort);
        if (seatConflict) { sendJson(res, 400, { error: `The ${roleName}: ${seatConflict}` }); return; }
      }

      const rec = startRun({ goal, sourceRepo, privacyTier, verifyCmd, noTests, setupCmd, planner, builders, reviewer });
      sendJson(res, 201, { runId: rec.runId, status: rec.status });
      return;
    }

    const factoryGet = p.match(/^\/api\/factory\/runs\/([^/]+)$/);
    if (method === 'GET' && factoryGet) {
      const rec = factoryRuns.get(factoryGet[1]);
      if (!rec) { sendJson(res, 404, { error: 'Factory run not found' }); return; }
      sendJson(res, 200, {
        runId: rec.runId,
        goal: rec.goal,
        sourceRepo: rec.sourceRepo,
        privacyTier: rec.privacyTier,
        seats: rec.seats,
        verifyCmd: rec.verifyCmd,
        noTests: rec.noTests,
        setupCmd: rec.setupCmd,
        status: rec.status,
        stage: rec.stage,
        reason: rec.reason,
        tasks: rec.result?.tasks || [],
        builderResults: rec.result?.builderResults || [],
        candidate: rec.result?.candidate || null,
        review: rec.result?.review || null,
        retry: rec.result?.retry ? { kept: rec.result.retry.kept.map(k => k.taskId), tasks: rec.result.retry.tasks.map(t => t.id) } : null,
        retriedBy: rec.retriedBy || '',
        retryOf: rec.retryOf || '',
        events: rec.events,
      });
      return;
    }

    const factoryEvents = p.match(/^\/api\/factory\/runs\/([^/]+)\/events$/);
    if (method === 'GET' && factoryEvents) {
      const rec = factoryRuns.get(factoryEvents[1]);
      if (!rec) { sendJson(res, 404, { error: 'Factory run not found' }); return; }
      attachSse(req, res, rec.sseClients, rec.events);
      return;
    }

    // Runs a failed run again with its plan and settings, keeping the work of
    // the builders that passed; only the failed tasks are built again.
    const factoryRetry = p.match(/^\/api\/factory\/runs\/([^/]+)\/retry$/);
    if (method === 'POST' && factoryRetry) {
      const old = factoryRuns.get(factoryRetry[1]);
      if (!old) { sendJson(res, 404, { error: 'Factory run not found' }); return; }
      const retry = old.result?.retry;
      if (!retry) {
        sendJson(res, 409, { error: old.retriedBy ? `This run was already retried as ${old.retriedBy}.` : 'This run has nothing to retry.' });
        return;
      }
      const seats = old.seats || {};
      const rec = startRun({
        goal: old.goal,
        sourceRepo: old.sourceRepo,
        privacyTier: old.privacyTier,
        verifyCmd: old.verifyCmd ?? '',
        noTests: old.noTests === true,
        setupCmd: old.setupCmd || '',
        planner: seats.planner,
        builders: seats.builders,
        reviewer: seats.reviewer || undefined,
        retryFrom: retry,
        retryOf: old.runId,
      });
      // The kept work now belongs to the new run.
      old.result.retry = null;
      old.retriedBy = rec.runId;
      saveRun(old);
      sendJson(res, 201, { runId: rec.runId, status: rec.status });
      return;
    }

    const factoryMerge = p.match(/^\/api\/factory\/runs\/([^/]+)\/merge$/);
    if (method === 'POST' && factoryMerge) {
      const rec = factoryRuns.get(factoryMerge[1]);
      if (!rec) { sendJson(res, 404, { error: 'Factory run not found' }); return; }
      if (rec.status !== 'awaiting_approval' || !rec.result?.decideMerge) {
        sendJson(res, 409, { error: `Run is in state "${rec.status}", not awaiting_approval.` });
        return;
      }
      const body = await readJson(req);
      const decision = body.decision === 'approve' ? 'approve' : 'reject';
      let out;
      try {
        out = await rec.result.decideMerge({ decision, commitMessage: body.commitMessage, note: body.note || '' });
      } catch (err) {
        // The run stays awaiting approval (e.g. the source repo moved or is dirty).
        pushSse(rec, { type: 'merge_error', runId: rec.runId, error: err.message });
        sendJson(res, 409, { error: err.message });
        return;
      }
      rec.status = out.status;
      saveRun(rec);
      pushSse(rec, { type: 'merge_decided', runId: rec.runId, ...out });
      sendJson(res, 200, out);
      return;
    }

    const factoryStop = p.match(/^\/api\/factory\/runs\/([^/]+)\/stop$/);
    if (method === 'POST' && factoryStop) {
      const rec = factoryRuns.get(factoryStop[1]);
      if (!rec) { sendJson(res, 404, { error: 'Factory run not found' }); return; }
      rec.controller.abort();
      sendJson(res, 200, { ok: true });
      return;
    }

    // ---- Audit Timeline, Collective Intelligence Pool & Workhorse Log ----
    if (method === 'GET' && p === '/api/factory/audit') {
      const items = store.queryAudit({
        runId: url.searchParams.get('runId') || '',
        taskId: url.searchParams.get('taskId') || '',
        agentId: url.searchParams.get('agentId') || '',
        eventType: url.searchParams.get('eventType') || '',
        query: url.searchParams.get('q') || '',
        limit: Number(url.searchParams.get('limit')) || 0,
      });
      sendJson(res, 200, { items });
      return;
    }

    if (method === 'GET' && p === '/api/factory/pool') {
      const entries = store.searchPool({
        query: url.searchParams.get('q') || '',
        status: url.searchParams.get('status') || '',
        scope: url.searchParams.get('scope') || '',
        limit: Number(url.searchParams.get('limit')) || 0,
      });
      sendJson(res, 200, { entries });
      return;
    }

    if (method === 'POST' && p === '/api/factory/pool') {
      const body = await readJson(req);
      const entry = store.postEntry({
        ...body,
        author: { agentId: 'operator', role: 'human', provider: 'human' },
      });
      sendJson(res, 201, { entry });
      return;
    }

    const poolVerify = p.match(/^\/api\/factory\/pool\/([^/]+)\/verify$/);
    if (method === 'POST' && poolVerify) {
      const body = await readJson(req);
      const entry = store.verifyEntry({
        id: poolVerify[1],
        evidence: body.evidence || 'Verified by human operator in UI',
        reviewer: { role: 'human', agentId: 'operator' },
      });
      sendJson(res, 200, { entry });
      return;
    }

    if (method === 'GET' && p === '/api/factory/workhorse-log') {
      let text = '';
      if (workhorseLogPath && fs.existsSync(workhorseLogPath)) {
        text = fs.readFileSync(workhorseLogPath, 'utf8');
      }
      sendJson(res, 200, { text });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  }

  async function start({ port = 3847, host = '127.0.0.1' } = {}) {
    if (server) return { port: boundPort, url: `http://${host}:${boundPort}` };
    // Bring back saved runs and clear out what dead runs left behind. A failure
    // here must not stop the app from starting.
    try { await restoreRuns(); } catch (err) { console.error('Could not restore factory runs:', err.message); }
    server = http.createServer((req, res) => {
      handleRequest(req, res).catch(err => {
        if (!res.headersSent) sendJson(res, 500, { error: err.message });
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.off('error', reject); resolve(); });
    });
    boundPort = server.address().port;
    boundHost = String(host).toLowerCase();
    return { port: boundPort, url: `http://${host}:${boundPort}` };
  }

  async function close() {
    const all = [...councils.values(), ...factoryRuns.values()];
    for (const r of all) { r.controller?.abort(); r.council?.stop(); }
    // Let aborted runs finish their git cleanup before the store closes and the
    // folders go away, but never hang shutdown on a stuck CLI.
    const pending = all.map(r => r.done || r.council?.idle).filter(Boolean);
    if (pending.length) {
      let timer;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise(resolve => { timer = setTimeout(resolve, 15000); }),
      ]);
      clearTimeout(timer);
    }
    for (const r of all) {
      for (const client of r.sseClients) { try { client.end(); } catch {} }
      r.sseClients.clear();
    }
    await mcp.stop();
    if (server) {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
      server = null;
      boundPort = 0;
    }
    store.close();
  }

  return { start, close, store, mcp, reportBoard };
}

module.exports = { createAppServer };
