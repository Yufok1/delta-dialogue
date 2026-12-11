'use strict';
// Discourse command parser and state reducer for Delta Dialogue councils,
// plus lightweight self-chosen persona framing (no heavy canned personas).

const COMMAND_DEFS = {
  REFRAME: { args: true, description: 'Rephrase or restructure the current topic/objective.' },
  SPLIT: { args: true, description: 'Break the objective into independent step-by-step subproblems.' },
  YIELD: { args: false, description: 'Pause the council so the human operator can steer next.' },
  STACK: { args: false, description: 'Inspect the recent discourse command history.' },
  NODE: { args: true, description: 'Lock discussion focus onto a specific subtopic or node.' },
  ELEVATE: { args: false, description: 'Step up a level of abstraction to examine architecture/tradeoffs.' },
  CONVERGE: { args: true, description: 'Synthesize competing viewpoints into a unified recommendation.' },
  ANALYZE: { args: false, description: 'Perform a deep critical analysis of risks and assumptions.' },
  CLEAR: { args: false, description: 'Reset active discourse directives and focus node.' },
};

const SELF_PERSONA_DIRECTIVE = [
  'Before answering, define your own persona and analytical lens for this topic in 1-2 short sentences',
  '(pick an angle that complements—rather than duplicates—the other seats), then respond from that perspective.',
].join(' ');

function parseCommand(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const m = raw.match(/^\/?([A-Za-z]+)(?:\s*:\s*([\s\S]*)|\s+([\s\S]*)|)$/);
  if (!m) return null;
  const name = m[1].toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(COMMAND_DEFS, name)) return null;
  const arg = (m[2] ?? m[3] ?? '').trim();
  return { name, arg, raw };
}

// A message typed in the chat box is a command only when it is written as
// one on purpose: "/reframe x", or the name in capitals alone, after a colon,
// or before a number ("CLEAR", "REFRAME: x", "STACK 5"). Everything else is
// plain conversation for the seats, so "split this up for me" is never
// mistaken for SPLIT.
function explicitCommand(input) {
  const raw = String(input || '').trim();
  const m = raw.match(/^(\/)?([A-Za-z]+)(\s*:[\s\S]*|\s+\d+\s*|\s+[\s\S]*)?$/);
  if (!m) return null;
  const [, slash, word, rest = ''] = m;
  const name = word.toUpperCase();
  if (name !== 'RESUME' && !Object.prototype.hasOwnProperty.call(COMMAND_DEFS, name)) return null;
  if (!slash) {
    if (word !== name) return null;
    if (rest && !/^\s*:/.test(rest) && !/^\s+\d+\s*$/.test(rest)) return null;
  }
  return { name, arg: rest.replace(/^\s*:?\s*/, '').trim(), raw };
}

// "@alpha @beta what do you think?" is for alpha and beta. Only names at the
// start count, matched to the seat names (case-insensitive, longest first so
// "seat-10" wins over "seat-1"). Returns the seats named, or an unknown name.
function addressedSeats(text, seatIds) {
  const to = [];
  let rest = String(text || '').trimStart();
  const byLength = [...seatIds].sort((a, b) => b.length - a.length);
  while (rest.startsWith('@')) {
    const after = rest.slice(1);
    const hit = byLength.find(id => after.toLowerCase().startsWith(id.toLowerCase()) && /^($|[\s,:;])/.test(after.slice(id.length)));
    if (!hit) return { to, unknown: after.split(/[\s,:;]/)[0] };
    if (!to.includes(hit)) to.push(hit);
    rest = after.slice(hit.length).replace(/^[\s,:;]+/, '');
  }
  return { to, unknown: '' };
}

function createDiscourseState(topic = '') {
  return {
    topic,
    focusNode: '',
    elevation: 0,
    paused: false,
    activeDirective: '',
    stack: [],
  };
}

function applyCommand(state, input) {
  const parsed = typeof input === 'string' ? parseCommand(input) : input;
  if (!parsed || !COMMAND_DEFS[parsed.name]) {
    return { state, parsed: null, pause: false, systemReply: '' };
  }
  const next = { ...state, stack: [...(state.stack || []), { name: parsed.name, arg: parsed.arg || '', at: Date.now() }] };
  let pause = false;
  let systemReply = '';

  switch (parsed.name) {
    case 'REFRAME':
      if (parsed.arg) next.topic = parsed.arg;
      next.activeDirective = parsed.arg ? `Reframe the discussion around: ${parsed.arg}` : 'Reframe the current objective clearly.';
      systemReply = `Reframed topic${parsed.arg ? `: ${parsed.arg}` : '.'}`;
      break;
    case 'SPLIT':
      next.activeDirective = `Split "${parsed.arg || next.topic}" into crisp, independent steps or modules.`;
      systemReply = 'Directive set: SPLIT into concrete steps.';
      break;
    case 'YIELD':
      next.paused = true;
      pause = true;
      systemReply = 'Council paused (YIELD) for human input.';
      break;
    case 'STACK': {
      // STACK shows every command; STACK 5 shows the last 5.
      const limit = Number(parsed.arg) > 0 ? Math.floor(Number(parsed.arg)) : next.stack.length;
      const items = next.stack.slice(Math.max(0, next.stack.length - limit)).map((c, i) => `${i + 1}. ${c.name}${c.arg ? `: ${c.arg}` : ''}`);
      systemReply = items.length ? `Command stack:\n${items.join('\n')}` : 'Command stack is empty.';
      break;
    }
    case 'NODE':
      next.focusNode = parsed.arg;
      next.activeDirective = parsed.arg ? `Lock discussion strictly onto node "${parsed.arg}".` : '';
      systemReply = parsed.arg ? `Focus locked onto node: ${parsed.arg}` : 'Focus node cleared.';
      break;
    case 'ELEVATE': {
      const delta = Math.max(1, Number(parsed.arg) || 1);
      next.elevation = (next.elevation || 0) + delta;
      next.activeDirective = `Elevate to abstraction level ${next.elevation}: evaluate architectural principles and second-order tradeoffs.`;
      systemReply = `Elevated discourse to level ${next.elevation}.`;
      break;
    }
    case 'CONVERGE':
      next.activeDirective = `Converge on a unified, actionable synthesis${parsed.arg ? ` focusing on: ${parsed.arg}` : ''}.`;
      systemReply = 'Directive set: CONVERGE competing viewpoints.';
      break;
    case 'ANALYZE':
      next.activeDirective = `Deeply analyze edge cases, failure modes, and unstated assumptions${parsed.arg ? ` (${parsed.arg})` : ''}.`;
      systemReply = 'Directive set: ANALYZE assumptions and edge cases.';
      break;
    case 'CLEAR':
      next.focusNode = '';
      next.elevation = 0;
      next.paused = false;
      next.activeDirective = '';
      systemReply = 'Cleared active focus and discourse directives.';
      break;
  }

  return { state: next, parsed, pause, systemReply };
}

function resolveMemberPersona(member, isFirstTurn) {
  const mode = member.personaMode || (member.selfPersona ? 'self' : member.persona ? 'custom' : 'none');
  if (mode === 'self') {
    if (!isFirstTurn) return member.persona || '';
    return member.persona ? `${member.persona}\n\n${SELF_PERSONA_DIRECTIVE}` : SELF_PERSONA_DIRECTIVE;
  }
  if (mode === 'none') return '';
  return member.persona || '';
}

module.exports = {
  COMMAND_DEFS,
  SELF_PERSONA_DIRECTIVE,
  parseCommand,
  explicitCommand,
  addressedSeats,
  createDiscourseState,
  applyCommand,
  resolveMemberPersona,
};
