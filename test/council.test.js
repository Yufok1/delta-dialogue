'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { runCouncil } = require('../server/council');

test('council: turn order and prompts hold topic plus replies since last turn', async () => {
  const calls = [];
  const members = [
    { id: 'alpha', provider: 'claude', model: 'sonnet', persona: 'P1' },
    { id: 'beta', provider: 'codex', model: 'gpt-6', persona: 'P2' },
    { id: 'gamma', provider: 'agy', model: 'hydrogen', persona: 'P3' },
  ];
  const fakeRunTurn = async ({ provider, model, persona, prompt }) => {
    const id = members.find(m => m.provider === provider && m.model === model).id;
    calls.push({ id, persona, prompt });
    const round = calls.filter(c => c.id === id).length;
    return { ok: true, kind: 'ok', text: `${id}-r${round}`, session: `ses-${id}`, ms: 10 };
  };

  const { transcript } = await runCouncil({ members, topic: 'Tabs or spaces?', rounds: 2, runTurn: fakeRunTurn });

  assert.deepStrictEqual(
    transcript.map(e => `${e.round}:${e.member}:${e.text}`),
    ['1:alpha:alpha-r1', '1:beta:beta-r1', '1:gamma:gamma-r1', '2:alpha:alpha-r2', '2:beta:beta-r2', '2:gamma:gamma-r2']
  );
  assert.deepStrictEqual(transcript[0], { round: 1, member: 'alpha', provider: 'claude', model: 'sonnet', text: 'alpha-r1', ms: 10, kind: 'ok' });

  // Round 1 prompts: each member sees only earlier replies in that round.
  assert.match(calls[0].prompt, /Tabs or spaces\?/);
  assert.doesNotMatch(calls[0].prompt, /Replies since your last turn/);
  assert.match(calls[1].prompt, /\[alpha\]: alpha-r1/);
  assert.match(calls[2].prompt, /\[alpha\]: alpha-r1[\s\S]*\[beta\]: beta-r1/);

  // Round 2 alpha sees beta-r1 and gamma-r1, not its own alpha-r1.
  assert.match(calls[3].prompt, /Tabs or spaces\?/);
  assert.doesNotMatch(calls[3].prompt, /alpha-r1/);
  assert.match(calls[3].prompt, /\[beta\]: beta-r1[\s\S]*\[gamma\]: gamma-r1/);

  // Round 2 beta sees gamma-r1 and alpha-r2, not its own beta-r1.
  assert.doesNotMatch(calls[4].prompt, /beta-r1/);
  assert.match(calls[4].prompt, /\[gamma\]: gamma-r1[\s\S]*\[alpha\]: alpha-r2/);
});

test('council: each seat keeps its own session even when sharing a provider', async () => {
  const seenSessions = [];
  const members = [
    { id: 'kilo-1', provider: 'kilo', model: 'kilo/nvidia/nemotron-3.5-lightning:free', persona: 'One' },
    { id: 'kilo-2', provider: 'kilo', model: 'kilo/google/gemma-4-31b-it:free', persona: 'Two' },
  ];
  const fakeRunTurn = async ({ model, session }) => {
    seenSessions.push({ model, session });
    const tag = model.includes('nemotron') ? 'nemotron-ses' : 'gemma-ses';
    return { ok: true, kind: 'ok', text: 'ok', session: session || tag, ms: 5 };
  };

  await runCouncil({ members, topic: 'Compare caching', rounds: 2, runTurn: fakeRunTurn });

  assert.deepStrictEqual(seenSessions, [
    { model: 'kilo/nvidia/nemotron-3.5-lightning:free', session: '' },
    { model: 'kilo/google/gemma-4-31b-it:free', session: '' },
    { model: 'kilo/nvidia/nemotron-3.5-lightning:free', session: 'nemotron-ses' },
    { model: 'kilo/google/gemma-4-31b-it:free', session: 'gemma-ses' },
  ]);
});

test('council: failing member is reported via onEvent and skipped without stopping', async () => {
  const events = [];
  const prompts = [];
  const members = [
    { id: 'alpha', provider: 'claude', model: 'sonnet', persona: '' },
    { id: 'broken', provider: 'codex', model: 'gpt-6', persona: '' },
    { id: 'gamma', provider: 'agy', model: 'hydrogen', persona: '' },
  ];
  let brokenCalls = 0;
  const fakeRunTurn = async ({ provider, prompt, session }) => {
    prompts.push({ provider, prompt, session });
    if (provider === 'codex') {
      brokenCalls++;
      if (brokenCalls === 1) return { ok: false, kind: 'timeout', text: 'Timed out', session: 'bad-ses', ms: 500 };
      return { ok: true, kind: 'ok', text: 'recovered', session: 'codex-ses-2', ms: 12 };
    }
    return { ok: true, kind: 'ok', text: `${provider}-ok`, session: `${provider}-ses`, ms: 8 };
  };

  const { transcript } = await runCouncil({
    members,
    topic: 'Resilience',
    rounds: 2,
    runTurn: fakeRunTurn,
    onEvent: ev => events.push(ev),
  });

  // Round 1 skipped broken; Round 2 broken recovered cleanly.
  assert.deepStrictEqual(
    transcript.map(e => `${e.round}:${e.member}`),
    ['1:alpha', '1:gamma', '2:alpha', '2:broken', '2:gamma']
  );

  // Failure was reported through onEvent.
  const errEvents = events.filter(e => e.type === 'turn_error');
  assert.strictEqual(errEvents.length, 1);
  assert.deepStrictEqual(errEvents[0], {
    type: 'turn_error',
    round: 1,
    member: 'broken',
    provider: 'codex',
    model: 'gpt-6',
    kind: 'timeout',
    text: 'Timed out',
    ms: 500,
  });

  // Gamma in Round 1 only saw alpha's reply, not broken's error text.
  const gammaR1 = prompts.find(p => p.provider === 'agy');
  assert.match(gammaR1.prompt, /\[alpha\]: claude-ok/);
  assert.doesNotMatch(gammaR1.prompt, /Timed out/);

  // When broken recovered in Round 2, it did NOT receive the failed session and DID receive all missed replies.
  const brokenR2 = prompts.filter(p => p.provider === 'codex')[1];
  assert.strictEqual(brokenR2.session, '');
  assert.match(brokenR2.prompt, /\[alpha\]: claude-ok[\s\S]*\[gamma\]: agy-ok[\s\S]*\[alpha\]: claude-ok/);
});

test('council: OpenRouter model is blocked and skipped', async () => {
  const events = [];
  let called = 0;
  const { transcript } = await runCouncil({
    members: [
      { id: 'bad', provider: 'kilo', model: 'openrouter/free', persona: '' },
      { id: 'good', provider: 'agy', model: 'hydrogen', persona: '' },
    ],
    topic: 'Block test',
    rounds: 1,
    runTurn: async () => { called++; return { ok: true, kind: 'ok', text: 'hi', session: 's', ms: 1 }; },
    onEvent: ev => events.push(ev),
  });

  assert.strictEqual(called, 1);
  assert.deepStrictEqual(transcript.map(e => e.member), ['good']);
  assert.strictEqual(events.find(e => e.type === 'turn_error').kind, 'blocked');
});

test('council: AbortSignal stops the council between turns', async () => {
  const ac = new AbortController();
  const events = [];
  const ran = [];
  const members = [
    { id: 'm1', provider: 'claude', model: 'sonnet', persona: '' },
    { id: 'm2', provider: 'codex', model: 'gpt-6', persona: '' },
    { id: 'm3', provider: 'agy', model: 'hydrogen', persona: '' },
  ];
  const fakeRunTurn = async ({ provider }) => {
    ran.push(provider);
    if (provider === 'claude') ac.abort();
    return { ok: true, kind: 'ok', text: provider, session: provider, ms: 3 };
  };

  const { transcript } = await runCouncil({
    members,
    topic: 'Stop early',
    rounds: 2,
    signal: ac.signal,
    runTurn: fakeRunTurn,
    onEvent: ev => events.push(ev),
  });

  assert.deepStrictEqual(ran, ['claude']);
  assert.deepStrictEqual(transcript.map(e => e.member), ['m1']);
  assert.ok(events.some(e => e.type === 'aborted' && e.round === 1));

  // Pre-aborted signal performs zero turns.
  const pre = new AbortController();
  pre.abort();
  let calls = 0;
  const r2 = await runCouncil({
    members,
    topic: 'Never start',
    rounds: 1,
    signal: pre.signal,
    runTurn: async () => { calls++; return { ok: true, kind: 'ok', text: 'x', session: 's', ms: 1 }; },
  });
  assert.strictEqual(calls, 0);
  assert.deepStrictEqual(r2.transcript, []);
});

test('council: seats talk outside the project, and a workspace that can see instruction files is flagged', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { DEFAULT_CWD } = require('../server/council');
  const { inheritedContext } = require('../server/providers/workspace');
  const repoRoot = path.resolve(__dirname, '..');
  // The default workspace is not inside this repo, so its AGENTS.md is out of reach.
  assert.ok(!path.resolve(DEFAULT_CWD).toLowerCase().startsWith(repoRoot.toLowerCase()), DEFAULT_CWD);
  assert.ok(inheritedContext(path.join(repoRoot, 'data', 'workspace')).some(p => p.endsWith('AGENTS.md')));

  let cwdSeen = '';
  const events = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-ctx-'));
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'project notes');
  await runCouncil({
    members: [{ id: 'a', provider: 'claude' }],
    topic: 't',
    rounds: 1,
    cwd: dir,
    onEvent: ev => events.push(ev),
    runTurn: async ({ cwd }) => { cwdSeen = cwd; return { ok: true, kind: 'ok', text: 'hi', ms: 1 }; },
  });
  assert.strictEqual(cwdSeen, dir);
  const warn = events.find(e => e.type === 'note' && e.member === 'system');
  assert.ok(warn && warn.note.includes('AGENTS.md'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('council folder: each seat is told truthfully whether it can read the folder, and the folder reaches runTurn', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-folder-'));
  fs.writeFileSync(path.join(folder, 'AGENTS.md'), '# notes');
  const seen = [];
  const events = [];
  try {
    await runCouncil({
      members: [{ id: 'c1', provider: 'claude' }, { id: 'x1', provider: 'codex' }],
      topic: 'What could this do?',
      folder,
      rounds: 1,
      runTurn: async ({ provider, prompt, folder: f }) => { seen.push({ provider, prompt, f }); return { ok: true, kind: 'ok', text: 'hi', ms: 1 }; },
      onEvent: ev => events.push(ev),
    });
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  assert.deepStrictEqual(seen.map(s => s.f), [folder, folder]);
  assert.match(seen[0].prompt, /Folder you can read:/);
  assert.ok(seen[0].prompt.includes(folder));
  assert.match(seen[1].prompt, /you can't\. Don't describe its contents/);
  const note = events.find(e => e.type === 'note' && /Folder:/.test(e.note)).note;
  assert.match(note, /Can read it: c1\./);
  assert.match(note, /Can't read it: x1 \(Codex\)\./);
  assert.match(note, /It has AGENTS\.md/);
});

test('council without a folder: prompts say nothing about one', async () => {
  let prompt = '';
  await runCouncil({ members: [{ id: 'c1', provider: 'claude' }], topic: 't', rounds: 1, runTurn: async a => { prompt = a.prompt; return { ok: true, kind: 'ok', text: 'x', ms: 1 }; } });
  assert.doesNotMatch(prompt, /Folder/);
});

test('council collective report: seats see canvas, patch sections as an aside, and spoken replies stay clean', async () => {
  const { createReportBoard } = require('../server/report-board');
  const board = createReportBoard({ title: 'Live Synthesis' });
  const prompts = [];
  const events = [];
  await runCouncil({
    members: [
      { id: 'A', provider: 'claude', model: '' },
      { id: 'B', provider: 'codex', model: '' },
    ],
    topic: 'Evaluate options',
    rounds: 1,
    reportBoard: board,
    runTurn: async ({ prompt }) => {
      prompts.push(prompt);
      if (prompts.length === 1) {
        return {
          ok: true,
          kind: 'ok',
          text: 'Option 1 is faster.\n\n```report-patch\n{"summary":"Added findings","upsert":[{"heading":"Findings","content":"Option 1 is faster."}]}\n```',
          session: 's1',
          ms: 5,
        };
      }
      return {
        ok: true,
        kind: 'ok',
        text: 'Agreed, adding cost totals.\n\n```report-patch\n{"summary":"Added totals","upsert":[{"heading":"Totals","content":"Estimated cost: $0 (local)"}]}\n```',
        session: 's2',
        ms: 5,
      };
    },
    onEvent: ev => events.push(ev),
  });

  // Second seat saw the first seat's Collective Report update in its prompt
  assert.match(prompts[1], /Option 1 is faster\./);
  const doneEvents = events.filter(e => e.type === 'turn_done');
  assert.strictEqual(doneEvents[0].text, 'Option 1 is faster.');
  assert.ok(doneEvents[0].reportChanges);
  assert.strictEqual(events.filter(e => e.type === 'report_updated').length, 2);
  const snap = board.snapshot();
  assert.strictEqual(snap.sections.length, 2);
  assert.strictEqual(snap.sections[1].heading, 'Totals');
});

test('council passes each seat\'s live steps and thinking on as events, in order, before its turn ends', async () => {
  const events = [];
  await runCouncil({
    members: [{ id: 'seat-a', provider: 'claude', model: '', persona: '' }],
    topic: 'Live feed',
    rounds: 1,
    onEvent: ev => events.push(ev),
    runTurn: async ({ onThinking, onActivity, onText }) => {
      onThinking('Plan the search.');
      onActivity('WebSearch: live feed');
      onText('Found it.');
      return { ok: true, kind: 'ok', text: 'Found it.', session: 's', ms: 1 };
    },
  });
  const live = events.filter(e => ['thinking', 'activity', 'text', 'turn_done'].includes(e.type)).map(e => [e.type, e.member, e.text || e.step]);
  assert.deepStrictEqual(live, [
    ['thinking', 'seat-a', 'Plan the search.'],
    ['activity', 'seat-a', 'WebSearch: live feed'],
    ['text', 'seat-a', 'Found it.'],
    ['turn_done', 'seat-a', 'Found it.'],
  ]);
});

// ---- Talking with the seats ----
const { createCouncil, PERSON } = require('../server/council');

const threeSeats = () => [
  { id: 'alpha', provider: 'claude', model: 'm-a' },
  { id: 'beta', provider: 'codex', model: 'm-b' },
  { id: 'gamma', provider: 'agy', model: 'm-c' },
];
// A fake CLI: answers "<seat>-<n>" and keeps one session per seat.
function fakeSeats(members, calls) {
  return async ({ model, prompt, session }) => {
    const id = members.find(m => m.model === model).id;
    calls.push({ id, prompt, session });
    const n = calls.filter(c => c.id === id).length;
    return { ok: true, kind: 'ok', text: `${id}-${n}`, session: `ses-${id}`, ms: 1 };
  };
}

test('chat: a message before any discussion goes round the table in order, each seat seeing the message and the seats before it', async () => {
  const members = threeSeats();
  const calls = [];
  const events = [];
  const council = createCouncil({ members, runTurn: fakeSeats(members, calls), onEvent: ev => events.push(ev) });
  await council.say('What would you each look at first?');

  assert.deepStrictEqual(calls.map(c => c.id), ['alpha', 'beta', 'gamma']);
  assert.match(calls[0].prompt, /No discussion topic has been set yet/);
  assert.ok(calls[0].prompt.includes(`[${PERSON}]: What would you each look at first?`));
  assert.match(calls[0].prompt, /You are the seat named "alpha"/);
  // Beta sees the message and alpha's answer; gamma sees both answers.
  assert.match(calls[1].prompt, /What would you each look at first\?[\s\S]*\[alpha\]: alpha-1/);
  assert.match(calls[2].prompt, /\[alpha\]: alpha-1[\s\S]*\[beta\]: beta-1/);
  assert.match(calls[2].prompt, /one group conversation/);

  // The message is shown the moment it arrives, before any seat answers.
  const types = events.map(e => e.type);
  assert.ok(types.indexOf('user_message') < types.indexOf('turn_start'));
  assert.deepStrictEqual(events.find(e => e.type === 'user_message').text, 'What would you each look at first?');
  assert.deepStrictEqual(council.transcript.map(t => `${t.chatRound}:${t.member}`), ['1:alpha', '1:beta', '1:gamma']);
  assert.strictEqual(council.ran, false);
});

test('chat: the conversation carries into the discussion, with the same sessions', async () => {
  const members = threeSeats();
  const calls = [];
  const council = createCouncil({ members, runTurn: fakeSeats(members, calls) });
  await council.say('Keep it practical.');
  await council.start({ topic: 'Pick a database', rounds: 1 });

  const run = calls.slice(3);
  assert.deepStrictEqual(run.map(c => [c.id, c.session]), [['alpha', 'ses-alpha'], ['beta', 'ses-beta'], ['gamma', 'ses-gamma']]);
  assert.match(run[0].prompt, /Topic:\nPick a database/);
  // Alpha hears what beta and gamma said after it in the chat.
  assert.match(run[0].prompt, /\[beta\]: beta-1[\s\S]*\[gamma\]: gamma-1/);
  assert.doesNotMatch(run[0].prompt, /Keep it practical/);
  assert.strictEqual(council.ran, true);
});

test('chat: a message during a discussion starts a round once the speaking seat finishes, then the discussion carries on', async () => {
  const members = [{ id: 'a', provider: 'claude', model: 'm-a' }, { id: 'b', provider: 'codex', model: 'm-b' }];
  const calls = [];
  let council;
  const inner = fakeSeats(members, calls);
  const runTurn = async args => {
    const res = await inner(args);
    if (calls.length === 1) council.say('Focus on cost, please.');
    return res;
  };
  council = createCouncil({ members, runTurn });
  await council.start({ topic: 'Hosting', rounds: 2 });

  assert.deepStrictEqual(
    council.transcript.map(t => (t.chatRound ? `chat:${t.member}` : `${t.round}:${t.member}`)),
    ['1:a', 'chat:a', 'chat:b', '1:b', '2:a', '2:b']
  );
  // The seat that just spoke answers the message too, and b hears a's answer.
  assert.match(calls[1].prompt, /Focus on cost, please\./);
  assert.match(calls[2].prompt, /Focus on cost, please\.[\s\S]*\[a\]: a-2/);
});

test('chat: a message to one seat by name is answered by that seat, and the others see it later', async () => {
  const members = threeSeats();
  const calls = [];
  const council = createCouncil({ members, runTurn: fakeSeats(members, calls) });
  await council.say('@beta what did you mean?', { to: ['beta'] });
  assert.deepStrictEqual(calls.map(c => c.id), ['beta']);
  assert.ok(calls[0].prompt.includes(`[${PERSON}, to beta]: @beta what did you mean?`));

  await council.say('Thanks. Anyone disagree?');
  assert.deepStrictEqual(calls.slice(1).map(c => c.id), ['alpha', 'beta', 'gamma']);
  assert.match(calls[1].prompt, /to beta\]: @beta what did you mean\?[\s\S]*\[beta\]: beta-1[\s\S]*Anyone disagree\?/);
});

test('chat: messages sent while the seats are answering wait for the next round instead of interrupting it', async () => {
  const members = [{ id: 'a', provider: 'claude', model: 'm-a' }, { id: 'b', provider: 'codex', model: 'm-b' }];
  const calls = [];
  let council;
  const inner = fakeSeats(members, calls);
  const runTurn = async args => {
    const res = await inner(args);
    if (calls.length === 1) council.say('Second thought.');
    return res;
  };
  council = createCouncil({ members, runTurn });
  await council.say('First thought.');
  assert.deepStrictEqual(council.transcript.map(t => `${t.chatRound}:${t.member}`), ['1:a', '1:b', '2:a', '2:b']);
  assert.doesNotMatch(calls[1].prompt, /Second thought/);
  assert.match(calls[2].prompt, /\[b\]: b-1[\s\S]*Second thought\./);
});

test('chat: a paused discussion still answers messages, and resumes only when told', async () => {
  const members = [{ id: 'a', provider: 'claude', model: 'm-a' }];
  const calls = [];
  let paused = true;
  let release;
  const council = createCouncil({
    members,
    runTurn: fakeSeats(members, calls),
    waitIfPaused: () => (paused ? new Promise(r => { release = r; }) : Promise.resolve()),
  });
  const run = council.start({ topic: 'T', rounds: 1 });
  await new Promise(r => setImmediate(r));
  assert.strictEqual(calls.length, 0);
  council.say('While you wait: any questions?');
  await new Promise(r => setTimeout(r, 10));
  assert.deepStrictEqual(council.transcript.map(t => t.chatRound ? 'chat' : 'run'), ['chat']);
  paused = false;
  release();
  await run;
  assert.deepStrictEqual(council.transcript.map(t => t.chatRound ? 'chat' : 'run'), ['chat', 'run']);
});

test('chat: stop ends the answers in hand, and the next message is answered again', async () => {
  const members = threeSeats();
  const calls = [];
  let council;
  const inner = fakeSeats(members, calls);
  const runTurn = async args => { const r = await inner(args); if (calls.length === 1) council.stop(); return r; };
  council = createCouncil({ members, runTurn });
  await council.say('Hello');
  assert.deepStrictEqual(calls.map(c => c.id), ['alpha']);
  await council.say('Hello again');
  assert.deepStrictEqual(calls.map(c => c.id), ['alpha', 'alpha', 'beta', 'gamma']);
});

test('chat: a council brought back from its log keeps sessions and what each seat has not yet heard', async () => {
  const members = [{ id: 'a', provider: 'claude', model: 'm-a' }, { id: 'b', provider: 'codex', model: 'm-b' }];
  const calls = [];
  const council = createCouncil({
    members,
    topic: 'Old topic',
    runTurn: fakeSeats(members, calls),
    restore: {
      seats: { a: { session: 'old-a', cursor: 1, turns: 1 }, b: { session: 'old-b', cursor: 2, turns: 1 } },
      replies: [{ member: 'a', text: 'a said' }, { member: 'b', text: 'b said' }],
      ran: true,
    },
  });
  await council.say('Picking this back up.');
  assert.deepStrictEqual(calls.map(c => c.session), ['old-a', 'old-b']);
  assert.match(calls[0].prompt, /\[b\]: b said[\s\S]*Picking this back up\./);
  assert.doesNotMatch(calls[1].prompt, /b said/);
});
