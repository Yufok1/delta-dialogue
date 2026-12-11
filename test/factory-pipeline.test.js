'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createFactoryStore } = require('../server/factory/store');
const { createPoolMcpServer } = require('../server/factory/mcp');
const { runFactoryGoal, validateShellCommand, defaultRunCommand } = require('../server/factory/pipeline');

function createTestRepo(dir) {
  const run = args => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  };
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'add.js'), 'exports.add = (a, b) => a - b;\n');
  fs.writeFileSync(path.join(dir, 'src', 'mul.js'), 'exports.mul = (a, b) => a + b;\n');
  fs.writeFileSync(
    path.join(dir, 'test', 'math.test.js'),
    'const assert = require("assert");\nconst { add } = require("../src/add");\nconst { mul } = require("../src/mul");\nassert.strictEqual(add(2, 3), 5);\nassert.strictEqual(mul(2, 3), 6);\n'
  );
  run(['init', '-b', 'main']);
  run(['config', 'user.name', 'Test']);
  run(['config', 'user.email', 'test@local']);
  run(['add', '-A']);
  run(['commit', '-m', 'broken math baseline']);
}

test('pipeline: Milestone v0.1 end-to-end (planner -> 2 parallel builders w/ retry -> blind review -> human merge)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-pipe-'));
  const sourceRepo = path.join(root, 'source');
  const factoryDir = path.join(root, 'factory');
  fs.mkdirSync(sourceRepo);
  createTestRepo(sourceRepo);

  const store = createFactoryStore({ dir: factoryDir });
  const mcp = createPoolMcpServer({ store });
  const events = [];
  let agyAttempts = 0;
  let reviewerCwd = '';

  const fakeRunTurn = async ({ provider, cwd, prompt, extraEnv }) => {
    if (prompt.includes('Milestone v0.1 Planner')) {
      return {
        ok: true,
        kind: 'ok',
        session: 'plan-1',
        ms: 5,
        text: JSON.stringify({
          status: 'OK',
          tasks: [
            { id: 't-add', title: 'Fix add', outcome: 'add returns a + b', ownedGlobs: ['src/add.js'], readOnlyGlobs: ['test/**'], constraints: [{ id: 'C1', text: 'Keep exports.add signature' }], verifyCmd: 'node -e "require(\'./src/add\').add(2,3)===5||process.exit(1)"' },
            { id: 't-mul', title: 'Fix mul', outcome: 'mul returns a * b', ownedGlobs: ['src/mul.js'], readOnlyGlobs: ['test/**'], constraints: [{ id: 'C2', text: 'Keep exports.mul signature' }], verifyCmd: 'node -e "require(\'./src/mul\').mul(2,3)===6||process.exit(1)"' },
          ],
        }),
      };
    }

    if (provider === 'agy') {
      // Antigravity can't be limited to the pool server, so it gets no pool.
      assert.ok(!extraEnv.POOL_MCP_URL && !extraEnv.POOL_AGENT_TOKEN);
      assert.doesNotMatch(prompt, /delta_pool/);
      agyAttempts++;
      if (agyAttempts === 1) {
        // First attempt writes wrong formula so execution-feedback retry triggers.
        fs.writeFileSync(path.join(cwd, 'src', 'add.js'), 'exports.add = (a, b) => a + b + 1;\n');
        return { ok: true, kind: 'ok', session: 'agy-1', ms: 5, text: 'Tried add' };
      }
      fs.writeFileSync(path.join(cwd, 'src', 'add.js'), 'exports.add = (a, b) => a + b;\n');
      return { ok: true, kind: 'ok', session: 'agy-1', ms: 5, text: 'Fixed add' };
    }

    if (provider === 'codex') {
      assert.ok(extraEnv.POOL_MCP_URL && extraEnv.POOL_AGENT_TOKEN);
      assert.match(prompt, /A tool server named delta_pool is connected/);
      fs.writeFileSync(path.join(cwd, 'src', 'mul.js'), 'exports.mul = (a, b) => a * b;\n');
      return { ok: true, kind: 'ok', session: 'codex-1', ms: 5, text: 'Fixed mul' };
    }

    if (prompt.includes('blind independent code Reviewer')) {
      reviewerCwd = cwd;
      // Both fixes must be visible to the reviewer.
      assert.match(fs.readFileSync(path.join(cwd, 'src', 'add.js'), 'utf8'), /a \+ b;/);
      assert.match(fs.readFileSync(path.join(cwd, 'src', 'mul.js'), 'utf8'), /a \* b;/);
      // One non-reproduced blocking claim (command passes!) -> must downgrade to advisory.
      return {
        ok: true,
        kind: 'ok',
        session: 'rev-1',
        ms: 5,
        text: JSON.stringify({
          summary: 'Clean fixes',
          findings: [
            { severity: 'medium', blocking: true, file: 'src/add.js', summary: 'Suspicious check', reproCmd: 'node -e "require(\'./src/add\').add(2,3)===5||process.exit(1)"' },
          ],
        }),
      };
    }

    throw new Error('Unexpected turn');
  };

  const result = await runFactoryGoal({
    goal: 'Fix add and mul arithmetic bugs',
    sourceRepo,
    factoryDir,
    privacyTier: 'private',
    verifyCmd: 'node test/math.test.js',
    store,
    mcp,
    runTurn: fakeRunTurn,
    onEvent: ev => events.push(ev),
  });

  assert.strictEqual(result.status, 'awaiting_approval');
  assert.strictEqual(agyAttempts, 2);
  // Non-failing reproCmd was downgraded from blocking=true to blocking=false.
  assert.strictEqual(result.review.findings[0].blocking, false);

  // Source repo remains untouched until human approves.
  assert.match(fs.readFileSync(path.join(sourceRepo, 'src', 'add.js'), 'utf8'), /a - b/);

  // The reviewer and its repro ran inside the merged candidate, not a builder worktree.
  assert.strictEqual(result.review.ok, true);
  assert.ok(reviewerCwd && reviewerCwd.includes('merge-queue'), `reviewer cwd was ${reviewerCwd}`);

  const merged = await result.decideMerge({ decision: 'approve', note: 'LGTM' });
  assert.strictEqual(merged.status, 'merged');
  assert.match(fs.readFileSync(path.join(sourceRepo, 'src', 'add.js'), 'utf8'), /a \+ b/);
  assert.match(fs.readFileSync(path.join(sourceRepo, 'src', 'mul.js'), 'utf8'), /a \* b/);

  // Outcome was recorded & verified in the pool, and full audit trail exists.
  const poolHits = store.searchPool({ query: 'arithmetic', status: 'verified' });
  assert.strictEqual(poolHits.length, 1);
  assert.ok(store.queryAudit({ runId: result.runId }).length >= 6);

  // The token config written for Claude turns is deleted after each turn.
  const tmpDir = path.join(factoryDir, 'tmp');
  assert.deepStrictEqual(fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : [], []);

  await mcp.stop();
  store.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('pipeline: blocks OpenRouter, handles SPEC_CONFLICT, and rejects real reproduced review blocker', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-pipe2-'));
  const sourceRepo = path.join(root, 'source');
  const factoryDir = path.join(root, 'factory');
  fs.mkdirSync(sourceRepo);
  createTestRepo(sourceRepo);
  const store = createFactoryStore({ dir: factoryDir });

  // 1. OpenRouter rejected before cloning/running.
  const blocked = await runFactoryGoal({
    goal: 'Test',
    sourceRepo,
    factoryDir,
    builders: [{ id: 'b1', provider: 'kilo', model: 'openrouter/free' }],
    store,
    runTurn: async () => { throw new Error('Should not execute'); },
  });
  assert.strictEqual(blocked.status, 'blocked');

  // 2. Planner SPEC_CONFLICT exits cleanly.
  const conflict = await runFactoryGoal({
    goal: 'Impossible task',
    sourceRepo,
    factoryDir,
    store,
    runTurn: async () => ({ ok: true, kind: 'ok', text: '{"status":"SPEC_CONFLICT","reason":"Contradictory spec"}', ms: 1 }),
  });
  assert.strictEqual(conflict.status, 'spec_conflict');

  // 3. Blind Reviewer with a genuine failing reproCmd blocks merge.
  const revBlocked = await runFactoryGoal({
    goal: 'Fix add only',
    sourceRepo,
    factoryDir,
    verifyCmd: 'node -e "require(\'./src/add\').add(2,3)===5||process.exit(1)"',
    store,
    runTurn: async ({ provider, cwd, prompt }) => {
      if (prompt.includes('Planner')) {
        return { ok: true, kind: 'ok', text: JSON.stringify({ status: 'OK', tasks: [{ id: 't1', title: 'Fix add', outcome: 'add works', ownedGlobs: ['src/add.js'], readOnlyGlobs: ['test/**'], constraints: [] }] }), ms: 1 };
      }
      if (provider === 'agy') {
        fs.writeFileSync(path.join(cwd, 'src', 'add.js'), 'exports.add = (a, b) => a + b;\n');
        return { ok: true, kind: 'ok', text: 'done', ms: 1 };
      }
      return {
        ok: true,
        kind: 'ok',
        text: JSON.stringify({
          summary: 'Fails negative numbers',
          findings: [{ severity: 'high', blocking: true, file: 'src/add.js', summary: 'Fails full suite', reproCmd: 'node test/math.test.js' }],
        }),
        ms: 1,
      };
    },
  });
  // Fails on base commit too -> downgraded to pre-existing and forwarded to human gate instead of discarding work.
  assert.strictEqual(revBlocked.status, 'awaiting_approval');
  assert.strictEqual(revBlocked.review.findings[0].reproduced, true);
  assert.strictEqual(revBlocked.review.findings[0].preExisting, true);
  assert.strictEqual(revBlocked.review.findings[0].blocking, false);
  await revBlocked.cleanup();

  const planOne = { ok: true, kind: 'ok', ms: 1, text: JSON.stringify({ status: 'OK', tasks: [{ id: 't1', title: 'Fix add', outcome: 'add works', ownedGlobs: ['src/add.js'] }] }) };

  // 4. A builder that changes nothing never reaches the approval gate.
  const empty = await runFactoryGoal({
    goal: 'Do nothing',
    sourceRepo,
    factoryDir,
    maxRetries: 0,
    store,
    runTurn: async ({ prompt }) => (prompt.includes('Planner') ? planOne : { ok: true, kind: 'ok', text: 'done', ms: 1 }),
  });
  assert.strictEqual(empty.status, 'no_changes');

  // 5. A builder that throws is reported as a failed run, not a crash.
  const boom = await runFactoryGoal({
    goal: 'Crash',
    sourceRepo,
    factoryDir,
    store,
    runTurn: async ({ prompt }) => {
      if (prompt.includes('Planner')) return planOne;
      throw new Error('CLI exploded');
    },
  });
  assert.strictEqual(boom.status, 'error');
  assert.match(boom.reason, /CLI exploded/);

  // 6. An unknown provider is refused before anything runs.
  const unknown = await runFactoryGoal({ goal: 'x', sourceRepo, factoryDir, store, builders: [{ provider: 'gpt-cli' }], runTurn: async () => { throw new Error('Should not execute'); } });
  assert.strictEqual(unknown.status, 'blocked');

  // Every run above removed the worktrees and branches it created.
  const [clone] = fs.readdirSync(path.join(factoryDir, 'repos'));
  const repo = path.join(factoryDir, 'repos', clone);
  const g = args => spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).stdout.trim();
  assert.strictEqual(g(['worktree', 'list', '--porcelain']).split('\n').filter(l => l.startsWith('worktree ')).length, 1);
  assert.strictEqual(g(['branch', '--list', 'factory/*', 'candidate/*']), '');

  store.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('Antigravity receives the complete task card and reference on every builder attempt', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-pipe-context-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const sourceRepo = path.join(root, 'source');
  createTestRepo(sourceRepo);
  const goal = 'agy\n' + 'Council history with non-ASCII text: é 世界\n'.repeat(14000) + 'Exact end of the original goal.';
  const failureOutput = 'full test output\n'.repeat(14000) + 'Exact end of verifier output.';
  const task = {
    id: 't1',
    title: 'Add the factory test entry point',
    outcome: 'The root package runs the project suite',
    ownedGlobs: ['package.json'],
    readOnlyGlobs: ['test/**'],
    constraints: [{ id: 'C11', text: 'Create package.json with a test script.' }],
    verifyCmd: 'npm test',
  };
  let attempts = 0;
  let previousFile;
  const verificationDirs = [];
  const result = await runFactoryGoal({
    goal,
    sourceRepo,
    factoryDir: path.join(root, 'factory'),
    builders: [{ id: 'builder-1', provider: 'agy' }],
    verifyCmd: 'npm test',
    runTurn: async ({ cwd, prompt }) => {
      if (prompt.startsWith('You are the Milestone v0.1 Planner')) {
        assert.ok(prompt.includes(goal));
        return { ok: true, text: JSON.stringify({ status: 'OK', tasks: [task] }) };
      }
      if (prompt.startsWith('You are a blind independent code Reviewer')) return { ok: true, text: JSON.stringify({ summary: 'OK', findings: [] }) };
      attempts++;
      assert.ok(prompt.startsWith('Task [t1] Add the factory test entry point'));
      assert.match(prompt, /Owned files .*package\.json/);
      assert.match(prompt, /Read-only paths .*test\/\*\*/);
      assert.match(prompt, /\[C11\] Create package\.json with a test script\./);
      assert.match(prompt, /the factory runs this verification command for you: npm test/);
      assert.ok(Buffer.byteLength(JSON.stringify(prompt)) < 16000);
      const [, filename] = prompt.match(/Read "([^"]+\.txt)"/);
      const reference = path.join(cwd, filename);
      if (previousFile) assert.ok(!fs.existsSync(previousFile));
      previousFile = reference;
      const context = fs.readFileSync(reference, 'utf8');
      assert.ok(context.endsWith(`Coding goal: ${goal}\n\nScoped pool lessons:\n(none)`));
      if (attempts === 1) return { ok: true, text: 'No changes yet' };
      if (attempts === 2) assert.match(context, /^Attempt 1 made no file changes/);
      if (attempts === 3) assert.ok(context.includes(failureOutput));
      fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
      return { ok: true, text: 'Created the test entry point' };
    },
    runCommand: async (cmd, cwd) => {
      assert.strictEqual(cmd, 'npm test');
      assert.ok(fs.existsSync(path.join(cwd, 'package.json')));
      assert.ok(!fs.readdirSync(cwd).some(file => file.startsWith('.delta-dialogue-context-')));
      verificationDirs.push(cwd);
      return verificationDirs.length === 1 ? { ok: false, output: failureOutput } : { ok: true, output: '' };
    },
  });
  assert.strictEqual(result.status, 'awaiting_approval', result.reason);
  assert.strictEqual(attempts, 3);
  assert.strictEqual(verificationDirs.length, 3);
  assert.ok(!fs.existsSync(previousFile));
  assert.ok(!result.candidate.diff.includes('.delta-dialogue-context-'));
  await result.decideMerge({ decision: 'reject' });
});

test('test commands have no time limit, and stopping the run kills a hung one', async () => {
  const { defaultRunCommand } = require('../server/factory/pipeline');
  const node = JSON.stringify(process.execPath);
  // Slow but finishes: waited for.
  const slow = await defaultRunCommand(`${node} -e "setTimeout(() => console.log('ok'), 1500)"`, os.tmpdir());
  assert.strictEqual(slow.ok, true);
  assert.match(slow.output, /ok/);
  // Never finishes: Stop kills it.
  const ac = new AbortController();
  const started = Date.now();
  const hung = defaultRunCommand(`${node} -e "setInterval(() => {}, 1000)"`, os.tmpdir(), { signal: ac.signal });
  setTimeout(() => ac.abort(), 300);
  const stopped = await hung;
  assert.strictEqual(stopped.ok, false);
  assert.match(stopped.output, /Stopped/);
  assert.ok(Date.now() - started < 8000);
});

test('pipeline security & resilience: validateShellCommand, quota fallback retry, and verified regression forwarded to human gate', async () => {
  assert.strictEqual(validateShellCommand('npm test').ok, true);
  assert.strictEqual(validateShellCommand('node test/math.test.js').ok, true);
  assert.strictEqual(validateShellCommand('npm test && rm -rf /').ok, false);
  assert.strictEqual(validateShellCommand('node -e "process.exit(1)"').ok, false);
  assert.strictEqual(validateShellCommand('custom-op-cmd --flag', { operatorCmd: 'custom-op-cmd --flag' }).ok, true);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-pipe3-'));
  const sourceRepo = path.join(root, 'source');
  const factoryDir = path.join(root, 'factory');
  fs.mkdirSync(sourceRepo);
  createTestRepo(sourceRepo);
  const store = createFactoryStore({ dir: factoryDir });
  const events = [];
  let plannerCalls = 0;

  const res = await runFactoryGoal({
    goal: 'Fix add with regression',
    sourceRepo,
    factoryDir,
    verifyCmd: 'node -e "require(\'./src/add\').add(2,3)===5||process.exit(1)"',
    planner: { provider: 'claude', model: '' },
    builders: [{ id: 'b1', provider: 'agy', model: '' }],
    fallback: { provider: 'codex', model: '' },
    store,
    onEvent: ev => events.push(ev),
    runTurn: async ({ provider, cwd, prompt }) => {
      if (prompt.includes('Planner')) {
        plannerCalls += 1;
        if (plannerCalls === 1) return { ok: false, kind: 'error', text: 'HTTP 429 RESOURCE_EXHAUSTED quota limit', ms: 1 };
        return {
          ok: true,
          kind: 'ok',
          text: JSON.stringify({ status: 'OK', tasks: [{ id: 't1', title: 'Fix add', outcome: 'add works', ownedGlobs: ['src/add.js'], readOnlyGlobs: ['test/**'], constraints: [] }] }),
          ms: 1,
        };
      }
      if (provider === 'agy') {
        fs.writeFileSync(path.join(cwd, 'src', 'add.js'), 'exports.add = (a, b) => (a === 2 && b === 3 ? 5 : 999);\n');
        return { ok: true, kind: 'ok', text: 'done', ms: 1 };
      }
      return {
        ok: true,
        kind: 'ok',
        text: JSON.stringify({
          summary: 'Broken for 0+0',
          findings: [
            { severity: 'high', blocking: true, file: 'src/add.js', summary: 'Hardcoded 2+3', reproCmd: 'node test/zero.test.js' },
          ],
        }),
        ms: 1,
      };
    },
    runCommand: async (cmd, cwd) => {
      if (cmd === 'node test/zero.test.js') {
        const src = fs.readFileSync(path.join(cwd, 'src', 'add.js'), 'utf8');
        const isBase = src.includes('a - b');
        return { ok: isBase, code: isBase ? 0 : 1, stdout: '', stderr: isBase ? '' : 'expected 0 got 999', output: isBase ? '' : 'expected 0 got 999', ms: 1 };
      }
      return defaultRunCommand(cmd, cwd);
    },
  });

  assert.strictEqual(plannerCalls, 2);
  assert.ok(events.some(e => e.type === 'quota_fallback' && e.fromProvider === 'claude' && e.toProvider === 'codex'));
  assert.strictEqual(res.status, 'awaiting_approval');
  assert.strictEqual(res.reviewBlocked, true);
  assert.strictEqual(res.review.findings[0].verifiedRegression, true);
  assert.strictEqual(res.review.findings[0].blocking, true);
  await res.cleanup();
  store.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

// Two tasks with no check of their own: each is checked with the operator's
// full command on both parts combined, and a failure there comes back to the
// builders as their next attempt, from the same retry budget.
async function runTwoTasksNoOwnCheck({ fixAddOnAttempt }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-combined-'));
  const sourceRepo = path.join(root, 'source');
  const factoryDir = path.join(root, 'factory');
  fs.mkdirSync(sourceRepo);
  createTestRepo(sourceRepo);
  const store = createFactoryStore({ dir: factoryDir });
  const events = [];
  const attempts = { agy: 0, codex: 0 };
  const cards = [];
  const res = await runFactoryGoal({
    goal: 'Fix add and mul',
    sourceRepo,
    factoryDir,
    verifyCmd: 'node test/math.test.js',
    builders: [{ id: 'b-agy', provider: 'agy', model: '' }, { id: 'b-codex', provider: 'codex', model: '' }],
    reviewer: { provider: 'claude', model: '' },
    maxRetries: 2,
    store,
    onEvent: ev => events.push(ev),
    runTurn: async ({ provider, cwd, prompt }) => {
      if (prompt.includes('Milestone v0.1 Planner')) {
        return { ok: true, kind: 'ok', ms: 1, text: JSON.stringify({ status: 'OK', tasks: [
          { id: 't-add', title: 'Fix add', outcome: 'a + b', ownedGlobs: ['src/add.js'], readOnlyGlobs: ['test/**'], constraints: [] },
          { id: 't-mul', title: 'Fix mul', outcome: 'a * b', ownedGlobs: ['src/mul.js'], readOnlyGlobs: ['test/**'], constraints: [] },
        ] }) };
      }
      if (prompt.includes('blind independent code Reviewer')) return { ok: true, kind: 'ok', ms: 1, text: JSON.stringify({ summary: 'ok', findings: [] }) };
      attempts[provider]++;
      cards.push(prompt);
      if (provider === 'agy') {
        const right = fixAddOnAttempt && attempts.agy >= fixAddOnAttempt;
        fs.writeFileSync(path.join(cwd, 'src', 'add.js'), right ? 'exports.add = (a, b) => a + b;\n' : 'exports.add = (a, b) => a + b + 1;\n');
      } else {
        fs.writeFileSync(path.join(cwd, 'src', 'mul.js'), 'exports.mul = (a, b) => a * b;\n');
      }
      return { ok: true, kind: 'ok', ms: 1, text: 'edited' };
    },
  });
  return { res, events, attempts, cards, done: async () => { await res.cleanup?.(); store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } };
}

test('two tasks with no check of their own are checked combined, and a combined failure goes back to the builders', async () => {
  const r = await runTwoTasksNoOwnCheck({ fixAddOnAttempt: 2 });
  assert.strictEqual(r.res.status, 'awaiting_approval', r.res.reason);
  // The full suite never ran in a worktree holding only one task's part.
  assert.deepStrictEqual(r.events.filter(e => e.type === 'verify_gate'), []);
  assert.strictEqual(r.events.filter(e => e.type === 'combined_retry').length, 1);
  assert.deepStrictEqual(r.attempts, { agy: 2, codex: 2 });
  assert.match(r.cards[0], /on all of them combined: node test\/math\.test\.js/);
  assert.match(r.cards.at(-1), /failed on all tasks combined/);
  await r.done();
});

test('combined retries stop when the builders\' attempts run out', async () => {
  const r = await runTwoTasksNoOwnCheck({ fixAddOnAttempt: 0 });
  assert.strictEqual(r.res.status, 'gate_failed');
  assert.deepStrictEqual(r.attempts, { agy: 3, codex: 3 });
  assert.strictEqual(r.events.filter(e => e.type === 'combined_retry').length, 2);
  await r.done();
});

test('planner scopes: a folder means the files in it, and two tasks each need a scope', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const sourceRepo = path.join(root, 'source');
  fs.mkdirSync(sourceRepo);
  createTestRepo(sourceRepo);
  const factoryDir = path.join(root, 'factory');
  const planWith = tasks => async ({ prompt, cwd }) => {
    if (prompt.includes('Milestone v0.1 Planner')) return { ok: true, text: JSON.stringify({ status: 'OK', tasks }) };
    if (prompt.includes('blind independent code Reviewer')) return { ok: true, text: '{"summary":"ok","findings":[]}' };
    fs.writeFileSync(path.join(cwd, 'src', 'add.js'), 'exports.add = (a, b) => a + b;\n');
    return { ok: true, text: 'fixed' };
  };

  const folder = await runFactoryGoal({
    goal: 'Fix add', sourceRepo, factoryDir, verifyCmd: 'node -e "process.exit(0)"',
    builders: [{ provider: 'agy' }],
    runTurn: planWith([{ id: 't1', title: 'Fix add', outcome: 'a + b', ownedGlobs: ['src'] }]),
  });
  assert.strictEqual(folder.status, 'awaiting_approval', folder.reason);
  assert.deepStrictEqual(folder.tasks[0].ownedGlobs, ['src/**']);
  await folder.cleanup();

  const unscoped = await runFactoryGoal({
    goal: 'Fix both', sourceRepo, factoryDir, verifyCmd: 'node -e "process.exit(0)"',
    runTurn: planWith([
      { id: 't1', title: 'Fix add', outcome: 'a + b', ownedGlobs: ['src/add.js'] },
      { id: 't2', title: 'Fix mul', outcome: 'a * b' },
    ]),
  });
  assert.strictEqual(unscoped.status, 'planner_invalid');
  assert.match(unscoped.reason, /t2 has no owned files/);

  const escaping = await runFactoryGoal({
    goal: 'Fix add', sourceRepo, factoryDir, verifyCmd: 'node -e "process.exit(0)"',
    runTurn: planWith([{ id: 't1', title: 'x', outcome: 'x', ownedGlobs: ['../elsewhere/**'] }]),
  });
  assert.strictEqual(escaping.status, 'planner_invalid');
});

test('files a test command writes are never committed and never blamed on the builder', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-leftover-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const sourceRepo = path.join(root, 'source');
  fs.mkdirSync(sourceRepo);
  createTestRepo(sourceRepo);
  const events = [];
  let runs = 0;
  let builderAttempts = 0;
  const result = await runFactoryGoal({
    goal: 'Fix add', sourceRepo, factoryDir: path.join(root, 'factory'), verifyCmd: 'run-tests',
    builders: [{ provider: 'agy' }],
    onEvent: ev => events.push(ev),
    runTurn: async ({ prompt, cwd }) => {
      if (prompt.includes('Milestone v0.1 Planner')) return { ok: true, text: JSON.stringify({ status: 'OK', tasks: [{ id: 't1', title: 'Fix add', outcome: 'a + b', ownedGlobs: ['src/add.js'] }] }) };
      if (prompt.includes('blind independent code Reviewer')) return { ok: true, text: '{"summary":"ok","findings":[]}' };
      builderAttempts++;
      fs.writeFileSync(path.join(cwd, 'src', 'add.js'), builderAttempts === 1 ? 'exports.add = (a, b) => a + b + 1;\n' : 'exports.add = (a, b) => a + b;\n');
      return { ok: true, text: 'edited' };
    },
    runCommand: async (cmd, cwd) => {
      runs++;
      // Every test run leaves a coverage folder and rewrites a tracked file.
      fs.mkdirSync(path.join(cwd, 'coverage'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'coverage', 'out.json'), '{}');
      fs.writeFileSync(path.join(cwd, 'src', 'mul.js'), '// touched by the test run\n');
      const ok = /a \+ b;/.test(fs.readFileSync(path.join(cwd, 'src', 'add.js'), 'utf8'));
      return { ok, code: ok ? 0 : 1, output: ok ? 'pass' : 'fail' };
    },
  });
  assert.strictEqual(result.status, 'awaiting_approval', result.reason);
  // The second attempt was not failed for the first run's coverage folder.
  assert.strictEqual(builderAttempts, 2);
  assert.ok(events.filter(e => e.type === 'diff_scan').every(e => e.ok), JSON.stringify(events.filter(e => e.type === 'diff_scan')));
  assert.ok(events.some(e => e.type === 'test_leftovers' && e.files.includes('coverage/') && e.files.includes('src/mul.js')));
  // Only the builder's file reached the candidate.
  assert.match(result.candidate.diffStat, /src\/add\.js/);
  assert.doesNotMatch(result.candidate.diff, /coverage|touched by the test run/);
  await result.cleanup();
});

test('the setup command installs dependencies in every fresh worktree before tests run, and its files are never committed', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-setup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const sourceRepo = path.join(root, 'source');
  fs.mkdirSync(sourceRepo);
  createTestRepo(sourceRepo);
  const setupDirs = [];
  const events = [];
  const runCommand = async (cmd, cwd) => {
    if (cmd === 'install-deps') {
      setupDirs.push(cwd);
      // Not git-ignored in this repo, and it rewrites a tracked file too.
      fs.mkdirSync(path.join(cwd, 'node_modules', 'dep'), { recursive: true });
      fs.writeFileSync(path.join(cwd, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
      fs.writeFileSync(path.join(cwd, 'test', 'math.test.js'), '// rewritten by setup\n');
      return { ok: true, code: 0, output: 'installed' };
    }
    const hasDeps = fs.existsSync(path.join(cwd, 'node_modules', 'dep', 'index.js'));
    if (cmd === 'node test/zero.test.js') {
      // The reviewer's repro: needs the dependency on base and candidate alike.
      const isBase = fs.readFileSync(path.join(cwd, 'src', 'add.js'), 'utf8').includes('a - b');
      return { ok: hasDeps && isBase, code: 1, output: hasDeps ? 'regression' : 'Cannot find module dep' };
    }
    return { ok: hasDeps, code: hasDeps ? 0 : 1, output: hasDeps ? 'pass' : 'Cannot find module dep' };
  };
  const result = await runFactoryGoal({
    goal: 'Fix add', sourceRepo, factoryDir: path.join(root, 'factory'),
    verifyCmd: 'run-tests', setupCmd: 'install-deps',
    builders: [{ provider: 'agy' }],
    onEvent: ev => events.push(ev),
    runCommand,
    runTurn: async ({ prompt, cwd }) => {
      if (prompt.includes('Milestone v0.1 Planner')) return { ok: true, text: JSON.stringify({ status: 'OK', tasks: [{ id: 't1', title: 'Fix add', outcome: 'a + b', ownedGlobs: ['src/add.js'], readOnlyGlobs: ['test/**'] }] }) };
      if (prompt.includes('blind independent code Reviewer')) return { ok: true, text: JSON.stringify({ summary: 'x', findings: [{ blocking: true, summary: 'breaks zero', reproCmd: 'node test/zero.test.js' }] }) };
      fs.writeFileSync(path.join(cwd, 'src', 'add.js'), 'exports.add = (a, b) => a + b;\n');
      return { ok: true, text: 'fixed' };
    },
  });
  assert.strictEqual(result.status, 'awaiting_approval', result.reason);
  // Task worktree, merge candidate and the reviewer's base-commit check.
  assert.strictEqual(setupDirs.length, 3);
  assert.ok(events.filter(e => e.type === 'diff_scan').every(e => e.ok));
  assert.ok(events.some(e => e.type === 'setup' && e.kept.includes('node_modules/') && e.restored.includes('test/math.test.js')));
  assert.doesNotMatch(result.candidate.diff, /node_modules|rewritten by setup/);
  // The base commit had its dependencies too, so the regression was proved.
  assert.strictEqual(result.review.findings[0].verifiedRegression, true);
  await result.cleanup();

  // A setup command that fails stops the run with its output.
  const failed = await runFactoryGoal({
    goal: 'Fix add', sourceRepo, factoryDir: path.join(root, 'factory'),
    verifyCmd: 'run-tests', setupCmd: 'install-deps --broken',
    runCommand: async cmd => (cmd.startsWith('install-deps') ? { ok: false, code: 1, output: 'npm ERR! lock file out of date' } : { ok: true, output: '' }),
    runTurn: async ({ prompt }) => (prompt.includes('Planner')
      ? { ok: true, text: JSON.stringify({ status: 'OK', tasks: [{ id: 't1', title: 'x', outcome: 'x', ownedGlobs: ['src/add.js'] }] }) }
      : assert.fail('no builder may run without its setup')),
  });
  assert.strictEqual(failed.status, 'setup_failed');
  assert.match(failed.reason, /lock file out of date/);
});

test('a run with no test command runs no gate, and says so to the builders, the reviewer and the approval screen', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-notests-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const sourceRepo = path.join(root, 'source');
  fs.mkdirSync(sourceRepo);
  createTestRepo(sourceRepo);
  const events = [];
  const prompts = [];
  const result = await runFactoryGoal({
    goal: 'Fix add and mul', sourceRepo, factoryDir: path.join(root, 'factory'),
    verifyCmd: '',
    builders: [{ id: 'b1', provider: 'agy' }, { id: 'b2', provider: 'codex' }],
    onEvent: ev => events.push(ev),
    runCommand: async cmd => assert.fail(`no command may run in a run without tests: ${cmd}`),
    runTurn: async ({ prompt, cwd }) => {
      prompts.push(prompt);
      if (prompt.includes('Milestone v0.1 Planner')) {
        return { ok: true, text: JSON.stringify({ status: 'OK', tasks: [
          { id: 't1', title: 'Fix add', outcome: 'a + b', ownedGlobs: ['src/add.js'], verifyCmd: 'npm test' },
          { id: 't2', title: 'Fix mul', outcome: 'a * b', ownedGlobs: ['src/mul.js'] },
        ] }) };
      }
      if (prompt.includes('blind independent code Reviewer')) return { ok: true, text: JSON.stringify({ summary: 'fine', findings: [] }) };
      if (prompt.includes('[t1]')) fs.writeFileSync(path.join(cwd, 'src', 'add.js'), 'exports.add = (a, b) => a + b;\n');
      else fs.writeFileSync(path.join(cwd, 'src', 'mul.js'), 'exports.mul = (a, b) => a * b;\n');
      return { ok: true, text: 'done' };
    },
  });
  assert.strictEqual(result.status, 'awaiting_approval', result.reason);
  assert.strictEqual(result.noTests, true);
  assert.match(result.candidate.diff, /a \+ b/);
  assert.match(result.candidate.diff, /a \* b/);
  assert.match(prompts.find(p => p.includes('Milestone v0.1 Planner')), /no test command/);
  assert.ok(prompts.filter(p => p.includes('Task [')).every(p => /no test command, so nothing checks your change/.test(p)));
  assert.match(prompts.find(p => p.includes('blind independent code Reviewer')), /No test command ran on this change/);
  assert.ok(events.some(e => e.type === 'command_rejected' && e.taskId === 't1'));
  assert.strictEqual(events.filter(e => e.type === 'verify_skipped').length, 2);
  assert.ok(events.some(e => e.type === 'merge_gate' && e.ok && e.noTests));
  assert.ok(events.some(e => e.type === 'awaiting_approval' && e.noTests));
  await result.cleanup();
});

test('the planner reads the repo at the commit the run builds on, read-only, in a checkout that is removed after', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-planner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const sourceRepo = path.join(root, 'source');
  fs.mkdirSync(sourceRepo);
  createTestRepo(sourceRepo);
  const factoryDir = path.join(root, 'factory');
  const plannerOnly = async ({ prompt }) => (prompt.includes('Milestone v0.1 Planner')
    ? { ok: true, text: JSON.stringify({ status: 'SPEC_CONFLICT', reason: 'stop here' }) }
    : assert.fail('only the planner runs'));
  // First run clones the repo as it is now.
  await runFactoryGoal({ goal: 'x', sourceRepo, factoryDir, verifyCmd: 'run-tests', runTurn: plannerOnly });

  // The source moves on; the next run must plan against the new commit.
  fs.writeFileSync(path.join(sourceRepo, 'src', 'sub.js'), 'exports.sub = (a, b) => a - b;\n');
  spawnSync('git', ['add', '-A'], { cwd: sourceRepo });
  spawnSync('git', ['commit', '-m', 'add sub'], { cwd: sourceRepo });
  let seen = null;
  const result = await runFactoryGoal({
    goal: 'Fix sub', sourceRepo, factoryDir, verifyCmd: 'run-tests',
    runTurn: async ({ prompt, cwd, mode }) => {
      if (!prompt.includes('Milestone v0.1 Planner')) assert.fail('only the planner runs');
      seen = { cwd, mode, hasNewFile: fs.existsSync(path.join(cwd, 'src', 'sub.js')) };
      assert.match(prompt, /Your working directory is the repository/);
      return { ok: true, text: JSON.stringify({ status: 'SPEC_CONFLICT', reason: 'stop here' }) };
    },
  });
  assert.strictEqual(result.status, 'spec_conflict');
  assert.strictEqual(seen.mode, 'review');
  assert.strictEqual(seen.hasNewFile, true);
  assert.ok(!fs.existsSync(seen.cwd), 'the planner checkout is removed');
});

test('agents work in the work folder, which by default is outside this app, and instruction files above it are flagged', async t => {
  const { factoryWorkDir } = require('../server/providers/workspace');
  const repoRoot = path.resolve(__dirname, '..');
  const key = p => path.resolve(p).toLowerCase();
  assert.ok(!key(factoryWorkDir({})).startsWith(key(repoRoot)), factoryWorkDir({}));
  assert.strictEqual(factoryWorkDir({ DELTA_FACTORY_WORK_DIR: '/x/work' }), path.resolve('/x/work'));

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-workdir-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const sourceRepo = path.join(root, 'source');
  fs.mkdirSync(sourceRepo);
  createTestRepo(sourceRepo);
  const factoryDir = path.join(root, 'factory');
  // A work folder that sits under a project with notes for coding agents.
  fs.mkdirSync(path.join(root, 'project'));
  fs.writeFileSync(path.join(root, 'project', 'AGENTS.md'), 'notes');
  const workDir = path.join(root, 'project', 'work');
  const cwds = {};
  const events = [];
  const result = await runFactoryGoal({
    goal: 'Fix add', sourceRepo, factoryDir, workDir, verifyCmd: 'run-tests',
    builders: [{ provider: 'agy' }],
    onEvent: ev => events.push(ev),
    runCommand: async () => ({ ok: true, code: 0, output: 'pass' }),
    runTurn: async ({ prompt, cwd }) => {
      if (prompt.includes('Milestone v0.1 Planner')) {
        cwds.planner = cwd;
        return { ok: true, text: JSON.stringify({ status: 'OK', tasks: [{ id: 't1', title: 'Fix add', outcome: 'a + b', ownedGlobs: ['src/add.js'] }] }) };
      }
      if (prompt.includes('blind independent code Reviewer')) { cwds.reviewer = cwd; return { ok: true, text: JSON.stringify({ summary: 'ok', findings: [] }) }; }
      cwds.builder = cwd;
      fs.writeFileSync(path.join(cwd, 'src', 'add.js'), 'exports.add = (a, b) => a + b;\n');
      return { ok: true, text: 'fixed' };
    },
  });
  assert.strictEqual(result.status, 'awaiting_approval', result.reason);
  for (const role of ['planner', 'builder', 'reviewer']) assert.ok(key(cwds[role]).startsWith(key(workDir)), `${role}: ${cwds[role]}`);
  assert.ok(!fs.existsSync(path.join(factoryDir, 'worktrees')) || !fs.readdirSync(path.join(factoryDir, 'worktrees')).length);
  const warn = events.find(e => e.type === 'context_warning');
  assert.ok(warn && warn.files.some(f => f.endsWith('AGENTS.md')));
  await result.cleanup();
});

test('agent commands: only test and check commands, no cmd.exe operators, no climbing out, and npx never downloads', async t => {
  const ok = c => validateShellCommand(c).ok;
  for (const c of ['npm test', 'npm t', 'npm test -- --grep add', 'npm run test:unit', 'npm run lint', 'node test/math.test.js', 'node test\\math.test.js', 'node src/add.spec.js', 'node --test', 'npx vitest run', 'pytest -k add', 'go test ./...']) {
    assert.ok(ok(c), c);
  }
  for (const c of ['npm run deploy', 'npm run release', 'npm token create', 'node scripts/deploy.js', 'node test/../scripts/deploy.js', 'pytest %USERPROFILE%', 'npm test ^& calc', 'jest (a)', 'npm test !x!']) {
    assert.ok(!ok(c), c);
  }

  // The env reaches the command, so `npx` refuses to fetch what is missing.
  const shown = await defaultRunCommand(`"${process.execPath}" -p process.env.npm_config_yes`, os.tmpdir(), { env: { npm_config_yes: 'false' } });
  assert.match(shown.output, /false/);

  // A reviewer's repro gets that env; the operator's own command does not.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-agentenv-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const sourceRepo = path.join(root, 'source');
  fs.mkdirSync(sourceRepo);
  createTestRepo(sourceRepo);
  const envs = {};
  const result = await runFactoryGoal({
    goal: 'Fix add', sourceRepo, factoryDir: path.join(root, 'factory'), verifyCmd: 'run-tests',
    builders: [{ provider: 'agy' }],
    runCommand: async (cmd, cwd, opts = {}) => { envs[cmd] = opts.env || null; return { ok: cmd === 'run-tests', code: 0, output: '' }; },
    runTurn: async ({ prompt, cwd }) => {
      if (prompt.includes('Milestone v0.1 Planner')) return { ok: true, text: JSON.stringify({ status: 'OK', tasks: [{ id: 't1', title: 'Fix add', outcome: 'a + b', ownedGlobs: ['src/add.js'] }] }) };
      if (prompt.includes('blind independent code Reviewer')) return { ok: true, text: JSON.stringify({ summary: 'x', findings: [{ blocking: true, summary: 's', reproCmd: 'npx vitest run' }] }) };
      fs.writeFileSync(path.join(cwd, 'src', 'add.js'), 'exports.add = (a, b) => a + b;\n');
      return { ok: true, text: 'fixed' };
    },
  });
  assert.strictEqual(result.status, 'awaiting_approval', result.reason);
  assert.strictEqual(envs['run-tests'], null);
  assert.deepStrictEqual(envs['npx vitest run'], { npm_config_yes: 'false' });
  await result.cleanup();
});

test('a diff too big for an Antigravity reviewer\'s prompt reaches it whole in a file, removed before any repro runs', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-bigreview-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const sourceRepo = path.join(root, 'source');
  fs.mkdirSync(sourceRepo);
  createTestRepo(sourceRepo);
  const big = Array.from({ length: 6000 }, (_, i) => `exports.v${i} = ${i}; // line ${i} of a large generated table`).join('\n') + '\nexports.end = "Exact end of the change";\n';
  let review = null;
  const result = await runFactoryGoal({
    goal: 'Add the table', sourceRepo, factoryDir: path.join(root, 'factory'), verifyCmd: 'run-tests',
    builders: [{ provider: 'codex' }],
    reviewer: { provider: 'agy' },
    runCommand: async (cmd, cwd) => {
      if (cmd !== 'run-tests') assert.ok(!fs.readdirSync(cwd).some(f => f.startsWith('.delta-dialogue-diff-')), 'the diff file is gone before repro');
      return { ok: cmd === 'run-tests', code: 0, output: '' };
    },
    runTurn: async ({ prompt, cwd, provider }) => {
      if (prompt.includes('Milestone v0.1 Planner')) return { ok: true, text: JSON.stringify({ status: 'OK', tasks: [{ id: 't1', title: 'Table', outcome: 'table', ownedGlobs: ['src/table.js'] }] }) };
      if (prompt.includes('blind independent code Reviewer')) {
        const file = (prompt.match(/"(\.delta-dialogue-diff-[^"]+)"/) || [])[1];
        review = { provider, prompt, file, text: file ? fs.readFileSync(path.join(cwd, file), 'utf8') : '' };
        return { ok: true, text: JSON.stringify({ summary: 'x', findings: [{ blocking: true, summary: 's', reproCmd: 'npm test' }] }) };
      }
      fs.writeFileSync(path.join(cwd, 'src', 'table.js'), big);
      return { ok: true, text: 'done' };
    },
  });
  assert.strictEqual(result.status, 'awaiting_approval', result.reason);
  assert.strictEqual(review.provider, 'agy');
  assert.ok(review.file, 'the prompt names the diff file');
  assert.ok(Buffer.byteLength(review.prompt) < 128 * 1024);
  assert.strictEqual(review.text, result.candidate.diff);
  assert.match(review.text, /Exact end of the change/);
  await result.cleanup();
});

test('when one builder fails, the other\'s passing work is kept, and a retry builds only the failed task on the same plan', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-retry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const sourceRepo = path.join(root, 'source');
  const factoryDir = path.join(root, 'factory');
  fs.mkdirSync(sourceRepo);
  createTestRepo(sourceRepo);
  fs.writeFileSync(path.join(sourceRepo, 'test', 'add.test.js'), 'require("assert").strictEqual(require("../src/add").add(2, 3), 5);\n');
  fs.writeFileSync(path.join(sourceRepo, 'test', 'mul.test.js'), 'require("assert").strictEqual(require("../src/mul").mul(2, 3), 6);\n');
  spawnSync('git', ['add', '-A'], { cwd: sourceRepo });
  spawnSync('git', ['commit', '-m', 'per-file tests'], { cwd: sourceRepo });

  const turns = [];
  const run = ({ fixMul, retryFrom = null, events = [] }) => runFactoryGoal({
    goal: 'Fix add and mul', sourceRepo, factoryDir,
    verifyCmd: 'node test/math.test.js',
    builders: [{ id: 'b1', provider: 'agy' }, { id: 'b2', provider: 'codex' }],
    reviewer: { provider: 'claude' },
    maxRetries: 0,
    retryFrom,
    onEvent: ev => events.push(ev),
    runTurn: async ({ prompt, cwd }) => {
      if (prompt.includes('Milestone v0.1 Planner')) {
        turns.push('planner');
        return { ok: true, text: JSON.stringify({ status: 'OK', tasks: [
          { id: 't-add', title: 'Fix add', outcome: 'a + b', ownedGlobs: ['src/add.js'], verifyCmd: 'node test/add.test.js' },
          { id: 't-mul', title: 'Fix mul', outcome: 'a * b', ownedGlobs: ['src/mul.js'], verifyCmd: 'node test/mul.test.js' },
        ] }) };
      }
      if (prompt.includes('blind independent code Reviewer')) return { ok: true, text: JSON.stringify({ summary: 'fine', findings: [] }) };
      if (prompt.includes('[t-add]')) {
        turns.push('t-add');
        fs.writeFileSync(path.join(cwd, 'src', 'add.js'), 'exports.add = (a, b) => a + b;\n');
      } else {
        turns.push('t-mul');
        fs.writeFileSync(path.join(cwd, 'src', 'mul.js'), fixMul ? 'exports.mul = (a, b) => a * b;\n' : 'exports.mul = (a, b) => a * b + 1;\n');
      }
      return { ok: true, text: 'done' };
    },
  });

  const events1 = [];
  const first = await run({ fixMul: false, events: events1 });
  assert.strictEqual(first.ok, false);
  assert.match(first.reason, /\[t-mul\]/);
  assert.deepStrictEqual(first.retry.kept.map(k => k.taskId), ['t-add']);
  assert.deepStrictEqual(first.retry.tasks.map(t => t.id), ['t-add', 't-mul']);
  assert.ok(events1.some(e => e.type === 'work_kept' && e.failedTaskId === 't-mul'));
  const factoryRepo = fs.readdirSync(path.join(factoryDir, 'repos')).map(d => path.join(factoryDir, 'repos', d))[0];
  const branches = () => spawnSync('git', ['branch', '--list', 'factory/*', 'candidate/*'], { cwd: factoryRepo, encoding: 'utf8' }).stdout.trim();
  // Only the kept branch is left; every worktree is gone.
  assert.strictEqual(branches().replace(/^[*+ ]+/, ''), first.retry.kept[0].branch);

  turns.length = 0;
  const events2 = [];
  const second = await run({ fixMul: true, retryFrom: first.retry, events: events2 });
  assert.strictEqual(second.status, 'awaiting_approval', second.reason);
  assert.deepStrictEqual(turns, ['t-mul'], 'no new plan, and the kept task is not built again');
  assert.ok(events2.some(e => e.type === 'retry_started' && e.kept.join() === 't-add' && e.rebuilt.join() === 't-mul'));
  assert.match(second.candidate.diff, /a \+ b/);
  assert.match(second.candidate.diff, /a \* b;/);
  await second.cleanup();
  assert.strictEqual(branches(), '', 'the kept branch is cleaned up with the run that used it');

  // A retry after the repo moved on is refused rather than built on old work.
  const moved = await run({ fixMul: true, retryFrom: { ...first.retry, baseSha: '0'.repeat(40) } });
  assert.strictEqual(moved.status, 'base_moved');
});

test('uncommitted changes in the source repo are named at the start, since the agents build without them', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-dirty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const sourceRepo = path.join(root, 'source');
  fs.mkdirSync(sourceRepo);
  createTestRepo(sourceRepo);
  fs.writeFileSync(path.join(sourceRepo, 'src', 'add.js'), 'exports.add = (a, b) => a + b; // not committed\n');
  fs.writeFileSync(path.join(sourceRepo, 'notes.txt'), 'untracked files are not a problem\n');
  const events = [];
  const result = await runFactoryGoal({
    goal: 'Fix add', sourceRepo, factoryDir: path.join(root, 'factory'),
    verifyCmd: 'node test/math.test.js',
    builders: [{ id: 'b1', provider: 'agy' }],
    onEvent: ev => events.push(ev),
    runTurn: async () => ({ ok: true, text: JSON.stringify({ status: 'SPEC_CONFLICT', reason: 'stop here' }) }),
  });
  assert.strictEqual(result.status, 'spec_conflict');
  const dirty = events.find(e => e.type === 'source_dirty');
  assert.ok(dirty, 'warned');
  assert.deepStrictEqual(dirty.files, ['src/add.js']);
  assert.ok(events.indexOf(dirty) < events.findIndex(e => e.type === 'stage' && e.stage === 'planner'));
});

test('test-cheating patterns outside test files are warnings for the reviewer and the approval, not failures', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-gaming-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const sourceRepo = path.join(root, 'source');
  fs.mkdirSync(sourceRepo);
  createTestRepo(sourceRepo);
  const events = [];
  let reviewPrompt = '';
  const result = await runFactoryGoal({
    goal: 'Fix add and mul', sourceRepo, factoryDir: path.join(root, 'factory'),
    verifyCmd: 'node test/math.test.js',
    builders: [{ id: 'b1', provider: 'agy' }],
    reviewer: { provider: 'claude' },
    onEvent: ev => events.push(ev),
    runTurn: async ({ prompt, cwd }) => {
      if (prompt.includes('Milestone v0.1 Planner')) {
        return { ok: true, text: JSON.stringify({ status: 'OK', tasks: [{ id: 't1', title: 'Fix math', outcome: 'add and mul work', ownedGlobs: ['src/**'] }] }) };
      }
      if (prompt.includes('blind independent code Reviewer')) {
        reviewPrompt = prompt;
        return { ok: true, text: JSON.stringify({ summary: 'fine', findings: [] }) };
      }
      fs.writeFileSync(path.join(cwd, 'src', 'add.js'), 'exports.add = (a, b) => a + b;\nif (require.main === module) process.exit(0);\n');
      fs.writeFileSync(path.join(cwd, 'src', 'mul.js'), 'exports.mul = (a, b) => a * b;\n');
      return { ok: true, text: 'done' };
    },
  });
  assert.strictEqual(result.status, 'awaiting_approval', result.reason);
  const warning = { rule: 'forced_exit', file: 'src/add.js', line: 'if (require.main === module) process.exit(0);', blocking: false };
  assert.deepStrictEqual(result.candidate.gamingWarnings, [warning]);
  assert.deepStrictEqual(events.find(e => e.type === 'awaiting_approval').gamingWarnings, [warning]);
  assert.match(reviewPrompt, /forced_exit in src\/add\.js: if \(require\.main === module\) process\.exit\(0\);/);
  await result.cleanup();
});
