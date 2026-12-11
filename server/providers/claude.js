'use strict';
// Claude Code: `claude -p --output-format stream-json`, prompt on stdin.
// Council members get no built-in tools and no MCP servers: they only talk.
// Parser adapted from wow-ai/bridge/agents.js (MIT). See THIRD_PARTY_NOTICES.md.

const path = require('path');
const { home } = require('./resolve');
const { describeTool } = require('./common');

// With --include-partial-messages, Claude Code also sends each reply as it is
// written (stream_event text and thinking deltas), so a seat's card fills in
// live. The finished `assistant` message still settles the text, and its
// tool calls are reported as steps ("WebSearch: ...").
function parser() {
  let last = '';
  let current = '';
  let thinking = '';
  const seenTools = new Set();
  return {
    feed(ev) {
      const out = {};
      if (ev.session_id) out.session = ev.session_id;
      if (ev.type === 'stream_event') {
        const e = ev.event || {};
        if (e.type === 'message_start') current = '';
        else if (e.type === 'content_block_start' && e.content_block?.type === 'thinking') thinking = '';
        else if (e.type === 'content_block_delta') {
          const d = e.delta || {};
          if (d.type === 'text_delta' && d.text) {
            current += d.text;
            if (current.trim()) out.text = current;
          } else if (d.type === 'thinking_delta' && d.thinking) {
            thinking += d.thinking;
            out.thinking = thinking;
          }
        }
      } else if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
        const blocks = ev.message.content;
        const text = blocks.filter(b => b.type === 'text' && b.text).map(b => b.text).join('');
        if (text.trim()) { last = text; current = text; out.text = text; }
        const steps = [];
        for (const b of blocks) {
          if ((b.type === 'tool_use' || b.type === 'server_tool_use') && !seenTools.has(b.id || steps.length)) {
            if (b.id) seenTools.add(b.id);
            steps.push(describeTool(b.name, b.input));
          }
        }
        if (steps.length) out.activity = steps;
      } else if (ev.type === 'result') {
        const error = !!ev.is_error || (ev.subtype && ev.subtype !== 'success');
        let text = typeof ev.result === 'string' && ev.result ? ev.result : (error ? '' : last);
        if (error && !text) text = `Claude stopped: ${ev.subtype || 'error'}`;
        out.done = { text, error };
      }
      return out;
    },
  };
}

// Names as Claude Code uses them (seen in its own session records).
const WEB_TOOLS = 'WebSearch,WebFetch';

module.exports = {
  id: 'claude',
  name: 'Claude',
  command: 'claude',
  install: 'Install Claude Code from https://claude.com/claude-code',
  signInArgs: ['auth', 'login'],
  statusArgs: ['auth', 'status'],
  // Claude Code has no list command; these are the names `--model` accepts.
  // An alias always means that family's newest model.
  staticModels: [
    { id: 'fable', label: 'Fable (latest)' },
    { id: 'opus', label: 'Opus (latest)' },
    { id: 'sonnet', label: 'Sonnet (latest)' },
    { id: 'haiku', label: 'Haiku (latest)' },
    { id: 'claude-fable-5-2', label: 'Claude Fable 5.2' },
    { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
    { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
    { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
  ],
  // `--effort` levels (from `claude --help`).
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  windowsPaths: () => [path.join(home(), '.local', 'bin', 'claude.exe')],
  posixPaths: () => [path.join(home(), '.local', 'bin', 'claude')],
  // Can read a council's folder (see args).
  readsFolder: true,
  args({ model, effort, session, persona, mode = 'talk', mcpConfigPath, mcpConfig, folder = '' }) {
    // Reviewers read only: the factory runs their repro commands itself.
    // Council seats can research on the web, but not touch files or run code.
    // Given a folder, they can also read it: restricted mode confines the file
    // tools to the working folders (--add-dir included), per `claude --help`.
    const readFolder = mode === 'talk' && !!folder;
    const tools = mode === 'build'
      ? 'Read,Edit,Write,Glob,Grep'
      : mode === 'review'
        ? 'Read,Glob,Grep'
        : readFolder ? `Read,Glob,Grep,${WEB_TOOLS}` : WEB_TOOLS;
    const a = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--tools', tools, '--strict-mcp-config'];
    if (readFolder) a.push('--restricted', '--add-dir', folder);
    if (mode === 'build') a.push('--permission-mode', 'acceptEdits');
    // A headless run can't ask permission, so the web tools are pre-approved.
    if (mode === 'talk') a.push('--allowedTools', WEB_TOOLS);
    if (mcpConfigPath) {
      a.push('--mcp-config', mcpConfigPath);
      // A headless run can't ask permission, so the pool's tools are
      // pre-approved; without this every call to them is refused.
      if (mode !== 'talk') a.push('--allowedTools', `mcp__${String(mcpConfig?.name || 'delta_pool')}`);
    }
    if (model) a.push('--model', model);
    if (effort) a.push('--effort', effort);
    if (session) a.push('--resume', session);
    if (persona) a.push('--append-system-prompt', persona);
    return a;
  },
  input: ({ prompt }) => ({ stdin: prompt }),
  // A server started from inside Claude Code can still launch Claude.
  // CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD would make Claude load an added
  // folder's CLAUDE.md as instructions; a council folder is only read as files.
  env(env) { delete env.CLAUDECODE; delete env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD; return env; },
  parser,
};
