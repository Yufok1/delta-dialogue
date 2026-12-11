'use strict';
// Council loop. Seats speak in table order and each one is given the replies
// since its last turn, so every seat sees what the seats before it said.
// The person running the council can write to the seats at any time (before a
// run, during one, or after it). Their message joins that same stream and
// starts a round in the same order: the first seat answers, the next one sees
// the message and that answer, and so on around the table. During a run the
// round starts as soon as the seat that is speaking finishes; then the run
// carries on where it was. Each seat keeps its own session; a live Collective
// Report canvas can be patched as an aside; failing turns are reported and
// skipped; stop() or an AbortSignal ends the work in hand.

const fs = require('fs');
const path = require('path');
const { runTurn: defaultRunTurn, PROVIDERS } = require('./providers');
const { isBlockedModel } = require('./providers/common');
const { TALK_WORKSPACE, inheritedContext, INSTRUCTION_FILES } = require('./providers/workspace');
const { resolveMemberPersona } = require('./commands');
const { extractReportPatch } = require('./report-board');

// Seats talk in an empty folder outside every project, so no CLI loads a
// project's AGENTS.md or CLAUDE.md as hidden context (see providers/workspace.js).
const DEFAULT_CWD = TALK_WORKSPACE;

// How the person running the council appears in the seats' shared transcript.
const PERSON = 'Person running this council';

// What a seat is told about the council's folder matches what its CLI allows.
function folderNote(folder, canRead) {
  if (!folder) return '';
  return canRead
    ? `Folder you can read:\n${folder}\nYou can open and search the files in this folder, but you can't change them or run anything. When you say something about its contents, name the file (and line) you read it in. If you haven't read it, say so.`
    : `Folder:\n${folder}\nThe other seats can read the files in this folder; you can't. Don't describe its contents unless another seat quoted them. Ask them to quote what you need.`;
}

const canReadFolder = provider => !!PROVIDERS[provider]?.readsFolder;

function speaker(r) {
  if (!r.person) return `[${r.member}]`;
  return r.to && r.to.length ? `[${PERSON}, to ${r.to.join(', ')}]` : `[${PERSON}]`;
}

// One short line, only on a turn whose transcript holds a message from the
// person. It tells the seat who it is (so "to alpha" means something) and that
// this is one conversation among all of them; it prescribes nothing else.
function personNote(seatId, since) {
  if (!since.some(r => r.person)) return '';
  return `You are the seat named "${seatId}". The person running this council has written to the seats (marked above). This is one group conversation: reply to them and to the other seats as you see fit.`;
}

function buildPrompt(topic, since, directive = '', folderText = '', reportText = '', note = '') {
  const parts = [topic ? `Topic:\n${topic}` : 'No discussion topic has been set yet.'];
  if (folderText) parts.push(folderText);
  if (directive) parts.push(`Active directive:\n${directive}`);
  if (reportText) parts.push(reportText);
  if (since.length) {
    const lines = since.map(r => `${speaker(r)}: ${r.text}`).join('\n\n');
    parts.push(`Replies since your last turn:\n${lines}`);
  }
  if (note) parts.push(note);
  return parts.join('\n\n');
}

const sameSeat = (a, b) => a.id === b.id && a.provider === b.provider && (a.model || '') === (b.model || '') && (a.effort || '') === (b.effort || '');

// A council that lives as long as the page wants it: start() runs scheduled
// rounds, say() hands the seats a message from the person, stop() ends the
// work in hand. `restore` brings back seats' sessions and the shared
// transcript of a council read from its log.
function createCouncil({
  members = [],
  topic = '',
  cwd = DEFAULT_CWD,
  folder = '',
  reportBoard = null,
  timeoutMs,
  runTurn = defaultRunTurn,
  getContext,
  waitIfPaused,
  signal,
  onEvent,
  restore = null,
} = {}) {
  const transcript = [];
  const replies = restore?.replies ? restore.replies.map(r => ({ ...r })) : [];
  const fresh = member => ({ member, session: '', cursor: 0, turns: 0 });
  let seats = members.map(member => {
    const r = restore?.seats?.[member.id];
    return r ? { member, session: r.session || '', cursor: r.cursor || 0, turns: r.turns || 0 } : fresh(member);
  });
  const emit = (type, data = {}) => { onEvent?.({ type, ...data }); };

  let currentTopic = topic;
  let currentFolder = folder;
  let chatRounds = restore?.chatRounds || 0;
  let ran = !!restore?.ran;
  const inbox = [];
  let run = null;
  let busy = null;
  let wake = null;
  let controller = new AbortController();
  let closed = false;

  if (signal) {
    if (signal.aborted) { closed = true; controller.abort(); }
    else signal.addEventListener('abort', () => { closed = true; stop(); }, { once: true });
  }

  function announceFolder() {
    if (!currentFolder) return;
    const ms = seats.map(s => s.member);
    const readers = ms.filter(m => canReadFolder(m.provider)).map(m => m.id);
    const blind = ms.filter(m => !canReadFolder(m.provider)).map(m => `${m.id} (${PROVIDERS[m.provider]?.name || m.provider})`);
    const lines = [`Folder: ${currentFolder}`, `Can read it: ${readers.join(', ') || 'no seat'}.`];
    if (blind.length) lines.push(`Can't read it: ${blind.join(', ')}.`);
    const notes = INSTRUCTION_FILES.filter(n => n !== '.git' && fs.existsSync(path.join(currentFolder, n)));
    if (notes.length) lines.push(`It has ${notes.join(', ')}. Seats can read these as files. Claude doesn't load them as instructions; whether Kilo or Antigravity do is not verified.`);
    emit('note', { member: 'system', note: lines.join('\n') });
  }

  if (!restore) {
    const inherited = inheritedContext(cwd);
    if (inherited.length) {
      emit('note', { member: 'system', note: `Warning: seats run in ${cwd}, where they can read ${inherited.join(', ')}. Their replies may be shaped by those files.` });
    }
    announceFolder();
  }

  async function takeTurn(seat, label) {
    const { member } = seat;
    const since = replies.slice(seat.cursor);
    const ctx = getContext ? getContext() : {};
    const activeTopic = ctx.topic || currentTopic;
    const reportText = reportBoard ? reportBoard.formatForPrompt() : '';
    const prompt = buildPrompt(activeTopic, since, ctx.directive || '', folderNote(currentFolder, canReadFolder(member.provider)), reportText, personNote(member.id, since));
    const persona = resolveMemberPersona(member, seat.turns === 0);
    // Which CLI, model and thinking level this seat uses, on every event about it.
    const who = { provider: member.provider, model: member.model || '', ...(member.effort ? { effort: member.effort } : {}) };
    const { signal: turnSignal } = controller;
    emit('turn_start', { ...label, member: member.id, ...who });

    let res;
    const started = Date.now();
    if (member.model && isBlockedModel(member.model)) {
      res = { ok: false, kind: 'blocked', text: 'OpenRouter models are blocked in Delta Dialogue.', session: seat.session, ms: 0 };
    } else {
      try {
        res = await runTurn({
          provider: member.provider,
          model: member.model,
          effort: member.effort || '',
          persona,
          prompt,
          session: seat.session,
          cwd,
          folder: currentFolder,
          timeoutMs,
          signal: turnSignal,
          onText: text => emit('text', { ...label, member: member.id, text }),
          onNote: note => emit('note', { ...label, member: member.id, note }),
          onThinking: text => emit('thinking', { ...label, member: member.id, text }),
          onActivity: step => emit('activity', { ...label, member: member.id, step }),
        });
      } catch (err) {
        res = { ok: false, kind: 'error', text: err?.message || String(err), session: seat.session, ms: Date.now() - started };
      }
    }

    if (!res || !res.ok) {
      emit('turn_error', {
        ...label,
        member: member.id,
        ...who,
        kind: res?.kind || 'error',
        text: res?.text || 'Turn failed.',
        ms: res?.ms ?? (Date.now() - started),
      });
      return;
    }

    if (res.session && res.session !== seat.session) {
      seat.session = res.session;
      emit('seat_session', { member: member.id, session: res.session });
    }
    seat.turns++;
    const rawText = res.text ?? '';
    let text = rawText;
    let reportChanges = null;
    const round = label.round ?? label.chatRound;

    if (reportBoard) {
      const extracted = extractReportPatch(rawText);
      if (extracted.parseError) {
        emit('note', { ...label, member: member.id, note: `Collective Report aside skipped (${extracted.parseError})` });
      } else if (extracted.patch) {
        text = extracted.cleanText || '(Updated Collective Report)';
        const applied = reportBoard.applyPatch(extracted.patch, { author: member.id, round });
        if (applied.skippedLocked.length) {
          emit('note', { ...label, member: member.id, note: `Skipped locked Collective Report section(s): ${applied.skippedLocked.join(', ')}` });
        }
        if (applied.changed) {
          reportChanges = {
            revision: applied.revision,
            summary: applied.summary,
            added: applied.added,
            updated: applied.updated,
            removed: applied.removed,
          };
          emit('report_updated', { ...label, member: member.id, ...reportChanges, board: applied.board });
        }
      }
    }

    const ms = res.ms ?? (Date.now() - started);
    const kind = res.kind || 'ok';
    replies.push({ member: member.id, text });
    seat.cursor = replies.length;

    const entry = { ...label, member: member.id, ...who, text, ms, kind, ...(reportChanges ? { reportChanges } : {}) };
    transcript.push(entry);
    emit('turn_done', entry);
  }

  // A round for the person's messages: every seat in table order, or only
  // the seats a message was addressed to when every message names seats.
  async function chatRound() {
    const msgs = inbox.splice(0);
    const n = ++chatRounds;
    for (const m of msgs) replies.push({ member: PERSON, person: true, text: m.text, to: m.to });
    const everyone = msgs.some(m => !m.to.length);
    const targets = everyone ? seats : seats.filter(s => msgs.some(m => m.to.includes(s.member.id)));
    emit('chat_round_start', { chatRound: n, seats: targets.map(s => s.member.id), messages: msgs });
    for (const seat of targets) {
      if (controller.signal.aborted) return;
      await takeTurn(seat, { chatRound: n });
    }
    emit('chat_round_done', { chatRound: n });
  }

  async function loop() {
    emit('council_busy');
    let aborted = false;
    try {
      for (;;) {
        if (controller.signal.aborted) {
          aborted = true;
          emit('aborted', run ? { round: run.round } : {});
          run = null;
          inbox.length = 0;
          break;
        }
        if (inbox.length) { await chatRound(); continue; }
        if (!run) break;
        if (!run.announced) {
          run.announced = true;
          emit('round_start', { round: run.round, rounds: run.rounds });
        }
        if (waitIfPaused) {
          // A message from the person is answered even while the run is paused.
          await Promise.race([waitIfPaused(), new Promise(resolve => { wake = resolve; })]);
          wake = null;
          if (inbox.length || controller.signal.aborted) continue;
        }
        await takeTurn(seats[run.next], { round: run.round });
        run.next++;
        if (run.next >= seats.length) {
          emit('round_done', { round: run.round });
          run.round++;
          run.next = 0;
          run.announced = false;
          if (run.round > run.rounds) {
            run = null;
            ran = true;
            emit('run_done');
          }
        }
      }
    } catch (err) {
      emit('council_error', { error: err?.message || String(err) });
    }
    emit('idle', { aborted });
    return { transcript };
  }

  function pump() {
    if (!busy) {
      if (controller.signal.aborted && !closed) controller = new AbortController();
      busy = loop().finally(() => { busy = null; });
    }
    return busy;
  }

  function start({ rounds = 1, topic: t = '' } = {}) {
    if (t) currentTopic = t;
    if (seats.length) run = { rounds: Math.max(1, rounds), round: 1, next: 0, announced: false };
    emit('run_started', { topic: currentTopic, rounds: Math.max(1, rounds) });
    return pump();
  }

  function say(text, { to = [] } = {}) {
    const msg = { text: String(text), to: [...to] };
    emit('user_message', { ...msg, at: new Date().toISOString() });
    if (closed) return Promise.resolve({ transcript });
    inbox.push(msg);
    if (wake) wake();
    return pump();
  }

  function stop() {
    controller.abort();
    if (wake) wake();
  }

  // New seats join with an empty cursor, so their first turn carries the
  // whole conversation so far; unchanged seats keep their session.
  function configure({ members: next, folder: f } = {}) {
    if (Array.isArray(next)) {
      seats = next.map(member => {
        const old = seats.find(s => sameSeat(s.member, member));
        return old ? { ...old, member } : fresh(member);
      });
    }
    if (typeof f === 'string' && f !== currentFolder) {
      currentFolder = f;
      announceFolder();
    }
  }

  return {
    start,
    say,
    stop,
    configure,
    transcript,
    get busy() { return !!busy; },
    // Settles when the work in hand ends; null when there is none.
    get idle() { return busy; },
    get running() { return !!run; },
    get ran() { return ran; },
    get topic() { return currentTopic; },
    get folder() { return currentFolder; },
    get members() { return seats.map(s => s.member); },
  };
}

async function runCouncil(opts = {}) {
  const council = createCouncil(opts);
  await council.start({ rounds: opts.rounds ?? 1 });
  return { transcript: council.transcript };
}

module.exports = { runCouncil, createCouncil, buildPrompt, DEFAULT_CWD, PERSON };
