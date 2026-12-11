'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseCommand, createDiscourseState, applyCommand, resolveMemberPersona } = require('../server/commands');
const { createReportBoard, extractReportPatch } = require('../server/report-board');
const { runCouncil } = require('../server/council');

test('commands: parse and apply REFRAME, SPLIT, YIELD, NODE, ELEVATE, STACK, CONVERGE, CLEAR', () => {
  assert.strictEqual(parseCommand('not a command'), null);
  const p = parseCommand('REFRAME: Build fast and safe');
  assert.strictEqual(p.name, 'REFRAME');
  assert.strictEqual(p.arg, 'Build fast and safe');

  let state = createDiscourseState('Initial topic');
  ({ state } = applyCommand(state, 'REFRAME: New topic'));
  assert.strictEqual(state.topic, 'New topic');
  ({ state } = applyCommand(state, 'NODE: sqlite-wal'));
  assert.strictEqual(state.focusNode, 'sqlite-wal');
  ({ state } = applyCommand(state, 'ELEVATE'));
  assert.strictEqual(state.elevation, 1);

  const yielded = applyCommand(state, 'YIELD');
  assert.strictEqual(yielded.pause, true);
  assert.strictEqual(yielded.state.paused, true);

  const stack = applyCommand(yielded.state, 'STACK');
  assert.match(stack.systemReply, /REFRAME: New topic/);
  assert.match(stack.systemReply, /YIELD/);

  ({ state } = applyCommand(yielded.state, 'CLEAR'));
  assert.strictEqual(state.focusNode, '');
  assert.strictEqual(state.paused, false);
  assert.strictEqual(state.activeDirective, '');
});

test('self-chosen persona directive applies only on first turn when personaMode is self', () => {
  const m = { id: 'a1', provider: 'agy', personaMode: 'self' };
  const p1 = resolveMemberPersona(m, true);
  const p2 = resolveMemberPersona(m, false);
  assert.match(p1, /define your own persona/i);
  assert.strictEqual(p2, '');
  assert.strictEqual(resolveMemberPersona({ id: 'b1', personaMode: 'none', persona: 'ignored' }, true), '');
});

test('council passes self-persona directive on first turn and picks up dynamic discourse context', async () => {
  const seen = [];
  let directive = '';
  await runCouncil({
    members: [{ id: 'self-seat', provider: 'agy', model: 'hydrogen', personaMode: 'self' }],
    topic: 'Local isolation',
    rounds: 2,
    getContext: () => ({ topic: 'Local isolation', directive }),
    runTurn: async ({ persona, prompt }) => {
      seen.push({ persona, prompt });
      directive = 'Converge on practical tradeoffs.';
      return { ok: true, kind: 'ok', text: 'reply', session: 's1', ms: 2 };
    },
  });
  assert.match(seen[0].persona, /define your own persona/i);
  assert.strictEqual(seen[1].persona, '');
  assert.match(seen[1].prompt, /Converge on practical tradeoffs/);
});

test('report board adds, exports markdown, persists, and clears', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-board-'));
  const board = createReportBoard({ title: 'Factory Review', dir });
  board.addContribution({ heading: 'Safety', author: 'claude', round: 1, content: 'Use worktrees.' });
  const snap = board.snapshot();
  assert.strictEqual(snap.sections.length, 1);
  assert.match(snap.markdown, /# Factory Review/);
  assert.match(snap.markdown, /## Safety \(claude · Round 1\)/);
  assert.ok(fs.existsSync(path.join(dir, 'current-board.md')));

  // Reload from disk confirms persistence.
  const reloaded = createReportBoard({ dir });
  assert.strictEqual(reloaded.snapshot().sections.length, 1);

  assert.strictEqual(reloaded.removeSection(snap.sections[0].id), true);
  assert.strictEqual(reloaded.snapshot().sections.length, 0);
  reloaded.clear('Fresh Title');
  assert.strictEqual(reloaded.snapshot().title, 'Fresh Title');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('collective report: extracts report-patch, applies upserts/removes, respects locks, and reverts revisions', () => {
  const board = createReportBoard({ title: 'Collective Canvas' });
  const raw = 'Here is my spoken take.\n\n```report-patch\n{"summary":"Initial findings","upsert":[{"heading":"Findings","content":"A=1"},{"heading":"Totals","content":"Sum=1"}]}\n```';
  const ext = extractReportPatch(raw);
  assert.strictEqual(ext.cleanText, 'Here is my spoken take.');
  assert.strictEqual(ext.parseError, '');
  assert.ok(ext.patch);

  const r1 = board.applyPatch(ext.patch, { author: 'seat-a', round: 1 });
  assert.strictEqual(r1.changed, true);
  assert.strictEqual(r1.revision, 1);
  assert.deepStrictEqual(r1.added, ['Findings', 'Totals']);

  // Lock Findings so agents cannot overwrite or remove it
  const findingsSec = r1.board.sections.find(s => s.heading === 'Findings');
  board.updateSection(findingsSec.id, { locked: true });

  const r2 = board.applyPatch(
    { summary: 'Update totals', upsert: [{ heading: 'Findings', content: 'OVERWRITTEN' }, { heading: 'Totals', content: 'Sum=2' }] },
    { author: 'seat-b', round: 2 }
  );
  assert.strictEqual(r2.changed, true);
  assert.deepStrictEqual(r2.skippedLocked, ['Findings']);
  assert.deepStrictEqual(r2.updated, ['Totals']);
  assert.strictEqual(r2.board.sections.find(s => s.heading === 'Findings').content, 'A=1');
  assert.strictEqual(r2.board.sections.find(s => s.heading === 'Totals').content, 'Sum=2');

  // Revert back to revision 1
  const reverted = board.revertTo(1);
  assert.ok(reverted);
  assert.strictEqual(reverted.sections.find(s => s.heading === 'Totals').content, 'Sum=1');
});

test('chat box: only commands written as commands are commands; @names at the start address seats', () => {
  const { explicitCommand, addressedSeats } = require('../server/commands');
  assert.deepStrictEqual(explicitCommand('REFRAME: focus on cost'), { name: 'REFRAME', arg: 'focus on cost', raw: 'REFRAME: focus on cost' });
  assert.strictEqual(explicitCommand('CLEAR').name, 'CLEAR');
  assert.strictEqual(explicitCommand('STACK 5').arg, '5');
  assert.strictEqual(explicitCommand('/split the plan').name, 'SPLIT');
  assert.strictEqual(explicitCommand('RESUME').name, 'RESUME');
  for (const plain of ['split this up for me', 'Clear the board', 'Converge please', 'CONVERGE now please', 'Yield to me', 'What do you think?']) {
    assert.strictEqual(explicitCommand(plain), null, plain);
  }
  assert.deepStrictEqual(addressedSeats('@alpha @Beta, what now?', ['alpha', 'beta', 'gamma']), { to: ['alpha', 'beta'], unknown: '' });
  assert.deepStrictEqual(addressedSeats('what now @alpha', ['alpha']), { to: [], unknown: '' });
  assert.deepStrictEqual(addressedSeats('@seat-10 hi', ['seat-1', 'seat-10']), { to: ['seat-10'], unknown: '' });
  assert.deepStrictEqual(addressedSeats('@zed hi', ['alpha']), { to: [], unknown: 'zed' });
});
