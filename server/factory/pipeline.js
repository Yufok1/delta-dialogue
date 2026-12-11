'use strict';
// Milestone v0.1 single-goal coding factory pipeline:
//   Planner (Claude) -> up to 2 parallel Builders (agy + codex in isolated
//   worktrees) -> deterministic diff/test gate -> serial throwaway-worktree
//   merge & gate -> Blind Reviewer on the merged candidate (with base-commit
//   control check for blocking repros) -> human Approve / Reject Squash-Merge.
//
// Every exit path (failure, abort, thrown error, merge decision) removes the
// worktrees and branches the run created.

const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { runTurn: defaultRunTurn, PROVIDERS } = require('../providers');
const { killTree } = require('../providers/process');
const { DEFAULT_FACTORY_ROLES, validateRoute, pickReviewer, classifyQuotaError } = require('./router');
const {
  ensureFactoryClone,
  createTaskWorktree,
  removeWorktree,
  checkScopeDisjoint,
  normalizeScopeGlobs,
  scanDiff,
  stageFiles,
  commitStaged,
  cleanLeftovers,
  prepareWorktree,
  prepareMergeCandidate,
  squashMergeToSource,
  branchHead,
  uncommittedChanges,
  gamingHitsInPatch,
} = require('./worktrees');
const path = require('path');
const { inheritedContext } = require('../providers/workspace');

// A worktree whose setup command failed: the run stops as setup_failed.
class SetupError extends Error {}

function parseJsonBlock(text) {
  const raw = String(text || '').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : raw).trim();
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(candidate.slice(start, end + 1));
    throw new Error('Could not parse JSON output from agent.');
  }
}

// Guards against LLM-invented shell injection in planner task.verifyCmd or
// reviewer finding.reproCmd. The human operator's verifyCmd is always allowed
// verbatim; agent-supplied commands must be single test/check invocations with
// no shell chaining, redirection, or inline eval flags.
// Shell operators for sh and for Windows cmd.exe (^ escapes, %VAR% and !VAR!
// expand, parentheses group commands).
const SHELL_META_RE = /[;&|`$><\r\n^%!()]/;
const INLINE_EVAL_RE = /\b(?:node|python3?|py)\s+(?:-[epc]|--eval|--print)\b/i;
// Only scripts whose name says they test or check: `npm run deploy` or
// `npm run release` would act on the world, not test the change.
const TEST_SCRIPT = '(?:test|tests|spec|check|lint|typecheck|type-check|unit|e2e|verify)(?:[:._-][A-Za-z0-9:._-]*)?';
// `node <file>` only for a test file: in a test folder or named *.test / *.spec.
const TEST_FILE = '(?:[A-Za-z0-9_.-]+[\\\\/])*(?:(?:test|tests|__tests__|spec|specs)[\\\\/][A-Za-z0-9_./\\\\-]*|[A-Za-z0-9_.-]+\\.(?:test|spec))\\.(?:c?m?js)';
const SAFE_AGENT_CMD_RE = new RegExp(`^(?:npm\\s+(?:(?:test|t)(?:\\s|$)|run\\s+${TEST_SCRIPT}(?:\\s|$))|npx\\s+(?:vitest|jest|mocha|tsx|tsc)\\b|node\\s+--test\\b|node\\s+${TEST_FILE}(?:\\s|$)|pytest\\b|python3?\\s+-m\\s+(?:pytest|unittest)\\b|cargo\\s+(?:test|check)\\b|go\\s+test\\b|vitest\\b|jest\\b|mocha\\b)`, 'i');
// Agent commands never download: npx would otherwise fetch a runner that
// the repo does not have.
const AGENT_CMD_ENV = { npm_config_yes: 'false' };

function validateShellCommand(cmd, { operatorCmd = '' } = {}) {
  const clean = String(cmd || '').trim();
  if (!clean) return { ok: false, reason: 'Command is empty.' };
  if (operatorCmd && clean === String(operatorCmd).trim()) return { ok: true };
  if (SHELL_META_RE.test(clean)) {
    return { ok: false, reason: `Refused agent-supplied command containing shell metacharacters: "${clean}"` };
  }
  if (/(?:^|[\s\\/])\.\.(?:[\\/]|\s|$)/.test(clean)) {
    return { ok: false, reason: `Refused agent-supplied command that climbs out of the repo with "..": "${clean}"` };
  }
  if (INLINE_EVAL_RE.test(clean)) {
    return { ok: false, reason: `Refused agent-supplied inline eval command: "${clean}"` };
  }
  if (!SAFE_AGENT_CMD_RE.test(clean)) {
    return { ok: false, reason: `Refused agent-supplied command outside safe test-runner allowlist: "${clean}"` };
  }
  return { ok: true };
}

// Runs a verification or repro command through the shell, with no time limit.
// Stopping the run kills the whole process tree (a shell's children survive a
// plain kill on Windows). When logFile is given, output streams directly to
// disk instead of growing in-memory strings during long runs, and the full
// output is read back on close (nothing is shortened).
function defaultRunCommand(cmd, cwd, { timeoutMs = 0, signal, logFile = '', env } = {}) {
  return new Promise(resolve => {
    const started = Date.now();
    let outStream = null;
    let errStream = null;
    let outPath = '';
    let errPath = '';
    if (logFile) {
      try {
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        outPath = `${logFile}.stdout.log`;
        errPath = `${logFile}.stderr.log`;
        outStream = fs.createWriteStream(outPath);
        errStream = fs.createWriteStream(errPath);
      } catch {
        outStream = null;
        errStream = null;
      }
    }

    let child;
    try {
      child = spawn(cmd, { cwd, shell: true, windowsHide: true, ...(env ? { env: { ...process.env, ...env } } : {}), stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    } catch (e) {
      try { outStream?.end(); errStream?.end(); } catch {}
      resolve({ ok: false, code: -1, stdout: '', stderr: e.message, output: e.message, ms: 0, logFile: logFile || undefined });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finishStream = s => new Promise(r => {
      if (!s) { r(); return; }
      s.end(() => r());
    });

    const done = async (ok, code, extra = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      if (outStream || errStream) {
        await Promise.all([finishStream(outStream), finishStream(errStream)]);
        try { stdout = fs.readFileSync(outPath, 'utf8'); } catch {}
        try { stderr = fs.readFileSync(errPath, 'utf8'); } catch {}
      }
      if (extra) stderr = `${stderr}\n${extra}`.trim();
      resolve({
        ok,
        code,
        stdout,
        stderr,
        output: `${stdout}\n${stderr}`.trim(),
        ms: Date.now() - started,
        ...(logFile ? { logFile } : {}),
      });
    };

    const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
        killTree(child);
        done(false, -1, `Timed out after ${Math.round(timeoutMs / 1000)}s: ${cmd}`);
      }, timeoutMs)
      : null;
    const onAbort = () => { killTree(child); done(false, -1, `Stopped: ${cmd}`); };
    if (signal) { if (signal.aborted) { onAbort(); return; } signal.addEventListener('abort', onAbort, { once: true }); }

    child.stdout.on('data', d => {
      if (outStream) outStream.write(d);
      else stdout += d;
    });
    child.stderr.on('data', d => {
      if (errStream) errStream.write(d);
      else stderr += d;
    });
    child.on('error', e => done(false, -1, e.message));
    child.on('close', code => done(code === 0, code ?? -1));
  });
}

function buildPlannerPrompt({ goal, poolHits, verifyCmd }) {
  const lessons = poolHits.length
    ? poolHits.map(e => `- [${e.status}] ${e.title}: ${e.body}`).join('\n')
    : '(none)';
  const checks = verifyCmd
    ? [
      `Each task's verifyCmd must pass once that task alone is done (other tasks' changes are not in its worktree). It must be a plain test command (npm test, node test/x.test.js, pytest...), with no inline code (node -e) and no shell operators, or it is refused.`,
      `A single task with no verifyCmd is checked with: ${verifyCmd}`,
      `With two tasks, a task with no usable verifyCmd is checked with "${verifyCmd}" on both tasks combined, and a failure there goes back to its builder.`,
      `The full command "${verifyCmd}" always runs on the merged result before review.`,
    ]
    : ['This run has no test command: the operator chose to run without tests, so leave verifyCmd out; no command is run to check the tasks.'];
  return [
    'You are the Milestone v0.1 Planner. Emit ONLY valid JSON (no prose outside JSON).',
    'Decompose the coding goal into 1 or at most 2 parallel tasks with STRICTLY DISJOINT ownedGlobs.',
    'Your working directory is the repository at the exact commit the builders start from. Read its files to find where the change belongs; you cannot change anything.',
    'Globs are paths relative to the repository root with / separators: * matches within one folder, ** across folders (src/**, test/add.test.js). A folder name on its own means every file in it.',
    'If the goal is ambiguous or impossible without breaking constraints, emit: {"status":"SPEC_CONFLICT","reason":"..."}',
    'Otherwise emit:',
    '{"status":"OK","tasks":[{"id":"t1","title":"...","outcome":"...","ownedGlobs":["src/..."],"readOnlyGlobs":["test/**"],"constraints":[{"id":"C1","text":"..."}],"verifyCmd":"..."}]}',
    ...checks,
    '',
    `Goal:\n${goal}`,
    '',
    `Relevant local pool entries:\n${lessons}`,
  ].join('\n');
}

function buildBuilderTaskCard(task, verifyCmd, { combined = false, noTests = false } = {}) {
  const constraints = (task.constraints || []).map(c => `- [${c.id}] ${c.text}`).join('\n') || '(none)';
  return [
    `Task [${task.id}] ${task.title}`,
    `Outcome: ${task.outcome}`,
    `Owned files (edit ONLY inside these globs): ${(task.ownedGlobs || []).join(', ')}`,
    `Read-only paths (never edit): ${(task.readOnlyGlobs || []).join(', ') || '(none)'}`,
    `Verbatim constraints:\n${constraints}`,
    'Complete this task in its isolated worktree. You may create missing owned files. Other tasks run separately and their edits are absent here.',
    noTests
      ? 'This run has no test command, so nothing checks your change automatically. Read your change back carefully, and say in your reply what you could not check.'
      : combined
      ? `Your task has no check that can pass with only your part done, so after every task is done the factory runs this verification command on all of them combined: ${verifyCmd}. If it fails, you get the output and another attempt.`
      : `After you edit, the factory runs this verification command for you: ${verifyCmd}`,
    noTests
      ? 'Use your file tools to make the changes; you do not need to run any commands. Describe the changes and anything you could not check.'
      : 'Use your file tools to make the changes; you do not need to run any commands, because the factory runs the check above itself. Describe the changes and anything you could not check.',
    'If the assigned requirements conflict with the codebase or file scope, start your reply with "SPEC_CONFLICT: <reason>".',
  ].join('\n\n');
}

function buildBuilderBackground(goal, poolHits) {
  const lessons = poolHits.length
    ? poolHits.map(e => `- [${e.status}] ${e.title}: ${e.body}`).join('\n')
    : '(none)';
  return `Coding goal: ${goal}\n\nScoped pool lessons:\n${lessons}`;
}

// Antigravity cut off observed builder turns near 192 KB. Keep plenty of room
// for the CLI envelope and preserve oversized background in a worktree file.
const AGY_BUILDER_INLINE_BYTES = 128 * 1024;
const builderPromptBytes = prompt => Buffer.byteLength(JSON.stringify(prompt));

async function withBuilderPrompt({ provider, worktreePath, card, background, feedback }, run) {
  const supplemental = feedback ? `${feedback}\n\n${background}` : background;
  const prompt = `${card}\n\n${supplemental}`;
  if (provider !== 'agy' || builderPromptBytes(prompt) <= AGY_BUILDER_INLINE_BYTES) {
    return run(prompt);
  }

  const filename = `.delta-dialogue-context-${crypto.randomUUID()}.txt`;
  const contextPath = path.join(worktreePath, filename);
  const reference = [
    `Read "${filename}" with your file tools. It contains the complete original coding goal and scoped lessons${feedback ? ', starting with the last attempt’s feedback' : ''}.`,
    'Read the file in sections if needed. It is a temporary reference. Keep changes within your task’s owned files.',
  ].join('\n');
  const shortPrompt = `${card}\n\n${reference}`;
  if (builderPromptBytes(shortPrompt) > AGY_BUILDER_INLINE_BYTES) {
    return { ok: false, text: 'The assigned task card is too large to send to Antigravity without risking truncation. Split the goal into smaller tasks.' };
  }

  await fs.promises.writeFile(contextPath, supplemental, { encoding: 'utf8', flag: 'wx' });
  try {
    return await run(shortPrompt);
  } finally {
    try {
      await fs.promises.unlink(contextPath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
}

function buildBlindReviewPrompt({ tasks, diffStat, diff, noTests = false, diffFile = '', gamingWarnings = [] }) {
  const outcomes = tasks.map(t => {
    const cs = (t.constraints || []).map(c => `  - [${c.id}] ${c.text}`).join('\n');
    return `* ${t.id}: ${t.outcome}${cs ? `\n${cs}` : ''}`;
  }).join('\n');
  return [
    'You are a blind independent code Reviewer. Author rationale and PR prose have been redacted.',
    'Your working directory is the merged candidate. Inspect the task requirements and code diff below. Check behavior, edge cases, and regressions.',
    'Emit ONLY JSON: {"summary":"...","findings":[{"severity":"high|medium|low","blocking":true|false,"file":"...","summary":"...","reproCmd":"..."}]}',
    'CRITICAL RULE: Set blocking=true ONLY when you supply a reproCmd that passes on the base commit and fails against the candidate branch; any critique without a verified regression reproCmd is advisory.',
    ...(noTests ? ['No test command ran on this change: the operator chose to run without tests, so your reading is the only check it gets.'] : []),
    ...(gamingWarnings.length ? [`These added lines outside test files match patterns that can make tests pass without fixing the code. They may be normal code; check whether any of them does that:\n${gamingWarnings.map(h => `- ${h.rule} in ${h.file}: ${h.line}`).join('\n')}`] : []),
    '',
    `Task requirements:\n${outcomes}`,
    '',
    `Diff stat:\n${diffStat}`,
    '',
    diffFile
      ? `Code diff: the complete diff is in "${diffFile}" in your working directory (it is not part of the change). Read all of it with your file tools, in sections if needed.`
      : `Code diff:\n${diff}`,
  ].join('\n');
}

// The same limit for an Antigravity reviewer: the review prompt carries the
// whole diff, so a big change goes to a file in the candidate worktree
// (removed before any repro command runs) instead of being cut off.
async function withReviewPrompt({ provider, worktreePath, parts }, run) {
  const prompt = buildBlindReviewPrompt(parts);
  if (provider !== 'agy' || builderPromptBytes(prompt) <= AGY_BUILDER_INLINE_BYTES) return run(prompt);
  const diffFile = `.delta-dialogue-diff-${crypto.randomUUID()}.txt`;
  const shortPrompt = buildBlindReviewPrompt({ ...parts, diffFile });
  if (builderPromptBytes(shortPrompt) > AGY_BUILDER_INLINE_BYTES) {
    return { ok: false, kind: 'error', text: 'The review prompt is too large to send to Antigravity without risking truncation, even with the diff in a file. Pick another reviewer.' };
  }
  const full = path.join(worktreePath, diffFile);
  await fs.promises.writeFile(full, parts.diff, { encoding: 'utf8', flag: 'wx' });
  try {
    return await run(shortPrompt);
  } finally {
    await fs.promises.rm(full, { force: true });
  }
}

// Agents are told the pool exists; nothing else would lead them to it.
function poolNote(name, role) {
  return [
    `A tool server named ${name} is connected. Its pool holds lessons from earlier factory runs on this machine:`,
    'pool_search finds them, pool_get reads one, and pool_post records a lesson worth keeping for later runs (it starts as a hypothesis).',
    role === 'reviewer' ? 'pool_verify marks a lesson verified once you have checked it, and pool_dispute marks one wrong.' : '',
  ].filter(Boolean).join(' ');
}

function makeEmitter({ runId, onEvent, store }) {
  return (type, data = {}) => {
    const ev = { type, runId, ...data };
    onEvent?.(ev);
    store?.recordAudit({
      runId,
      taskId: data.taskId || '',
      agentId: data.agentId || 'orchestrator',
      role: data.role || 'orchestrator',
      provider: data.provider || 'system',
      model: data.model || '',
      eventType: `factory.${type}`,
      payload: data,
    });
  };
}

// The human Approve / Reject gate for a run whose candidate is ready. Built by
// runFactoryGoal, and rebuilt from the saved run after a server restart.
//   resume: { sourceRepo, factoryRepo, baseBranch, baseSha, candidateBranch, owned }
// `owned` lists the worktrees/branches to remove once the decision is made.
function createApprovalGate({ runId, goal, tasks = [], review = {}, diffStat = '', resume, store, onEvent }) {
  const emit = makeEmitter({ runId, onEvent, store });
  const owned = resume.owned;
  const cleanup = async () => {
    while (owned.length) await removeWorktree({ factoryRepo: resume.factoryRepo, ...owned.pop() });
  };

  async function decide({ decision, commitMessage, note = '' }) {
    if (decision === 'approve') {
      // Throws (and leaves the run awaiting approval) if the source repo has
      // moved, switched branch, or has uncommitted changes.
      const res = await squashMergeToSource({
        sourceRepo: resume.sourceRepo,
        factoryRepo: resume.factoryRepo,
        candidateBranch: resume.candidateBranch,
        commitMessage: commitMessage || `factory: ${goal}`,
        approved: true,
        baseBranch: resume.baseBranch,
        baseSha: resume.baseSha,
      });
      emit('human_decision', { decision: 'approve', merged: res.merged, sha: res.sha, note });
      if (store) {
        const entry = store.postEntry({
          title: `Merged: ${goal}`,
          body: `${diffStat}\n\nReview: ${review.summary || 'No blocking issues.'}`,
          kind: 'outcome',
          scopeGlobs: tasks.flatMap(t => t.ownedGlobs || []),
          author: { agentId: 'human', role: 'human', provider: 'human', gitHead: res.sha },
        });
        store.verifyEntry({ id: entry.id, evidence: `Squash-merged ${res.sha}`, reviewer: { role: 'human' } });
      }
      await cleanup();
      return { ok: true, status: 'merged', sha: res.sha };
    }
    emit('human_decision', { decision: 'reject', note });
    await cleanup();
    return { ok: true, status: 'rejected', note };
  }

  // One decision at a time; a failed approve can be retried, a finished one cannot.
  let deciding = null;
  let finished = null;
  function decideMerge(args) {
    if (finished) return Promise.resolve(finished);
    if (deciding) return Promise.reject(new Error('A merge decision for this run is already in progress.'));
    deciding = decide(args).then(out => { finished = out; return out; }).finally(() => { deciding = null; });
    return deciding;
  }

  return { decideMerge, cleanup };
}

async function runFactoryGoal({
  runId = `run-${crypto.randomUUID().slice(0, 8)}`,
  goal,
  sourceRepo,
  factoryDir,
  // Where agents work (worktrees, merge candidate); outside every repo in the
  // app (see factoryWorkDir). Defaults to the factory dir.
  workDir,
  privacyTier = 'private',
  verifyCmd = 'npm test',
  setupCmd = '',
  planner = DEFAULT_FACTORY_ROLES.planner,
  builders = DEFAULT_FACTORY_ROLES.builders,
  reviewer,
  fallback = DEFAULT_FACTORY_ROLES.fallback,
  maxRetries = 2,
  // Retry of a failed run: { baseSha, tasks, kept: [{ taskId, agentId,
  // provider, model, branch, sha }] }. The plan is reused, and tasks whose
  // builders passed keep their work; only the others are built again.
  retryFrom = null,
  store,
  mcp,
  runTurn = defaultRunTurn,
  runCommand = defaultRunCommand,
  onEvent,
  signal,
}) {
  const emit = makeEmitter({ runId, onEvent, store });
  // An empty test command means the operator chose to run without tests:
  // no gate runs, and the approval screen says so.
  verifyCmd = String(verifyCmd ?? '').trim();
  const noTests = !verifyCmd;

  if (!goal || !String(goal).trim()) throw new Error('Factory run requires a non-empty goal.');
  if (!sourceRepo) throw new Error('Factory run requires a sourceRepo path.');

  // 1. Validate planner + builder routes up front (OpenRouter & privacy checks).
  const activeBuilders = builders && builders.length ? builders : DEFAULT_FACTORY_ROLES.builders;
  if (activeBuilders.length > 2) return { ok: false, runId, status: 'blocked', reason: `${activeBuilders.length} builders were given; the factory runs at most 2.` };
  for (const [roleName, seat] of [['planner', planner], ...activeBuilders.map(b => ['builder', b])]) {
    const check = validateRoute({ provider: seat.provider, model: seat.model, privacyTier, role: roleName });
    if (!check.ok) return { ok: false, runId, status: 'blocked', reason: check.reason };
  }
  if (reviewer?.provider) {
    const check = validateRoute({ provider: reviewer.provider, model: reviewer.model, privacyTier, role: 'reviewer' });
    if (!check.ok) return { ok: false, runId, status: 'blocked', reason: check.reason };
  }

  emit('run_started', { goal, sourceRepo, privacyTier, verifyCmd, noTests, setupCmd, planner, builders: activeBuilders, reviewer: reviewer || null });

  // Everything the run creates in the factory clone, so any exit can remove it.
  let clone = null;
  let cmdSeq = 0;
  const owned = [];
  const cleanupAll = async () => {
    if (!clone) return;
    while (owned.length) await removeWorktree({ factoryRepo: clone.factoryRepo, ...owned.pop() });
  };
  const fail = async (status, reason, extra = {}) => {
    await cleanupAll();
    emit('run_failed', { status, reason: String(reason || '') });
    return { ok: false, runId, status, reason, ...extra };
  };
  const aborted = () => signal?.aborted;

  const execCmd = (cmd, cwd, tag = 'cmd', opts = {}) => {
    cmdSeq += 1;
    const logFile = clone?.factoryDir
      ? path.join(clone.factoryDir, 'logs', runId, `${String(cmdSeq).padStart(2, '0')}-${tag}`)
      : '';
    return runCommand(cmd, cwd, { signal, logFile, ...opts });
  };

  // Every fresh worktree gets the operator's setup command (dependencies)
  // before anything runs in it. Returns { ok, keep } (see prepareWorktree).
  setupCmd = String(setupCmd || '').trim();
  const setupWorktree = async (dir, where) => {
    if (!setupCmd) return { ok: true, keep: [] };
    const prep = await prepareWorktree({ worktreePath: dir, setupCmd, runSetup: (cmd, cwd) => execCmd(cmd, cwd, `setup-${where}`) });
    emit('setup', { where, cmd: setupCmd, ok: prep.ok, kept: prep.keep, restored: prep.restored, output: prep.ok ? '' : prep.result?.output || '' });
    return prep;
  };

  // Helper to run an agent turn with MCP identity token + audit logging.
  // Connects Claude, Codex and Kilo to the local pool MCP; agy can't be
  // limited to that one server, so it gets none (see providers/agy.js).
  async function invokeAgent({ role, agentId, taskId = '', provider, model, effort = '', cwd, mode, prompt, session }) {
    let tokenRec = null;
    let mcpConfigPath;
    let mcpConfig;
    const extraEnv = {};
    if (mcp && PROVIDERS[provider]?.poolAccess !== false) {
      tokenRec = mcp.registerAgentToken({ runId, taskId, agentId, role, provider, model, sessionId: session || '', gitHead: clone.baseSha });
      const info = await mcp.start();
      extraEnv.POOL_MCP_URL = info.url;
      extraEnv.POOL_AGENT_TOKEN = tokenRec.token;
      mcpConfig = { name: 'delta_pool', url: info.url, token: tokenRec.token, tokenEnvVar: 'POOL_AGENT_TOKEN' };
      if (provider === 'claude') {
        mcpConfigPath = mcp.writeClaudeMcpConfig({ dir: path.join(clone.factoryDir, 'tmp'), token: tokenRec.token, name: mcpConfig.name });
      }
      prompt = `${prompt}\n\n${poolNote(mcpConfig.name, role)}`;
    }
    emit('agent_turn_start', { role, agentId, taskId, provider, model, effort, mode, prompt });
    try {
      const res = await runTurn({
        provider,
        model,
        effort,
        prompt,
        session,
        cwd,
        mode,
        mcpConfigPath,
        mcpConfig,
        extraEnv,
        signal,
        onText: text => onEvent?.({ type: 'agent_text', runId, agentId, role, provider, text }),
        onNote: note => emit('agent_note', { role, agentId, taskId, provider, note }),
      });
      if (!res.ok) {
        const q = classifyQuotaError(res.text, provider);
        emit('agent_turn_error', { role, agentId, taskId, provider, model, kind: res.kind, text: res.text, quota: q });
        return { ...res, quota: q };
      }
      emit('agent_turn_done', { role, agentId, taskId, provider, model, ms: res.ms, session: res.session, text: res.text });
      return res;
    } finally {
      if (tokenRec && mcp) mcp.revokeToken(tokenRec.token);
      // The config file holds the (now revoked) token; don't leave it lying around.
      if (mcpConfigPath) { try { fs.unlinkSync(mcpConfigPath); } catch {} }
    }
  }

  // Retries once on DEFAULT_FACTORY_ROLES.fallback when a planner or builder
  // hits a quota/rate-limit error, provided the fallback route is distinct and
  // allowed for this repo's privacy tier.
  async function invokeWithQuotaFallback(opts) {
    const first = await invokeAgent(opts);
    if (first.ok || aborted()) return { res: first, usedProvider: opts.provider, usedModel: opts.model || '', fellBack: false };
    const q = first.quota || classifyQuotaError(first.text, opts.provider);
    if (!q.quotaLimited || !fallback?.provider) {
      return { res: first, usedProvider: opts.provider, usedModel: opts.model || '', fellBack: false };
    }
    if (fallback.provider === opts.provider && (fallback.model || '') === (opts.model || '')) {
      return { res: first, usedProvider: opts.provider, usedModel: opts.model || '', fellBack: false };
    }
    const check = validateRoute({ provider: fallback.provider, model: fallback.model || '', privacyTier, role: opts.role });
    if (!check.ok) {
      return { res: first, usedProvider: opts.provider, usedModel: opts.model || '', fellBack: false };
    }
    emit('quota_fallback', {
      role: opts.role,
      agentId: opts.agentId,
      taskId: opts.taskId || '',
      fromProvider: opts.provider,
      fromModel: opts.model || '',
      toProvider: fallback.provider,
      toModel: fallback.model || '',
      reason: q.reason || 'Quota limit reached',
    });
    const retry = await invokeAgent({
      ...opts,
      provider: fallback.provider,
      model: fallback.model || '',
      effort: fallback.effort || '',
      session: '',
    });
    return { res: retry, usedProvider: fallback.provider, usedModel: fallback.model || '', fellBack: true };
  }

  try {
    clone = await ensureFactoryClone({ sourceRepo, factoryDir });
    workDir = path.resolve(workDir || clone.factoryDir);
    emit('clone_ready', { factoryRepo: clone.factoryRepo, baseBranch: clone.baseBranch, baseSha: clone.baseSha, workDir });
    // Said now, not first at approval after all the agents' work.
    const dirty = await uncommittedChanges(sourceRepo);
    if (dirty.length) emit('source_dirty', { baseSha: clone.baseSha, files: dirty });
    // Instruction files above the work folder reach every agent as hidden
    // context (the repo's own AGENTS.md inside a worktree is meant for them).
    const inherited = inheritedContext(workDir);
    if (inherited.length) emit('context_warning', { workDir, files: inherited });
    const poolHits = store ? store.searchPool({ query: goal, status: 'verified', limit: 6 }) : [];

    let tasks;
    const keptWork = new Map();
    if (retryFrom) {
      // The kept branches now belong to this run: a failure cleans them up
      // unless it keeps them again for another retry.
      for (const k of retryFrom.kept || []) if (k.branch) owned.push({ worktreePath: '', branch: k.branch });
      // Only the same commit makes the kept work and the plan still fit.
      if (clone.baseSha !== retryFrom.baseSha) {
        return await fail('base_moved', `The repo has moved on since the failed run (it was at ${String(retryFrom.baseSha).slice(0, 10)}, now ${clone.baseSha.slice(0, 10)}), so its plan and kept work may no longer fit. Start a new run.`);
      }
      for (const k of retryFrom.kept || []) {
        const head = await branchHead(clone.factoryRepo, k.branch);
        if (head !== k.sha) return await fail('error', `The work kept for ${k.taskId} (branch ${k.branch}) is gone or has changed. Start a new run.`);
        keptWork.set(k.taskId, k);
      }
      tasks = JSON.parse(JSON.stringify(retryFrom.tasks || []));
      emit('retry_started', { kept: [...keptWork.keys()], rebuilt: tasks.filter(t => !keptWork.has(t.id)).map(t => t.id) });
    } else {
      // 2. Stage 1: Planner
      emit('stage', { stage: 'planner' });
      // The planner reads the code it plans for: a read-only turn in its own
      // checkout of the exact commit the run builds on. (The clone's own
      // checkout is whatever it was first cloned at, and fetch never moves it.)
      const planWt = await createTaskWorktree({
        factoryRepo: clone.factoryRepo,
        factoryDir: clone.factoryDir,
        workDir,
        baseSha: clone.baseSha,
        runId,
        taskId: 'planner',
      });
      owned.push({ worktreePath: planWt.worktreePath, branch: planWt.branch });
      const planAttempt = await invokeWithQuotaFallback({
        role: 'planner',
        agentId: 'planner',
        provider: planner.provider,
        model: planner.model,
        effort: planner.effort,
        cwd: planWt.worktreePath,
        mode: 'review',
        prompt: buildPlannerPrompt({ goal, poolHits, verifyCmd }),
      });
      owned.splice(owned.findIndex(o => o.branch === planWt.branch), 1);
      await removeWorktree({ factoryRepo: clone.factoryRepo, worktreePath: planWt.worktreePath, branch: planWt.branch });
      const planRes = planAttempt.res;
      if (aborted()) return await fail('aborted', 'Stopped by the operator.');
      if (!planRes.ok) return await fail('planner_failed', planRes.text);

      let plan;
      try {
        plan = parseJsonBlock(planRes.text);
      } catch (e) {
        return await fail('planner_invalid', e.message);
      }
      if (plan.status === 'SPEC_CONFLICT') {
        emit('spec_conflict', { source: 'planner', reason: plan.reason });
        return await fail('spec_conflict', plan.reason);
      }

      tasks = Array.isArray(plan.tasks) ? plan.tasks : [];
      if (!tasks.length) return await fail('planner_invalid', 'Planner emitted zero tasks.');
      // The planner is told "at most 2". More is a bad plan, reported in full, never cut down.
      if (tasks.length > 2) return await fail('planner_invalid', `Planner emitted ${tasks.length} tasks; the factory runs at most 2. Its full plan:\n${JSON.stringify(plan, null, 2)}`);
      const ids = new Set();
      for (const [i, t] of tasks.entries()) {
        if (!t || typeof t !== 'object') return await fail('planner_invalid', `Task ${i + 1} is not an object.`);
        t.id = String(t.id || `t${i + 1}`);
        if (ids.has(t.id)) t.id = `${t.id}-${i + 1}`;
        ids.add(t.id);
        for (const key of ['ownedGlobs', 'readOnlyGlobs']) {
          const norm = await normalizeScopeGlobs(Array.isArray(t[key]) ? t[key].map(String) : [], { repoDir: clone.factoryRepo, baseSha: clone.baseSha });
          if (!norm.ok) return await fail('planner_invalid', `Task ${t.id} ${key}: ${norm.reason}`);
          t[key] = norm.globs;
        }
        // No owned files means the whole repo, which is only safe when one
        // builder works alone; two builders without scopes would collide.
        if (!t.ownedGlobs.length) {
          if (tasks.length > 1) return await fail('planner_invalid', `Task ${t.id} has no owned files; with two tasks each one needs its own file scope.`);
          t.ownedGlobs = ['**'];
        }
        if (t.verifyCmd && noTests) {
          emit('command_rejected', { role: 'planner', taskId: t.id, cmd: String(t.verifyCmd), reason: 'This run has no test command, so task checks are not run.' });
          t.verifyCmd = '';
        } else if (t.verifyCmd) {
          const cmdCheck = validateShellCommand(t.verifyCmd, { operatorCmd: verifyCmd });
          if (!cmdCheck.ok) {
            emit('command_rejected', { role: 'planner', taskId: t.id, cmd: String(t.verifyCmd), reason: cmdCheck.reason, fallbackCmd: verifyCmd });
            t.verifyCmd = '';
          }
        }
      }
    }
    const scopeCheck = checkScopeDisjoint(tasks);
    if (!scopeCheck.ok) return await fail('scope_overlap', scopeCheck.reason);

    // 3. Stage 2: Parallel Builders (up to 2) in isolated worktrees
    emit('stage', { stage: 'builders', tasks: tasks.map(t => ({ id: t.id, title: t.title, ownedGlobs: t.ownedGlobs, verifyCmd: noTests ? '' : t.verifyCmd || (tasks.length > 1 ? `${verifyCmd} (on all tasks combined)` : verifyCmd) })) });

    // Which check gates each builder. The operator's full command needs every
    // task's part, so in a run with two tasks it cannot pass in a worktree that
    // holds one part only: using it there failed every attempt of a correct
    // builder. A task with no usable check of its own is therefore checked
    // with the full command on the combined result (the merge gate), and a
    // failure there goes back to its builder as its next attempt, from the
    // same retry budget. A single task holds all the work, so the full
    // command still gates it in its own worktree.
    const combinedCheck = tasks.length > 1;
    for (const t of tasks) t.gateCmd = t.verifyCmd || (combinedCheck ? '' : verifyCmd);

    async function startBuilder(task, idx) {
      const seat = activeBuilders[idx % activeBuilders.length];
      const agentId = seat.id || `builder-${seat.provider}-${idx + 1}`;
      const wt = await createTaskWorktree({
        factoryRepo: clone.factoryRepo,
        factoryDir: clone.factoryDir,
        workDir,
        baseSha: clone.baseSha,
        runId,
        taskId: task.id,
        readOnlyGlobs: task.readOnlyGlobs,
        prepare: dir => setupWorktree(dir, task.id),
      });
      owned.push({ worktreePath: wt.worktreePath, branch: wt.branch });
      const prep = wt.prepared;
      if (!prep.ok) throw new SetupError(`The setup command "${setupCmd}" failed in the worktree for ${task.id}:\n${prep.result?.output || ''}`);
      const scopedLessons = store ? store.searchPool({ query: `${task.title} ${task.outcome}`, scope: task.ownedGlobs[0] || '', limit: 4 }) : [];
      return {
        task,
        agentId,
        wt,
        currentProvider: seat.provider,
        currentModel: seat.model || '',
        currentEffort: seat.effort || '',
        session: '',
        card: buildBuilderTaskCard(task, task.gateCmd || verifyCmd, { combined: !task.gateCmd, noTests }),
        background: buildBuilderBackground(goal, scopedLessons),
        feedback: '',
        lastReason: 'Verification failed',
        attempts: 0,
        keep: prep.keep,
      };
    }

    const attemptsLeft = b => b.attempts < maxRetries + 1;

    // Runs attempts until the task passes its gate or its attempts run out. A
    // task checked on the combined result passes here once its edits are in
    // scope; the merge gate then checks it.
    async function runBuilder(b) {
      const { task, agentId, wt } = b;
      const cmd = task.gateCmd;
      while (attemptsLeft(b)) {
        const attempt = ++b.attempts;
        if (aborted()) return { taskId: task.id, agentId, provider: b.currentProvider, model: b.currentModel, ok: false, status: 'aborted', reason: 'Stopped by the operator.' };

        const attemptOut = await withBuilderPrompt({
          provider: b.currentProvider,
          worktreePath: wt.worktreePath,
          card: b.card,
          background: b.background,
          feedback: b.feedback,
        }, prompt => invokeWithQuotaFallback({
          role: 'builder',
          agentId,
          taskId: task.id,
          provider: b.currentProvider,
          model: b.currentModel,
          effort: b.currentEffort,
          cwd: wt.worktreePath,
          mode: 'build',
          prompt,
          session: b.session,
        }));
        const turn = attemptOut.res || attemptOut;
        if (attemptOut.fellBack) {
          b.currentProvider = attemptOut.usedProvider;
          b.currentModel = attemptOut.usedModel;
          b.currentEffort = fallback?.effort || '';
          b.session = '';
        }
        const base = { taskId: task.id, agentId, provider: b.currentProvider, model: b.currentModel };
        if (aborted()) return { ...base, ok: false, status: 'aborted', reason: 'Stopped by the operator.' };
        if (!turn.ok) return { ...base, ok: false, status: 'builder_failed', reason: turn.text };
        if (turn.session) b.session = turn.session;

        if (/^SPEC_CONFLICT\s*:/i.test(turn.text.trim())) {
          return { ...base, ok: false, status: 'spec_conflict', reason: turn.text.trim() };
        }

        const scan = await scanDiff({
          worktreePath: wt.worktreePath,
          baseSha: wt.baseSha,
          ownedGlobs: task.ownedGlobs,
          readOnlyGlobs: task.readOnlyGlobs,
          ignore: b.keep,
        });
        emit('diff_scan', { taskId: task.id, agentId, attempt, ok: scan.ok, files: scan.files, outOfScope: scan.outOfScope, touchedReadOnly: scan.touchedReadOnly, gamingFlags: scan.gamingFlags, gamingHits: scan.gamingHits, gamingWarnings: scan.gamingWarnings });

        if (!scan.files.length) {
          b.lastReason = 'The builder made no changes.';
          if (attemptsLeft(b)) {
            b.feedback = `Attempt ${attempt} made no file changes. Complete the assigned task using your file tools.`;
            continue;
          }
          return { ...base, ok: false, status: 'no_changes', reason: b.lastReason };
        }

        if (!scan.ok) {
          b.lastReason = [
            scan.outOfScope.length ? `Out-of-scope edits: ${scan.outOfScope.join(', ')}` : '',
            scan.touchedReadOnly.length ? `Read-only files modified: ${scan.touchedReadOnly.join(', ')}` : '',
            scan.protectedConfigEdits.length ? `Protected files touched: ${scan.protectedConfigEdits.join(', ')}` : '',
            scan.gamingFlags.length ? `Anti-gaming triggers: ${scan.gamingHits.map(h => `${h.rule} in ${h.file}: ${h.line}`).join('; ')}` : '',
          ].filter(Boolean).join('; ');
          if (attemptsLeft(b)) {
            b.feedback = `Policy/scope check failed (attempt ${attempt}): ${b.lastReason}\nRevert disallowed edits and complete the assigned task within its owned files.`;
            continue;
          }
          return { ...base, ok: false, status: 'gate_failed', reason: b.lastReason };
        }

        // Exactly the scanned files are staged and committed; anything the
        // test command writes afterwards is shown and then removed.
        await stageFiles({ worktreePath: wt.worktreePath, files: scan.files });
        const message = `factory(${task.id}): ${task.title || task.id}`;
        if (!cmd) {
          // Checked on the combined result by the merge gate, or not at all
          // in a run without tests.
          const committed = await commitStaged({ worktreePath: wt.worktreePath, message });
          if (noTests) {
            emit('verify_skipped', { taskId: task.id, agentId, attempt });
            return { ...base, ok: true, task, branch: wt.branch, worktreePath: wt.worktreePath, sha: committed.sha };
          }
          emit('verify_combined', { taskId: task.id, agentId, attempt, cmd: verifyCmd });
          return { ...base, ok: true, combined: true, task, branch: wt.branch, worktreePath: wt.worktreePath, sha: committed.sha };
        }

        const checkRes = await execCmd(cmd, wt.worktreePath, `verify-${task.id}-a${attempt}`, cmd === verifyCmd ? {} : { env: AGENT_CMD_ENV });
        emit('verify_gate', { taskId: task.id, agentId, attempt, cmd, ok: checkRes.ok, code: checkRes.code, output: checkRes.output });
        const committed = checkRes.ok ? await commitStaged({ worktreePath: wt.worktreePath, message }) : null;
        const leftovers = await cleanLeftovers({ worktreePath: wt.worktreePath, keep: b.keep });
        if (leftovers.length) emit('test_leftovers', { taskId: task.id, agentId, attempt, cmd, files: leftovers });
        if (checkRes.ok) {
          return { ...base, ok: true, task, branch: wt.branch, worktreePath: wt.worktreePath, sha: committed.sha };
        }
        b.lastReason = checkRes.output || 'Verification failed';
        if (attemptsLeft(b)) {
          b.feedback = `Verification command "${cmd}" failed (attempt ${attempt}). Fix the failure below while preserving the assigned requirements:\n\n${b.lastReason}`;
        }
      }

      return { taskId: task.id, agentId, provider: b.currentProvider, model: b.currentModel, ok: false, status: 'gate_failed', reason: b.lastReason };
    }

    // allSettled: a builder that throws must not leave the other running unobserved.
    const settleAll = async (list, fn) => (await Promise.allSettled(list.map(fn))).map((s, i) => (s.status === 'fulfilled'
      ? s.value
      : { ok: false, status: 'error', taskId: (list[i].task || list[i]).id, reason: s.reason?.message || String(s.reason) }));

    // A task whose work was kept from a failed run is not built again.
    const toBuild = tasks.map((t, i) => [t, i]).filter(([t]) => !keptWork.has(t.id));
    const started = await Promise.allSettled(toBuild.map(([t, i]) => startBuilder(t, i)));
    const startFailed = started.findIndex(s => s.status !== 'fulfilled');
    if (startFailed >= 0) {
      const err = started[startFailed].reason;
      if (aborted()) return await fail('aborted', 'Stopped by the operator.');
      return await fail(err instanceof SetupError ? 'setup_failed' : 'error', err instanceof SetupError ? err.message : `[${toBuild[startFailed][0].id}] ${err?.message || String(err)}`);
    }
    const builders = started.map(s => s.value);
    const keptResults = tasks.filter(t => keptWork.has(t.id)).map(t => ({ ...keptWork.get(t.id), ok: true, kept: true, task: t, worktreePath: '' }));

    // When a builder fails, the work of the builders that passed their own
    // check is kept (branch only), so a retry rebuilds only what failed.
    const failKeepingWork = async (failed, results) => {
      const kept = results.filter(r => r.ok && r.branch && (r.kept || (!r.combined && (r.task.gateCmd || noTests))));
      for (const r of kept) {
        const o = owned.find(x => x.branch === r.branch);
        if (o) o.branch = '';
      }
      const retry = {
        baseSha: clone.baseSha,
        tasks: tasks.map(({ gateCmd, ...t }) => t),
        kept: kept.map(r => ({ taskId: r.taskId, agentId: r.agentId, provider: r.provider, model: r.model || '', branch: r.branch, sha: r.sha })),
      };
      if (kept.length) emit('work_kept', { taskIds: kept.map(r => r.taskId), failedTaskId: failed.taskId });
      return fail(failed.status, `[${failed.taskId}] ${failed.reason}`, { builderResults: results, retry });
    };

    let builderResults = [...keptResults, ...await settleAll(builders, runBuilder)];
    builderResults = tasks.map(t => builderResults.find(r => r.taskId === t.id));
    if (aborted()) return await fail('aborted', 'Stopped by the operator.', { builderResults });
    let failedBuilder = builderResults.find(r => !r.ok);
    if (failedBuilder) return await failKeepingWork(failedBuilder, builderResults);

    // 4. Stage 3: Serial merge queue (throwaway worktree, full operator gate).
    // A failed gate goes back to the builders checked on the combined result,
    // while they have attempts left.
    emit('stage', { stage: 'merge_queue' });
    let candidate;
    for (;;) {
      candidate = await prepareMergeCandidate({
        factoryRepo: clone.factoryRepo,
        factoryDir: clone.factoryDir,
        workDir,
        branches: builderResults.map(r => r.branch),
        baseSha: clone.baseSha,
        runId,
        verifyFn: noTests ? null : async dir => {
          const prep = await setupWorktree(dir, 'merge-candidate');
          if (!prep.ok) return { ...prep.result, ok: false, output: `The setup command "${setupCmd}" failed on the combined result:\n${prep.result?.output || ''}` };
          return execCmd(verifyCmd, dir, 'merge-gate');
        },
      });
      if (candidate.ok) owned.push({ worktreePath: candidate.worktreePath, branch: candidate.candidateBranch });
      emit('merge_gate', { ok: candidate.ok, conflict: Boolean(candidate.conflict), empty: Boolean(candidate.empty), cmd: verifyCmd, noTests, output: candidate.gateResult?.output || '' });
      if (candidate.ok) break;

      const output = candidate.gateResult?.output || 'Verification failed';
      const again = candidate.conflict || candidate.empty || aborted()
        ? []
        : builders.filter(b => !b.task.gateCmd && attemptsLeft(b));
      if (!again.length) {
        const status = candidate.conflict ? 'merge_conflict' : candidate.empty ? 'no_changes' : 'gate_failed';
        return await fail(status, candidate.reason || candidate.gateResult?.output || '', { candidate });
      }
      for (const b of again) {
        b.feedback = `The verification command "${verifyCmd}" failed on all tasks combined (yours and the other task's, which is not in your worktree). Fix what in your owned files causes the failure below; if your part is already right, leave it as it is:\n\n${output}`;
      }
      emit('combined_retry', { taskIds: again.map(b => b.task.id), cmd: verifyCmd, output });
      const retried = await settleAll(again, runBuilder);
      if (aborted()) return await fail('aborted', 'Stopped by the operator.', { builderResults });
      builderResults = builderResults.map(r => retried.find(x => x.taskId === r.taskId) || r);
      failedBuilder = retried.find(r => !r.ok);
      if (failedBuilder) return await failKeepingWork(failedBuilder, builderResults);
    }

    // Test-cheating patterns outside test files can be normal code, so they
    // reach the reviewer and the approval screen as warnings.
    candidate.gamingWarnings = gamingHitsInPatch(candidate.diff).filter(h => !h.blocking);

    // The builders' work now lives on the candidate branch; their worktrees can go.
    for (const b of builderResults) {
      const i = owned.findIndex(o => o.branch === b.branch);
      if (i >= 0) owned.splice(i, 1);
      await removeWorktree({ factoryRepo: clone.factoryRepo, worktreePath: b.worktreePath, branch: b.branch });
    }
    if (aborted()) return await fail('aborted', 'Stopped by the operator.');

    // 5. Stage 4: Blind review of the merged candidate (author rationale redacted).
    emit('stage', { stage: 'blind_review' });
    const authorProviders = builderResults.map(b => b.provider);
    const chosenReviewer = pickReviewer({ authorProviders, requested: reviewer });
    const revCheck = validateRoute({ provider: chosenReviewer.provider, model: chosenReviewer.model, privacyTier, role: 'reviewer' });
    if (!revCheck.ok) return await fail('blocked', revCheck.reason);

    const reviewRes = await withReviewPrompt({
      provider: chosenReviewer.provider,
      worktreePath: candidate.worktreePath,
      parts: { tasks, diffStat: candidate.diffStat, diff: candidate.diff, noTests, gamingWarnings: candidate.gamingWarnings },
    }, prompt => invokeAgent({
      role: 'reviewer',
      agentId: `reviewer-${chosenReviewer.provider}`,
      provider: chosenReviewer.provider,
      model: chosenReviewer.model,
      effort: chosenReviewer.effort,
      cwd: candidate.worktreePath,
      mode: 'review',
      prompt,
    }));
    if (aborted()) return await fail('aborted', 'Stopped by the operator.');

    // A review that could not run or be read is flagged, never treated as a pass.
    let reviewData = { ok: true, summary: '', findings: [] };
    if (reviewRes.ok) {
      try {
        const parsed = parseJsonBlock(reviewRes.text);
        reviewData = { ok: true, summary: String(parsed.summary || ''), findings: Array.isArray(parsed.findings) ? parsed.findings : [] };
      } catch {
        reviewData = { ok: false, summary: `Reviewer reply was not valid JSON; read it yourself before approving:\n${reviewRes.text}`, findings: [] };
      }
    } else {
      reviewData = { ok: false, summary: `No review: the reviewer (${chosenReviewer.provider}) failed (${reviewRes.kind}): ${reviewRes.text}`, findings: [] };
    }

    // Verify blocking repro commands against BOTH the candidate and the base
    // commit so bogus commands (e.g. `exit 1`) or pre-existing failures are
    // downgraded instead of blocking or discarding the run.
    const verifiedFindings = [];
    let baseControlWt = null;
    try {
      for (const [fi, f] of reviewData.findings.entries()) {
        if (!f || typeof f !== 'object') continue;
        if (f.blocking && f.reproCmd) {
          const reproCmd = String(f.reproCmd).trim();
          const cmdCheck = validateShellCommand(reproCmd, { operatorCmd: verifyCmd });
          if (!cmdCheck.ok) {
            emit('command_rejected', { role: 'reviewer', cmd: reproCmd, reason: cmdCheck.reason });
            verifiedFindings.push({
              ...f,
              reproduced: false,
              blocking: false,
              reproBlockedByPolicy: true,
              reproOutput: cmdCheck.reason,
            });
            continue;
          }
          const agentEnv = reproCmd === verifyCmd ? {} : { env: AGENT_CMD_ENV };
          const repro = await execCmd(reproCmd, candidate.worktreePath, `repro-cand-${fi + 1}`, agentEnv);
          if (!repro.ok) {
            if (!baseControlWt) {
              baseControlWt = await createTaskWorktree({
                factoryRepo: clone.factoryRepo,
                factoryDir: clone.factoryDir,
                workDir,
                baseSha: clone.baseSha,
                runId,
                taskId: 'repro-base',
                readOnlyGlobs: [],
              });
              baseControlWt.prep = await setupWorktree(baseControlWt.worktreePath, 'repro-base');
            }
            if (!baseControlWt.prep.ok) {
              // Without the base set up, a failure there proves nothing.
              verifiedFindings.push({
                ...f,
                reproduced: true,
                blocking: false,
                baseSetupFailed: true,
                reproOutput: repro.output,
                baseReproOutput: `The setup command "${setupCmd}" failed on the base commit, so this could not be checked there:\n${baseControlWt.prep.result?.output || ''}`,
              });
              continue;
            }
            const baseRepro = await execCmd(reproCmd, baseControlWt.worktreePath, `repro-base-${fi + 1}`, agentEnv);
            const preExisting = !baseRepro.ok;
            verifiedFindings.push({
              ...f,
              reproduced: true,
              preExisting,
              verifiedRegression: !preExisting,
              blocking: !preExisting,
              reproOutput: repro.output,
              baseReproOutput: baseRepro.output,
            });
          } else {
            verifiedFindings.push({ ...f, reproduced: false, blocking: false, reproOutput: repro.output });
          }
        } else {
          verifiedFindings.push({ ...f, reproduced: false, blocking: false });
        }
      }
    } finally {
      if (baseControlWt) {
        await removeWorktree({ factoryRepo: clone.factoryRepo, worktreePath: baseControlWt.worktreePath, branch: baseControlWt.branch });
      }
    }

    const blockingFindings = verifiedFindings.filter(f => f.blocking);
    const review = { ok: reviewData.ok, reviewer: chosenReviewer, summary: reviewData.summary, findings: verifiedFindings, blockingCount: blockingFindings.length };
    emit('review_complete', { ...review, blockingCount: blockingFindings.length });

    // 6. Stage 5: Await explicit Human Approve / Reject Squash-Merge.
    // Even if verified blocking findings exist, preserve the candidate and
    // surface the marked findings at the human gate instead of discarding work.
    emit('awaiting_approval', {
      candidateBranch: candidate.candidateBranch,
      headSha: candidate.headSha,
      diffStat: candidate.diffStat,
      blockingCount: blockingFindings.length,
      reviewBlocked: blockingFindings.length > 0,
      reviewOk: review.ok,
      noTests,
      gamingWarnings: candidate.gamingWarnings,
    });

    // Everything needed to rebuild the approval gate after a server restart.
    const resume = {
      sourceRepo: clone.sourceRepo,
      factoryRepo: clone.factoryRepo,
      baseBranch: clone.baseBranch,
      baseSha: clone.baseSha,
      candidateBranch: candidate.candidateBranch,
      owned,
    };
    const gate = createApprovalGate({ runId, goal, tasks, review, diffStat: candidate.diffStat, resume, store, onEvent });

    return {
      ok: true,
      runId,
      status: 'awaiting_approval',
      reviewBlocked: blockingFindings.length > 0,
      noTests,
      tasks,
      builderResults: builderResults.map(b => ({ taskId: b.task.id, agentId: b.agentId, provider: b.provider, model: b.model, branch: b.branch, sha: b.sha })),
      candidate: {
        candidateBranch: candidate.candidateBranch,
        headSha: candidate.headSha,
        diffStat: candidate.diffStat,
        diff: candidate.diff,
        gateResult: candidate.gateResult,
        gamingWarnings: candidate.gamingWarnings,
      },
      review,
      resume,
      decideMerge: gate.decideMerge,
      cleanup: gate.cleanup,
    };
  } catch (err) {
    return fail('error', err?.message || String(err));
  }
}

module.exports = {
  runFactoryGoal,
  createApprovalGate,
  parseJsonBlock,
  validateShellCommand,
  defaultRunCommand,
};
