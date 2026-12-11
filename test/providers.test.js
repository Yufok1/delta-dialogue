'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PROVIDERS, runTurn } = require('../server/providers');
const { unwrapShim } = require('../server/providers/resolve');
const { isBlockedModel, AUTH_RE } = require('../server/providers/common');

// Feed a list of events to a fresh parser and collect what it reports.
function play(id, events) {
  const p = PROVIDERS[id].parser();
  let session = '', text = '', done = null;
  for (const ev of events) {
    const out = p.feed(ev) || {};
    if (out.session) session = out.session;
    if (out.text !== undefined) text = out.text;
    if (out.done && !done) done = out.done;
  }
  return { session, text, done };
}

test('claude parser: session, streamed text and final result', () => {
  const r = play('claude', [
    { type: 'system', subtype: 'init', session_id: 'abc' },
    { type: 'assistant', session_id: 'abc', message: { content: [{ type: 'text', text: 'Hello' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'Hello there', session_id: 'abc' },
  ]);
  assert.deepStrictEqual(r, { session: 'abc', text: 'Hello', done: { text: 'Hello there', error: false } });
});

test('claude parser: an error result is an error', () => {
  const r = play('claude', [{ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'x' }]);
  assert.strictEqual(r.done.error, true);
  assert.match(r.done.text, /error_during_execution/);
});

test('codex parser: thread id, last agent message, transient errors do not end the turn', () => {
  const r = play('codex', [
    { type: 'thread.started', thread_id: 't-1' },
    { type: 'error', message: 'Reconnecting... 1/5' },
    { type: 'item.completed', item: { id: '1', type: 'reasoning', text: 'private' } },
    { type: 'item.completed', item: { id: '2', type: 'agent_message', text: 'Answer' } },
    { type: 'turn.completed', usage: {} },
  ]);
  assert.deepStrictEqual(r, { session: 't-1', text: 'Answer', done: { text: 'Answer', error: false } });
});

test('codex parser: turn.failed is an error', () => {
  const r = play('codex', [{ type: 'turn.failed', error: { message: 'boom' } }]);
  assert.deepStrictEqual(r.done, { text: 'boom', error: true });
});

test('kilo parser: whole-text parts, reasoning ignored, stop ends the turn', () => {
  const r = play('kilo', [
    { type: 'step_start', sessionID: 'ses_1', part: {} },
    { type: 'reasoning', sessionID: 'ses_1', part: { type: 'reasoning', text: 'hidden' } },
    { type: 'text', sessionID: 'ses_1', part: { id: 'p1', messageID: 'm1', text: 'Hel' } },
    { type: 'text', sessionID: 'ses_1', part: { id: 'p1', messageID: 'm1', text: 'Hello' } },
    { type: 'step_finish', sessionID: 'ses_1', part: { reason: 'stop' } },
  ]);
  assert.deepStrictEqual(r, { session: 'ses_1', text: 'Hello', done: { text: 'Hello', error: false } });
});

test('kilo parser: a tool-calls step does not end the turn; an error event does', () => {
  const r = play('kilo', [
    { type: 'step_finish', part: { reason: 'tool-calls' } },
    { type: 'error', error: { name: 'APIError', data: { message: 'Your authentication token is invalid. Please sign in again.' } } },
  ]);
  assert.strictEqual(r.done.error, true);
  assert.match(r.done.text, /authentication token is invalid/);
  assert.ok(AUTH_RE.test(r.done.text));
});

test('agy parser: deltas accumulate, result ends the turn', () => {
  const r = play('agy', [
    { event: 'init', conversation_id: 'c-9' },
    { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Hi ' } },
    { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'there' } },
    { event: 'result', result: { status: 'SUCCESS', response: 'Hi there', conversation_id: 'c-9' } },
  ]);
  assert.deepStrictEqual(r, { session: 'c-9', text: 'Hi there', done: { text: 'Hi there', error: false } });
});

test('agy parser: trailing whitespace is trimmed from final reply', () => {
  const fromResult = play('agy', [
    { event: 'result', result: { status: 'SUCCESS', response: 'Hi there  \r\n\n', conversation_id: 'c-1' } },
  ]);
  assert.strictEqual(fromResult.done.text, 'Hi there');

  const fromDeltas = play('agy', [
    { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Hello\n' } },
    { event: 'result', result: { status: 'SUCCESS', conversation_id: 'c-2' } },
  ]);
  assert.strictEqual(fromDeltas.done.text, 'Hello');
});

test('agy gets the whole prompt, never a shortened one', () => {
  const long = 'x'.repeat(50000);
  const p = PROVIDERS.agy.fullPrompt(long, 'persona', '');
  assert.ok(p.endsWith(long));
  assert.ok(p.includes('persona'));
  // On stdin as one JSON line, never on the command line.
  const a = PROVIDERS.agy.args({ prompt: long, persona: 'persona', cwd: 'C:/w', timeoutMs: 0 });
  assert.ok(!a.some(x => x.includes('xxxx')));
  assert.deepStrictEqual(a.slice(0, 2), ['--input-format', 'stream-json']);
  const { stdin } = PROVIDERS.agy.input({ prompt: long, persona: 'persona', session: '' });
  assert.ok(stdin.endsWith('\n') && !stdin.slice(0, -1).includes('\n'));
  assert.deepStrictEqual(JSON.parse(stdin), { event: 'user', message: { content: p } });
});

test('agy: a prompt far past the old command-line limit reaches agy whole', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-big-'));
  const script = path.join(dir, 'fake-agy.js');
  // Reads its stdin message and answers with the length it got.
  fs.writeFileSync(script, 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const m=JSON.parse(d);console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:String(m.message.content.length),conversation_id:"c1"}}))})');
  const prompt = 'y'.repeat(200000);
  const res = await runTurn({ provider: 'agy', prompt, persona: 'P', cwd: dir, resolveOverride: script });
  assert.strictEqual(res.ok, true, res.text);
  assert.strictEqual(Number(res.text), PROVIDERS.agy.fullPrompt(prompt, 'P', '').length);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a prompt too long for the Windows command line fails plainly, nothing is cut', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-long-'));
  const script = path.join(dir, 'fake-claude.js');
  fs.writeFileSync(script, 'console.log("{}")');
  // Prompts no longer go on any command line; a huge persona still would.
  const res = await runTurn({ provider: 'claude', prompt: 'hi', persona: 'x'.repeat(40000), cwd: dir, resolveOverride: script });
  assert.strictEqual(res.ok, false);
  assert.match(res.text, /ENAMETOOLONG/);
  assert.match(res.text, /Nothing was sent and nothing was cut/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('OpenRouter is blocked everywhere', async () => {
  for (const id of ['openrouter/meta/x:free', 'kilo/openrouter/free', 'OpenRouter/anything']) assert.ok(isBlockedModel(id), id);
  assert.ok(!isBlockedModel('kilo/nvidia/nemotron-3.5-lightning:free'));
  assert.throws(() => PROVIDERS.kilo.args({ model: 'openrouter/x', cwd: '.' }), /blocked/);
  const r = await runTurn({ provider: 'kilo', model: 'kilo/openrouter/free', prompt: 'hi', cwd: os.tmpdir() });
  assert.strictEqual(r.kind, 'blocked');
});

test('kilo env: openrouter disabled, key removed, web research only, persona kept, user config merged', () => {
  const env = PROVIDERS.kilo.env({
    OPENROUTER_API_KEY: 'secret',
    KILO_CONFIG_CONTENT: JSON.stringify({ disabled_providers: ['xai'], theme: 'dark' }),
  }, { persona: 'You are the Architect.' });
  assert.strictEqual(env.OPENROUTER_API_KEY, undefined);
  const cfg = JSON.parse(env.KILO_CONFIG_CONTENT);
  assert.deepStrictEqual(cfg.disabled_providers.sort(), ['openrouter', 'xai']);
  assert.strictEqual(cfg.theme, 'dark');
  const agent = cfg.agent[PROVIDERS.kilo.AGENT];
  assert.deepStrictEqual(agent.permission, { '*': 'deny', websearch: 'allow', webfetch: 'allow' });
  assert.match(agent.prompt, /read web pages/);
  assert.match(agent.prompt, /cannot read or change files or run commands/);
  assert.match(agent.prompt, /Architect/);
});

test('kilo env: experimental (alpha, stealth) models are shown and runnable', () => {
  assert.strictEqual(PROVIDERS.kilo.env({}, { mode: 'talk' }).KILO_ENABLE_EXPERIMENTAL_MODELS, '1');
  assert.strictEqual(PROVIDERS.kilo.env({}, { mode: 'build' }).KILO_ENABLE_EXPERIMENTAL_MODELS, '1');
});

test('kilo model list: free comes from Kilo\'s own data, not only a ":free" ID', () => {
  const out = PROVIDERS.kilo.parseModels([
    '\x1b[1mModels cache refreshed\x1b[0m',
    'kilo/lab/plain-id-free',
    '{ "id": "lab/plain-id-free", "isFree": true, "mayTrainOnYourPrompts": true, "variants": { "low": {}, "xhigh": {} } }',
    'kilo/lab/zero-cost',
    '{ "id": "lab/zero-cost", "cost": { "input": 0, "output": 0 } }',
    'kilo/lab/paid',
    '{ "id": "lab/paid", "isFree": false, "cost": { "input": 3, "output": 15 } }',
  ].join('\n'));
  assert.deepStrictEqual(out, [
    { id: 'kilo/lab/plain-id-free', label: 'lab/plain-id-free', free: true, efforts: ['low', 'xhigh'], mayTrain: true },
    { id: 'kilo/lab/zero-cost', label: 'lab/zero-cost', free: true },
    { id: 'kilo/lab/paid', label: 'lab/paid', free: false },
  ]);
  assert.deepStrictEqual(PROVIDERS.kilo.modelsRefreshArgs, ['models', 'kilo', '--verbose', '--refresh']);
});

test('kilo model list: live from the CLI, refresh reloads Kilo\'s cache, a failed refresh keeps the last list', { skip: process.platform === 'win32' }, async () => {
  const { listModels } = require('../server/providers');
  const { validateRoute } = require('../server/factory/router');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-kilo-models-'));
  const log = path.join(dir, 'args.log');
  const mode = path.join(dir, 'mode');
  fs.writeFileSync(mode, 'ok');
  const script = path.join(dir, 'kilo');
  fs.writeFileSync(script, [
    '#!/usr/bin/env node',
    'const fs = require("fs");',
    `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), exp: process.env.KILO_ENABLE_EXPERIMENTAL_MODELS }) + "\\n");`,
    `if (fs.readFileSync(${JSON.stringify(mode)}, "utf8") !== "ok") { console.error("gateway unreachable"); process.exit(1); }`,
    'console.log("kilo/lab/new-stealth");',
    'console.log(JSON.stringify({ id: "lab/new-stealth", isFree: true }, null, 2));',
  ].join('\n'));
  fs.chmodSync(script, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${oldPath}`;
  try {
    const first = await listModels('kilo', { refresh: true });
    assert.deepStrictEqual(first.models.map(m => [m.id, m.free]), [['kilo/lab/new-stealth', true]]);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepStrictEqual(calls[0].args, ['models', 'kilo', '--verbose', '--refresh']);
    assert.strictEqual(calls[0].exp, '1');
    // A plain-ID free model is kept off private repos like any ":free" one.
    assert.strictEqual(validateRoute({ provider: 'kilo', model: 'kilo/lab/new-stealth', privacyTier: 'private' }).ok, false);
    assert.strictEqual(validateRoute({ provider: 'kilo', model: 'kilo/lab/new-stealth', privacyTier: 'public' }).ok, true);

    fs.writeFileSync(mode, 'fail');
    const second = await listModels('kilo', { refresh: true });
    assert.strictEqual(second.stale, true);
    assert.deepStrictEqual(second.models.map(m => m.id), ['kilo/lab/new-stealth']);
    assert.match(second.note, /Could not refresh the Kilo list/);
  } finally {
    process.env.PATH = oldPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Every live field a parser reports, in order, for the live-feed tests.
function playLive(id, events) {
  const p = PROVIDERS[id].parser();
  const seen = [];
  for (const ev of events) {
    const out = p.feed(ev) || {};
    if (out.thinking !== undefined) seen.push(['thinking', out.thinking]);
    for (const step of out.activity || []) seen.push(['step', step]);
    if (out.text !== undefined) seen.push(['text', out.text]);
    if (out.done) seen.push(['done', out.done.text]);
  }
  return seen;
}

test('claude live: partial text and thinking stream in, tool calls become steps once', () => {
  assert.ok(PROVIDERS.claude.args({}).includes('--include-partial-messages'));
  const delta = d => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: d } });
  const tool = { type: 'tool_use', id: 't1', name: 'WebSearch', input: { query: 'glyph cluster benchmarks' } };
  const seen = playLive('claude', [
    { type: 'stream_event', event: { type: 'message_start' } },
    { type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'thinking' } } },
    delta({ type: 'thinking_delta', thinking: 'Need ' }),
    delta({ type: 'thinking_delta', thinking: 'numbers.' }),
    { type: 'assistant', message: { content: [tool] } },
    { type: 'assistant', message: { content: [tool] } },
    { type: 'stream_event', event: { type: 'message_start' } },
    delta({ type: 'text_delta', text: 'It ' }),
    delta({ type: 'text_delta', text: 'scores well.' }),
    { type: 'assistant', message: { content: [{ type: 'text', text: 'It scores well.' }] } },
    { type: 'result', subtype: 'success', result: 'It scores well.' },
  ]);
  assert.deepStrictEqual(seen, [
    ['thinking', 'Need '],
    ['thinking', 'Need numbers.'],
    ['step', 'WebSearch: glyph cluster benchmarks'],
    ['text', 'It '],
    ['text', 'It scores well.'],
    ['text', 'It scores well.'],
    ['done', 'It scores well.'],
  ]);
});

test('codex live: reasoning shows as thinking, finished items as steps, reply unchanged', () => {
  const seen = playLive('codex', [
    { type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: 'Look it up first.' } },
    { type: 'item.completed', item: { id: 'w1', type: 'web_search', query: 'node sqlite fts5' } },
    { type: 'item.completed', item: { id: 'w1', type: 'web_search', query: 'node sqlite fts5' } },
    { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Use FTS5.' } },
    { type: 'turn.completed' },
  ]);
  assert.deepStrictEqual(seen, [
    ['thinking', 'Look it up first.'],
    ['step', 'web search: node sqlite fts5'],
    ['text', 'Use FTS5.'],
    ['done', 'Use FTS5.'],
  ]);
});

test('kilo live: reasoning shows as thinking (never as the reply), tool calls as steps', () => {
  const seen = playLive('kilo', [
    { type: 'step_start', part: {} },
    { type: 'reasoning', part: { type: 'reasoning', text: 'Check the docs.' } },
    { type: 'tool_use', part: { type: 'tool', callID: 'c1', tool: 'webfetch', state: { status: 'completed', input: { url: 'https://example.com/docs' } } } },
    { type: 'tool_use', part: { type: 'tool', callID: 'c2', tool: 'websearch', state: { status: 'error', title: 'kilo cli models' } } },
    { type: 'step_finish', part: { reason: 'tool-calls' } },
    { type: 'step_start', part: {} },
    { type: 'text', part: { id: 'p1', messageID: 'm2', text: 'Done reading.' } },
    { type: 'step_finish', part: { reason: 'stop' } },
  ]);
  assert.deepStrictEqual(seen, [
    ['thinking', 'Check the docs.'],
    ['step', 'webfetch: https://example.com/docs'],
    ['step', 'websearch: kilo cli models (failed)'],
    ['text', 'Done reading.'],
    ['done', 'Done reading.'],
  ]);
});

test('live text is passed on at most once per interval, newest copy, and the last copy always', async () => {
  const { latestOnly } = require('../server/providers');
  const got = [];
  const live = latestOnly(v => got.push(v), 50);
  live.push('a');
  live.push('ab');
  live.push('abc');
  assert.deepStrictEqual(got, ['a']);
  await new Promise(r => setTimeout(r, 80));
  assert.deepStrictEqual(got, ['a', 'abc']);
  live.push('abcd');
  live.push('abcde');
  live.flush();
  live.flush();
  // 'abcd' was replaced before its turn came; a second flush sends nothing.
  assert.deepStrictEqual(got, ['a', 'abc', 'abcde']);
});

test('runTurn passes on steps and thinking as they happen, and the final text before it returns', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-live-'));
  const script = path.join(dir, 'fake-claude.js');
  const lines = [
    { type: 'system', session_id: 's1' },
    { type: 'stream_event', event: { type: 'message_start' } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'WebFetch', input: { url: 'https://example.com' } }] } },
    ...'one two three four five'.split(' ').map(w => ({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: `${w} ` } } })),
    { type: 'result', subtype: 'success', result: 'one two three four five' },
  ];
  fs.writeFileSync(script, `for (const l of ${JSON.stringify(lines)}) console.log(JSON.stringify(l));`);
  const texts = [], steps = [], thinking = [];
  const res = await runTurn({
    provider: 'claude', prompt: 'hi', cwd: dir, resolveOverride: script,
    onText: t => texts.push(t), onActivity: s => steps.push(s), onThinking: t => thinking.push(t),
  });
  assert.strictEqual(res.ok, true, res.text);
  assert.deepStrictEqual(steps, ['WebFetch: https://example.com']);
  assert.deepStrictEqual(thinking, ['hmm']);
  assert.ok(texts.length >= 1 && texts.length <= 5, `texts sent: ${texts.length}`);
  assert.strictEqual(texts[texts.length - 1], 'one two three four five ');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('claude args: web tools only, no MCP, persona and resume passed through', () => {
  const a = PROVIDERS.claude.args({ model: 'sonnet', session: 's1', persona: 'Be brief.' });
  assert.deepStrictEqual(a.slice(a.indexOf('--tools'), a.indexOf('--tools') + 2), ['--tools', 'WebSearch,WebFetch']);
  assert.deepStrictEqual(a.slice(a.indexOf('--allowedTools'), a.indexOf('--allowedTools') + 2), ['--allowedTools', 'WebSearch,WebFetch']);
  assert.ok(a.includes('--strict-mcp-config'));
  assert.deepStrictEqual(a.slice(a.indexOf('--resume'), a.indexOf('--resume') + 2), ['--resume', 's1']);
  assert.ok(PROVIDERS.claude.env({ CLAUDECODE: '1' }).CLAUDECODE === undefined);
});

test('codex args: read-only sandbox, resume before stdin marker', () => {
  const a = PROVIDERS.codex.args({ session: 't-1', cwd: 'C:/w' });
  assert.ok(a.includes('read-only'));
  assert.deepStrictEqual(a.slice(-3), ['resume', 't-1', '-']);
  assert.match(PROVIDERS.codex.input({ prompt: 'q', persona: 'P' }).stdin, /^\[Context from Delta Dialogue/);
  assert.strictEqual(PROVIDERS.codex.input({ prompt: 'q', persona: 'P', session: 't-1' }).stdin, 'q');
});

test('npm .cmd shims are unwrapped to node + script', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-shim-'));
  const script = path.join(dir, 'node_modules', '@x', 'cli', 'bin', 'tool');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '');
  const shim = path.join(dir, 'tool.cmd');
  fs.writeFileSync(shim, '@SET "_prog=%dp0%\\node.exe"\r\n"%_prog%"  "%dp0%\\node_modules\\@x\\cli\\bin\\tool" %*\r\n');
  const r = unwrapShim(shim, {});
  assert.deepStrictEqual(r, { file: process.execPath, args: [script], found: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('claude parser: falls back to assistant text if result string is empty', () => {
  const r = play('claude', [
    { type: 'assistant', session_id: 'c1', message: { content: [{ type: 'text', text: 'Streamed body' }] } },
    { type: 'result', subtype: 'success', is_error: false, session_id: 'c1' },
  ]);
  assert.deepStrictEqual(r.done, { text: 'Streamed body', error: false });
});

test('agy parser: soft-denied actions emit note and fail when reply is empty', () => {
  const p = PROVIDERS.agy.parser();
  const out = p.feed({
    event: 'result',
    result: { status: 'SUCCESS', response: '', denied_actions: [{ action: 'read_file', display_name: 'ReadFile' }] },
  });
  assert.match(out.note, /soft-denied: ReadFile/);
  assert.strictEqual(out.done.error, true);
});

test('CLI error output is passed on whole', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-err-'));
  const script = path.join(dir, 'fake-agy.js');
  // Twenty error lines and no reply: all twenty reach the user.
  fs.writeFileSync(script, 'for (let i = 1; i <= 20; i++) console.error("problem line " + i + " " + "z".repeat(100)); process.exit(3);');
  const res = await runTurn({ provider: 'agy', prompt: 'hi', cwd: dir, resolveOverride: script });
  assert.strictEqual(res.ok, false);
  for (let i = 1; i <= 20; i++) assert.ok(res.text.includes(`problem line ${i} `), `line ${i}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('build and review modes configure provider permissions safely', () => {
  const claudeBuild = PROVIDERS.claude.args({ mode: 'build', mcpConfigPath: 'mcp.json' });
  assert.ok(claudeBuild.includes('Read,Edit,Write,Glob,Grep'));
  assert.ok(claudeBuild.includes('acceptEdits'));
  assert.ok(claudeBuild.includes('--mcp-config'));
  // Headless: the pool's tools are pre-approved, or every call is refused.
  assert.strictEqual(claudeBuild[claudeBuild.indexOf('--allowedTools') + 1], 'mcp__delta_pool');
  const claudeReviewPool = PROVIDERS.claude.args({ mode: 'review', mcpConfigPath: 'mcp.json', mcpConfig: { name: 'delta_pool' } });
  assert.strictEqual(claudeReviewPool[claudeReviewPool.indexOf('--allowedTools') + 1], 'mcp__delta_pool');

  const claudeReview = PROVIDERS.claude.args({ mode: 'review' });
  assert.ok(claudeReview.includes('Read,Glob,Grep'));
  assert.ok(!claudeReview.some(a => /Bash/.test(a)));

  const codexBuild = PROVIDERS.codex.args({ cwd: 'C:/w', mode: 'build' });
  assert.ok(codexBuild.includes('workspace-write'));
  // Builders keep their shell, but lose plugins, apps, computer and browser use.
  for (const feat of ['plugins', 'apps', 'computer_use', 'browser_use', 'browser_use_external']) {
    assert.ok(codexBuild.some((a, i) => a === '--disable' && codexBuild[i + 1] === feat), feat);
  }
  assert.ok(!codexBuild.includes('shell_tool'));

  const agyTalk = JSON.parse(PROVIDERS.agy.SETTINGS_TALK).permissions.deny;
  const agyBuildDeny = JSON.parse(PROVIDERS.agy.SETTINGS_BUILD).permissions.deny;
  // Only action names agy recognises; it ignores (and logs) any others.
  const known = /^(command|write_file|read_file|read_url|mcp|execute_url|download_url)\(\*\)$/;
  for (const rule of [...agyTalk, ...agyBuildDeny]) assert.match(rule, known);
  assert.deepStrictEqual(agyTalk, ['command(*)', 'write_file(*)', 'read_file(*)', 'mcp(*)', 'execute_url(*)', 'download_url(*)']);
  assert.deepStrictEqual(agyBuildDeny, ['command(*)', 'mcp(*)', 'execute_url(*)', 'download_url(*)']);

  const agyBuild = PROVIDERS.agy.args({ cwd: 'C:/w', prompt: 'fix', timeoutMs: 5000, mode: 'build' });
  assert.ok(agyBuild.includes('--mode') && agyBuild.includes('accept-edits'));

  const kiloBuildEnv = PROVIDERS.kilo.env({ OPENROUTER_API_KEY: 'x' }, { mode: 'build', persona: 'Fix' });
  assert.strictEqual(kiloBuildEnv.OPENROUTER_API_KEY, undefined);
  const cfg = JSON.parse(kiloBuildEnv.KILO_CONFIG_CONTENT);
  assert.strictEqual(cfg.agent[PROVIDERS.kilo.AGENT].permission.edit, 'allow');
  assert.strictEqual(cfg.agent[PROVIDERS.kilo.AGENT].permission['*'], 'deny');
  // A builder is not told it has no tools.
  assert.doesNotMatch(cfg.agent[PROVIDERS.kilo.AGENT].prompt, /no tools/i);
  assert.match(cfg.agent[PROVIDERS.kilo.AGENT].prompt, /edit files/);

  const kiloReview = JSON.parse(PROVIDERS.kilo.env({}, { mode: 'review' }).KILO_CONFIG_CONTENT).agent[PROVIDERS.kilo.AGENT];
  assert.deepStrictEqual(kiloReview.permission, { '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow' });
});

test('runJsonLines handles pre-aborted signal and fake CLI script execution', async () => {
  const { runJsonLines } = require('../server/providers/process');
  const ac = new AbortController();
  ac.abort();
  const aborted = await runJsonLines({ file: process.execPath, args: ['-e', ''], cwd: os.tmpdir(), timeoutMs: 1000, signal: ac.signal, onEvent: () => false });
  assert.strictEqual(aborted.cancelled, true);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-proc-'));
  const script = path.join(dir, 'fake-agy.js');
  fs.writeFileSync(script, [
    'console.log(JSON.stringify({ event: "init", conversation_id: "s-fake" }));',
    'console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "" } }));',
    'console.error("Tool execution denied by policy");',
  ].join('\n'));
  const notes = [];
  const res = await runTurn({
    provider: 'agy',
    prompt: 'hi',
    cwd: dir,
    resolveOverride: script,
    onNote: n => notes.push(n),
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.kind, 'error');
  assert.match(res.text, /denied/i);
  assert.ok(notes.some(n => /denied/i.test(n)));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('all four providers configure non-empty statusArgs for auth checks', () => {
  for (const id of ['claude', 'codex', 'kilo', 'agy']) {
    assert.ok(Array.isArray(PROVIDERS[id].statusArgs) && PROVIDERS[id].statusArgs.length > 0, `${id} missing statusArgs`);
  }
});

test('model lists: kilo keeps only kilo/ IDs and drops OpenRouter, agy skips its banner, codex reads its cache, claude is fixed', async () => {
  const kilo = PROVIDERS.kilo.parseModels([
    'kilo/anthropic/claude-sonnet-5.5',
    'kilo/openrouter/some-model',
    'openrouter/meta/llama:free',
    'huggingface/x/y',
    'kilo/nvidia/nemotron-3.5-lightning:free',
    'kilo/kilo-auto/free',
    '',
  ].join('\n'));
  // kilo/kilo-auto/free is refused everywhere, so it is not offered either.
  assert.deepStrictEqual(kilo.map(m => [m.id, m.free]), [
    ['kilo/anthropic/claude-sonnet-5.5', false],
    ['kilo/nvidia/nemotron-3.5-lightning:free', true],
  ]);
  assert.deepStrictEqual(PROVIDERS.kilo.modelsArgs, ['models', 'kilo', '--verbose']);

  // The verbose list gives each model's own thinking levels (its variants).
  const verbose = PROVIDERS.kilo.parseModels([
    'kilo/nvidia/nemotron-3.5-lightning:free',
    '{',
    '  "id": "nvidia/nemotron-3.5-lightning:free",',
    '  "variants": {',
    '    "instant": { "reasoning": { "enabled": false } },',
    '    "thinking": { "reasoning": { "enabled": true } }',
    '  }',
    '}',
    'kilo/scaledown/toolcall:free',
    '{',
    '  "id": "scaledown/toolcall:free"',
    '}',
    'kilo/openrouter/x',
    '{ "variants": { "high": {} } }',
  ].join('\r\n'));
  assert.deepStrictEqual(verbose, [
    { id: 'kilo/nvidia/nemotron-3.5-lightning:free', label: 'nvidia/nemotron-3.5-lightning:free', free: true, efforts: ['instant', 'thinking'] },
    { id: 'kilo/scaledown/toolcall:free', label: 'scaledown/toolcall:free', free: true },
  ]);

  const agy = PROVIDERS.agy.parseModels('Fetching available models...\r\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\r\ngemini-4-neon\tGemini 4 Neon\r\n');
  assert.deepStrictEqual(agy.map(m => m.id), ['gemini-4-hydrogen-high', 'gemini-4-neon']);
  assert.strictEqual(agy[0].label, 'Gemini 4 Hydrogen (High)');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-codex-'));
  const cache = path.join(dir, 'models_cache.json');
  fs.writeFileSync(cache, JSON.stringify({ models: [
    { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', default_reasoning_level: 'low',
      supported_reasoning_levels: [{ effort: 'low', description: 'Fast' }, { effort: 'max', description: 'Deep' }] },
    { slug: 'internal-x', display_name: 'Hidden', visibility: 'hide' },
  ] }));
  assert.deepStrictEqual(PROVIDERS.codex.readModelsCache(cache), [
    { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', free: false, efforts: ['low', 'max'], defaultEffort: 'low' },
  ]);
  fs.rmSync(dir, { recursive: true, force: true });

  const { listModels } = require('../server/providers');
  const claude = await listModels('claude');
  assert.ok(claude.models.some(m => m.id === 'opus'));
  assert.ok(claude.models.every(m => !isBlockedModel(m.id)));
  assert.deepStrictEqual(claude.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
});

test('thinking levels: each CLI gets its own flag, and only plain words are accepted', async () => {
  const flagAfter = (args, flag) => args[args.indexOf(flag) + 1];
  assert.strictEqual(flagAfter(PROVIDERS.claude.args({ effort: 'xhigh' }), '--effort'), 'xhigh');
  assert.strictEqual(flagAfter(PROVIDERS.agy.args({ effort: 'none', cwd: 'C:/w', prompt: 'p', timeoutMs: 1000 }), '--effort'), 'none');
  assert.strictEqual(flagAfter(PROVIDERS.kilo.args({ effort: 'thinking', cwd: 'C:/w' }), '--variant'), 'thinking');
  // Codex: a one-run config override, placed before `resume` and the stdin marker.
  const codex = PROVIDERS.codex.args({ effort: 'high', session: 't-1', cwd: 'C:/w' });
  assert.strictEqual(flagAfter(codex, '-c'), 'model_reasoning_effort=high');
  assert.ok(codex.indexOf('-c') < codex.indexOf('resume'));
  // No level chosen means no flag: the model's own default.
  for (const id of ['claude', 'codex', 'kilo', 'agy']) {
    const a = PROVIDERS[id].args({ cwd: 'C:/w', prompt: 'p', timeoutMs: 1000 });
    assert.ok(!a.includes('--effort') && !a.includes('--variant') && !a.includes('-c'), id);
  }
  for (const bad of ['high; rm -rf', '--model', 'HIGH', 'a b', 'x'.repeat(30)]) {
    const r = await runTurn({ provider: 'claude', effort: bad, prompt: 'hi' });
    assert.strictEqual(r.kind, 'blocked', bad);
  }
});

test('no time limits: a slow CLI is waited for, agy is told to wait, and Stop still ends a turn', async () => {
  const { runJsonLines } = require('../server/providers/process');
  const { DEFAULT_TIMEOUT } = require('../server/providers');
  assert.strictEqual(DEFAULT_TIMEOUT, 0);
  const a = PROVIDERS.agy.args({ cwd: 'C:/w', prompt: 'p', timeoutMs: 0 });
  assert.strictEqual(a[a.indexOf('--print-timeout') + 1], '0s');

  // Answers after 1.5 s; with no timeoutMs nothing cuts it off.
  const slow = 'setTimeout(() => console.log(JSON.stringify({ done: true })), 1500)';
  const events = [];
  const res = await runJsonLines({ file: process.execPath, args: ['-e', slow], cwd: os.tmpdir(), onEvent: ev => { events.push(ev); return false; } });
  assert.strictEqual(res.timedOut, false);
  assert.deepStrictEqual(events, [{ done: true }]);

  // Never answers; Stop (abort) ends it.
  const ac = new AbortController();
  const started = Date.now();
  const hung = runJsonLines({ file: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: os.tmpdir(), signal: ac.signal, onEvent: () => false });
  setTimeout(() => ac.abort(), 300);
  const stopped = await hung;
  assert.strictEqual(stopped.cancelled, true);
  assert.ok(Date.now() - started < 8000);
});

test('codex: council seats lose shell, plugins and every configured MCP server; the list comes from Codex', async () => {
  const talk = PROVIDERS.codex.args({ cwd: 'C:/w', mcpServers: ['node_repl', 'unreal-editor', 'odd name.x'] });
  for (const feat of ['plugins', 'apps', 'computer_use', 'browser_use', 'browser_use_external', 'shell_tool', 'unified_exec']) {
    assert.ok(talk.some((a, i) => a === '--disable' && talk[i + 1] === feat), feat);
  }
  const overrides = talk.filter((a, i) => talk[i - 1] === '-c');
  assert.deepStrictEqual(overrides, [
    'mcp_servers.node_repl.enabled=false',
    'mcp_servers.unreal-editor.enabled=false',
    'mcp_servers."odd name.x".enabled=false',
  ]);
  assert.deepStrictEqual(talk.slice(-1), ['-']);

  // prepare asks Codex (with plugins off) for its MCP servers as JSON.
  let asked;
  const fakeCapture = async (file, args) => { asked = args; return { code: 0, stdout: JSON.stringify([{ name: 'node_repl', enabled: true }, { name: 'unreal-editor', enabled: true }]), stderr: '' }; };
  const ok = await PROVIDERS.codex.prepare({ cmd: { file: 'codex', args: [] }, env: {}, captureOutput: fakeCapture });
  assert.deepStrictEqual(ok.ctx.mcpServers, ['node_repl', 'unreal-editor']);
  assert.deepStrictEqual(asked.slice(-3), ['mcp', 'list', '--json']);
  assert.ok(asked.includes('plugins'));

  // If the list can't be read, the turn is refused, never run with servers on.
  const bad = await PROVIDERS.codex.prepare({ cmd: { file: 'codex', args: [] }, env: {}, captureOutput: async () => ({ code: 1, stdout: 'oops', stderr: 'broken' }) });
  assert.match(bad.error, /could not be switched off/);
  assert.match(bad.error, /broken/);
});

test('council folder: Claude, Kilo and agy may read only that folder; Codex is not offered it', () => {
  const folder = 'C:\\Projects\\radar';

  // Claude: read tools plus web, confined by restricted mode to the added folder.
  const c = PROVIDERS.claude.args({ mode: 'talk', folder });
  assert.deepStrictEqual(c.slice(c.indexOf('--tools'), c.indexOf('--tools') + 2), ['--tools', 'Read,Glob,Grep,WebSearch,WebFetch']);
  assert.ok(c.includes('--restricted'));
  assert.deepStrictEqual(c.slice(c.indexOf('--add-dir'), c.indexOf('--add-dir') + 2), ['--add-dir', folder]);
  assert.deepStrictEqual(c.slice(c.indexOf('--allowedTools'), c.indexOf('--allowedTools') + 2), ['--allowedTools', 'WebSearch,WebFetch']);
  assert.ok(!c.some(a => /Edit|Write|Bash/.test(a)));
  // Without a folder nothing changes; the folder is ignored outside the council.
  const plain = PROVIDERS.claude.args({ mode: 'talk' });
  assert.ok(!plain.includes('--restricted') && !plain.includes('--add-dir'));
  assert.ok(!PROVIDERS.claude.args({ mode: 'review', folder }).includes('--add-dir'));
  assert.strictEqual(PROVIDERS.claude.env({ CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' }).CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD, undefined);

  // Kilo: read, glob, grep, and only this one outside folder.
  const k = JSON.parse(PROVIDERS.kilo.env({}, { mode: 'talk', folder }).KILO_CONFIG_CONTENT).agent[PROVIDERS.kilo.AGENT];
  assert.deepStrictEqual(k.permission, {
    '*': 'deny', websearch: 'allow', webfetch: 'allow', read: 'allow', glob: 'allow', grep: 'allow',
    external_directory: { [path.join(folder, '*')]: 'allow' },
  });
  assert.ok(k.prompt.includes(folder));
  assert.match(k.prompt, /cannot change files or run commands/);
  const kPlain = JSON.parse(PROVIDERS.kilo.env({}, { mode: 'talk' }).KILO_CONFIG_CONTENT).agent[PROVIDERS.kilo.AGENT];
  assert.strictEqual(kPlain.permission.read, undefined);

  // agy: the folder joins its workspace; reads allowed, outside access off.
  const g = PROVIDERS.agy.args({ cwd: 'C:/w', prompt: 'q', folder });
  const settings = JSON.parse(g[g.indexOf('--settings') + 1]);
  assert.strictEqual(settings.allowNonWorkspaceAccess, false);
  assert.ok(!settings.permissions.deny.includes('read_file(*)'));
  assert.ok(settings.permissions.deny.includes('write_file(*)') && settings.permissions.deny.includes('command(*)'));
  assert.ok(g.some((a, i) => a === '--add-dir' && g[i + 1] === folder));
  const gPlain = JSON.parse(PROVIDERS.agy.args({ cwd: 'C:/w', prompt: 'q' }).find((a, i, arr) => arr[i - 1] === '--settings'));
  assert.ok(gPlain.permissions.deny.includes('read_file(*)'));
  assert.strictEqual(gPlain.allowNonWorkspaceAccess, false);

  // Codex: its shell is its only file tool and it is off, so no folder.
  assert.strictEqual(PROVIDERS.codex.readsFolder, false);
  assert.ok(!PROVIDERS.codex.args({ cwd: 'C:/w', folder }).some(a => a.includes('radar')));
  assert.deepStrictEqual(['claude', 'kilo', 'agy'].map(id => PROVIDERS[id].readsFolder), [true, true, true]);
});

test('agy: a model ID that sets its own thinking level refuses a different one, and says why', async () => {
  const parsed = PROVIDERS.agy.parseModels('Fetching available models...\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\nplain-model\tPlain\n');
  assert.deepStrictEqual(parsed[0], { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)', free: false, efforts: [], defaultEffort: 'xhigh' });
  assert.strictEqual(parsed[1].efforts, undefined);

  // The exact clash agy refused: "--model gemini-4-hydrogen-xhigh conflicts with --effort=max".
  assert.match(PROVIDERS.agy.effortConflict('gemini-4-hydrogen-xhigh', 'max'), /already sets thinking to xhigh/);
  assert.strictEqual(PROVIDERS.agy.effortConflict('gemini-4-hydrogen-xhigh', 'xhigh'), '');
  assert.strictEqual(PROVIDERS.agy.effortConflict('gemini-4-hydrogen-xhigh', ''), '');
  assert.strictEqual(PROVIDERS.agy.effortConflict('', 'max'), '');
  assert.throws(() => PROVIDERS.agy.args({ cwd: 'C:/w', prompt: 'q', model: 'gemini-4-hydrogen-xhigh', effort: 'max' }), /already sets thinking/);
  assert.ok(PROVIDERS.agy.args({ cwd: 'C:/w', prompt: 'q', model: 'gemini-4-hydrogen-xhigh', effort: 'xhigh' }).includes('--effort'));
});

test('agy: a failed result shows everything agy sent with it', () => {
  const p = PROVIDERS.agy.parser();
  const out = p.feed({ event: 'result', result: { status: 'ERROR', error: 'invalid model selection', conversation_id: 'c1' } });
  assert.strictEqual(out.done.error, true);
  assert.match(out.done.text, /^agy status: ERROR\n/);
  assert.match(out.done.text, /"error": "invalid model selection"/);
});

test('a turn that fails with a status also shows what the CLI wrote to stderr', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-err2-'));
  const script = path.join(dir, 'fake-agy.js');
  fs.writeFileSync(script, 'console.error("Error: invalid model selection"); console.log(JSON.stringify({ event: "result", result: { status: "ERROR" } }));');
  const res = await runTurn({ provider: 'agy', prompt: 'hi', cwd: dir, resolveOverride: script });
  assert.strictEqual(res.ok, false);
  assert.match(res.text, /^agy status: ERROR\n\nAntigravity said:\nError: invalid model selection/);
  // A clash agy would refuse is stopped before agy is even started.
  const blocked = await runTurn({ provider: 'agy', prompt: 'hi', cwd: dir, model: 'gemini-4-hydrogen-xhigh', effort: 'max', resolveOverride: script });
  assert.strictEqual(blocked.kind, 'blocked');
  assert.match(blocked.text, /already sets thinking to xhigh/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('factory MCP pool wiring: codex and kilo receive process-local MCP config in build/review modes without touching user config, and agy gets none', () => {
  const mcpConfig = { name: 'delta_pool', url: 'http://127.0.0.1:45555/mcp', token: 'tok-secret', tokenEnvVar: 'POOL_AGENT_TOKEN' };

  // Codex: -c overrides with bearer_token_env_var (never leaks token on CLI), does not disable delta_pool
  const codexArgs = PROVIDERS.codex.args({
    cwd: '/tmp/wt', mode: 'build', mcpServers: ['coinbase', 'delta_pool'], mcpConfig,
  });
  assert.ok(codexArgs.includes('mcp_servers.coinbase.enabled=false'));
  assert.ok(!codexArgs.includes('mcp_servers.delta_pool.enabled=false'));
  assert.ok(codexArgs.includes('mcp_servers.delta_pool.url="http://127.0.0.1:45555/mcp"'));
  assert.ok(codexArgs.includes('mcp_servers.delta_pool.bearer_token_env_var="POOL_AGENT_TOKEN"'));
  assert.ok(codexArgs.includes('mcp_servers.delta_pool.enabled=true'));
  assert.ok(!codexArgs.join(' ').includes('tok-secret'));

  // Kilo: KILO_CONFIG_CONTENT carries remote mcp entry and allows delta_pool_* tool
  const kiloEnv = PROVIDERS.kilo.env({}, { persona: '', mode: 'build', mcpConfig });
  const kiloCfg = JSON.parse(kiloEnv.KILO_CONFIG_CONTENT);
  assert.strictEqual(kiloCfg.mcp.delta_pool.url, 'http://127.0.0.1:45555/mcp');
  assert.strictEqual(kiloCfg.mcp.delta_pool.headers.Authorization, 'Bearer tok-secret');
  assert.strictEqual(kiloCfg.agent[PROVIDERS.kilo.AGENT].permission['delta_pool_*'], 'allow');

  // Antigravity ranks Deny above Allow, so it can't allow only the pool while
  // denying the user's own servers: it gets no pool, and every MCP tool stays denied.
  assert.strictEqual(PROVIDERS.agy.poolAccess, false);
  for (const mode of ['build', 'review']) {
    const agyArgs = PROVIDERS.agy.args({ cwd: '/tmp/wt', mode, mcpConfig });
    const agySettings = JSON.parse(agyArgs[agyArgs.indexOf('--settings') + 1]);
    assert.strictEqual(agySettings.mcpServers, undefined, mode);
    assert.ok(agySettings.permissions.deny.includes('mcp(*)'), mode);
    assert.ok(agySettings.permissions.deny.includes('command(*)'), mode);
    assert.ok(!agyArgs.join(' ').includes('tok-secret'), mode);
  }
});

test('agy builders cannot reach outside their worktree, with or without the pool', () => {
  const mcpConfig = { name: 'delta_pool', url: 'http://127.0.0.1:45555/mcp', token: 't' };
  for (const args of [{ mode: 'build' }, { mode: 'build', mcpConfig }, { mode: 'review', mcpConfig }]) {
    const a = PROVIDERS.agy.args({ cwd: '/tmp/wt', ...args });
    const settings = JSON.parse(a[a.indexOf('--settings') + 1]);
    assert.strictEqual(settings.allowNonWorkspaceAccess, false, JSON.stringify(args));
  }
});
