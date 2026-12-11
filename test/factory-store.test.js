'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { validateRoute, pickReviewer, classifyQuotaError, isForbiddenModel } = require('../server/factory/router');
const { createFactoryStore, redactSecrets, toFtsQuery } = require('../server/factory/store');
const { createPoolMcpServer } = require('../server/factory/mcp');

test('router: blocks openrouter/* and kilo-auto/free, enforces privacy tiers', () => {
  assert.strictEqual(isForbiddenModel('openrouter/free'), true);
  assert.strictEqual(isForbiddenModel('kilo/openrouter/x:free'), true);
  assert.strictEqual(isForbiddenModel('kilo-auto/free'), true);
  assert.strictEqual(isForbiddenModel('kilo/nvidia/nemotron-3.5-lightning:free'), false);

  assert.strictEqual(validateRoute({ provider: 'kilo', model: 'openrouter/meta:free', privacyTier: 'public' }).ok, false);
  assert.strictEqual(validateRoute({ provider: 'kilo', model: 'kilo-auto/free', privacyTier: 'public' }).ok, false);
  assert.strictEqual(validateRoute({ provider: 'kilo', model: 'kilo/google/gemma-4-31b-it:free', privacyTier: 'private' }).ok, false);
  assert.strictEqual(validateRoute({ provider: 'kilo', model: 'kilo/google/gemma-4-31b-it:free', privacyTier: 'public', role: 'reviewer' }).ok, false);
  assert.strictEqual(validateRoute({ provider: 'kilo', model: 'kilo/google/gemma-4-31b-it:free', privacyTier: 'public', role: 'builder' }).ok, true);
  assert.strictEqual(validateRoute({ provider: 'agy', model: 'hydrogen', privacyTier: 'private', role: 'builder' }).ok, true);

  // Kilo lists its routers with a "kilo/" prefix; the block must still apply.
  assert.strictEqual(isForbiddenModel('kilo/kilo-auto/free'), true);
  assert.strictEqual(validateRoute({ provider: 'kilo', model: 'kilo/kilo-auto/free', privacyTier: 'public' }).ok, false);
  // Other auto routers are unpinned, so they stay off private repos.
  assert.strictEqual(validateRoute({ provider: 'kilo', model: 'kilo/kilo-auto/balanced', privacyTier: 'private' }).ok, false);
  assert.strictEqual(validateRoute({ provider: 'kilo', model: 'kilo/anthropic/claude-sonnet-5.5', privacyTier: 'private' }).ok, true);
  // A blank Kilo model is Kilo's default, treated as free.
  assert.strictEqual(validateRoute({ provider: 'kilo', model: '', privacyTier: 'private' }).ok, false);
  // ...and the refusal says that no model was picked, and what to do.
  assert.match(validateRoute({ provider: 'kilo', model: '', privacyTier: 'private', role: 'builder' }).reason, /no model picked for the builder.*Pick a paid Kilo model/);
  assert.strictEqual(validateRoute({ provider: 'gpt-cli', model: '', privacyTier: 'public' }).ok, false);
});

test('router: asymmetric reviewer selection and quota error classification', () => {
  assert.strictEqual(pickReviewer({ authorProviders: ['agy', 'codex'] }).provider, 'claude');
  assert.strictEqual(pickReviewer({ authorProviders: ['claude'] }).provider, 'codex');
  assert.strictEqual(classifyQuotaError('HTTP 429 RESOURCE_EXHAUSTED timer at 4h 59m', 'agy').frozenTimer, true);
  assert.strictEqual(classifyQuotaError('402 zero balance', 'kilo').retryable, false);
});

test('store: FTS5 search, secret redaction, lifecycle gating, JSONL mirror, and audit query', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-store-'));
  const store = createFactoryStore({ dir });

  assert.match(redactSecrets('token sk-1234567890abcdefghij and ghp_abcdefghijklmnopqrstuv'), /\[REDACTED_KEY\].*\[REDACTED_GH_TOKEN\]/);
  assert.ok(toFtsQuery('worktree/git.lock? foo-bar').includes('"worktree"'));

  const e1 = store.postEntry({
    title: 'Windows worktree git lock fix',
    body: 'Use core.longpaths=true and key sk-abcdefghijklmnop123456 should never appear.',
    kind: 'lesson',
    scopeGlobs: ['server/factory/**'],
    tags: ['windows', 'git'],
    author: { agentId: 'b1', role: 'builder', provider: 'agy', model: 'hydrogen' },
  });
  assert.strictEqual(e1.status, 'hypothesis');
  assert.doesNotMatch(e1.body, /sk-abcdefghijklmnop/);

  // Builders cannot verify entries; reviewers can with evidence.
  assert.throws(() => store.verifyEntry({ id: e1.id, evidence: 'commit 123', reviewer: { role: 'builder' } }), /cannot verify/);
  const verified = store.verifyEntry({ id: e1.id, evidence: 'npm test passed at abc123', reviewer: { role: 'reviewer' } });
  assert.strictEqual(verified.status, 'verified');
  // Builder cannot retract or supersede a verified entry, but can flag it as disputed.
  assert.throws(() => store.disputeEntry({ id: verified.id, reason: 'nope', status: 'retracted', author: { agentId: 'other-builder', role: 'builder' } }), /cannot mark a verified entry/i);
  assert.throws(() => store.disputeEntry({ id: verified.id, reason: 'nope', status: 'superseded', author: { agentId: 'other-builder', role: 'builder' } }), /cannot mark a verified entry/i);

  const hits = store.searchPool({ query: 'longpaths worktree', scope: 'server/factory/worktrees.js' });
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].id, e1.id);

  // Secret-redacted audit ledger persisted in SQLite and JSONL.
  store.recordAudit({
    runId: 'run-1',
    taskId: 't-1',
    agentId: 'b1',
    role: 'builder',
    provider: 'agy',
    eventType: 'prompt',
    payload: { header: 'Bearer supersecrettoken12345' },
  });
  const logs = store.queryAudit({ runId: 'run-1' });
  assert.strictEqual(logs.length, 1);
  assert.match(logs[0].payload.header, /\[REDACTED_TOKEN\]/);
  assert.ok(fs.readFileSync(store.poolJsonl, 'utf8').includes(e1.id));
  assert.ok(fs.readFileSync(store.auditJsonl, 'utf8').includes('run-1'));

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('mcp server: enforces token auth, stamps provenance, gates verify, and audits calls', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-mcp-'));
  const store = createFactoryStore({ dir });
  const mcp = createPoolMcpServer({ store });
  const { url } = await mcp.start({ port: 0 });

  const builderTok = mcp.registerAgentToken({ runId: 'r9', agentId: 'b-agy', role: 'builder', provider: 'agy', model: 'hydrogen', gitHead: 'head1' });
  const reviewerTok = mcp.registerAgentToken({ runId: 'r9', agentId: 'rev-claude', role: 'reviewer', provider: 'claude', model: 'sonnet', gitHead: 'head1' });

  // Unauthenticated fails.
  const unauth = await fetch(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.strictEqual(unauth.status, 401);

  const call = async (tok, name, args) => {
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.strictEqual(r.status, 200);
    const data = await r.json();
    return { isError: data.result.isError, text: data.result.content[0].text };
  };

  const posted = await call(builderTok.token, 'pool.post', { title: 'MCP note', body: 'Check FTS5 query escaping', tags: ['sqlite'] });
  assert.strictEqual(posted.isError, false);
  const created = JSON.parse(posted.text);
  assert.strictEqual(created.author.agentId, 'b-agy');
  assert.strictEqual(created.author.role, 'builder');
  assert.strictEqual(created.status, 'hypothesis');

  // Builder attempting verify gets tool error.
  const denied = await call(builderTok.token, 'pool.verify', { id: created.id, evidence: 'ok' });
  assert.strictEqual(denied.isError, true);

  // Reviewer verifies cleanly.
  const okVerify = await call(reviewerTok.token, 'pool.verify', { id: created.id, evidence: 'verified on main' });
  assert.strictEqual(okVerify.isError, false);
  assert.strictEqual(JSON.parse(okVerify.text).status, 'verified');

  const cfgPath = mcp.writeClaudeMcpConfig({ dir, token: reviewerTok.token });
  assert.ok(fs.existsSync(cfgPath));
  // One server name for every CLI.
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).mcpServers), ['delta_pool']);

  const mcpAudit = store.queryAudit({ runId: 'r9', eventType: 'mcp.tool_call' });
  assert.strictEqual(mcpAudit.length, 3);

  // Tool names that every model API accepts; the old dotted names still work.
  for (const t of mcp.TOOLS) assert.match(t.name, /^[A-Za-z0-9_]+$/);
  const found = await call(reviewerTok.token, 'pool_search', { query: 'FTS5' });
  assert.strictEqual(found.isError, false);
  assert.ok(JSON.parse(found.text).some(e => e.id === created.id));

  await mcp.stop();
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('store: lists and searches return everything, whole, unless a count is asked for', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-store-all-'));
  const store = createFactoryStore({ dir });
  const author = { agentId: 'op', role: 'human', provider: 'human' };
  const longBody = 'detail '.repeat(3000); // ~21,000 characters
  for (let i = 0; i < 60; i++) store.postEntry({ title: `lesson ${i}`, body: `widget ${longBody}`, kind: 'lesson', author });
  const all = store.searchPool({ query: 'widget' });
  assert.strictEqual(all.length, 60);
  // The store trims surrounding whitespace; nothing else is removed.
  assert.ok(all.every(e => e.body === `widget ${longBody}`.trim()));
  assert.strictEqual(store.searchPool({ query: '' }).length, 60);
  assert.strictEqual(store.searchPool({ query: 'widget', limit: 5 }).length, 5);
  assert.strictEqual(store.sinceEntries({}).length, 60);
  // Every word of a long query is searched, not just the first twelve.
  const words = Array.from({ length: 20 }, (_, i) => `w${i}`).join(' ');
  assert.ok(toFtsQuery(words).includes('"w19"'));

  for (let i = 0; i < 1500; i++) store.recordAudit({ runId: 'big', eventType: 'tick', payload: { i } });
  const events = store.queryAudit({ runId: 'big' });
  assert.strictEqual(events.length, 1500);
  assert.strictEqual(events[1499].payload.i, 1499);
  assert.strictEqual(store.queryAudit({ runId: 'big', limit: 10 }).length, 10);
  store.close?.();
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
});
