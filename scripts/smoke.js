#!/usr/bin/env node
'use strict';
// Sends two tiny prompts to each provider: the first plants a code word, the
// second resumes the same session and asks for it back. That checks the CLI
// starts, its output is understood, and session memory works.
//
//   node scripts/smoke.js                 all providers
//   node scripts/smoke.js claude kilo     just these
//   node scripts/smoke.js --kilo-model kilo/google/gemma-4-31b-it:free

const { PROVIDERS, runTurn } = require('../server/providers');
const { TALK_WORKSPACE } = require('../server/providers/workspace');

const argv = process.argv.slice(2);
const opt = name => { const i = argv.indexOf(name); return i >= 0 ? argv.splice(i, 2)[1] : undefined; };
const models = { kilo: opt('--kilo-model') || 'kilo/nvidia/nemotron-3.5-lightning:free' };
for (const id of Object.keys(PROVIDERS)) { const m = opt(`--${id}-model`); if (m) models[id] = m; }
const ids = argv.length ? argv : Object.keys(PROVIDERS);
// Outside the project, so no CLI reads this repo's AGENTS.md.
const cwd = TALK_WORKSPACE;
const persona = 'This is a connection test. Follow the instructions exactly and keep replies to one word.';

const show = r => `${r.kind.padEnd(7)} ${String(Math.round(r.ms / 100) / 10).padStart(5)}s  ${JSON.stringify(r.text)}`;

(async () => {
  let failed = 0;
  for (const id of ids) {
    if (!PROVIDERS[id]) { console.log(`${id}: unknown provider`); failed++; continue; }
    const model = models[id];
    console.log(`\n== ${PROVIDERS[id].name}${model ? ` (${model})` : ''}`);
    const first = await runTurn({ provider: id, model, persona, cwd,
      prompt: 'Remember this code word: PELICAN. Reply with exactly one word: ready' });
    console.log(`  turn 1: ${show(first)}`);
    if (!first.ok) { failed++; continue; }
    console.log(`  session: ${first.session || '(none reported)'}`);
    const second = await runTurn({ provider: id, model, persona, cwd, session: first.session,
      prompt: 'What was the code word I gave you? Reply with just that word.' });
    const remembered = second.ok && /pelican/i.test(second.text);
    console.log(`  turn 2: ${show(second)}  ${remembered ? 'memory OK' : 'memory FAILED'}`);
    if (!remembered) failed++;
  }
  console.log(failed ? `\n${failed} provider check(s) failed.` : '\nAll provider checks passed.');
  process.exitCode = failed ? 1 : 0;
})();
