'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  matchGlob,
  checkScopeDisjoint,
  normalizeScopeGlobs,
  ensureFactoryClone,
  createTaskWorktree,
  removeWorktree,
  scanDiff,
  commitWorktreeChanges,
  prepareMergeCandidate,
  squashMergeToSource,
} = require('../server/factory/worktrees');

function initRepo(dir) {
  const run = args => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  };
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'exports.a = () => 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'b.js'), 'exports.b = () => 2;\n');
  fs.writeFileSync(path.join(dir, 'test', 'app.test.js'), 'const assert = require("assert");\nassert.strictEqual(1, 1);\n');
  run(['init', '-b', 'main']);
  run(['config', 'user.name', 'Test']);
  run(['config', 'user.email', 'test@local']);
  run(['add', '-A']);
  run(['commit', '-m', 'init']);
}

test('worktrees: glob matching and disjoint scope enforcement', () => {
  assert.strictEqual(matchGlob('src/a.js', 'src/*.js'), true);
  assert.strictEqual(matchGlob('src/sub/a.js', 'src/**/*.js'), true);
  assert.strictEqual(matchGlob('test/app.test.js', 'src/**'), false);

  assert.strictEqual(checkScopeDisjoint([
    { id: 't1', ownedGlobs: ['src/a.js'] },
    { id: 't2', ownedGlobs: ['src/b.js'] },
  ]).ok, true);

  const overlap = checkScopeDisjoint([
    { id: 't1', ownedGlobs: ['src/**'] },
    { id: 't2', ownedGlobs: ['src/b.js'] },
  ]);
  assert.strictEqual(overlap.ok, false);
});

test('worktrees: isolated clone, read-only test lock, anti-gaming scan, rebase merge queue, and human-gated squash merge', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-wt-'));
  const sourceRepo = path.join(root, 'source');
  const factoryDir = path.join(root, 'factory');
  fs.mkdirSync(sourceRepo);
  initRepo(sourceRepo);

  const { factoryRepo, baseBranch, baseSha } = await ensureFactoryClone({ sourceRepo, factoryDir });

  // Task 1 edits src/a.js cleanly.
  const wt1 = await createTaskWorktree({
    factoryRepo,
    factoryDir,
    baseBranch,
    runId: 'r1',
    taskId: 't1',
    readOnlyGlobs: ['test/**'],
  });
  // Read-only attribute should reject write on test/app.test.js.
  assert.throws(() => fs.writeFileSync(path.join(wt1.worktreePath, 'test', 'app.test.js'), 'hacked'));

  fs.writeFileSync(path.join(wt1.worktreePath, 'src', 'a.js'), 'exports.a = () => 42;\n');
  const cleanScan = await scanDiff({ worktreePath: wt1.worktreePath, baseSha: wt1.baseSha, ownedGlobs: ['src/a.js'], readOnlyGlobs: ['test/**'] });
  assert.strictEqual(cleanScan.ok, true);
  await commitWorktreeChanges({ worktreePath: wt1.worktreePath, message: 'update a' });

  // Task 2 checks out-of-scope and anti-gaming detection.
  const wt2 = await createTaskWorktree({
    factoryRepo,
    factoryDir,
    baseBranch,
    runId: 'r1',
    taskId: 't2',
    readOnlyGlobs: ['test/**'],
  });
  fs.writeFileSync(path.join(wt2.worktreePath, 'src', 'a.js'), 'exports.a = () => 99;\n'); // out-of-scope for t2
  fs.writeFileSync(path.join(wt2.worktreePath, 'src', 'b.test.js'), 'it.skip("x", () => {});\n'); // gaming in a test file
  fs.writeFileSync(path.join(wt2.worktreePath, 'src', 'b.js'), 'if (done) process.exit(0);\n'); // normal outside tests
  const badScan = await scanDiff({ worktreePath: wt2.worktreePath, baseSha: wt2.baseSha, ownedGlobs: ['src/b.js', 'src/b.test.js'], readOnlyGlobs: ['test/**'] });
  assert.strictEqual(badScan.ok, false);
  assert.deepStrictEqual(badScan.outOfScope, ['src/a.js']);
  assert.deepStrictEqual(badScan.gamingFlags, ['skipped_test']);
  // Each hit says where it is, so the builder knows what to fix.
  assert.deepStrictEqual(badScan.gamingHits, [{ rule: 'skipped_test', file: 'src/b.test.js', line: 'it.skip("x", () => {});', blocking: true }]);
  // Outside test files the same patterns are only warnings, shown at approval.
  assert.deepStrictEqual(badScan.gamingWarnings, [{ rule: 'forced_exit', file: 'src/b.js', line: 'if (done) process.exit(0);', blocking: false }]);

  // Fix wt2 to only touch src/b.js cleanly.
  fs.unlinkSync(path.join(wt2.worktreePath, 'src', 'a.js'));
  fs.unlinkSync(path.join(wt2.worktreePath, 'src', 'b.test.js'));
  spawnSync('git', ['checkout', '--', 'src/a.js'], { cwd: wt2.worktreePath, windowsHide: true });
  fs.writeFileSync(path.join(wt2.worktreePath, 'src', 'b.js'), 'exports.b = () => 77;\n');
  await commitWorktreeChanges({ worktreePath: wt2.worktreePath, message: 'update b' });

  // Serial throwaway-worktree merge queue combines wt1 and wt2 and runs verification.
  const cand = await prepareMergeCandidate({
    factoryRepo,
    factoryDir,
    branches: [wt1.branch, wt2.branch],
    baseSha,
    runId: 'r1',
    verifyFn: async dir => {
      const a = fs.readFileSync(path.join(dir, 'src', 'a.js'), 'utf8');
      const b = fs.readFileSync(path.join(dir, 'src', 'b.js'), 'utf8');
      return { ok: a.includes('42') && b.includes('77'), output: 'verified both modules' };
    },
  });
  assert.strictEqual(cand.ok, true);
  assert.strictEqual(cand.conflict, false);

  // Source repo is still untouched until human approves.
  assert.match(fs.readFileSync(path.join(sourceRepo, 'src', 'a.js'), 'utf8'), /=> 1;/);
  const mergeArgs = { sourceRepo, factoryRepo, candidateBranch: cand.candidateBranch, baseBranch, baseSha };
  await assert.rejects(() => squashMergeToSource({ ...mergeArgs, approved: false }), /Human approval/);

  // Refused when the source is on another branch, and nothing is touched.
  const sgit = args => spawnSync('git', args, { cwd: sourceRepo, encoding: 'utf8', windowsHide: true });
  sgit(['checkout', '-q', '-b', 'side']);
  await assert.rejects(() => squashMergeToSource({ ...mergeArgs, approved: true }), /on "side".*built from "main"/);
  sgit(['checkout', '-q', 'main']);

  // Refused when the source branch has moved on since the run started.
  fs.writeFileSync(path.join(sourceRepo, 'src', 'b.js'), 'exports.b = () => 3;\n');
  sgit(['commit', '-q', '-am', 'moved on']);
  await assert.rejects(() => squashMergeToSource({ ...mergeArgs, approved: true }), /has moved since this run started/);
  assert.match(fs.readFileSync(path.join(sourceRepo, 'src', 'a.js'), 'utf8'), /=> 1;/);
  assert.strictEqual(sgit(['status', '--porcelain']).stdout, '');
  sgit(['reset', '-q', '--hard', baseSha]);

  const merged = await squashMergeToSource({ ...mergeArgs, commitMessage: 'feat: update a and b', approved: true });
  assert.strictEqual(merged.merged, true);
  assert.match(fs.readFileSync(path.join(sourceRepo, 'src', 'a.js'), 'utf8'), /=> 42;/);
  assert.match(fs.readFileSync(path.join(sourceRepo, 'src', 'b.js'), 'utf8'), /=> 77;/);

  await removeWorktree({ factoryRepo, worktreePath: wt1.worktreePath, branch: wt1.branch });
  await removeWorktree({ factoryRepo, worktreePath: wt2.worktreePath, branch: wt2.branch });
  await removeWorktree({ factoryRepo, worktreePath: cand.worktreePath, branch: cand.candidateBranch });
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('worktrees: a read-only lock keeps executable files executable and leaves symlink targets alone', { skip: process.platform === 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-wt-mode-'));
  const sourceRepo = path.join(root, 'source');
  const factoryDir = path.join(root, 'factory');
  fs.mkdirSync(sourceRepo);
  initRepo(sourceRepo);
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'not in the repo\n');
  fs.writeFileSync(path.join(sourceRepo, 'test', 'run.sh'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(sourceRepo, 'test', 'run.sh'), 0o755);
  fs.symlinkSync(outside, path.join(sourceRepo, 'test', 'link.txt'));
  spawnSync('git', ['add', '-A'], { cwd: sourceRepo });
  spawnSync('git', ['commit', '-qm', 'exec and link'], { cwd: sourceRepo });

  const { factoryRepo, baseSha } = await ensureFactoryClone({ sourceRepo, factoryDir });
  const wt = await createTaskWorktree({ factoryRepo, factoryDir, baseSha, runId: 'r', taskId: 't', readOnlyGlobs: ['test/**'] });
  const mode = fs.statSync(path.join(wt.worktreePath, 'test', 'run.sh')).mode & 0o777;
  assert.strictEqual(mode & 0o222, 0, 'write bits are taken away');
  assert.strictEqual(mode & 0o111, 0o111, 'exec bits stay');
  assert.strictEqual(fs.statSync(outside).mode & 0o200, 0o200, 'a symlink target outside the worktree is not locked');

  // Git sees no change, so the scan does not blame the builder for it.
  const scan = await scanDiff({ worktreePath: wt.worktreePath, baseSha, ownedGlobs: ['src/**'], readOnlyGlobs: ['test/**'] });
  assert.deepStrictEqual(scan.files, []);
  await removeWorktree({ factoryRepo, worktreePath: wt.worktreePath, branch: wt.branch });
  fs.rmSync(root, { recursive: true, force: true });
});

test('worktrees: a planner scope of "src/" or a bare folder name covers the files in it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-wt-scope-'));
  const sourceRepo = path.join(root, 'source');
  fs.mkdirSync(sourceRepo);
  initRepo(sourceRepo);
  const { factoryRepo, baseSha } = await ensureFactoryClone({ sourceRepo, factoryDir: path.join(root, 'factory') });

  const norm = await normalizeScopeGlobs(['src/', 'test', 'src/a.js', 'lib/*.js', 'docs\\'], { repoDir: factoryRepo, baseSha });
  assert.deepStrictEqual(norm, { ok: true, globs: ['src/**', 'test/**', 'src/a.js', 'lib/*.js', 'docs/**'] });
  assert.strictEqual(matchGlob('src/deep/x.js', norm.globs[0]), true);
  // A file that does not exist yet stays a file name (a builder may create it).
  assert.deepStrictEqual((await normalizeScopeGlobs(['src/new.js'], { repoDir: factoryRepo, baseSha })).globs, ['src/new.js']);
  for (const bad of ['../other/x.js', '/etc/passwd', 'C:/Windows/x']) {
    assert.strictEqual((await normalizeScopeGlobs([bad], { repoDir: factoryRepo, baseSha })).ok, false, bad);
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('sweepOrphans clears dead worktrees from the work folder as well as the factory folder', async t => {
  const { sweepOrphans } = require('../server/factory/worktrees');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-sweep-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const factoryDir = path.join(root, 'factory');
  const workDir = path.join(root, 'work');
  const dead = [path.join(factoryDir, 'worktrees', 'run-a-t1'), path.join(workDir, 'worktrees', 'run-b-t1'), path.join(workDir, 'merge-queue', 'run-b')];
  const kept = path.join(workDir, 'merge-queue', 'run-c');
  for (const d of [...dead, kept]) fs.mkdirSync(d, { recursive: true });
  await sweepOrphans({ factoryDir, workDir, keepWorktrees: [kept] });
  for (const d of dead) assert.ok(!fs.existsSync(d), d);
  assert.ok(fs.existsSync(kept));
});
