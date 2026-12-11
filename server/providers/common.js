'use strict';

// Text a provider receives as background rather than as the user's words, for
// CLIs that have no system-prompt flag.
function contextBlock(text) {
  return `[Context from Delta Dialogue, not written by the user]\n${text}\n[End of context]\n\n`;
}

// OpenRouter is never contacted: its models are refused, and Kilo processes run
// with the provider disabled and its key removed (see kilo.js).
function isBlockedModel(id) {
  return /openrouter/i.test(String(id || ''));
}

// Messages from a CLI or provider that mean "sign in again".
const AUTH_RE = /refresh token.{0,80}revoked|unauthenticated|not authenticated|not logged in|login required|run \/login|(?:sign|log) in (?:again|to continue|first)|authentication (?:failed|required)|authentication token is invalid|api key (?:expired|invalid)|invalid api key|\b(?:401 Unauthorized|invalid_grant)\b/i;

// A thinking level ("low", "xhigh", "thinking"...): one short lowercase word.
// It goes on the CLI's command line, so nothing else is accepted.
const EFFORT_RE = /^[a-z][a-z0-9-]{0,19}$/;
const isValidEffort = v => EFFORT_RE.test(String(v || ''));

const stripAnsi = s => String(s || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

// One line for a live "what it is doing" feed: the tool's name and the part of
// its input that says what it is looking at (a search, a page, a file). Nothing
// is cut; anything else is shown as JSON.
const TOOL_INPUT_KEYS = ['query', 'url', 'file_path', 'filePath', 'path', 'pattern', 'command', 'description'];
function describeTool(name, input) {
  const tool = String(name || 'tool');
  if (input === undefined || input === null || input === '') return tool;
  if (typeof input !== 'object') return `${tool}: ${input}`;
  const key = TOOL_INPUT_KEYS.find(k => typeof input[k] === 'string' && input[k].trim());
  if (key) return `${tool}: ${input[key]}`;
  const json = JSON.stringify(input);
  return json && json !== '{}' ? `${tool}: ${json}` : tool;
}

module.exports = { contextBlock, isBlockedModel, isValidEffort, AUTH_RE, stripAnsi, describeTool };
