'use strict';
// OpenAI Codex: `codex exec --json`, prompt on stdin, read-only sandbox.
// Parser adapted from wow-ai/bridge/agents.js (MIT). See THIRD_PARTY_NOTICES.md.

const fs = require('fs');
const path = require('path');
const { contextBlock, describeTool } = require('./common');
const { home } = require('./resolve');

// Codex has no list command, but keeps the list it shows in its own picker in
// ~/.codex/models_cache.json. It is only read, never changed.
function readModelsCache(file = path.join(process.env.CODEX_HOME || path.join(home(), '.codex'), 'models_cache.json')) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  return (Array.isArray(data.models) ? data.models : [])
    .filter(m => m && typeof m.slug === 'string' && (!m.visibility || m.visibility === 'list'))
    .map(m => {
      // Each model lists its own reasoning levels, and its default.
      const efforts = (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
        .map(l => (typeof l === 'string' ? l : l && l.effort)).filter(e => typeof e === 'string' && e);
      const out = { id: m.slug, label: String(m.display_name || m.slug), free: false };
      if (efforts.length) out.efforts = efforts;
      if (typeof m.default_reasoning_level === 'string') out.defaultEffort = m.default_reasoning_level;
      return out;
    });
}

// Codex loads the plugins and MCP servers from the user's config.toml into
// every run: here that meant computer use, browser use, a Coinbase server and
// a Node REPL that runs outside the sandbox. They are switched off for each run
// with Codex's own flags; config.toml is never changed. Built-in web search
// stays on. Feature names as `codex features list` gives them.
const EXTRAS_OFF = ['--disable', 'plugins', '--disable', 'apps', '--disable', 'computer_use',
  '--disable', 'browser_use', '--disable', 'browser_use_external'];
// Council seats also get no shell, so they can't run code.
const SHELL_OFF = ['--disable', 'shell_tool', '--disable', 'unified_exec'];

// An MCP server name as a TOML key in a `-c` override.
const tomlKey = name => (/^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name));

// Before each run, Codex itself lists the MCP servers in the user's config
// (`mcp list --json`), so each one can be switched off for that run. If the
// list can't be read, the turn is not run rather than run with them on.
async function prepare({ cmd, env, captureOutput, signal }) {
  const run = await captureOutput(cmd.file, [...cmd.args, ...EXTRAS_OFF, 'mcp', 'list', '--json'], env, { signal });
  let list;
  try { list = JSON.parse(run.stdout); } catch { list = null; }
  if (!Array.isArray(list)) {
    return { error: `Codex did not list its MCP servers (exit ${run.code}), so they could not be switched off, and the turn was not run.\n${run.stdout}\n${run.stderr}`.trim() };
  }
  return { ctx: { mcpServers: list.map(s => String((s && s.name) || '')).filter(Boolean) } };
}

// A finished Codex item other than its reply, as one line for the live feed.
function codexStep(item) {
  switch (item.type) {
    case 'web_search': return describeTool('web search', item.query);
    case 'command_execution': return describeTool('command', `${item.command}${item.status === 'failed' ? ' (failed)' : ''}`);
    case 'mcp_tool_call': return describeTool(`${item.server || 'mcp'}.${item.tool || 'tool'}`, item.arguments);
    case 'file_change': return describeTool('edit', (item.changes || []).map(c => `${c.kind || 'change'} ${c.path}`).join(', '));
    case 'todo_list': return describeTool('plan', (item.items || []).map(t => `${t.completed ? '[x]' : '[ ]'} ${t.text}`).join('; '));
    case 'error': return describeTool('error', item.message);
    default: return describeTool(item.type, '');
  }
}

function parser() {
  let last = '';
  let lastError = '';
  const seen = new Set();
  return {
    feed(ev) {
      const out = {};
      const item = ev.item;
      if (ev.type === 'thread.started' && ev.thread_id) out.session = ev.thread_id;
      else if (ev.type === 'item.completed' && item?.type === 'agent_message') {
        last = String(item.text || '');
        if (last.trim()) out.text = last;
      } else if (ev.type === 'item.completed' && item?.type === 'reasoning') {
        if (String(item.text || '').trim()) out.thinking = String(item.text);
      } else if (ev.type === 'item.completed' && item && item.type && !seen.has(item.id || '')) {
        // Other finished items are steps: web searches, commands, tool calls, edits.
        if (item.id) seen.add(item.id);
        const step = codexStep(item);
        if (step) out.activity = [step];
      } else if (ev.type === 'turn.completed') {
        out.done = { text: last, error: false };
      } else if (ev.type === 'turn.failed') {
        out.done = { text: ev.error?.message || lastError || 'Codex: the turn failed', error: true };
      } else if (ev.type === 'error') {
        // Codex also reports transient trouble (reconnects) this way and then
        // carries on, so an error only ends the turn via turn.failed or exit.
        lastError = String(ev.message || '');
        out.note = lastError;
      }
      return out;
    },
  };
}

module.exports = {
  id: 'codex',
  name: 'Codex',
  command: 'codex',
  install: 'npm install -g @openai/codex, then run `codex` once and sign in',
  npmPackage: '@openai/codex',
  envPath: 'CODEX_BIN',
  signInArgs: ['login'],
  statusArgs: ['login', 'status'],
  readModels: () => readModelsCache(),
  // Levels come only from each listed model in the cache. Codex does not say
  // which model "default" is, so no levels are offered for it or a typed ID.
  efforts: [],
  readModelsCache,
  windowsPaths: () => [],
  posixPaths: () => [],
  // Codex has no file tool apart from its shell (`codex features list` shows
  // none), and the shell is off in the council, so it can't read a folder.
  readsFolder: false,
  prepare,
  args({ model, effort, session, cwd, mode = 'talk', mcpServers = [], mcpConfig }) {
    const sandbox = mode === 'build' ? 'workspace-write' : 'read-only';
    const a = ['exec', '--json', '--skip-git-repo-check', '-C', cwd, '--sandbox', sandbox, ...EXTRAS_OFF];
    if (mode === 'talk') a.push(...SHELL_OFF);
    const poolName = (mode !== 'talk' && mcpConfig?.url) ? String(mcpConfig.name || 'delta_pool') : '';
    for (const name of mcpServers) {
      if (poolName && name === poolName) continue;
      a.push('-c', `mcp_servers.${tomlKey(name)}.enabled=false`);
    }
    if (poolName) {
      const key = tomlKey(poolName);
      const tokenEnv = String(mcpConfig.tokenEnvVar || 'POOL_AGENT_TOKEN');
      a.push(
        '-c', `mcp_servers.${key}.url=${JSON.stringify(String(mcpConfig.url))}`,
        '-c', `mcp_servers.${key}.bearer_token_env_var=${JSON.stringify(tokenEnv)}`,
        '-c', `mcp_servers.${key}.enabled=true`
      );
    }
    if (model) a.push('-m', model);
    // A config override for this run only; Codex's config file is not touched.
    if (effort) a.push('-c', `model_reasoning_effort=${effort}`);
    if (session) a.push('resume', session);
    a.push('-'); // the prompt comes on stdin
    return a;
  },
  // Codex has no system-prompt flag: the persona rides at the top of the first
  // prompt and stays in the thread after that.
  input: ({ prompt, persona, session }) => ({ stdin: (!session && persona ? contextBlock(persona) : '') + prompt }),
  env: env => env,
  parser,
};
