'use strict';
// Localhost Streamable-HTTP MCP server for the collective intelligence pool.
// Stamps author provenance from server-side per-run tokens (agents cannot
// spoof identity) and logs every MCP tool call into the immutable audit trail.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const POOL_SERVER_NAME = 'delta_pool';

// Tool names use only letters, digits and _ : several model APIs refuse a dot
// in a tool name. The dotted names of earlier versions still work.
const TOOLS = [
  {
    name: 'pool_search',
    description: 'Search the local collective intelligence pool (FTS5 BM25) filtered by status or file scope.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        status: { type: 'string' },
        scope: { type: 'string' },
        limit: { type: 'integer' },
      },
    },
  },
  {
    name: 'pool_get',
    description: 'Fetch a single collective intelligence pool entry by ID.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
  {
    name: 'pool_since',
    description: 'List collective intelligence pool entries updated after an ISO timestamp.',
    inputSchema: {
      type: 'object',
      properties: { since: { type: 'string' }, status: { type: 'string' }, limit: { type: 'integer' } },
    },
  },
  {
    name: 'pool_post',
    description: 'Post a new hypothesis/lesson/decision to the collective intelligence pool.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        body: { type: 'string' },
        kind: { type: 'string' },
        scopeGlobs: { type: 'array', items: { type: 'string' } },
        tags: { type: 'array', items: { type: 'string' } },
        taint: { type: 'boolean' },
        refs: { type: 'array', items: { type: 'string' } },
      },
      required: ['title', 'body'],
    },
  },
  {
    name: 'pool_verify',
    description: 'Mark a pool hypothesis as verified with commit/test evidence (reviewer/integrator only).',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, evidence: { type: 'string' } },
      required: ['id', 'evidence'],
    },
  },
  {
    name: 'pool_dispute',
    description: 'Mark a pool entry as disputed, superseded, or retracted.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, reason: { type: 'string' }, status: { type: 'string' } },
      required: ['id', 'reason'],
    },
  },
];

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 1024 * 1024) { reject(new Error('Request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function createPoolMcpServer({ store }) {
  const tokens = new Map();
  let server = null;
  let boundPort = 0;

  function registerAgentToken(identity = {}) {
    const token = crypto.randomBytes(24).toString('hex');
    const record = {
      token,
      runId: String(identity.runId || ''),
      taskId: String(identity.taskId || ''),
      agentId: String(identity.agentId || 'agent'),
      role: String(identity.role || 'builder'),
      provider: String(identity.provider || 'unknown'),
      model: String(identity.model || ''),
      sessionId: String(identity.sessionId || ''),
      gitHead: String(identity.gitHead || ''),
    };
    tokens.set(token, record);
    return record;
  }

  function revokeToken(token) {
    tokens.delete(token);
  }

  function authenticate(req) {
    const auth = String(req.headers.authorization || '');
    const m = auth.match(/^Bearer\s+(.+)$/i);
    const token = (m && m[1]) || req.headers['x-delta-agent-token'] || '';
    return tokens.get(String(token)) || null;
  }

  function callTool(name, args = {}, identity) {
    switch (String(name).replace(/^pool\./, 'pool_')) {
      case 'pool_search': return store.searchPool(args);
      case 'pool_get': return store.getEntry(args.id);
      case 'pool_since': return store.sinceEntries(args);
      case 'pool_post': return store.postEntry({ ...args, author: identity });
      case 'pool_verify': return store.verifyEntry({ id: args.id, evidence: args.evidence, reviewer: identity });
      case 'pool_dispute': return store.disputeEntry({ id: args.id, reason: args.reason, status: args.status || 'disputed', author: identity });
      default: throw new Error(`Unknown MCP tool "${name}".`);
    }
  }

  async function handleRpc(rpc, identity) {
    const { id, method, params = {} } = rpc || {};
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          serverInfo: { name: 'delta-factory-pool', version: '0.1.0' },
          capabilities: { tools: {} },
        },
      };
    }
    if (method === 'notifications/initialized') return null;
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }
    if (method === 'tools/call') {
      const name = params.name;
      const args = params.arguments || {};
      try {
        const result = callTool(name, args, identity);
        store.recordAudit({
          ...identity,
          eventType: 'mcp.tool_call',
          payload: { tool: name, args, ok: true },
        });
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false },
        };
      } catch (err) {
        store.recordAudit({
          ...identity,
          eventType: 'mcp.tool_call',
          payload: { tool: name, args, ok: false, error: err.message },
        });
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: err.message }], isError: true },
        };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  async function start({ port = 0 } = {}) {
    if (server) return { port: boundPort, url: `http://127.0.0.1:${boundPort}/mcp` };
    server = http.createServer(async (req, res) => {
      if (req.url !== '/mcp') {
        res.writeHead(404).end('Not found');
        return;
      }
      const identity = authenticate(req);
      if (!identity) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Unauthorized MCP agent token' }));
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'Method not allowed' }));
        return;
      }
      let rpc;
      try {
        rpc = await readJsonBody(req);
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: err.message }));
        return;
      }
      const out = await handleRpc(rpc, identity);
      if (out === null) {
        res.writeHead(204).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
    });

    await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
    boundPort = server.address().port;
    return { port: boundPort, url: `http://127.0.0.1:${boundPort}/mcp` };
  }

  async function stop() {
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    server = null;
    boundPort = 0;
  }

  // The same server name every CLI gets, so prompts and permissions name one.
  function writeClaudeMcpConfig({ dir, token, name = POOL_SERVER_NAME }) {
    if (!boundPort) throw new Error('MCP server must be started before writing config.');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `mcp-${crypto.randomUUID().slice(0, 8)}.json`);
    const cfg = {
      mcpServers: {
        [name]: {
          type: 'http',
          url: `http://127.0.0.1:${boundPort}/mcp`,
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    };
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
    return file;
  }

  return { start, stop, registerAgentToken, revokeToken, writeClaudeMcpConfig, TOOLS };
}

module.exports = { createPoolMcpServer, TOOLS, POOL_SERVER_NAME };
