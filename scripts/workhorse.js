'use strict';
// Hand a job to Antigravity (agy) and watch it live.
//
//   node scripts/workhorse.js --dir <folder> --prompt-file <file> [--edit]
//        [--add-dir <folder>]... [--model <id>] [--resume <conversation id>]
//        [--timeout <seconds>] [--watch]
//
// --timeout  optional limit for agy; the default 0 waits until the turn completes
//
// --dir     folder agy works in (its cwd); with --edit it may write files there
// --edit    allow file edits (accept-edits mode); without it, writes are denied
// --watch   open a separate cmd window that shows the live transcript
// Shell commands are always denied: on Windows 10 agy has no OS sandbox.
// Every run appends to data/workhorse/live.log and saves raw events to
// data/workhorse/runs/. Writes outside --dir are flagged in the summary.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'workhorse');
const LIVE = path.join(OUT, 'live.log');
const AGY = path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');

function parseArgs(argv) {
  const o = { addDirs: [], edit: false, watch: false, timeout: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i];
    if (a === '--dir') o.dir = path.resolve(v());
    else if (a === '--prompt-file') o.promptFile = v();
    else if (a === '--add-dir') o.addDirs.push(path.resolve(v()));
    else if (a === '--model') o.model = v();
    else if (a === '--resume') o.resume = v();
    else if (a === '--timeout') o.timeout = Number(v());
    else if (a === '--edit') o.edit = true;
    else if (a === '--watch') o.watch = true;
    else throw new Error(`unknown option ${a}`);
  }
  return o;
}

function openWatchWindow() {
  // A plain cmd window running PowerShell, following live.log.
  const ps = `$host.UI.RawUI.WindowTitle='Antigravity workhorse - live'; Get-Content -LiteralPath '${LIVE.replace(/'/g, "''")}' -Wait -Tail 40`;
  spawn('cmd.exe', ['/d', '/s', '/c', `start "Antigravity workhorse" powershell.exe -NoProfile -NoExit -Command "${ps}"`],
    { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o.dir || !o.promptFile) throw new Error('need --dir and --prompt-file');
  fs.mkdirSync(path.join(OUT, 'runs'), { recursive: true });
  if (!fs.existsSync(LIVE)) fs.writeFileSync(LIVE, '');
  if (o.watch) openWatchWindow();

  const prompt = fs.readFileSync(o.promptFile, 'utf8');
  const deny = ['command(*)'].concat(o.edit ? [] : ['write_file(*)']);
  // The task goes in on stdin, so it has no size limit (see server/providers/agy.js).
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
    '--print-timeout', `${o.timeout}s`, '--add-dir', o.dir,
    '--settings', JSON.stringify({ permissions: { deny } })];
  for (const d of o.addDirs) args.push('--add-dir', d);
  if (o.edit) args.push('--mode', 'accept-edits');
  if (o.model) args.push('--model', o.model);
  if (o.resume) args.push('--conversation', o.resume);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const raw = fs.createWriteStream(path.join(OUT, 'runs', `${stamp}.jsonl`));
  const live = fs.createWriteStream(LIVE, { flags: 'a' });
  const say = s => live.write(s + '\n');
  const t0 = Date.now();
  const secs = () => ((Date.now() - t0) / 1000).toFixed(0).padStart(4) + 's';

  say(`\n==================== ${new Date().toLocaleString()}  ${o.edit ? 'EDIT' : 'READ-ONLY'}  ${o.model || 'default model'}`);
  say(`folder: ${o.dir}`);
  say(`task:\n${prompt.trim().replace(/^/gm, '        ')}`);

  const child = spawn(AGY, args, { cwd: o.dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  child.stdin.end(`${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`);
  let buf = '', stderr = '', response = '', printed = 0, result = null, session = o.resume || '';
  const writes = new Set();
  const flush = (all) => { // stream agy's reply text into the live log line by line
    const cut = all ? response.length : response.lastIndexOf('\n') + 1;
    if (cut > printed) { say(response.slice(printed, cut).replace(/^/gm, '        agy: ').trimEnd()); printed = cut; }
  };

  child.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      raw.write(line + '\n');
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      const su = ev.step_update || {};
      if (ev.event === 'init' && ev.conversation_id) session = ev.conversation_id;
      if (su.step_type === 'agent_response' && su.text_delta) { response += su.text_delta; flush(false); }
      if (su.step_type === 'tool' && su.state === 'ACTIVE') {
        const p = su.tool_info?.parameters || {};
        const target = p.Path || p.path || p.AbsolutePath || p.DirectoryPath || p.Query || p.query || JSON.stringify(p);
        say(`${secs()}  ${su.tool_name}  ${target}`);
        if (/write|edit|replace|create/i.test(su.tool_name) && typeof target === 'string') writes.add(target);
      }
      if (ev.event === 'result') result = ev.result || {};
    }
  });
  child.stderr.on('data', d => { stderr += d; });
  child.on('close', code => {
    flush(true);
    const ok = result?.status === 'SUCCESS';
    const text = String(result?.response || response || '');
    const outside = [...writes].filter(w => !path.resolve(w).toLowerCase().startsWith(o.dir.toLowerCase() + path.sep));
    say(`${secs()}  ${ok ? 'DONE' : 'FAILED'} (${result?.status || 'exit ' + code})  tokens: ${result?.usage?.total_tokens ?? '?'}`);
    if (outside.length) say(`  !! wrote outside the folder: ${outside.join(', ')}`);
    live.end(); raw.end();
    console.log(JSON.stringify({
      ok, status: result?.status || `exit ${code}`, session, seconds: Math.round((Date.now() - t0) / 1000),
      tokens: result?.usage?.total_tokens, filesWritten: [...writes], writesOutsideDir: outside,
      response: text,
      stderr: ok ? undefined : stderr,
    }, null, 2));
    process.exitCode = ok && !outside.length ? 0 : 1;
  });
}

try { main(); } catch (e) { console.error(e.message); process.exitCode = 2; }
