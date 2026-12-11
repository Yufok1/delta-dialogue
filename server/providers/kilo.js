'use strict';
// Kilo CLI: `kilo run --format json`, prompt on stdin.
// Every Kilo run uses a process-local "delta-council" agent that carries the
// member's persona as its system prompt. Its tools depend on the mode: web
// search and fetch for talk, read and edit for build, read only for review. OpenRouter is
// disabled and its key is removed from the environment, so it is never called.
// The user's own Kilo config files are never changed.
// Parser adapted from wow-ai/bridge/agents.js (MIT). See THIRD_PARTY_NOTICES.md.

const path = require('path');
const { isBlockedModel, stripAnsi, describeTool } = require('./common');

const AGENT = 'delta-council';
// `kilo debug agent` shows a webfetch tool but no websearch tool here, so a
// seat is not promised web search.
const WEB_LINE = 'You can read web pages, and search the web if Kilo gives you a search tool.';
const BASE_PROMPT = `You are a member of a discussion between several AI models in Delta Dialogue. ${WEB_LINE} You cannot read or change files or run commands. Answer in plain prose.`;
// What the agent is told it can do must match what it is allowed to do.
const MODES = {
  talk: {
    description: 'Delta Dialogue council member (web research only)',
    prompt: BASE_PROMPT,
    // Tool names as Kilo records them (seen in its own database).
    permission: { '*': 'deny', websearch: 'allow', webfetch: 'allow' },
  },
  build: {
    description: 'Delta Dialogue builder (workspace edits only)',
    prompt: 'You are a builder in the Delta Dialogue coding factory. You can read, search and edit files in your working directory. You cannot run commands. Make the requested change, then reply with a short summary of what you changed.',
    permission: { '*': 'deny', read: 'allow', edit: 'allow', glob: 'allow', grep: 'allow' },
  },
  review: {
    description: 'Delta Dialogue reviewer (read only)',
    prompt: 'You are a code reviewer in the Delta Dialogue coding factory. You can read and search files in your working directory. You cannot change files or run commands.',
    permission: { '*': 'deny', read: 'allow', glob: 'allow', grep: 'allow' },
  },
};

function parser() {
  let last = '';
  let message = '';
  const texts = new Map();
  const seenTools = new Set();
  return {
    feed(ev) {
      const out = {};
      const part = ev?.part || {};
      if (ev.sessionID) out.session = ev.sessionID;
      // Reasoning is shown live as the seat's thinking, never as its reply.
      if (ev.type === 'reasoning' || part.type === 'reasoning') {
        if (typeof part.text === 'string' && part.text.trim()) out.thinking = part.text;
        return out;
      }
      // A tool call (web search, page fetch, file read...) is a step.
      if (ev.type === 'tool_use' || part.type === 'tool') {
        const key = part.callID || part.id || '';
        const st = part.state || {};
        if (!key || !seenTools.has(key)) {
          if (key) seenTools.add(key);
          const step = describeTool(part.tool, st.title || st.input);
          out.activity = [st.status === 'error' ? `${step} (failed)` : step];
        }
        return out;
      }
      if (ev.type === 'step_start') { last = ''; message = ''; texts.clear(); }
      if (ev.type === 'text' && typeof part.text === 'string') {
        // A text part carries its whole text so far, not a delta.
        if (part.id && part.messageID) {
          if (message !== part.messageID) { message = part.messageID; texts.clear(); }
          texts.set(part.id, part.text);
          last = [...texts.values()].join('\n');
        } else last = part.text;
        if (last.trim()) out.text = last;
      } else if (ev.type === 'step_finish') {
        const reason = String(part.reason || '');
        if (reason === 'stop') out.done = { text: last.trim(), error: false };
        else if (reason && reason !== 'tool-calls') out.done = { text: `${last.trim()}\n\nKilo stopped early: ${reason}`.trim(), error: true };
      } else if (ev.type === 'error') {
        const e = ev.error;
        out.done = { text: ev.message || (typeof e === 'string' ? e : e?.data?.message || e?.message || e?.name) || 'Kilo reported an error', error: true };
      }
      return out;
    },
  };
}

// A council with a folder: Kilo still runs in the empty council folder, so the
// chosen folder is an "external directory" to it. Only that one is allowed;
// the pattern form is the one Kilo itself uses (`kilo debug agent`).
function folderMode(folder) {
  return {
    description: 'Delta Dialogue council member (web research, reads one folder)',
    prompt: `You are a member of a discussion between several AI models in Delta Dialogue. ${WEB_LINE} You can also read and search the files in this folder: ${folder}. You cannot change files or run commands. Answer in plain prose.`,
    permission: {
      '*': 'deny',
      websearch: 'allow',
      webfetch: 'allow',
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      external_directory: { [path.join(folder, '*')]: 'allow' },
    },
  };
}

function councilEnv(env, persona, mode = 'talk', folder = '', mcpConfig = null) {
  delete env.OPENROUTER_API_KEY;
  // Kilo hides models it marks "alpha" (new, preview and stealth models)
  // unless this is set. It is set for listing and for turns alike, so every
  // model Kilo lists can also be run.
  env.KILO_ENABLE_EXPERIMENTAL_MODELS = '1';
  let content = {};
  if (env.KILO_CONFIG_CONTENT) { try { content = JSON.parse(env.KILO_CONFIG_CONTENT) || {}; } catch { content = {}; } }
  content.disabled_providers = [...new Set([...(Array.isArray(content.disabled_providers) ? content.disabled_providers : []), 'openrouter'])];
  const m = mode === 'talk' && folder ? folderMode(folder) : (MODES[mode] || MODES.talk);
  const permission = { ...m.permission };
  if (mode !== 'talk' && mcpConfig && mcpConfig.url) {
    const mcpName = String(mcpConfig.name || 'delta_pool');
    content.mcp = {
      ...(content.mcp || {}),
      [mcpName]: {
        type: 'remote',
        url: String(mcpConfig.url),
        enabled: true,
        ...(mcpConfig.token ? { headers: { Authorization: `Bearer ${mcpConfig.token}` } } : {}),
      },
    };
    permission[`${mcpName}_*`] = 'allow';
  }
  content.agent = {
    ...(content.agent || {}),
    [AGENT]: {
      description: m.description,
      mode: 'primary',
      prompt: persona ? `${m.prompt}\n\n${persona}` : m.prompt,
      permission,
    },
  };
  env.KILO_CONFIG_CONTENT = JSON.stringify(content);
  return env;
}

// `kilo models kilo --verbose` prints each model ID on its own line, then its
// details as indented JSON, including `variants`: the thinking levels that
// model accepts (`--variant`). They differ from model to model. Plain
// `kilo models kilo` output (IDs only) is understood too.
// The list is Kilo's own, fetched live from Kilo's gateway and models.dev each
// time it is asked; nothing here names a model. Only Kilo's own `kilo/...` IDs
// are offered, never OpenRouter ones, and not kilo/kilo-auto/free, which
// Delta Dialogue refuses everywhere.
// A model is free when Kilo says so (isFree, or a price of 0), not only when
// its ID ends in ":free": stealth models are free under their plain ID.
// mayTrain: Kilo says the provider may keep and train on prompts.
function isZeroCost(cost) {
  if (!cost || typeof cost !== 'object') return false;
  return Number(cost.input) === 0 && Number(cost.output) === 0;
}

function parseModels(stdout) {
  const entries = [];
  let cur = null;
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = stripAnsi(raw);
    if (/^[^\s{}\]]/.test(line)) {
      cur = { id: line.trim(), body: [] };
      entries.push(cur);
    } else if (cur) {
      cur.body.push(line);
    }
  }
  const out = [];
  for (const { id, body } of entries) {
    if (!id.startsWith('kilo/') || /\s/.test(id) || isBlockedModel(id) || /\/kilo-auto\/free$/i.test(id)) continue;
    const m = { id, label: id.replace(/^kilo\//, ''), free: /:free$/i.test(id) };
    if (body.length) {
      try {
        const info = JSON.parse(body.join('\n'));
        if (info && info.variants && typeof info.variants === 'object') m.efforts = Object.keys(info.variants);
        if (info && (info.isFree === true || isZeroCost(info.cost))) m.free = true;
        if (info && info.mayTrainOnYourPrompts === true) m.mayTrain = true;
      } catch {}
    }
    out.push(m);
  }
  return out;
}

module.exports = {
  id: 'kilo',
  name: 'Kilo',
  command: 'kilo',
  install: 'npm install -g @kilocode/cli, then run `kilo` once and sign in',
  npmPackage: '@kilocode/cli',
  signInArgs: ['auth', 'login'],
  statusArgs: ['profile'],
  // Listing runs with the same OpenRouter-disabled environment as a turn.
  modelsArgs: ['models', 'kilo', '--verbose'],
  // A refresh the user asks for also makes Kilo reload its models.dev cache.
  modelsRefreshArgs: ['models', 'kilo', '--verbose', '--refresh'],
  parseModels,
  // Kilo's levels depend on the model, so there is no list for an unknown one.
  efforts: [],
  windowsPaths: () => [],
  posixPaths: () => [],
  args({ model, effort, session, cwd }) {
    if (model && isBlockedModel(model)) throw Error('OpenRouter models are blocked in Delta Dialogue.');
    const a = ['run', '--format', 'json', '--dir', cwd, '--agent', AGENT];
    if (model) a.push('-m', model);
    if (effort) a.push('--variant', effort);
    if (session) a.push('-s', session);
    return a;
  },
  input: ({ prompt }) => ({ stdin: prompt }),
  env: (env, { persona, mode, folder, mcpConfig } = {}) => councilEnv(env, persona, mode, folder, mcpConfig),
  // Can read a council's folder (see councilEnv).
  readsFolder: true,
  parser,
  councilEnv,
  AGENT,
};
