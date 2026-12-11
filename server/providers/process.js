'use strict';
// Starting a provider CLI, reading its one-JSON-object-per-line output, and
// stopping it (with all its child processes) on timeout or cancel.
// killTree is ported from wow-ai/bridge/agents.js (MIT). See THIRD_PARTY_NOTICES.md.

const { spawn } = require('child_process');

function killTree(child) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const fallback = () => { try { child.kill(); } catch {} };
  if (process.platform === 'win32') {
    let helper;
    try { helper = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); }
    catch { fallback(); return; }
    helper.once('error', fallback);
    helper.once('close', code => { if (code !== 0) fallback(); });
    return;
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { fallback(); }
}

// Runs a CLI and feeds each JSON line on stdout to onEvent. If onEvent returns
// true, the turn is finished: the CLI gets `graceMs` to exit on its own (so it
// can save its session) before it is stopped.
function runJsonLines({ file, args, cwd, env, stdin, timeoutMs, graceMs = 10000, signal, onEvent }) {
  if (signal?.aborted) return Promise.resolve({ code: -1, timedOut: false, cancelled: true, stderr: '' });
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(file, args, {
        cwd, env, windowsHide: true, detached: process.platform !== 'win32',
        stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ code: -1, stderr: '', launchError: e.message });
      return;
    }
    let buffer = '', stderr = '', settled = false, timedOut = false, cancelled = false, stopTimer = null, forceTimer = null;
    const kill = () => killTree(child);
    const finish = result => {
      if (settled) return;
      settled = true;
      for (const t of [timer, stopTimer, forceTimer]) if (t) clearTimeout(t);
      signal?.removeEventListener?.('abort', abort);
      process.removeListener('exit', kill);
      resolve({ timedOut, cancelled, stderr, ...result });
    };
    // If the process tree won't close after being killed, stop waiting for it.
    const stop = () => { kill(); forceTimer ??= setTimeout(() => finish({ code: null }), 5000); };
    // No time limit unless the caller asks for one: a turn runs until the CLI
    // finishes or is stopped.
    const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => { timedOut = true; stop(); }, timeoutMs)
      : null;
    const abort = () => { cancelled = true; stop(); };
    if (signal) { if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true }); }
    process.once('exit', kill);

    const handle = line => {
      line = line.trim();
      if (!line) return;
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (!ev || typeof ev !== 'object') return;
      let doneNow = false;
      try { doneNow = onEvent(ev) === true; } catch {}
      if (doneNow && !stopTimer) stopTimer = setTimeout(stop, graceMs);
    };

    child.on('error', e => finish({ code: -1, launchError: e.message }));
    child.stderr.setEncoding('utf8').on('data', s => { stderr += s; });
    child.stdout.setEncoding('utf8').on('data', s => {
      buffer += s;
      let n;
      while ((n = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, n);
        buffer = buffer.slice(n + 1);
        handle(line);
      }
    });
    child.on('close', code => { handle(buffer); finish({ code }); });
    if (stdin !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
    }
  });
}

module.exports = { killTree, runJsonLines };
