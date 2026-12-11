'use strict';
// Talk-only council loop: runs members in order across N rounds, keeps each
// seat's session separate, feeds only replies since its last turn, optionally
// shares a live Collective Report canvas that seats can patch as an aside to
// their turn, skips failing turns via onEvent, and stops on AbortSignal.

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

// What a seat is told about the council's folder matches what its CLI allows.
function folderNote(folder, canRead) {
  if (!folder) return '';
  return canRead
    ? `Folder you can read:\n${folder}\nYou can open and search the files in this folder, but you can't change them or run anything. When you say something about its contents, name the file (and line) you read it in. If you haven't read it, say so.`
    : `Folder:\n${folder}\nThe other seats can read the files in this folder; you can't. Don't describe its contents unless another seat quoted them. Ask them to quote what you need.`;
}

const canReadFolder = provider => !!PROVIDERS[provider]?.readsFolder;

function buildPrompt(topic, since, directive = '', folderText = '', reportText = '') {
  const parts = [`Topic:\n${topic}`];
  if (folderText) parts.push(folderText);
  if (directive) parts.push(`Active directive:\n${directive}`);
  if (reportText) parts.push(reportText);
  if (since.length) {
    const lines = since.map(r => `[${r.member}]: ${r.text}`).join('\n\n');
    parts.push(`Replies since your last turn:\n${lines}`);
  }
  return parts.join('\n\n');
}

async function runCouncil({
  members = [],
  topic = '',
  rounds = 1,
  cwd = DEFAULT_CWD,
  folder = '',
  reportBoard = null,
  timeoutMs,
  runTurn = defaultRunTurn,
  getContext,
  waitIfPaused,
  signal,
  onEvent,
} = {}) {
  const transcript = [];
  const replies = [];
  const seats = members.map(member => ({ member, session: '', cursor: 0, turns: 0 }));
  const emit = (type, data = {}) => { onEvent?.({ type, ...data }); };

  const inherited = inheritedContext(cwd);
  if (inherited.length) {
    emit('note', { member: 'system', note: `Warning: seats run in ${cwd}, where they can read ${inherited.join(', ')}. Their replies may be shaped by those files.` });
  }
  if (folder) {
    const readers = members.filter(m => canReadFolder(m.provider)).map(m => m.id);
    const blind = members.filter(m => !canReadFolder(m.provider)).map(m => `${m.id} (${PROVIDERS[m.provider]?.name || m.provider})`);
    const lines = [`Folder: ${folder}`, `Can read it: ${readers.join(', ') || 'no seat'}.`];
    if (blind.length) lines.push(`Can't read it: ${blind.join(', ')}.`);
    const notes = INSTRUCTION_FILES.filter(n => n !== '.git' && fs.existsSync(path.join(folder, n)));
    if (notes.length) lines.push(`It has ${notes.join(', ')}. Seats can read these as files. Claude doesn't load them as instructions; whether Kilo or Antigravity do is not verified.`);
    emit('note', { member: 'system', note: lines.join('\n') });
  }

  for (let round = 1; round <= rounds; round++) {
    if (signal?.aborted) { emit('aborted', { round }); break; }
    emit('round_start', { round, rounds });

    for (const seat of seats) {
      if (waitIfPaused) await waitIfPaused();
      if (signal?.aborted) { emit('aborted', { round }); return { transcript }; }

      const { member } = seat;
      const since = replies.slice(seat.cursor);
      const ctx = getContext ? getContext() : {};
      const activeTopic = ctx.topic || topic;
      const reportText = reportBoard ? reportBoard.formatForPrompt() : '';
      const prompt = buildPrompt(activeTopic, since, ctx.directive || '', folderNote(folder, canReadFolder(member.provider)), reportText);
      const persona = resolveMemberPersona(member, seat.turns === 0);
      // Which CLI, model and thinking level this seat uses, on every event about it.
      const who = { provider: member.provider, model: member.model || '', ...(member.effort ? { effort: member.effort } : {}) };
      emit('turn_start', { round, member: member.id, ...who });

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
            folder,
            timeoutMs,
            signal,
            onText: text => emit('text', { round, member: member.id, text }),
            onNote: note => emit('note', { round, member: member.id, note }),
            onThinking: text => emit('thinking', { round, member: member.id, text }),
            onActivity: step => emit('activity', { round, member: member.id, step }),
          });
        } catch (err) {
          res = { ok: false, kind: 'error', text: err?.message || String(err), session: seat.session, ms: Date.now() - started };
        }
      }

      if (!res || !res.ok) {
        emit('turn_error', {
          round,
          member: member.id,
          ...who,
          kind: res?.kind || 'error',
          text: res?.text || 'Turn failed.',
          ms: res?.ms ?? (Date.now() - started),
        });
        if (signal?.aborted) { emit('aborted', { round }); return { transcript }; }
        continue;
      }

      if (res.session) seat.session = res.session;
      seat.turns++;
      const rawText = res.text ?? '';
      let text = rawText;
      let reportChanges = null;

      if (reportBoard) {
        const extracted = extractReportPatch(rawText);
        if (extracted.parseError) {
          emit('note', { round, member: member.id, note: `Collective Report aside skipped (${extracted.parseError})` });
        } else if (extracted.patch) {
          text = extracted.cleanText || '(Updated Collective Report)';
          const applied = reportBoard.applyPatch(extracted.patch, { author: member.id, round });
          if (applied.skippedLocked.length) {
            emit('note', { round, member: member.id, note: `Skipped locked Collective Report section(s): ${applied.skippedLocked.join(', ')}` });
          }
          if (applied.changed) {
            reportChanges = {
              revision: applied.revision,
              summary: applied.summary,
              added: applied.added,
              updated: applied.updated,
              removed: applied.removed,
            };
            emit('report_updated', {
              round,
              member: member.id,
              ...reportChanges,
              board: applied.board,
            });
          }
        }
      }

      const ms = res.ms ?? (Date.now() - started);
      const kind = res.kind || 'ok';
      replies.push({ member: member.id, text });
      seat.cursor = replies.length;

      const entry = { round, member: member.id, ...who, text, ms, kind, ...(reportChanges ? { reportChanges } : {}) };
      transcript.push(entry);
      emit('turn_done', entry);
    }

    emit('round_done', { round });
  }

  return { transcript };
}

module.exports = { runCouncil, buildPrompt, DEFAULT_CWD };
