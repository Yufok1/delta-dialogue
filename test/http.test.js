'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createAppServer } = require('../server/http');

function initRepo(dir) {
  const run = args => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  };
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'val.js'), 'exports.val = () => 1;\n');
  run(['init', '-b', 'main']);
  run(['config', 'user.name', 'Test']);
  run(['config', 'user.email', 'test@local']);
  run(['add', '-A']);
  run(['commit', '-m', 'init']);
}

async function waitFor(fn, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise(r => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for condition');
}

test('http server: serves static UI, blocks OpenRouter, runs council + commands + report board, and drives factory merge gate', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-http-'));
  const factoryDir = path.join(root, 'factory');
  const reportsDir = path.join(root, 'reports');
  const councilsDir = path.join(root, 'councils');
  const sourceRepo = path.join(root, 'source');
  const workhorseLog = path.join(root, 'live.log');
  fs.mkdirSync(sourceRepo);
  initRepo(sourceRepo);
  fs.writeFileSync(workhorseLog, 'workhorse line 1\nworkhorse line 2\n');

  const seenModels = [];
  const fakeRunTurn = async ({ provider, model, effort, cwd, prompt, persona }) => {
    seenModels.push(`${provider}/${model || ''}${effort ? `@${effort}` : ''}`);
    // Factory turns
    if (prompt.includes('Milestone v0.1 Planner')) {
      return {
        ok: true,
        kind: 'ok',
        ms: 2,
        text: JSON.stringify({
          status: 'OK',
          tasks: [{ id: 't1', title: 'Update val', outcome: 'val returns 7', ownedGlobs: ['src/val.js'], readOnlyGlobs: [], constraints: [] }],
        }),
      };
    }
    if (prompt.includes('Coding goal:')) {
      fs.writeFileSync(path.join(cwd, 'src', 'val.js'), 'exports.val = () => 7;\n');
      return { ok: true, kind: 'ok', ms: 2, text: 'updated val' };
    }
    if (prompt.includes('blind independent code Reviewer')) {
      return { ok: true, kind: 'ok', ms: 2, text: JSON.stringify({ summary: 'Looks solid', findings: [] }) };
    }
    // Council turns
    return {
      ok: true,
      kind: 'ok',
      ms: 2,
      session: `s-${provider}`,
      text: `${provider} spoke (${persona ? 'self' : 'plain'})`,
    };
  };

  const appOptions = {
    factoryDir,
    reportsDir,
    councilsDir,
    workhorseLogPath: workhorseLog,
    runTurn: fakeRunTurn,
    statusFn: async id => ({ id, name: id, installed: true, signedIn: 'yes', canSignIn: false }),
    openSignInFn: id => ({ ok: true, message: `sign-in ${id}` }),
    listModelsFn: async id => ({ provider: id, models: [{ id: `${id}-model-1`, label: 'One', free: false }], note: '' }),
  };
  let app = createAppServer(appOptions);
  let { url } = await app.start({ port: 0 });
  try {
    // 1. Static assets & traversal block
    const html = await fetch(`${url}/`).then(r => r.text());
    assert.match(html, /Delta Dialogue/);
    const traversal = await fetch(`${url}/..%2Fpackage.json`);
    assert.strictEqual(traversal.status, 403);

    // 1b. Other websites cannot drive the API (CSRF / DNS rebinding).
    const port = new URL(url).port;
    const evilRun = JSON.stringify({ goal: 'x', sourceRepo, verifyCmd: 'calc.exe' });
    const crossSite = await fetch(`${url}/api/factory/runs`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: evilRun });
    assert.strictEqual(crossSite.status, 403);
    const simplePost = await fetch(`${url}/api/factory/runs`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: evilRun });
    assert.strictEqual(simplePost.status, 403);
    const rebound = await new Promise((resolve, reject) => {
      require('http').get({ host: '127.0.0.1', port, path: '/api/factory/runs', headers: { host: `evil.example:${port}` } }, r => { r.resume(); resolve(r.statusCode); }).on('error', reject);
    });
    assert.strictEqual(rebound, 403);
    assert.strictEqual((await fetch(`${url}/api/factory/runs`).then(r => r.json())).runs.length, 0);

    // 1c. Model lists for the pickers.
    const models = await fetch(`${url}/api/models?provider=kilo`).then(r => r.json());
    assert.strictEqual(models.models[0].id, 'kilo-model-1');
    assert.strictEqual((await fetch(`${url}/api/models?provider=nope`)).status, 400);

    // 2. Status & workhorse log
    const st = await fetch(`${url}/api/status`).then(r => r.json());
    assert.strictEqual(st.providers.length, 4);
    const wh = await fetch(`${url}/api/factory/workhorse-log`).then(r => r.json());
    assert.match(wh.text, /workhorse line 2/);

    // 3. OpenRouter blocked on council & factory APIs
    const badCouncil = await fetch(`${url}/api/councils`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ members: [{ id: 'x', provider: 'kilo', model: 'openrouter/free' }], topic: 'hi', rounds: 1 }),
    });
    assert.strictEqual(badCouncil.status, 400);

    const badFactory = await fetch(`${url}/api/factory/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: 'x', sourceRepo, privacyTier: 'private', builders: [{ id: 'b', provider: 'kilo', model: 'kilo/gemma:free' }] }),
    });
    assert.strictEqual(badFactory.status, 400);

    // 4. Council run + command + report board
    const createdC = await fetch(`${url}/api/councils`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        members: [
          { id: 'c1', provider: 'claude', personaMode: 'self', effort: 'high' },
          { id: 'a1', provider: 'agy', personaMode: 'self' },
        ],
        topic: 'How should we test?',
        rounds: 1,
      }),
    }).then(r => r.json());

    const doneC = await waitFor(async () => {
      const c = await fetch(`${url}/api/councils/${createdC.id}`).then(r => r.json());
      return c.status === 'done' ? c : null;
    });
    assert.strictEqual(doneC.transcript.length, 2);
    assert.deepStrictEqual(doneC.transcript.map(t => t.provider), ['claude', 'agy']);
    assert.ok(seenModels.includes('claude/@high'), seenModels.join());
    assert.strictEqual(doneC.transcript[0].effort, 'high');
    assert.strictEqual(doneC.folder, '');

    // An agy model that sets its own level can't be given another one.
    const clash = await fetch(`${url}/api/councils`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ members: [{ id: 'g1', provider: 'agy', model: 'gemini-4-hydrogen-xhigh', effort: 'max' }], topic: 't' }) });
    assert.strictEqual(clash.status, 400);
    assert.match((await clash.json()).error, /Seat "g1": .*already sets thinking to xhigh/);

    // A council can be given a folder to read; bad folders are refused.
    for (const [folder, msg] of [['relative\\dir', /full path/], [path.join(root, 'nope'), /not found/], [workhorseLog, /not a folder/]]) {
      const r = await fetch(`${url}/api/councils`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ members: [{ provider: 'claude' }], topic: 't', folder }) });
      assert.strictEqual(r.status, 400, folder);
      assert.match((await r.json()).error, msg);
    }
    const withFolder = await fetch(`${url}/api/councils`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ members: [{ id: 'f1', provider: 'claude' }], topic: 'Explore', rounds: 1, folder: sourceRepo }) }).then(r => r.json());
    const doneF = await waitFor(async () => {
      const c = await fetch(`${url}/api/councils/${withFolder.id}`).then(r => r.json());
      return c.status === 'done' ? c : null;
    });
    assert.strictEqual(doneF.folder, sourceRepo);
    assert.match(fs.readFileSync(path.join(councilsDir, `${withFolder.id}.jsonl`), 'utf8'), /"folder":/);
    const badEffort = await fetch(`${url}/api/councils`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ members: [{ id: 'x', provider: 'claude', effort: 'high --dangerously' }], topic: 't', rounds: 1 }),
    });
    assert.strictEqual(badEffort.status, 400);

    // Every council is logged as it happens, and listed with its seats.
    const logLines = fs.readFileSync(path.join(councilsDir, `${createdC.id}.jsonl`), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.strictEqual(logLines[0].type, 'council_started');
    assert.ok(!logLines[0].workspace.toLowerCase().startsWith(path.resolve(__dirname, '..').toLowerCase()));
    assert.deepStrictEqual(logLines.filter(l => l.type === 'turn_done').map(l => l.member), ['c1', 'a1']);
    assert.ok(!logLines.some(l => l.type === 'text'));
    const listed = await fetch(`${url}/api/councils`).then(r => r.json());
    // Newest first: the folder council was started last.
    assert.strictEqual(listed.councils[0].id, withFolder.id);
    assert.strictEqual(listed.councils[0].folder, sourceRepo);
    assert.strictEqual(listed.councils.find(c => c.id === createdC.id).replies, 2);
    const badSeat = await fetch(`${url}/api/councils`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ members: [{ id: 'x', provider: 'nope' }], topic: 't', rounds: 1 }),
    });
    assert.strictEqual(badSeat.status, 400);

    const cmdRes = await fetch(`${url}/api/councils/${createdC.id}/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'REFRAME: Keep it simple' }),
    }).then(r => r.json());
    assert.strictEqual(cmdRes.name, 'REFRAME');

    await fetch(`${url}/api/report/add`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ heading: 'Conclusion', author: 'c1', round: 1, content: 'Keep tests fast.' }),
    });
    const board = await fetch(`${url}/api/report`).then(r => r.json());
    assert.strictEqual(board.sections.length, 1);

    // 5. Coding Factory v0.1 run -> awaiting_approval -> approve squash-merge -> audit & pool populated
    const createdF = await fetch(`${url}/api/factory/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        goal: 'Return 7 from val()',
        sourceRepo,
        privacyTier: 'private',
        verifyCmd: 'node -e "require(\'./src/val\').val()===7||process.exit(1)"',
        builders: [{ id: 'b1', provider: 'agy', model: 'gemini-4-hydrogen-high' }],
        reviewer: { provider: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh' },
      }),
    }).then(r => r.json());

    // A factory run makes dozens of git calls (~0.25s each on Windows), and the
    // test runner runs files in parallel, so allow well over the ~7s it needs alone.
    const awaiting = await waitFor(async () => {
      const r = await fetch(`${url}/api/factory/runs/${createdF.runId}`).then(r => r.json());
      if (['error', 'blocked', 'gate_failed', 'planner_failed', 'planner_invalid'].includes(r.status)) {
        throw new Error(`Factory run ended early: ${r.status}: ${r.reason}`);
      }
      return r.status === 'awaiting_approval' ? r : null;
    }, 90000);
    assert.ok(awaiting.candidate.diff.includes('=> 7'));
    // The models picked in the form reach the agents and are shown on the run.
    assert.ok(seenModels.includes('agy/gemini-4-hydrogen-high'), seenModels.join());
    assert.ok(seenModels.includes('codex/gpt-6.2-sol@xhigh'), seenModels.join());
    assert.strictEqual(awaiting.seats.builders[0].model, 'gemini-4-hydrogen-high');

    // Source repo untouched before approve
    assert.match(fs.readFileSync(path.join(sourceRepo, 'src', 'val.js'), 'utf8'), /=> 1;/);

    // 5b. The server restarts while the run awaits approval. The run comes back
    // and can still be approved, and what a dead run left behind is swept away.
    const [cloneDir] = fs.readdirSync(path.join(factoryDir, 'repos'));
    const cloneRepo = path.join(factoryDir, 'repos', cloneDir);
    const deadWt = path.join(factoryDir, 'worktrees', 'run-dead-t1');
    spawnSync('git', ['worktree', 'add', '-b', 'factory/run-dead-t1', deadWt, 'HEAD'], { cwd: cloneRepo, windowsHide: true });
    assert.ok(fs.existsSync(deadWt));
    await app.close();
    app = createAppServer(appOptions);
    ({ url } = await app.start({ port: 0 }));
    assert.ok(!fs.existsSync(deadWt));
    const branchList = spawnSync('git', ['branch', '--list', 'factory/*', 'candidate/*'], { cwd: cloneRepo, encoding: 'utf8', windowsHide: true }).stdout;
    assert.doesNotMatch(branchList, /run-dead/);
    assert.match(branchList, /candidate\//);
    const restored = await fetch(`${url}/api/factory/runs/${createdF.runId}`).then(r => r.json());
    // The council from before the restart reopens from its log.
    const pastC = await fetch(`${url}/api/councils/${createdC.id}`).then(r => r.json());
    assert.strictEqual(pastC.live, false);
    assert.strictEqual(pastC.status, 'done');
    assert.strictEqual(pastC.topic, 'How should we test?');
    assert.deepStrictEqual(pastC.transcript.map(t => t.text), ['claude spoke (self)', 'agy spoke (self)']);
    assert.strictEqual((await fetch(`${url}/api/councils/c-../x`)).status, 404);
    assert.strictEqual(restored.status, 'awaiting_approval');
    assert.ok(restored.candidate.diff.includes('=> 7'));

    const mergeRes = await fetch(`${url}/api/factory/runs/${createdF.runId}/merge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', commitMessage: 'feat: val returns 7' }),
    }).then(r => r.json());
    assert.strictEqual(mergeRes.status, 'merged');
    assert.match(fs.readFileSync(path.join(sourceRepo, 'src', 'val.js'), 'utf8'), /=> 7;/);

    const audit = await fetch(`${url}/api/factory/audit?runId=${createdF.runId}`).then(r => r.json());
    assert.ok(audit.items.length >= 4);
    const pool = await fetch(`${url}/api/factory/pool?q=val`).then(r => r.json());
    assert.strictEqual(pool.entries.length, 1);
    assert.strictEqual(pool.entries[0].status, 'verified');
  } finally {
    await app.close();
    // Windows can hold a just-exited process's folder briefly; retry, and never
    // let cleanup hide the real failure.
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  }
});

test('http council chat: talk to seats before, during and after a discussion, and pick it up after a restart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-chat-'));
  const calls = [];
  const runTurn = async ({ provider, prompt, session }) => {
    calls.push({ provider, prompt, session });
    return { ok: true, kind: 'ok', ms: 1, session: `s-${provider}`, text: `${provider} reply ${calls.length}` };
  };
  const appOptions = {
    factoryDir: path.join(root, 'factory'),
    reportsDir: path.join(root, 'reports'),
    councilsDir: path.join(root, 'councils'),
    workhorseLogPath: path.join(root, 'live.log'),
    runTurn,
    statusFn: async id => ({ id, name: id, installed: true, signedIn: 'yes', canSignIn: false }),
    listModelsFn: async id => ({ provider: id, models: [], note: '' }),
  };
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let app = createAppServer(appOptions);
  let { url } = await app.start({ port: 0 });
  try {
    const members = [{ id: 'c1', provider: 'claude' }, { id: 'x1', provider: 'codex' }];
    // Seats set up with no topic and no discussion yet.
    const made = await post(`${url}/api/councils`, { members, start: false });
    assert.strictEqual(made.status, 201);
    const { id, status } = await made.json();
    assert.strictEqual(status, 'idle');
    const get = () => fetch(`${url}/api/councils/${id}`).then(r => r.json());

    // Plain words are a message, not a refused command.
    const sent = await post(`${url}/api/councils/${id}/message`, { text: 'Hi both, how would you split this work?' });
    assert.strictEqual(sent.status, 202);
    const afterChat = await waitFor(async () => { const c = await get(); return c.status === 'idle' && c.transcript.length === 2 ? c : null; });
    assert.deepStrictEqual(afterChat.transcript.map(t => [t.member, t.chatRound]), [['c1', 1], ['x1', 1]]);
    assert.strictEqual(afterChat.turns[0].type, 'user_message');
    assert.match(calls[1].prompt, /how would you split this work\?[\s\S]*\[c1\]: claude reply 1/);

    // A command still works when written as one, and shows what was typed.
    const cmd = await post(`${url}/api/councils/${id}/message`, { text: 'NODE: storage' }).then(r => r.json());
    assert.strictEqual(cmd.name, 'NODE');
    assert.strictEqual(cmd.input, 'NODE: storage');
    const unknown = await post(`${url}/api/councils/${id}/message`, { text: '@nobody hi' });
    assert.strictEqual(unknown.status, 400);
    assert.match((await unknown.json()).error, /No seat is named "nobody"\. Seats: c1, x1\./);

    // Starting the discussion keeps the conversation and the sessions.
    const started = await post(`${url}/api/councils/${id}/start`, { topic: 'Plan the storage layer', rounds: 1 });
    assert.strictEqual(started.status, 200);
    const afterRun = await waitFor(async () => { const c = await get(); return c.status === 'done' ? c : null; });
    assert.strictEqual(afterRun.ran, true);
    assert.deepStrictEqual(calls.slice(2).map(c => c.session), ['s-claude', 's-codex']);
    assert.match(calls[2].prompt, /Topic:\nPlan the storage layer/);

    // After the discussion: one seat by name.
    await post(`${url}/api/councils/${id}/message`, { text: '@x1 say more about that' });
    await waitFor(async () => { const c = await get(); return c.status === 'done' && c.transcript.length === 5 ? c : null; });
    assert.strictEqual(calls[4].provider, 'codex');
    assert.match(calls[4].prompt, /to x1\]: @x1 say more about that/);

    // After a restart the council answers again, from the same sessions.
    await app.close();
    app = createAppServer(appOptions);
    ({ url } = await app.start({ port: 0 }));
    const past = await get();
    assert.strictEqual(past.live, false);
    assert.strictEqual(past.status, 'done');
    assert.ok(past.turns.some(t => t.type === 'user_message'));
    assert.strictEqual(past.events, undefined);
    const again = await post(`${url}/api/councils/${id}/message`, { text: 'Any last thoughts?' });
    assert.strictEqual(again.status, 202);
    const revived = await waitFor(async () => { const c = await get(); return c.live && c.status === 'done' && c.transcript.length === 7 ? c : null; });
    assert.deepStrictEqual(calls.slice(5).map(c => c.session), ['s-claude', 's-codex']);
    // c1 had not heard x1's last answer; it hears it now, before the new message.
    assert.match(calls[5].prompt, /\[x1\]: codex reply 5[\s\S]*Any last thoughts\?/);
    assert.strictEqual(revived.topic, 'Plan the storage layer');
  } finally {
    await app.close();
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  }
});

test('http factory detect: suggests the install command a repo needs, from the lock file it commits', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-detect-'));
  const app = createAppServer({
    factoryDir: path.join(root, 'factory'),
    reportsDir: path.join(root, 'reports'),
    councilsDir: path.join(root, 'councils'),
    workhorseLogPath: path.join(root, 'live.log'),
    runTurn: async () => ({ ok: true, kind: 'ok', ms: 1, text: '' }),
  });
  const { url } = await app.start({ port: 0 });
  const make = (name, files) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), body);
    return dir;
  };
  const detect = dir => fetch(`${url}/api/factory/detect?repo=${encodeURIComponent(dir)}`).then(r => r.json());
  const withDeps = JSON.stringify({ scripts: { test: 'jest' }, devDependencies: { jest: '1' } });
  try {
    assert.strictEqual((await detect(make('npm', { 'package.json': withDeps, 'package-lock.json': '{}' }))).setupCmd, 'npm ci');
    assert.strictEqual((await detect(make('pnpm', { 'package.json': withDeps, 'pnpm-lock.yaml': '' }))).setupCmd, 'pnpm install --frozen-lockfile');
    assert.strictEqual((await detect(make('yarn1', { 'package.json': withDeps, 'yarn.lock': '' }))).setupCmd, 'yarn install --frozen-lockfile');
    assert.strictEqual((await detect(make('yarn4', { 'package.json': withDeps, 'yarn.lock': '', '.yarnrc.yml': '' }))).setupCmd, 'yarn install --immutable');
    assert.strictEqual((await detect(make('nolock', { 'package.json': withDeps }))).setupCmd, 'npm install --no-package-lock');
    // A repo with no dependencies needs no install.
    const bare = await detect(make('bare', { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) }));
    assert.strictEqual(bare.setupCmd, '');
    assert.strictEqual(bare.verifyCmd, 'npm test');
    assert.strictEqual((await detect(make('py', { 'pyproject.toml': '' }))).setupCmd, '');
    // A Lua test file name goes into the command only if it is a plain name.
    fs.mkdirSync(path.join(root, 'lua', 'tests'), { recursive: true });
    const lua = make('lua', { 'tests/a b;touch x.lua': '', 'tests/run.lua': '' });
    assert.strictEqual((await detect(lua)).verifyCmd, 'nvim --headless -u NONE -i NONE -n -l tests/run.lua');
  } finally {
    await app.close();
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  }
});

test('http factory run: a blank test command is looked up, and running with none needs "No tests"', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-notests-http-'));
  const sourceRepo = path.join(root, 'source');
  fs.mkdirSync(sourceRepo);
  initRepo(sourceRepo);
  const app = createAppServer({
    factoryDir: path.join(root, 'factory'),
    reportsDir: path.join(root, 'reports'),
    councilsDir: path.join(root, 'councils'),
    workhorseLogPath: path.join(root, 'live.log'),
    runTurn: async () => ({ ok: false, kind: 'error', ms: 1, text: 'not needed' }),
  });
  const { url } = await app.start({ port: 0 });
  const post = body => fetch(`${url}/api/factory/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const refused = await post({ goal: 'x', sourceRepo, verifyCmd: '' });
    assert.strictEqual(refused.status, 400);
    assert.match((await refused.json()).error, /No tests/);
    const started = await post({ goal: 'x', sourceRepo, verifyCmd: '', noTests: true });
    assert.strictEqual(started.status, 201);
    const { runId } = await started.json();
    const run = await waitFor(async () => {
      const r = await fetch(`${url}/api/factory/runs/${runId}`).then(res => res.json());
      return r.status !== 'running' ? r : null;
    }, 30000);
    assert.strictEqual(run.noTests, true);
    assert.strictEqual(run.verifyCmd, '');
  } finally {
    await app.close();
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  }
});

test('http factory retry: a failed run keeps the passing work, survives a restart, and retries only the failed task once', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-retry-http-'));
  const sourceRepo = path.join(root, 'source');
  fs.mkdirSync(path.join(sourceRepo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(sourceRepo, 'test'));
  fs.writeFileSync(path.join(sourceRepo, 'src', 'add.js'), 'exports.add = (a, b) => a - b;\n');
  fs.writeFileSync(path.join(sourceRepo, 'src', 'mul.js'), 'exports.mul = (a, b) => a + b;\n');
  fs.writeFileSync(path.join(sourceRepo, 'test', 'add.test.js'), 'require("assert").strictEqual(require("../src/add").add(2, 3), 5);\n');
  fs.writeFileSync(path.join(sourceRepo, 'test', 'mul.test.js'), 'require("assert").strictEqual(require("../src/mul").mul(2, 3), 6);\n');
  for (const args of [['init', '-b', 'main'], ['config', 'user.name', 'T'], ['config', 'user.email', 't@local'], ['add', '-A'], ['commit', '-m', 'base']]) {
    spawnSync('git', args, { cwd: sourceRepo, windowsHide: true });
  }
  let fixMul = false;
  const turns = [];
  const options = {
    factoryDir: path.join(root, 'factory'),
    reportsDir: path.join(root, 'reports'),
    councilsDir: path.join(root, 'councils'),
    workhorseLogPath: path.join(root, 'live.log'),
    runTurn: async ({ prompt, cwd }) => {
      if (prompt.includes('Milestone v0.1 Planner')) {
        turns.push('planner');
        return { ok: true, kind: 'ok', ms: 1, text: JSON.stringify({ status: 'OK', tasks: [
          { id: 't-add', title: 'Fix add', outcome: 'a + b', ownedGlobs: ['src/add.js'], verifyCmd: 'node test/add.test.js' },
          { id: 't-mul', title: 'Fix mul', outcome: 'a * b', ownedGlobs: ['src/mul.js'], verifyCmd: 'node test/mul.test.js' },
        ] }) };
      }
      if (prompt.includes('blind independent code Reviewer')) return { ok: true, kind: 'ok', ms: 1, text: JSON.stringify({ summary: 'fine', findings: [] }) };
      if (prompt.includes('[t-add]')) {
        turns.push('t-add');
        fs.writeFileSync(path.join(cwd, 'src', 'add.js'), 'exports.add = (a, b) => a + b;\n');
      } else {
        turns.push('t-mul');
        fs.writeFileSync(path.join(cwd, 'src', 'mul.js'), fixMul ? 'exports.mul = (a, b) => a * b;\n' : 'exports.mul = (a, b) => a * b + 1;\n');
      }
      return { ok: true, kind: 'ok', ms: 1, text: 'done' };
    },
  };
  let app = createAppServer(options);
  let { url } = await app.start({ port: 0 });
  const getRun = id => fetch(`${url}/api/factory/runs/${id}`).then(r => r.json());
  const settled = id => waitFor(async () => {
    const r = await getRun(id);
    return r.status !== 'running' ? r : null;
  }, 90000);
  try {
    const { runId } = await fetch(`${url}/api/factory/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: 'Fix add and mul', sourceRepo, verifyCmd: 'node test/add.test.js', builders: [{ provider: 'agy' }, { provider: 'codex' }], reviewer: { provider: 'claude' } }),
    }).then(r => r.json());
    const failed = await settled(runId);
    assert.notStrictEqual(failed.status, 'awaiting_approval');
    assert.deepStrictEqual(failed.retry, { kept: ['t-add'], tasks: ['t-add', 't-mul'] });

    // The kept work outlives a restart.
    await app.close();
    app = createAppServer(options);
    ({ url } = await app.start({ port: 0 }));
    assert.deepStrictEqual((await getRun(runId)).retry, { kept: ['t-add'], tasks: ['t-add', 't-mul'] });

    fixMul = true;
    turns.length = 0;
    const retryRes = await fetch(`${url}/api/factory/runs/${runId}/retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.strictEqual(retryRes.status, 201);
    const { runId: retryId } = await retryRes.json();
    const again = await fetch(`${url}/api/factory/runs/${runId}/retry`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.strictEqual(again.status, 409);
    assert.match((await again.json()).error, new RegExp(retryId));
    const old = await getRun(runId);
    assert.strictEqual(old.retry, null);
    assert.strictEqual(old.retriedBy, retryId);

    const done = await settled(retryId);
    assert.strictEqual(done.status, 'awaiting_approval', done.reason);
    assert.strictEqual(done.retryOf, runId);
    assert.deepStrictEqual(turns, ['t-mul']);
    assert.match(done.candidate.diff, /a \+ b/);
    assert.match(done.candidate.diff, /a \* b;/);
  } finally {
    await app.close();
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
  }
});
