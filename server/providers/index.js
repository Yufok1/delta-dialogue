'use strict';
// One way to talk to every provider CLI.
//
//   runTurn({ provider, model, persona, prompt, session, cwd })
//     -> { ok, kind, text, session, ms }
//
// kind is 'ok', 'auth' (sign in again), 'missing' (CLI not installed),
// 'blocked', 'timeout', 'cancelled' or 'error'. Pass the returned session back
// in on the next turn to continue the same conversation.

const fs = require('fs');
const { spawn } = require('child_process');
const { resolveCommand } = require('./resolve');
const { runJsonLines, killTree } = require('./process');
const { AUTH_RE, isBlockedModel, isValidEffort, stripAnsi } = require('./common');
const { TALK_WORKSPACE } = require('./workspace');
const { rememberKiloModels } = require('../factory/router');

const PROVIDERS = {
  claude: require('./claude'),
  codex: require('./codex'),
  kilo: require('./kilo'),
  agy: require('./agy'),
};

// 0 = no time limit: a turn runs until the CLI finishes or you click Stop.
const DEFAULT_TIMEOUT = 0;
// Outside the project, so a CLI never loads this repo's AGENTS.md (see workspace.js).
const DEFAULT_CWD = TALK_WORKSPACE;

function spec(id) {
  const s = PROVIDERS[id];
  if (!s) throw Error(`Unknown provider "${id}". Known: ${Object.keys(PROVIDERS).join(', ')}`);
  return s;
}

// Everything the CLI wrote to stderr, without colour codes or blank lines.
function stderrText(stderr) {
  return stripAnsi(stderr).split(/\r?\n/).map(l => l.trimEnd()).filter(l => l.trim()).join('\n');
}

// Live text and thinking arrive as the whole text so far, often many times a
// second. Passing on at most one copy per LIVE_MS (always the newest, and the
// first at once) keeps the page live without resending the same growing text
// for every word. Nothing is lost: the last copy is always sent before the
// turn ends, and the finished reply comes separately.
const LIVE_MS = 200;
function latestOnly(fn, ms = LIVE_MS) {
  let value, waiting = false, timer = null, sentAt = 0;
  const send = () => {
    timer = null;
    if (!waiting) return;
    waiting = false;
    sentAt = Date.now();
    fn(value);
  };
  return {
    push(v) {
      if (!fn) return;
      value = v;
      waiting = true;
      const wait = ms - (Date.now() - sentAt);
      if (wait <= 0) { if (timer) clearTimeout(timer); send(); }
      else if (!timer) timer = setTimeout(send, wait);
    },
    flush() { if (timer) clearTimeout(timer); send(); },
  };
}

// onText(text): the reply so far. onThinking(text): the model's visible
// reasoning so far, where the CLI shows it. onActivity(step): each step it
// takes (a web search, a page, a file), once, as it happens. onNote(note):
// warnings from the CLI.
async function runTurn({ provider, model, effort = '', persona, prompt, session, cwd = DEFAULT_CWD, folder = '', mode = 'talk', mcpConfigPath, mcpConfig, extraEnv, timeoutMs = DEFAULT_TIMEOUT, signal, onText, onNote, onThinking, onActivity, resolveOverride }) {
  const s = spec(provider);
  const started = Date.now();
  const reply = (kind, text, extra = {}) => ({ ok: kind === 'ok', kind, text, session: session || '', ms: Date.now() - started, ...extra });
  if (model && isBlockedModel(model)) return reply('blocked', 'OpenRouter models are blocked in Delta Dialogue.');
  if (effort && !isValidEffort(effort)) return reply('blocked', `"${effort}" is not a thinking level.`);
  const cmd = resolveCommand(s, resolveOverride);
  if (!cmd.found) return reply('missing', `${s.name} CLI was not found. ${cmd.note || s.install}`);
  fs.mkdirSync(cwd, { recursive: true });

  const ctx = { model, effort, session, persona, prompt, cwd, folder, mode, mcpConfigPath, mcpConfig, timeoutMs };
  const env = s.env({ ...process.env, ...(extraEnv || {}) }, ctx);
  // A provider may need to ask its CLI something first (Codex: which MCP
  // servers to switch off).
  if (s.prepare) {
    const prep = await s.prepare({ cmd, env, ctx, captureOutput, signal });
    if (signal?.aborted) return reply('cancelled', 'Cancelled.');
    if (prep.error) return reply('error', prep.error);
    Object.assign(ctx, prep.ctx || {});
  }
  let args;
  try { args = s.args(ctx); } catch (e) { return reply('blocked', e.message); }
  const input = s.input(ctx);
  const parser = s.parser();
  let text = '', thinking = '', done = null, sessionId = session || '';
  const liveText = latestOnly(onText);
  const liveThinking = latestOnly(onThinking);

  const run = await runJsonLines({
    file: cmd.file, args: [...cmd.args, ...args], cwd, env, stdin: input.stdin, timeoutMs, signal,
    onEvent(ev) {
      const out = parser.feed(ev) || {};
      if (out.session) sessionId = out.session;
      if (out.note) onNote?.(out.note);
      if (out.thinking !== undefined && out.thinking !== thinking) { thinking = out.thinking; liveThinking.push(thinking); }
      if (Array.isArray(out.activity)) for (const step of out.activity) onActivity?.(step);
      if (out.text !== undefined && out.text !== text) { text = out.text; liveText.push(text); }
      if (out.done && !done) { done = out.done; return true; }
      return false;
    },
  });
  liveThinking.flush();
  liveText.flush();

  const result = (kind, body) => ({ ...reply(kind, body), session: sessionId });
  if (run.launchError && /ENAMETOOLONG/.test(run.launchError)) {
    const size = [cmd.file, ...cmd.args, ...args].reduce((n, a) => n + String(a).length, 0);
    return result('error', `${s.name} was not started: Windows refused its command line as too long (${run.launchError}). The program path and arguments add up to ${size} characters. Nothing was sent and nothing was cut.`);
  }
  if (run.launchError) return result('error', `${s.name} could not start: ${run.launchError}`);
  if (done) {
    if (!done.error) {
      if (s.id === 'agy' && !done.text && /denied|permission/i.test(run.stderr)) {
        const notice = stderrText(run.stderr);
        onNote?.(notice);
        return result('error', notice);
      }
      return result('ok', done.text);
    }
    const said = stderrText(run.stderr);
    const failText = said && !done.text.includes(said) ? `${done.text}\n\n${s.name} said:\n${said}`.trim() : done.text;
    return result(AUTH_RE.test(done.text + '\n' + run.stderr) ? 'auth' : 'error', failText);
  }
  if (run.cancelled) return result('cancelled', text || 'Cancelled.');
  if (run.timedOut) return result('timeout', text || `${s.name} did not answer within ${Math.round(timeoutMs / 1000)}s.`);
  const errText = stderrText(run.stderr);
  if (AUTH_RE.test(errText)) return result('auth', `${s.name} needs you to sign in again.\n${errText}`);
  return result('error', errText || `${s.name} exited (code ${run.code}) without a reply.`);
}

// Is the CLI installed, and (where the CLI can say so cheaply) signed in?
// Only exit codes are read: account details are never captured.
function status(id) {
  const s = spec(id);
  const cmd = resolveCommand(s);
  const base = { id, name: s.name, installed: cmd.found, signedIn: 'unknown', canSignIn: Array.isArray(s.signInArgs) };
  if (!cmd.found || !s.statusArgs) return Promise.resolve(base);
  return new Promise(resolve => {
    const env = s.id === 'claude' ? s.env({ ...process.env }) : process.env;
    const child = spawn(cmd.file, [...cmd.args, ...s.statusArgs], { env, windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(base); }, 20000);
    child.on('error', () => { clearTimeout(timer); resolve(base); });
    child.on('close', code => { clearTimeout(timer); resolve({ ...base, signedIn: code === 0 ? 'yes' : 'no' }); });
  });
}

// The models a provider's CLI offers, for the model pickers in the UI:
//   -> { provider, models: [{ id, label, free }], note }
// Claude's names are fixed, Codex's come from its own cache file, and agy and
// Kilo are asked (`agy models`, `kilo models kilo`). Lists are cached for 10
// minutes. OpenRouter IDs are never returned. An empty list still lets the
// user type any model ID.
const MODELS_TTL = 10 * 60 * 1000;
const modelsCache = new Map();

// timeoutMs: a number (0 or none = no limit), or { timeoutMs, signal }.
function captureOutput(file, args, env, opts = {}) {
  const { timeoutMs = 0, signal } = typeof opts === 'number' ? { timeoutMs: opts } : opts;
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(file, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: e.message });
      return;
    }
    const out = [], err = [];
    const timer = timeoutMs > 0 ? setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs) : null;
    const onAbort = () => { try { killTree(child); } catch {} };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => err.push(d));
    const cleanup = () => { if (timer) clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); };
    child.on('error', e => { cleanup(); resolve({ code: -1, stdout: '', stderr: e.message }); });
    child.on('close', code => {
      cleanup();
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

async function fetchModels(s, { refresh = false } = {}) {
  if (s.staticModels) return { models: s.staticModels.map(m => ({ free: false, ...m })), note: '' };
  if (s.readModels) {
    try {
      return { models: s.readModels(), note: '' };
    } catch {
      return { models: [], note: `${s.name} has no saved model list yet; run it once, or type a model ID.` };
    }
  }
  if (!s.modelsArgs) return { models: [], note: `Type a ${s.name} model ID, or leave it blank for the default.` };
  const cmd = resolveCommand(s);
  if (!cmd.found) return { models: [], note: `${s.name} CLI was not found.` };
  const env = s.env({ ...process.env }, { mode: 'talk' });
  const listArgs = refresh && s.modelsRefreshArgs ? s.modelsRefreshArgs : s.modelsArgs;
  const run = await captureOutput(cmd.file, [...cmd.args, ...listArgs], env, 120000);
  const models = s.parseModels(run.stdout);
  if (!models.length) {
    return { models, note: `${s.name} did not list any models${run.code ? ` (exit ${run.code})` : ''}. ${stderrText(run.stderr)}`.trim() };
  }
  return { models, note: '' };
}

// The last list each provider returned, kept so that a failed refresh can
// still show it (marked as old) instead of nothing.
const lastGoodModels = new Map();

async function listModels(id, { refresh = false } = {}) {
  const s = spec(id);
  const hit = modelsCache.get(id);
  if (!refresh && hit && Date.now() - hit.at < MODELS_TTL) return hit.value;
  const pending = fetchModels(s, { refresh }).catch(e => ({ models: [], note: `Could not list ${s.name} models: ${e.message}` })).then(r => {
    // efforts: the thinking levels for the default model or a typed ID.
    const value = { provider: id, models: r.models.filter(m => m && m.id && !isBlockedModel(m.id)), efforts: s.efforts || [], note: r.note, fetchedAt: new Date().toISOString() };
    if (value.models.length) {
      modelsCache.set(id, { at: Date.now(), value });
      lastGoodModels.set(id, value);
      // The factory keeps free and prompt-training models off private repos.
      if (id === 'kilo') rememberKiloModels(value.models);
      return value;
    }
    // Failures are not cached, so the next request tries again.
    modelsCache.delete(id);
    const prev = lastGoodModels.get(id);
    if (prev) {
      return { ...prev, stale: true, note: `Could not refresh the ${s.name} list just now, so this is the list from ${prev.fetchedAt}. ${value.note || ''}`.trim() };
    }
    return value;
  });
  modelsCache.set(id, { at: Date.now(), value: pending });
  return pending;
}

// Opens the provider's own sign-in in a new terminal window on this computer.
// The CLI handles the login (usually in the browser, where Google sign-in is
// offered if that provider supports it); Delta Dialogue never sees credentials.
function openSignIn(id) {
  const s = spec(id);
  const cmd = resolveCommand(s);
  if (!cmd.found) return { ok: false, message: `${s.name} CLI is not installed. ${s.install}` };
  const env = { ...process.env };
  delete env.CLAUDECODE;
  const argv = [cmd.file, ...cmd.args, ...s.signInArgs];
  try {
    if (process.platform === 'win32') {
      // `start` gives the CLI its own console window so its prompts are visible.
      const quoted = argv.map(a => `"${String(a).replace(/"/g, '')}"`).join(' ');
      // Wrapped in one more pair of quotes, which cmd /s strips (as Node's shell mode does).
      const child = spawn('cmd.exe', ['/d', '/s', '/c', `"start "Delta Dialogue - ${s.name} sign-in" ${quoted}"`],
        { env, cwd: require('os').homedir(), windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore', detached: true });
      child.unref();
    } else {
      return { ok: false, message: `Run this in a terminal: ${argv.join(' ')}` };
    }
  } catch (e) {
    return { ok: false, message: `Could not open the ${s.name} sign-in window: ${e.message}` };
  }
  return { ok: true, message: `${s.name} sign-in opened in a new window. Finish there, then test the connection.` };
}

module.exports = { PROVIDERS, runTurn, status, openSignIn, listModels, DEFAULT_TIMEOUT, latestOnly, LIVE_MS };
