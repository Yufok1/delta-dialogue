'use strict';
// Local-only collective intelligence pool and immutable audit trail backed by
// Node 22 built-in SQLite (WAL + FTS5) and mirrored to append-only JSONL files.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_FACTORY_DIR = path.join(__dirname, '..', '..', 'data', 'factory');
const POOL_STATUSES = ['hypothesis', 'verified', 'disputed', 'superseded', 'retracted'];
const VERIFIER_ROLES = new Set(['reviewer', 'integrator', 'human']);

const SECRET_PATTERNS = [
  [/\b(sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED_KEY]'],
  [/\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g, '[REDACTED_GH_TOKEN]'],
  [/\b(AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_GOOGLE_KEY]'],
  [/(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, '$1[REDACTED_TOKEN]'],
  [/((?:OPENROUTER_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|GH_TOKEN)\s*=\s*)[^\s'"]+/gi, '$1[REDACTED]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
];

function redactSecrets(value) {
  if (typeof value === 'string') {
    let out = value;
    for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
    return out;
  }
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === 'object') {
    const copy = {};
    for (const [k, v] of Object.entries(value)) copy[k] = redactSecrets(v);
    return copy;
  }
  return value;
}

function toFtsQuery(raw) {
  const tokens = String(raw || '')
    .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return '';
  return tokens.map(t => `"${t.replace(/"/g, '')}"`).join(' OR ');
}

function matchScopePrefix(scopeGlobs, scope) {
  if (!scope) return true;
  if (!Array.isArray(scopeGlobs) || !scopeGlobs.length) return true;
  const clean = String(scope).replace(/\\/g, '/');
  return scopeGlobs.some(g => {
    const prefix = String(g).replace(/\\/g, '/').split('*')[0];
    return !prefix || clean.startsWith(prefix) || prefix.startsWith(clean);
  });
}

function createFactoryStore({ dir = DEFAULT_FACTORY_DIR } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'factory.sqlite');
  const poolJsonl = path.join(dir, 'pool.jsonl');
  const auditJsonl = path.join(dir, 'audit.jsonl');

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS pool_entries (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      scope_globs TEXT NOT NULL,
      tags TEXT NOT NULL,
      taint INTEGER NOT NULL DEFAULT 0,
      evidence TEXT NOT NULL DEFAULT '',
      refs TEXT NOT NULL DEFAULT '[]',
      author_agent_id TEXT NOT NULL,
      author_role TEXT NOT NULL,
      author_provider TEXT NOT NULL,
      author_model TEXT NOT NULL,
      author_session_id TEXT NOT NULL,
      git_head TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS pool_fts USING fts5(
      entry_id UNINDEXED,
      title,
      body,
      tags
    );

    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      role TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_audit_run ON audit_events(run_id, id);
    CREATE INDEX IF NOT EXISTS idx_audit_agent ON audit_events(agent_id, id);
    CREATE INDEX IF NOT EXISTS idx_pool_status ON pool_entries(status, updated_at);
  `);

  const appendJsonl = (file, record) => {
    fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
  };

  const hydrateEntry = row => row ? ({
    id: row.id,
    title: row.title,
    body: row.body,
    kind: row.kind,
    status: row.status,
    scopeGlobs: JSON.parse(row.scope_globs || '[]'),
    tags: JSON.parse(row.tags || '[]'),
    taint: Boolean(row.taint),
    evidence: row.evidence || '',
    refs: JSON.parse(row.refs || '[]'),
    author: {
      agentId: row.author_agent_id,
      role: row.author_role,
      provider: row.author_provider,
      model: row.author_model,
      sessionId: row.author_session_id,
      gitHead: row.git_head,
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }) : null;

  function postEntry({
    title,
    body,
    kind = 'lesson',
    scopeGlobs = [],
    tags = [],
    taint = false,
    refs = [],
    author = {},
  }) {
    const cleanTitle = redactSecrets(String(title || '').trim());
    const cleanBody = redactSecrets(String(body || '').trim());
    if (!cleanTitle || !cleanBody) throw new Error('Pool entries require non-empty title and body.');

    const now = new Date().toISOString();
    const id = `pool-${crypto.randomUUID().slice(0, 12)}`;
    const cleanGlobs = Array.isArray(scopeGlobs) ? scopeGlobs.map(String) : [];
    const cleanTags = Array.isArray(tags) ? tags.map(t => redactSecrets(String(t))) : [];
    const cleanRefs = Array.isArray(refs) ? refs.map(redactSecrets) : [];
    const prov = {
      agentId: String(author.agentId || 'anonymous'),
      role: String(author.role || 'unknown'),
      provider: String(author.provider || 'unknown'),
      model: String(author.model || ''),
      sessionId: String(author.sessionId || ''),
      gitHead: String(author.gitHead || ''),
    };

    db.prepare(`
      INSERT INTO pool_entries (
        id, title, body, kind, status, scope_globs, tags, taint, evidence, refs,
        author_agent_id, author_role, author_provider, author_model, author_session_id, git_head,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'hypothesis', ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, cleanTitle, cleanBody, String(kind || 'lesson'),
      JSON.stringify(cleanGlobs), JSON.stringify(cleanTags), taint ? 1 : 0, JSON.stringify(cleanRefs),
      prov.agentId, prov.role, prov.provider, prov.model, prov.sessionId, prov.gitHead,
      now, now
    );

    db.prepare('INSERT INTO pool_fts (entry_id, title, body, tags) VALUES (?, ?, ?, ?)')
      .run(id, cleanTitle, cleanBody, cleanTags.join(' '));

    const entry = getEntry(id);
    appendJsonl(poolJsonl, { op: 'post', at: now, entry });
    return entry;
  }

  function getEntry(id) {
    const row = db.prepare('SELECT * FROM pool_entries WHERE id = ?').get(String(id || ''));
    return hydrateEntry(row);
  }

  function verifyEntry({ id, evidence, reviewer = {} }) {
    const role = String(reviewer.role || '');
    if (!VERIFIER_ROLES.has(role)) {
      throw new Error(`Role "${role || 'unknown'}" cannot verify pool entries; only reviewer, integrator, or human may verify.`);
    }
    const cleanEvidence = redactSecrets(String(evidence || '').trim());
    if (!cleanEvidence) throw new Error('Verifying a pool entry requires commit/test evidence.');
    const existing = getEntry(id);
    if (!existing) throw new Error(`Pool entry "${id}" not found.`);
    if (existing.status === 'retracted') throw new Error(`Pool entry "${id}" is retracted.`);

    const now = new Date().toISOString();
    db.prepare("UPDATE pool_entries SET status = 'verified', evidence = ?, updated_at = ? WHERE id = ?")
      .run(cleanEvidence, now, existing.id);
    const updated = getEntry(existing.id);
    appendJsonl(poolJsonl, { op: 'verify', at: now, id: existing.id, evidence: cleanEvidence, reviewer });
    return updated;
  }

  function disputeEntry({ id, reason, status = 'disputed', author = {} }) {
    if (!['disputed', 'superseded', 'retracted'].includes(status)) {
      throw new Error(`Invalid dispute status "${status}".`);
    }
    const existing = getEntry(id);
    if (!existing) throw new Error(`Pool entry "${id}" not found.`);
    if (existing.status === 'verified' && (status === 'retracted' || status === 'superseded')) {
      const role = String(author.role || '');
      const sameAuthor = Boolean(author.agentId && existing.author?.agentId && author.agentId === existing.author.agentId);
      if (!VERIFIER_ROLES.has(role) && !sameAuthor) {
        throw new Error(`Role "${role || 'unknown'}" cannot mark a verified entry as "${status}"; flag it as "disputed" instead.`);
      }
    }
    const now = new Date().toISOString();
    const cleanReason = redactSecrets(String(reason || '').trim());
    const nextEvidence = cleanReason
      ? [existing.evidence, `${status} (${author.agentId || 'unknown'}): ${cleanReason}`].filter(Boolean).join('\n')
      : existing.evidence;
    db.prepare('UPDATE pool_entries SET status = ?, evidence = ?, updated_at = ? WHERE id = ?')
      .run(status, nextEvidence, now, existing.id);
    const updated = getEntry(existing.id);
    appendJsonl(poolJsonl, { op: status, at: now, id: existing.id, reason: cleanReason, author });
    return updated;
  }

  // limit: how many to return; 0 or none returns all of them.
  function sinceEntries({ since = '', status = '', limit = 0 } = {}) {
    const cap = Number(limit) > 0 ? Math.floor(Number(limit)) : -1;
    const clauses = [];
    const params = [];
    if (since) { clauses.push('updated_at > ?'); params.push(String(since)); }
    if (status) { clauses.push('status = ?'); params.push(String(status)); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT * FROM pool_entries ${where} ORDER BY updated_at ASC LIMIT ?`).all(...params, cap);
    return rows.map(hydrateEntry);
  }

  // limit: how many matches to return, best first; 0 or none returns all of them.
  // Entries are returned whole.
  function searchPool({ query = '', status = '', scope = '', limit = 0 } = {}) {
    const cap = Number(limit) > 0 ? Math.floor(Number(limit)) : -1;
    const fts = toFtsQuery(query);
    let rows;
    if (fts) {
      const statusClause = status ? 'AND p.status = ?' : '';
      const params = status ? [fts, String(status), -1] : [fts, -1];
      rows = db.prepare(`
        SELECT p.*, bm25(pool_fts) AS rank
        FROM pool_fts
        JOIN pool_entries p ON p.id = pool_fts.entry_id
        WHERE pool_fts MATCH ? ${statusClause}
        ORDER BY CASE p.status WHEN 'verified' THEN 0 WHEN 'hypothesis' THEN 1 ELSE 2 END, rank ASC
        LIMIT ?
      `).all(...params);
    } else {
      const statusClause = status ? 'WHERE status = ?' : '';
      const params = status ? [String(status), -1] : [-1];
      rows = db.prepare(`
        SELECT * FROM pool_entries ${statusClause}
        ORDER BY CASE status WHEN 'verified' THEN 0 WHEN 'hypothesis' THEN 1 ELSE 2 END, updated_at DESC
        LIMIT ?
      `).all(...params);
    }

    const entries = [];
    for (const row of rows) {
      const entry = hydrateEntry(row);
      if (!matchScopePrefix(entry.scopeGlobs, scope)) continue;
      entries.push(entry);
      if (cap > 0 && entries.length >= cap) break;
    }
    return entries;
  }

  function recordAudit({
    runId = '',
    taskId = '',
    agentId = 'system',
    role = 'orchestrator',
    provider = 'system',
    model = '',
    eventType,
    payload = {},
  }) {
    const now = new Date().toISOString();
    const cleanPayload = redactSecrets(payload);
    const payloadJson = JSON.stringify(cleanPayload);
    const info = db.prepare(`
      INSERT INTO audit_events (run_id, task_id, agent_id, role, provider, model, event_type, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(runId), String(taskId), String(agentId), String(role),
      String(provider), String(model), String(eventType || 'event'), payloadJson, now
    );
    const record = {
      id: Number(info.lastInsertRowid),
      runId: String(runId),
      taskId: String(taskId),
      agentId: String(agentId),
      role: String(role),
      provider: String(provider),
      model: String(model),
      eventType: String(eventType || 'event'),
      payload: cleanPayload,
      createdAt: now,
    };
    appendJsonl(auditJsonl, record);
    return record;
  }

  // limit: how many events to return, oldest first; 0 or none returns all of them.
  function queryAudit({ runId = '', taskId = '', agentId = '', eventType = '', query = '', limit = 0 } = {}) {
    const cap = Number(limit) > 0 ? Math.floor(Number(limit)) : -1;
    const clauses = [];
    const params = [];
    if (runId) { clauses.push('run_id = ?'); params.push(String(runId)); }
    if (taskId) { clauses.push('task_id = ?'); params.push(String(taskId)); }
    if (agentId) { clauses.push('agent_id = ?'); params.push(String(agentId)); }
    if (eventType) { clauses.push('event_type = ?'); params.push(String(eventType)); }
    if (query) { clauses.push('(payload_json LIKE ? OR event_type LIKE ?)'); params.push(`%${query}%`, `%${query}%`); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT * FROM audit_events ${where} ORDER BY id ASC LIMIT ?`).all(...params, cap);
    return rows.map(r => ({
      id: r.id,
      runId: r.run_id,
      taskId: r.task_id,
      agentId: r.agent_id,
      role: r.role,
      provider: r.provider,
      model: r.model,
      eventType: r.event_type,
      payload: JSON.parse(r.payload_json || '{}'),
      createdAt: r.created_at,
    }));
  }

  function close() {
    try { db.close(); } catch {}
  }

  return {
    dir,
    dbPath,
    poolJsonl,
    auditJsonl,
    postEntry,
    getEntry,
    verifyEntry,
    disputeEntry,
    sinceEntries,
    searchPool,
    recordAudit,
    queryAudit,
    close,
  };
}

module.exports = {
  createFactoryStore,
  redactSecrets,
  toFtsQuery,
  DEFAULT_FACTORY_DIR,
  POOL_STATUSES,
};
