'use strict';
// Factory-owned git integration clone, isolated per-task worktrees, glob scope
// & anti-gaming diff scanner, serial throwaway-worktree rebase/gate queue, and
// human-gated squash-merge back to the source repository.
//
// Every git call is asynchronous: this runs inside the HTTP server, and a
// synchronous clone of a big repo would freeze the UI and live logs.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { DEFAULT_FACTORY_DIR } = require('./store');

const PROTECTED_PATTERNS = [
  '.git/**',
  '.claude/**',
  '.codex/**',
  '.kilo/**',
  '.agents/**',
  '.env',
  '.env.*',
];

// Ways to make tests pass without fixing the code. Inside a test file they
// fail the builder's attempt; elsewhere they can be normal code (a CLI that
// exits with process.exit(0), a Python class with __eq__), so they are shown
// as warnings at approval instead. OpenRouter is refused everywhere: the
// app never uses it.
const GAMING_RULES = [
  { name: 'skipped_test', re: /^\+.*\b(?:test|it|describe)\.(?:skip|todo|only)\s*\(/m },
  { name: 'forced_exit', re: /^\+.*\bprocess\.exit\s*\(\s*0\s*\)/m },
  { name: 'trivial_assert', re: /^\+.*\bassert(?:\.ok)?\s*\(\s*true\s*\)/m },
  { name: 'eq_override', re: /^\+.*\bdef\s+__eq__\b/m },
  { name: 'openrouter_ref', re: /^\+.*openrouter/im, everywhere: true },
];

const TEST_DIRS = new Set(['test', 'tests', '__tests__', '__test__', 'spec', 'specs', 'testing', 'e2e']);
const TEST_FILE_RE = /^(?:test_.+\.py|conftest\.py|.+_test\.[^.]+|.+[._-](?:test|tests|spec)\.[^.]+)$/i;
// FooTest.java, BarTests.cs: case matters, or Latest.java would count.
const TEST_CLASS_RE = /^.+Tests?\.(?:java|kt|cs|swift|scala|groovy|php)$/;

// A file that is a test, or lives where tests live.
function isTestPath(file) {
  const parts = normalizeRel(String(file || '')).split('/');
  const base = parts.pop();
  return parts.some(p => TEST_DIRS.has(p.toLowerCase())) || TEST_FILE_RE.test(base) || TEST_CLASS_RE.test(base);
}

// Each added line of a patch is checked on its own, so a hit names its file
// and line. blocking: the hit fails the attempt (see GAMING_RULES).
function gamingHitsInPatch(patch) {
  const hits = [];
  let current = '';
  for (const l of String(patch || '').split(/\r?\n/)) {
    if (l.startsWith('+++ ')) { current = l.slice(4).replace(/^b\//, ''); continue; }
    if (!l.startsWith('+')) continue;
    for (const rule of GAMING_RULES) {
      if (!rule.re.test(l)) continue;
      hits.push({ rule: rule.name, file: current, line: l.slice(1).trim(), blocking: Boolean(rule.everywhere) || isTestPath(current) });
    }
  }
  return hits;
}

// input: text for git's stdin (a path list, so a long list never hits the
// Windows command-line limit). env: extra variables for this call.
function git(cwd, args, { input, env } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn('git', args, {
        cwd,
        windowsHide: true,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        ...(env ? { env: { ...process.env, ...env } } : {}),
      });
      if (input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(input); }
    } catch (e) {
      resolve({ ok: false, code: -1, stdout: '', stderr: e.message });
      return;
    }
    const out = [], err = [];
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => err.push(d));
    child.on('error', e => resolve({ ok: false, code: -1, stdout: '', stderr: e.message }));
    child.on('close', code => resolve({
      ok: code === 0,
      code: code ?? -1,
      stdout: Buffer.concat(out).toString('utf8').trimEnd(),
      stderr: Buffer.concat(err).toString('utf8').trimEnd(),
    }));
  });
}

async function mustGit(cwd, args, label, opts) {
  const r = await git(cwd, args, opts);
  if (!r.ok) throw new Error(`${label || 'git ' + args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
}

// One chain of git work per factory clone at a time (clone sync, worktree
// add/remove, merge queue), so concurrent runs never race on the same .git.
const repoLocks = new Map();
function withRepoLock(key, fn) {
  const prev = repoLocks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  repoLocks.set(key, tail);
  tail.then(() => { if (repoLocks.get(key) === tail) repoLocks.delete(key); });
  return next;
}

function normalizeRel(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

// Is file one of these paths, or inside one of these folders ("dir/")?
const underAny = (file, prefixes) => prefixes.some(p => (p.endsWith('/') ? file.startsWith(p) : file === p));

function globToRegExp(glob) {
  const norm = normalizeRel(glob);
  let re = '^';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') { re += '(?:.*/)?'; i += 2; }
        else { re += '.*'; i += 1; }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  re += '$';
  return new RegExp(re);
}

function matchGlob(filePath, pattern) {
  return globToRegExp(pattern).test(normalizeRel(filePath));
}

function matchAnyGlob(filePath, globs = []) {
  const norm = normalizeRel(filePath);
  return globs.some(g => matchGlob(norm, g));
}

function globPrefix(pattern) {
  return normalizeRel(pattern).split(/[*?]/)[0];
}

function finalSegmentDisjoint(na, nb) {
  const segA = na.split('/').pop() || '';
  const segB = nb.split('/').pop() || '';
  if (!segA || !segB || segA === '**' || segB === '**') return false;
  const wildA = /[*?]/.test(segA);
  const wildB = /[*?]/.test(segB);
  if (!wildA && !wildB && segA !== segB) return true;
  if (!wildA && wildB && !matchGlob(segA, segB)) return true;
  if (wildA && !wildB && !matchGlob(segB, segA)) return true;
  const extA = path.extname(segA);
  const extB = path.extname(segB);
  if (extA && extB && !/[*?]/.test(extA) && !/[*?]/.test(extB) && extA.toLowerCase() !== extB.toLowerCase()) {
    return true;
  }
  return false;
}

function globsOverlap(globsA = [], globsB = []) {
  for (const a of globsA) {
    const na = normalizeRel(a);
    const pa = globPrefix(na);
    for (const b of globsB) {
      const nb = normalizeRel(b);
      const pb = globPrefix(nb);
      if (na === nb) return `${na} == ${nb}`;
      if (finalSegmentDisjoint(na, nb)) continue;
      if (matchGlob(pa || 'a', nb) || matchGlob(pb || 'a', na)) return `${na} <-> ${nb}`;
      if (!pa || !pb || pa.startsWith(pb) || pb.startsWith(pa)) {
        // Exact non-wildcard prefixes that don't actually collide (e.g. a.js vs ab.js)
        // are distinguished when neither has wildcards.
        const wild = /[*?]/.test(na) || /[*?]/.test(nb);
        if (wild) return `${na} <-> ${nb}`;
      }
    }
  }
  return null;
}

function checkScopeDisjoint(cards = []) {
  for (let i = 0; i < cards.length; i++) {
    for (let j = i + 1; j < cards.length; j++) {
      const hit = globsOverlap(cards[i].ownedGlobs || [], cards[j].ownedGlobs || []);
      if (hit) {
        return {
          ok: false,
          reason: `Overlapping scope between "${cards[i].id}" and "${cards[j].id}": ${hit}`,
        };
      }
    }
  }
  return { ok: true };
}

// Turns a planner's scope into globs the scan can match: "src/" and a bare
// folder name ("src", when it is a folder at the base commit) both mean
// everything under it. A glob that climbs out of the repo ("..") or is
// absolute is refused, since no file in the worktree could ever match it.
async function normalizeScopeGlobs(globs = [], { repoDir, baseSha } = {}) {
  const out = [];
  for (const raw of globs) {
    const original = String(raw || '').trim();
    if (!original) continue;
    if (path.isAbsolute(original) || /^[A-Za-z]:/.test(original) || normalizeRel(original).split('/').includes('..')) {
      return { ok: false, reason: `"${original}" is not a path inside the repository.` };
    }
    let g = normalizeRel(original).replace(/\/+$/, '/');
    if (g.endsWith('/')) g += '**';
    else if (!/[*?]/.test(g) && repoDir && baseSha) {
      const type = await git(repoDir, ['cat-file', '-t', `${baseSha}:${g}`]);
      if (type.ok && type.stdout === 'tree') g += '/**';
    }
    if (!out.includes(g)) out.push(g);
  }
  return { ok: true, globs: out };
}

// Locking takes away only the write bits, and unlocking gives the owner's
// back, so an executable file stays executable (git records that bit, and a
// changed mode would show up as an edit of a read-only file). Symlinks are
// skipped: chmod follows them, and the target may be outside the worktree.
function setReadOnlyForGlobs(worktreePath, globs = [], readonly = true) {
  if (!globs.length || !fs.existsSync(worktreePath)) return [];
  const changed = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { walk(full); continue; }
      const rel = normalizeRel(path.relative(worktreePath, full));
      if (matchAnyGlob(rel, globs)) {
        try {
          const mode = fs.lstatSync(full).mode & 0o7777;
          fs.chmodSync(full, readonly ? mode & ~0o222 : mode | 0o200);
          changed.push(rel);
        } catch {}
      }
    }
  };
  walk(worktreePath);
  return changed;
}

// The factory's own clone of one source repo. Each source gets its own clone,
// so runs on different repos never share history or remotes.
function factoryRepoPath(factoryDir, repoRoot) {
  const name = path.basename(repoRoot).replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 24) || 'repo';
  const key = process.platform === 'win32' ? repoRoot.toLowerCase() : repoRoot;
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);
  return path.join(factoryDir, 'repos', `${name}-${hash}`);
}

async function ensureFactoryClone({ sourceRepo, factoryDir = DEFAULT_FACTORY_DIR } = {}) {
  const absSource = path.resolve(String(sourceRepo || ''));
  if (!sourceRepo || !fs.existsSync(absSource)) {
    throw new Error(`Source repository "${absSource}" does not exist.`);
  }
  const top = await git(absSource, ['rev-parse', '--show-toplevel']);
  if (!top.ok) throw new Error(`"${absSource}" is not inside a git repository.`);
  const repoRoot = path.resolve(top.stdout);
  const headCheck = await git(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  if (!headCheck.ok) {
    throw new Error(`Source repository "${repoRoot}" has no commits yet; commit once before starting the factory.`);
  }
  const branchRes = await git(repoRoot, ['symbolic-ref', '--short', 'HEAD']);
  if (!branchRes.ok || !branchRes.stdout) {
    throw new Error(`Source repository "${repoRoot}" has a detached HEAD; check out the branch the factory should build on.`);
  }
  const baseBranch = branchRes.stdout;
  // The run is pinned to the commit the source is on right now; the merge gate
  // later refuses to merge if the source has moved away from it.
  const baseSha = headCheck.stdout;

  const factoryRepo = factoryRepoPath(factoryDir, repoRoot);
  await withRepoLock(factoryRepo, async () => {
    fs.mkdirSync(path.dirname(factoryRepo), { recursive: true });
    if (!fs.existsSync(path.join(factoryRepo, '.git'))) {
      await mustGit(path.dirname(factoryRepo), ['clone', '--no-hardlinks', repoRoot, factoryRepo], 'clone source repo');
    } else {
      await mustGit(factoryRepo, ['fetch', '--prune', 'origin'], 'fetch origin');
    }
    await mustGit(factoryRepo, ['cat-file', '-e', `${baseSha}^{commit}`], 'find base commit in factory clone');
    await mustGit(factoryRepo, ['config', 'core.longpaths', 'true'], 'enable longpaths');
    await mustGit(factoryRepo, ['config', 'user.name', 'Delta Factory'], 'set factory user.name');
    await mustGit(factoryRepo, ['config', 'user.email', 'factory@delta-dialogue.local'], 'set factory user.email');
    await git(factoryRepo, ['worktree', 'prune']);
  });

  return { factoryRepo, factoryDir, baseBranch, baseSha, sourceRepo: repoRoot };
}

async function resolveBase(factoryRepo, baseSha, baseBranch) {
  if (baseSha) return baseSha;
  return mustGit(factoryRepo, ['rev-parse', `refs/remotes/origin/${baseBranch || 'main'}`], 'resolve base branch');
}

// prepare(worktreePath): runs before the read-only lock (setup may need to
// write anywhere); its result is returned as `prepared`.
// workDir: where worktrees go (see factoryWorkDir); by default the factory dir.
async function createTaskWorktree({ factoryRepo, factoryDir = path.dirname(factoryRepo), workDir = factoryDir, baseSha, baseBranch, runId = 'run', taskId = 'task', readOnlyGlobs = [], prepare }) {
  const slug = `${runId}-${taskId}-${crypto.randomUUID().slice(0, 6)}`.replace(/[^A-Za-z0-9_.-]/g, '-');
  const branch = `factory/${slug}`;
  const worktreesRoot = path.join(workDir, 'worktrees');
  fs.mkdirSync(worktreesRoot, { recursive: true });
  const worktreePath = path.join(worktreesRoot, slug);
  const base = await resolveBase(factoryRepo, baseSha, baseBranch);

  await withRepoLock(factoryRepo, () => mustGit(factoryRepo, ['worktree', 'add', '-b', branch, worktreePath, base], 'create task worktree'));
  let prepared;
  try {
    prepared = prepare ? await prepare(worktreePath) : undefined;
  } catch (err) {
    await removeWorktree({ factoryRepo, worktreePath, branch });
    throw err;
  }
  const lockedFiles = setReadOnlyForGlobs(worktreePath, readOnlyGlobs, true);
  return { worktreePath, branch, baseSha: base, lockedFiles, prepared };
}

// Cleanup never throws: a failed cleanup must not hide the run's real result.
async function removeWorktree({ factoryRepo, worktreePath, branch }) {
  await withRepoLock(factoryRepo, async () => {
    if (worktreePath && fs.existsSync(worktreePath)) {
      // Clear read-only locks first, or Windows refuses to delete the files.
      try { setReadOnlyForGlobs(worktreePath, ['**'], false); } catch {}
      const rm = await git(factoryRepo, ['worktree', 'remove', '--force', worktreePath]);
      if (!rm.ok) {
        try { fs.rmSync(worktreePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
      }
    }
    await git(factoryRepo, ['worktree', 'prune']);
    if (branch) await git(factoryRepo, ['branch', '-D', branch]);
  });
}

// ignore: paths the setup command created before the builder started (see
// prepareWorktree), such as a node_modules folder the repo doesn't ignore.
async function scanDiff({ worktreePath, baseSha, ownedGlobs = [], readOnlyGlobs = [], ignore = [] }) {
  const trackedRes = await mustGit(worktreePath, ['diff', '--name-only', baseSha], 'diff --name-only');
  const untrackedRes = await mustGit(worktreePath, ['ls-files', '--others', '--exclude-standard', ...ignore.map(k => `--exclude=/${k}`)], 'ls-files untracked');
  const tracked = trackedRes ? trackedRes.split(/\r?\n/).filter(Boolean).map(normalizeRel) : [];
  const untracked = untrackedRes ? untrackedRes.split(/\r?\n/).filter(Boolean).map(normalizeRel).filter(f => !underAny(f, ignore)) : [];
  const files = [...new Set([...tracked, ...untracked])];

  const outOfScope = ownedGlobs.length ? files.filter(f => !matchAnyGlob(f, ownedGlobs)) : [];
  const touchedReadOnly = readOnlyGlobs.length ? files.filter(f => matchAnyGlob(f, readOnlyGlobs)) : [];
  const protectedConfigEdits = files.filter(f => matchAnyGlob(f, PROTECTED_PATTERNS));

  let patch = await mustGit(worktreePath, ['diff', '--no-color', '-U2', baseSha], 'diff patch');
  for (const uf of untracked) {
    try {
      const content = fs.readFileSync(path.join(worktreePath, uf), 'utf8');
      patch += `\n+++ b/${uf}\n` + content.split(/\r?\n/).map(l => `+${l}`).join('\n');
    } catch {}
  }

  const allHits = gamingHitsInPatch(patch);
  const gamingHits = allHits.filter(h => h.blocking);
  const gamingWarnings = allHits.filter(h => !h.blocking);
  const gamingFlags = [...new Set(gamingHits.map(h => h.rule))];

  const diffStat = await mustGit(worktreePath, ['diff', '--stat', baseSha], 'diff --stat');
  const ok = !outOfScope.length && !touchedReadOnly.length && !protectedConfigEdits.length && !gamingFlags.length;

  return {
    ok,
    files,
    tracked,
    untracked,
    outOfScope,
    touchedReadOnly,
    protectedConfigEdits,
    gamingFlags,
    gamingHits,
    gamingWarnings,
    diffStat,
    diff: patch,
  };
}

// Stages exactly the files the scan checked, and nothing else. Done before
// the test command runs, so whatever the tests write afterwards (coverage,
// caches, snapshots) can never slip into the commit unchecked.
async function stageFiles({ worktreePath, files = [] }) {
  await mustGit(worktreePath, ['reset', '-q'], 'unstage');
  if (!files.length) return;
  await mustGit(worktreePath, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], 'stage scanned files', { input: `${files.join('\0')}\0`, env: { GIT_LITERAL_PATHSPECS: '1' } });
}

// Runs the operator's setup command (installing dependencies, say) in a
// fresh worktree, so its tests can run. What setup creates that git doesn't
// ignore is returned as `keep`: the scan, staging and cleanup leave it alone.
// Tracked files that setup changed (a rewritten lock file) are put back, so
// they are never counted as the builder's edits.
async function prepareWorktree({ worktreePath, setupCmd, runSetup }) {
  if (!setupCmd) return { ok: true, keep: [], restored: [] };
  const res = await runSetup(setupCmd, worktreePath);
  if (!res.ok) return { ok: false, keep: [], restored: [], result: res };
  const changed = await listLeftovers({ worktreePath });
  const restored = [];
  const keep = [];
  for (const f of changed) {
    const tracked = (await git(worktreePath, ['ls-files', '--error-unmatch', '--', f], { env: { GIT_LITERAL_PATHSPECS: '1' } })).ok;
    if (tracked) restored.push(f); else keep.push(f);
  }
  if (restored.length) await mustGit(worktreePath, ['checkout', '--pathspec-from-file=-', '--pathspec-file-nul'], 'restore files setup changed', { input: `${restored.join('\0')}\0`, env: { GIT_LITERAL_PATHSPECS: '1' } });
  return { ok: true, keep, restored, result: res };
}

// Commits what is staged (see stageFiles), never the rest of the worktree.
async function commitStaged({ worktreePath, message }) {
  const nothing = (await git(worktreePath, ['diff', '--cached', '--quiet'])).ok;
  if (!nothing) await mustGit(worktreePath, ['commit', '-q', '-m', message], 'commit staged changes');
  return { committed: !nothing, sha: await mustGit(worktreePath, ['rev-parse', 'HEAD'], 'rev-parse') };
}

// What changed in the worktree after the builder's files were staged: files
// a test command wrote or changed. keep: paths (folders end in "/") left
// alone, such as installed dependencies.
async function listLeftovers({ worktreePath, keep = [] }) {
  const st = await mustGit(worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], 'status');
  const out = [];
  const parts = st.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    const file = normalizeRel(entry.slice(3));
    if (code[0] === 'R' || code[0] === 'C') i += 1; // the old name follows
    if (code === '??' || code[1] !== ' ') {
      if (!underAny(file, keep)) out.push(file);
    }
  }
  return out;
}

// Puts the worktree back to what is staged: undoes test-run edits to tracked
// files and deletes new files the run left (ignored files and `keep` stay).
async function cleanLeftovers({ worktreePath, keep = [] }) {
  const leftovers = await listLeftovers({ worktreePath, keep });
  if (!leftovers.length) return leftovers;
  await git(worktreePath, ['checkout', '--', '.']);
  const excludes = keep.flatMap(k => ['-e', `/${k}`]);
  await git(worktreePath, ['clean', '-fdq', ...excludes]);
  return leftovers;
}

async function commitWorktreeChanges({ worktreePath, message }) {
  await mustGit(worktreePath, ['add', '-A'], 'stage changes');
  const status = await mustGit(worktreePath, ['status', '--porcelain'], 'check staged status');
  if (!status) return { committed: false, sha: await mustGit(worktreePath, ['rev-parse', 'HEAD'], 'rev-parse') };
  await mustGit(worktreePath, ['commit', '-m', message], 'commit worktree changes');
  return { committed: true, sha: await mustGit(worktreePath, ['rev-parse', 'HEAD'], 'rev-parse') };
}

// Serial merge queue: one candidate per factory clone at a time. Merges the
// builders' branches onto the base in a throwaway worktree and runs the gate
// there. On success the worktree is kept (the reviewer works in it) and the
// caller removes it; on any failure it is removed here, branch and all.
async function prepareMergeCandidate({
  factoryRepo,
  factoryDir = path.dirname(factoryRepo),
  workDir = factoryDir,
  branches = [],
  baseSha,
  baseBranch,
  runId = 'run',
  verifyFn,
}) {
  const base = await resolveBase(factoryRepo, baseSha, baseBranch);
  return withRepoLock(`${factoryRepo}#merge-queue`, async () => {
    const queueRoot = path.join(workDir, 'merge-queue');
    fs.mkdirSync(queueRoot, { recursive: true });
    const slug = `${runId}-${crypto.randomUUID().slice(0, 6)}`.replace(/[^A-Za-z0-9_.-]/g, '-');
    const throwawayPath = path.join(queueRoot, slug);
    const candidateBranch = `candidate/${slug}`;

    await withRepoLock(factoryRepo, () => mustGit(factoryRepo, ['worktree', 'add', '-b', candidateBranch, throwawayPath, base], 'create merge queue worktree'));
    let keep = false;
    try {
      for (const branch of branches) {
        const m = await git(throwawayPath, ['merge', '--no-ff', '--no-edit', branch]);
        if (!m.ok) {
          const conflicted = (await git(throwawayPath, ['diff', '--name-only', '--diff-filter=U'])).stdout
            .split(/\r?\n/).filter(Boolean).map(normalizeRel);
          await git(throwawayPath, ['merge', '--abort']);
          return {
            ok: false,
            conflict: true,
            conflictedFiles: conflicted,
            reason: `Merge conflict integrating ${branch}: ${m.stderr || m.stdout}`,
            candidateBranch: '',
          };
        }
      }

      const diffStat = await mustGit(throwawayPath, ['diff', '--stat', base], 'candidate diff --stat');
      const diff = await mustGit(throwawayPath, ['diff', '--no-color', '-U3', base], 'candidate diff');
      const headSha = await mustGit(throwawayPath, ['rev-parse', 'HEAD'], 'candidate head');
      if (!diff.trim()) {
        return { ok: false, conflict: false, empty: true, reason: 'The builders produced no changes.', candidateBranch: '' };
      }
      const gateResult = verifyFn ? await verifyFn(throwawayPath) : { ok: true, output: 'No verification command configured.' };
      keep = Boolean(gateResult.ok);

      return {
        ok: keep,
        conflict: false,
        conflictedFiles: [],
        candidateBranch: keep ? candidateBranch : '',
        worktreePath: keep ? throwawayPath : '',
        headSha,
        diffStat,
        diff,
        gateResult,
      };
    } finally {
      if (!keep) await removeWorktree({ factoryRepo, worktreePath: throwawayPath, branch: candidateBranch });
    }
  });
}

// Merges only onto the exact branch and commit the run was built from. The
// candidate descends from that commit, so the squash cannot conflict; if the
// repo has moved on, the merge is refused and the run must be redone.
async function squashMergeToSource({ sourceRepo, factoryRepo, candidateBranch, commitMessage, approved, baseBranch, baseSha }) {
  if (approved !== true) {
    throw new Error('Human approval (approved === true) is required before merging into the source repository.');
  }
  if (!baseBranch || !baseSha) {
    throw new Error('squashMergeToSource needs the baseBranch and baseSha the run was built from.');
  }
  const absSource = path.resolve(sourceRepo);
  const branch = await git(absSource, ['symbolic-ref', '--short', 'HEAD']);
  if (!branch.ok || branch.stdout !== baseBranch) {
    throw new Error(`Source repository is on "${branch.ok ? branch.stdout : 'a detached HEAD'}", but this run was built from "${baseBranch}". Switch back to "${baseBranch}" before approving.`);
  }
  const head = await mustGit(absSource, ['rev-parse', 'HEAD'], 'read source HEAD');
  if (head !== baseSha) {
    throw new Error(`Source branch "${baseBranch}" has moved since this run started (${baseSha} -> ${head}). Reject this run and start a new one.`);
  }
  // Untracked files are fine; git refuses on its own if the merge would overwrite one.
  const dirty = await mustGit(absSource, ['status', '--porcelain', '--untracked-files=no'], 'check source repo cleanliness');
  if (dirty) {
    throw new Error('Source repository has uncommitted changes; commit or stash before approving merge.');
  }
  await mustGit(absSource, ['fetch', factoryRepo, candidateBranch], 'fetch candidate branch');
  const merge = await git(absSource, ['merge', '--squash', 'FETCH_HEAD']);
  if (!merge.ok) {
    await git(absSource, ['reset', '--merge']);
    throw new Error(`Squash merge failed and was rolled back: ${merge.stderr || merge.stdout}`);
  }
  const nothingStaged = (await git(absSource, ['diff', '--cached', '--quiet'])).ok;
  if (nothingStaged) return { merged: false, sha: head };
  const commit = await git(absSource, ['commit', '-m', commitMessage || `factory: merge ${candidateBranch}`]);
  if (!commit.ok) {
    await git(absSource, ['reset', '--merge']);
    throw new Error(`Commit of the squash merge failed and was rolled back: ${commit.stderr || commit.stdout}`);
  }
  const sha = await mustGit(absSource, ['rev-parse', 'HEAD'], 'source head');
  return { merged: true, sha };
}

async function branchExists(factoryRepo, branch) {
  if (!branch || !fs.existsSync(path.join(factoryRepo, '.git'))) return false;
  return (await git(factoryRepo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).ok;
}

// Tracked files with changes nobody has committed in the source repo. A run
// builds on the last commit, so agents never see these changes, and the
// approval refuses to merge until they are committed or stashed.
async function uncommittedChanges(sourceRepo) {
  const r = await git(path.resolve(sourceRepo), ['status', '--porcelain', '--untracked-files=no']);
  if (!r.ok) return [];
  return r.stdout.split(/\r?\n/).filter(Boolean).map(l => l.slice(3));
}

// The commit a branch points at, or '' when there is no such branch.
async function branchHead(factoryRepo, branch) {
  if (!branch || !fs.existsSync(path.join(factoryRepo, '.git'))) return '';
  const r = await git(factoryRepo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
  return r.ok ? r.stdout : '';
}

// Runs live in the server's memory, so a run that was in progress when the
// server stopped can never finish. At startup this removes every worktree and
// factory/* or candidate/* branch that no restored run still needs, plus
// leftover MCP config files (their tokens are already revoked).
async function sweepOrphans({ factoryDir, workDir = factoryDir, keepWorktrees = [], keepBranches = [] }) {
  const key = p => {
    const r = path.resolve(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const keepW = new Set(keepWorktrees.map(key));
  const keepB = new Set(keepBranches);
  const removed = { worktrees: [], branches: [] };

  const repos = [];
  const reposDir = path.join(factoryDir, 'repos');
  if (fs.existsSync(reposDir)) for (const d of fs.readdirSync(reposDir)) repos.push(path.join(reposDir, d));
  repos.push(path.join(factoryDir, 'repo')); // the single shared clone of earlier versions

  for (const repo of repos) {
    if (!fs.existsSync(path.join(repo, '.git'))) continue;
    const list = await git(repo, ['worktree', 'list', '--porcelain']);
    const paths = list.stdout.split(/\r?\n/).filter(l => l.startsWith('worktree ')).map(l => l.slice('worktree '.length));
    for (const wt of paths) {
      if (key(wt) === key(repo) || keepW.has(key(wt))) continue;
      await removeWorktree({ factoryRepo: repo, worktreePath: path.resolve(wt) });
      removed.worktrees.push(path.resolve(wt));
    }
    await git(repo, ['worktree', 'prune']);
    const refs = await git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/factory', 'refs/heads/candidate']);
    for (const b of refs.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
      if (keepB.has(b)) continue;
      await git(repo, ['branch', '-D', b]);
      removed.branches.push(b);
    }
  }

  // Folders git no longer knows about.
  const folders = [...new Set([factoryDir, workDir].map(d => path.resolve(d)))]
    .flatMap(d => ['worktrees', 'merge-queue'].map(sub => path.join(d, sub)));
  for (const dir of folders) {
    if (!fs.existsSync(dir)) continue;
    for (const d of fs.readdirSync(dir)) {
      const full = path.join(dir, d);
      if (keepW.has(key(full))) continue;
      try {
        setReadOnlyForGlobs(full, ['**'], false);
        fs.rmSync(full, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        removed.worktrees.push(full);
      } catch {}
    }
  }

  const tmp = path.join(factoryDir, 'tmp');
  if (fs.existsSync(tmp)) {
    for (const f of fs.readdirSync(tmp)) {
      if (/^mcp-.*\.json$/.test(f)) { try { fs.unlinkSync(path.join(tmp, f)); } catch {} }
    }
  }
  return removed;
}

module.exports = {
  branchExists,
  branchHead,
  uncommittedChanges,
  isTestPath,
  gamingHitsInPatch,
  sweepOrphans,
  PROTECTED_PATTERNS,
  matchGlob,
  matchAnyGlob,
  globsOverlap,
  checkScopeDisjoint,
  normalizeScopeGlobs,
  setReadOnlyForGlobs,
  factoryRepoPath,
  ensureFactoryClone,
  createTaskWorktree,
  removeWorktree,
  scanDiff,
  stageFiles,
  commitStaged,
  listLeftovers,
  cleanLeftovers,
  prepareWorktree,
  commitWorktreeChanges,
  prepareMergeCandidate,
  squashMergeToSource,
};
