'use strict';
// Google Antigravity CLI: `agy --input-format stream-json --output-format stream-json`.
// The prompt goes in on stdin as one JSON line, {"event":"user","message":
// {"content":"..."}} (the format agy's own errors name; a 48,332-character
// prompt and a resumed turn were checked live), so it has no size limit. It
// used to go on the command line, which Windows caps at about 32,700 characters.
// Parser adapted from wow-ai/bridge/agents.js (MIT). See THIRD_PARTY_NOTICES.md.

const path = require('path');
const { contextBlock } = require('./common');

// Permission rules use agy's own action names (found in agy itself; agy logs
// and ignores any it doesn't know). MCP tools and the URL actions that run or
// download things are always denied; reading web pages (read_url) is not.
const NO_EXTRAS = ['mcp(*)', 'execute_url(*)', 'download_url(*)'];
// Talk mode: no commands, no file reads or writes. A council with a folder may
// read it: the folder is added to agy's workspace, and allowNonWorkspaceAccess
// is off for the run (a user's settings.json may turn it on), so reads stay in
// the workspace. Build mode: edits in the worktree (accept-edits), no commands,
// and outside access off too, so a builder can't reach past its worktree.
const SETTINGS_TALK = JSON.stringify({
  agentMode: '',
  toolPermission: 'request-review',
  allowNonWorkspaceAccess: false,
  permissions: { deny: ['command(*)', 'write_file(*)', 'read_file(*)', ...NO_EXTRAS] },
});
const SETTINGS_TALK_FOLDER = JSON.stringify({
  agentMode: '',
  toolPermission: 'request-review',
  allowNonWorkspaceAccess: false,
  permissions: { deny: ['command(*)', 'write_file(*)', ...NO_EXTRAS] },
});
const SETTINGS_BUILD = JSON.stringify({
  agentMode: '',
  allowNonWorkspaceAccess: false,
  permissions: { deny: ['command(*)', ...NO_EXTRAS] },
});

function parser() {
  let response = '';
  return {
    feed(ev) {
      const out = {};
      if (ev.event === 'init' && ev.conversation_id) out.session = ev.conversation_id;
      if (ev.event === 'step_update' && ev.step_update?.step_type === 'agent_response' && ev.step_update.text_delta) {
        response += ev.step_update.text_delta;
        out.text = response;
      } else if (ev.event === 'result') {
        const result = ev.result || {};
        if (result.conversation_id) out.session = result.conversation_id;
        const denied = Array.isArray(result.denied_actions) ? result.denied_actions : [];
        if (denied.length) {
          const names = denied.map(d => d.display_name || d.action || 'action').join(', ');
          out.note = `agy soft-denied: ${names}`;
        }
        const ok = result.status === 'SUCCESS';
        const replyText = String(result.response || '').trimEnd() || response.trimEnd();
        const softDeniedEmpty = ok && denied.length > 0 && !replyText;
        // On failure, whatever else agy put in its result is shown with the status.
        const { response: _r, conversation_id: _c, denied_actions: _d, status: _s, ...rest } = result;
        const detail = Object.keys(rest).length ? `\n${JSON.stringify(rest, null, 2)}` : '';
        const text = replyText || (softDeniedEmpty ? out.note : ok ? '' : `agy status: ${result.status || 'unknown'}${detail}`);
        out.done = { text, error: !ok || softDeniedEmpty };
      }
      return out;
    },
  };
}

// The persona rides at the top of a seat's first prompt.
function fullPrompt(prompt, persona, session) {
  const ctx = !session && persona ? contextBlock(persona) : '';
  return ctx + String(prompt || '');
}

// An agy model ID can carry its thinking level (gemini-4-hydrogen-xhigh), and
// agy then refuses a different --effort: "--model gemini-4-hydrogen-xhigh
// conflicts with --effort=max" (agy's log). The same level is accepted.
const LEVEL_SUFFIX = /-(none|low|medium|high|xhigh|max)$/;
const modelEffort = model => (String(model || '').match(LEVEL_SUFFIX) || [])[1] || '';
function effortConflict(model, effort) {
  const fixed = modelEffort(model);
  if (!fixed || !effort || effort === fixed) return '';
  return `Antigravity's model ${model} already sets thinking to ${fixed}, and agy refuses a different level (${effort}). Leave Thinking on Default, or pick the model for the level you want.`;
}

// `agy models` prints "Fetching..." then one "id<TAB>Display name" per line.
// A model whose ID sets its level offers no other level.
function parseModels(stdout) {
  return String(stdout || '').split(/\r?\n/)
    .map(l => l.trim().split('\t'))
    .filter(parts => parts.length >= 2 && /^[\w.:-]+$/.test(parts[0]))
    .map(([id, label]) => ({
      id, label: label.trim() || id, free: false,
      ...(modelEffort(id) ? { efforts: [], defaultEffort: modelEffort(id) } : {}),
    }));
}

module.exports = {
  id: 'agy',
  name: 'Antigravity',
  command: 'agy',
  install: 'Install the Google Antigravity CLI (agy) and run `agy` once to sign in',
  signInArgs: [],
  statusArgs: ['usage', '--json'],
  modelsArgs: ['models'],
  parseModels,
  // `--effort` levels (from `agy --help`); the same for every model.
  efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  effortConflict,
  windowsPaths: () => [path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe')],
  posixPaths: () => [],
  // Can read a council's folder (see SETTINGS_TALK_FOLDER).
  readsFolder: true,
  args({ model, effort, session, cwd, timeoutMs, mode = 'talk', folder = '', mcpConfig }) {
    const isBuild = mode === 'build';
    const isReview = mode === 'review';
    const readFolder = mode === 'talk' && !!folder;
    const conflict = effortConflict(model, effort);
    if (conflict) throw new Error(conflict);
    let settingsJson = isBuild ? SETTINGS_BUILD : readFolder ? SETTINGS_TALK_FOLDER : SETTINGS_TALK;
    if ((isBuild || isReview) && mcpConfig && mcpConfig.url) {
      const mcpName = String(mcpConfig.name || 'delta_pool');
      const deny = isReview
        ? ['command(*)', 'write_file(*)', 'execute_url(*)', 'download_url(*)']
        : ['command(*)', 'execute_url(*)', 'download_url(*)'];
      settingsJson = JSON.stringify({
        agentMode: '',
        ...(isReview ? { toolPermission: 'request-review' } : {}),
        allowNonWorkspaceAccess: false,
        permissions: { deny },
        mcpServers: {
          [mcpName]: {
            url: String(mcpConfig.url),
            ...(mcpConfig.token ? { headers: { Authorization: `Bearer ${mcpConfig.token}` } } : {}),
          },
        },
      });
    } else if (isReview) {
      settingsJson = JSON.stringify({
        agentMode: '',
        toolPermission: 'request-review',
        allowNonWorkspaceAccess: false,
        permissions: { deny: ['command(*)', 'write_file(*)', ...NO_EXTRAS] },
      });
    }
    const a = ['--input-format', 'stream-json', '--output-format', 'stream-json',
      '--add-dir', cwd, '--print-timeout', `${timeoutMs > 0 ? Math.max(1, Math.ceil(timeoutMs / 1000)) : 0}s`, // 0s: agy waits until the turn completes
      '--disable-slash-commands', '--settings', settingsJson];
    if (readFolder) a.push('--add-dir', folder);
    if (isBuild) a.push('--mode', 'accept-edits');
    if (session) a.push('--conversation', session);
    if (model) a.push('--model', model);
    if (effort) a.push('--effort', effort);
    return a;
  },
  input: ({ prompt, persona, session }) => ({ stdin: `${JSON.stringify({ event: 'user', message: { content: fullPrompt(prompt, persona, session) } })}\n` }),
  env: env => env,
  parser,
  fullPrompt,
  SETTINGS_TALK,
  SETTINGS_TALK_FOLDER,
  SETTINGS_BUILD,
};
