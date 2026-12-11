'use strict';
// Collective Report canvas for council discussions: agents can optionally
// update structured sections as an aside to their turn, humans can edit, lock,
// revert revisions, or pin replies, and state persists as JSON + Markdown.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_REPORTS_DIR = path.join(__dirname, '..', 'data', 'reports');

function cloneSections(sections) {
  return (Array.isArray(sections) ? sections : []).map(s => ({ ...s }));
}

function normHeading(h) {
  return String(h || '').trim().toLowerCase();
}

// Extracts an optional fenced ```report-patch ... ``` JSON block from a
// council turn reply. Returns the spoken text with the block stripped, the
// parsed patch object (or null), and any parseError string.
function extractReportPatch(rawText) {
  const text = String(rawText || '');
  const re = /```report-patch\s*([\s\S]*?)```/i;
  const match = text.match(re);
  if (!match) return { cleanText: text, patch: null, parseError: '' };

  const cleanText = text.replace(re, '').replace(/\n{3,}/g, '\n\n').trim();
  const body = match[1].trim();
  if (!body) return { cleanText, patch: null, parseError: '' };

  try {
    const parsed = JSON.parse(body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { cleanText, patch: null, parseError: 'report-patch must be a JSON object.' };
    }
    return { cleanText, patch: parsed, parseError: '' };
  } catch (err) {
    return { cleanText: text, patch: null, parseError: `Invalid report-patch JSON: ${err.message}` };
  }
}

function createReportBoard({
  title = 'Collective Report',
  dir = null,
  baseName = 'current-board',
} = {}) {
  let state = {
    title,
    active: true,
    revision: 0,
    updatedAt: new Date().toISOString(),
    sections: [],
    history: [],
  };

  const safeBase = String(baseName || 'current-board').replace(/[^A-Za-z0-9._-]/g, '_');
  const stateFile = dir ? path.join(dir, `${safeBase}.json`) : null;
  const mdFile = dir ? path.join(dir, `${safeBase}.md`) : null;

  if (stateFile && fs.existsSync(stateFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (saved && Array.isArray(saved.sections)) {
        state = {
          title: saved.title || title,
          active: saved.active !== false,
          revision: Number.isInteger(saved.revision) ? saved.revision : 0,
          updatedAt: saved.updatedAt || new Date().toISOString(),
          sections: saved.sections.map(s => ({ locked: false, ...s })),
          history: Array.isArray(saved.history) ? saved.history : [],
        };
      }
    } catch {}
  }

  function persist() {
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
    fs.writeFileSync(mdFile, exportMarkdown());
  }

  function recordHistory({ author = 'Council', round = null, summary = '' } = {}) {
    state.history.push({
      revision: state.revision,
      at: state.updatedAt,
      author,
      round,
      summary: String(summary || '').trim(),
      title: state.title,
      sections: cloneSections(state.sections),
    });
  }

  function exportMarkdown() {
    const lines = [`# ${state.title}`, '', `Revision: ${state.revision} · Updated: ${state.updatedAt}`, ''];
    for (const sec of state.sections) {
      const meta = [
        sec.author,
        sec.round ? `Round ${sec.round}` : '',
        sec.locked ? 'Locked' : '',
      ].filter(Boolean).join(' · ');
      lines.push(`## ${sec.heading}${meta ? ` (${meta})` : ''}`, '', sec.content.trim(), '');
    }
    return lines.join('\n').trimEnd() + '\n';
  }

  function formatForPrompt() {
    const lines = [
      `Collective Report (rev ${state.revision}): "${state.title}"`,
    ];
    if (!state.sections.length) {
      lines.push('(Empty so far — you may initialize key sections such as Summary, Findings, Totals / Metrics, Disagreements, or Open Questions.)');
    } else {
      for (const sec of state.sections) {
        const tag = sec.locked ? ' [LOCKED — do not modify]' : '';
        lines.push(`### ${sec.heading}${tag} (last edited by ${sec.author}${sec.round ? `, Round ${sec.round}` : ''})`);
        lines.push(sec.content.trim());
        lines.push('');
      }
    }
    lines.push(
      'Optional Collective Report aside: if your turn adds or refines shared findings, totals, decisions, or open questions, append ONE fenced ```report-patch JSON block at the very end of your reply:',
      '```report-patch',
      '{"summary":"short note on what changed","upsert":[{"heading":"Findings","content":"updated full section text"}],"remove":["Obsolete Section"]}',
      '```',
      'Only include sections you are adding or updating (untouched sections stay as-is). Omit the ```report-patch block entirely if nothing in the report needs updating. Never overwrite [LOCKED] sections.'
    );
    return lines.join('\n');
  }

  function start(newTitle) {
    if (newTitle) {
      recordHistory({ author: 'Human', summary: 'Renamed report' });
      state.title = String(newTitle).trim();
      state.revision += 1;
    }
    state.active = true;
    state.updatedAt = new Date().toISOString();
    persist();
    return snapshot();
  }

  function addContribution({ heading = 'Analysis', author = 'Council', round = null, content = '', locked = false }) {
    const clean = String(content || '').trim();
    if (!clean) return null;
    recordHistory({ author, round, summary: `Added "${heading}"` });
    const now = new Date().toISOString();
    state.revision += 1;
    const entry = {
      id: crypto.randomUUID().slice(0, 8),
      heading: String(heading || 'Analysis').trim(),
      author: String(author || 'Council').trim(),
      round,
      content: clean,
      locked: Boolean(locked),
      revision: state.revision,
      createdAt: now,
      updatedAt: now,
    };
    state.sections.push(entry);
    state.updatedAt = now;
    persist();
    return entry;
  }

  function applyPatch(patch, { author = 'Council', round = null, force = false } = {}) {
    if (!patch || typeof patch !== 'object') {
      return { changed: false, revision: state.revision, added: [], updated: [], removed: [], skippedLocked: [], summary: '', board: snapshot() };
    }
    const upserts = Array.isArray(patch.upsert) ? patch.upsert : [];
    const removes = Array.isArray(patch.remove) ? patch.remove : [];
    const nextTitle = typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim() : '';
    const summary = String(patch.summary || '').trim();

    const added = [];
    const updated = [];
    const removed = [];
    const skippedLocked = [];

    // Stage mutations on a working copy so a no-op patch does not bump revision.
    const nextSections = cloneSections(state.sections);
    let titleChanged = false;
    let workingTitle = state.title;
    const now = new Date().toISOString();

    if (nextTitle && nextTitle !== state.title) {
      workingTitle = nextTitle;
      titleChanged = true;
    }

    for (const item of upserts) {
      if (!item || typeof item !== 'object') continue;
      const heading = String(item.heading || '').trim();
      const content = String(item.content || '').trim();
      if (!heading || !content) continue;
      const key = normHeading(heading);
      const idx = nextSections.findIndex(s => (item.id && s.id === item.id) || normHeading(s.heading) === key);
      if (idx >= 0) {
        const cur = nextSections[idx];
        if (cur.locked && !force) {
          skippedLocked.push(cur.heading);
          continue;
        }
        if (cur.content !== content || cur.heading !== heading) {
          nextSections[idx] = {
            ...cur,
            heading,
            content,
            author: String(author || cur.author),
            round: round ?? cur.round,
            updatedAt: now,
          };
          updated.push(heading);
        }
      } else {
        nextSections.push({
          id: crypto.randomUUID().slice(0, 8),
          heading,
          content,
          author: String(author || 'Council'),
          round,
          locked: false,
          createdAt: now,
          updatedAt: now,
        });
        added.push(heading);
      }
    }

    for (const target of removes) {
      const ref = String(target || '').trim();
      if (!ref) continue;
      const key = normHeading(ref);
      const idx = nextSections.findIndex(s => s.id === ref || normHeading(s.heading) === key);
      if (idx < 0) continue;
      if (nextSections[idx].locked && !force) {
        skippedLocked.push(nextSections[idx].heading);
        continue;
      }
      removed.push(nextSections[idx].heading);
      nextSections.splice(idx, 1);
    }

    const changed = titleChanged || added.length > 0 || updated.length > 0 || removed.length > 0;
    if (!changed) {
      return { changed: false, revision: state.revision, added, updated, removed, skippedLocked, summary, board: snapshot() };
    }

    recordHistory({
      author,
      round,
      summary: summary || [
        ...added.map(h => `+${h}`),
        ...updated.map(h => `~${h}`),
        ...removed.map(h => `-${h}`),
      ].join(', ') || 'Updated report',
    });

    state.revision += 1;
    state.title = workingTitle;
    state.sections = nextSections.map(s => (s.updatedAt === now ? { ...s, revision: state.revision } : s));
    state.updatedAt = now;
    persist();

    return {
      changed: true,
      revision: state.revision,
      added,
      updated,
      removed,
      skippedLocked,
      summary,
      board: snapshot(),
    };
  }

  function updateSection(id, patch = {}, { author = 'Human' } = {}) {
    const idx = state.sections.findIndex(s => s.id === id);
    if (idx < 0) return null;
    const cur = state.sections[idx];
    const nextHeading = patch.heading !== undefined ? String(patch.heading).trim() : cur.heading;
    const nextContent = patch.content !== undefined ? String(patch.content).trim() : cur.content;
    const nextLocked = patch.locked !== undefined ? Boolean(patch.locked) : Boolean(cur.locked);
    if (!nextHeading || !nextContent) return null;

    recordHistory({ author, summary: `Edited "${nextHeading}"` });
    const now = new Date().toISOString();
    state.revision += 1;
    state.sections[idx] = {
      ...cur,
      heading: nextHeading,
      content: nextContent,
      locked: nextLocked,
      author: patch.content !== undefined || patch.heading !== undefined ? author : cur.author,
      revision: state.revision,
      updatedAt: now,
    };
    state.updatedAt = now;
    persist();
    return state.sections[idx];
  }

  function revertTo(targetRevision, { author = 'Human' } = {}) {
    const rev = Number(targetRevision);
    const snap = state.history.find(h => h.revision === rev);
    if (!snap) return null;
    recordHistory({ author, summary: `Reverted to rev ${rev}` });
    const now = new Date().toISOString();
    state.revision += 1;
    state.title = snap.title;
    state.sections = cloneSections(snap.sections);
    state.updatedAt = now;
    persist();
    return snapshot();
  }

  function removeSection(id) {
    const target = state.sections.find(s => s.id === id);
    if (!target) return false;
    recordHistory({ author: 'Human', summary: `Removed "${target.heading}"` });
    state.sections = state.sections.filter(s => s.id !== id);
    state.revision += 1;
    state.updatedAt = new Date().toISOString();
    persist();
    return true;
  }

  function clear(nextTitle) {
    if (state.sections.length || state.revision > 0) {
      recordHistory({ author: 'Human', summary: 'Cleared report' });
    }
    state = {
      title: nextTitle || state.title,
      active: true,
      revision: state.revision + 1,
      updatedAt: new Date().toISOString(),
      sections: [],
      history: state.history,
    };
    persist();
    return snapshot();
  }

  function loadSnapshot(saved) {
    if (!saved || !Array.isArray(saved.sections)) return snapshot();
    state = {
      title: saved.title || state.title,
      active: true,
      revision: Number.isInteger(saved.revision) ? saved.revision : state.revision,
      updatedAt: saved.updatedAt || new Date().toISOString(),
      sections: saved.sections.map(s => ({ locked: false, ...s })),
      history: Array.isArray(saved.history) ? saved.history : state.history,
    };
    return snapshot();
  }

  function snapshot() {
    return {
      title: state.title,
      active: state.active,
      revision: state.revision,
      updatedAt: state.updatedAt,
      sections: cloneSections(state.sections),
      history: state.history.map(h => ({
        revision: h.revision,
        at: h.at,
        author: h.author,
        round: h.round,
        summary: h.summary,
        sectionCount: Array.isArray(h.sections) ? h.sections.length : 0,
      })),
      markdown: exportMarkdown(),
    };
  }

  return {
    start,
    addContribution,
    applyPatch,
    updateSection,
    revertTo,
    removeSection,
    clear,
    loadSnapshot,
    exportMarkdown,
    formatForPrompt,
    snapshot,
  };
}

module.exports = { createReportBoard, extractReportPatch, DEFAULT_REPORTS_DIR };
