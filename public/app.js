'use strict';
(function () {
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const state = {
    models: {},
    rolePickers: {},
    councilId: null,
    councilEs: null,
    // The open council: whether the server holds it now (so its events can be
    // followed), whether it has had a discussion, and whether one is going.
    councilLive: false,
    councilRan: false,
    councilRunning: false,
    factoryRunId: null,
    factoryEs: null,
    seats: [
      { id: 'claude', provider: 'claude', model: '', personaMode: 'self', persona: '' },
      { id: 'agy', provider: 'agy', model: '', personaMode: 'self', persona: '' },
      { id: 'codex', provider: 'codex', model: '', personaMode: 'self', persona: '' },
    ],
    liveStreams: new Map(),
  };

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      headers: { 'content-type': 'application/json' },
      ...opts,
      body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function showError(id, msg) {
    const el = $(id);
    if (!msg) { el.classList.add('hidden'); el.textContent = ''; return; }
    el.classList.remove('hidden');
    el.textContent = msg;
  }

  // ---- Top Tabs ----
  document.querySelectorAll('.tab').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('.tab').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      $(`tab-${btn.dataset.tab}`).classList.add('active');
    };
  });

  // ---- Provider Status Strip ----
  async function loadStatus() {
    const bar = $('provider-bar');
    bar.innerHTML = '<span class="muted">Checking CLIs...</span>';
    try {
      const data = await api('/api/status');
      bar.innerHTML = '';
      for (const p of data.providers) {
        const stateCls = !p.installed ? 'bad' : p.signedIn === 'yes' ? 'ready' : 'warn';
        const label = !p.installed
          ? 'not installed'
          : p.signedIn === 'yes'
            ? 'ready'
            : p.signedIn === 'no'
              ? 'sign-in needed'
              : 'unverified';
        const chip = document.createElement('div');
        chip.className = `prov-chip ${stateCls}`;
        chip.innerHTML = `<strong>${esc(p.name)}</strong><span class="prov-state">${esc(label)}</span>`;
        if (p.installed && p.canSignIn && p.signedIn !== 'yes') {
          const b = document.createElement('button');
          b.className = 'btn tiny';
          b.textContent = 'Sign in';
          b.onclick = async () => {
            const r = await api('/api/sign-in', { method: 'POST', body: { provider: p.id } });
            alert(r.message);
          };
          chip.appendChild(b);
        }
        bar.appendChild(chip);
      }
    } catch {
      bar.innerHTML = '<span class="muted">Status check failed</span>';
    }
  }
  $('refresh-status').onclick = loadStatus;

  // ---- Council Sub-views ----
  function switchCouncilView(view) {
    const isChat = view === 'chat';
    $('cview-chat').classList.toggle('active', isChat);
    $('cview-report').classList.toggle('active', !isChat);
    $('council-chat-view').classList.toggle('hidden', !isChat);
    $('council-report-view').classList.toggle('hidden', isChat);
  }
  $('cview-chat').onclick = () => switchCouncilView('chat');
  $('cview-report').onclick = () => switchCouncilView('report');

  // ---- Seat Builder ----
  function renderSeats() {
    const root = $('seats-list');
    root.innerHTML = '';
    state.seats.forEach((seat, idx) => {
      const box = document.createElement('div');
      box.className = 'seat-box';
      // One labelled line per choice, so nothing gets squeezed.
      box.innerHTML = `
        <div class="seat-head">
          <input data-k="id" value="${esc(seat.id)}" placeholder="Seat name" aria-label="Seat name">
          <button type="button" class="btn small danger" data-rm="${idx}" title="Remove seat">Remove</button>
        </div>
        <div class="seat-grid">
          <label>CLI</label>
          <select data-k="provider" aria-label="CLI">
            ${['claude', 'codex', 'kilo', 'agy'].map(p => `<option value="${p}" ${seat.provider === p ? 'selected' : ''}>${p}</option>`).join('')}
          </select>
          <label>Model</label>
          <div data-picker></div>
          <label>Thinking</label>
          <div data-effort></div>
          <label>Persona</label>
          <select data-k="personaMode" aria-label="Persona">
            <option value="self" ${seat.personaMode === 'self' ? 'selected' : ''}>AI chooses own angle</option>
            <option value="none" ${seat.personaMode === 'none' ? 'selected' : ''}>No persona</option>
            <option value="custom" ${seat.personaMode === 'custom' ? 'selected' : ''}>Custom prompt</option>
          </select>
        </div>
        <textarea data-k="persona" rows="2" class="${seat.personaMode === 'custom' ? '' : 'hidden'}" placeholder="Optional custom persona instructions...">${esc(seat.persona)}</textarea>
      `;
      const picker = createModelPicker(seat.provider, seat.model, (model, effort) => { seat.model = model; seat.effort = effort; }, seat.effort);
      box.querySelector('[data-picker]').appendChild(picker.el);
      box.querySelector('[data-effort]').appendChild(picker.effortEl);
      box.querySelectorAll('[data-k]').forEach(el => {
        el.addEventListener('input', () => {
          seat[el.dataset.k] = el.value;
          if (el.dataset.k === 'provider') {
            // A model ID belongs to one CLI, so switching CLI resets it.
            // For Kilo that is the first free model in Kilo's live list (its
            // own default may be the refused kilo-auto/free); no model is
            // named here, so the choice follows whatever Kilo offers today.
            seat.model = el.value === 'kilo' ? firstFreeModel('kilo') : '';
            seat.effort = '';
            renderSeats();
          } else if (el.dataset.k === 'personaMode') {
            renderSeats();
          }
        });
      });
      box.querySelector('[data-rm]').onclick = () => {
        state.seats.splice(idx, 1);
        renderSeats();
      };
      root.appendChild(box);
    });
  }

  $('add-seat').onclick = () => {
    state.seats.push({ id: `seat-${state.seats.length + 1}`, provider: 'agy', model: '', effort: '', personaMode: 'self', persona: '' });
    renderSeats();
  };

  // ---- Council Conversation ----
  function appendMsgCard({ id, title, meta, body, cls = '', pinnable = null }) {
    const stream = $('council-transcript');
    const empty = stream.querySelector('.empty-state');
    if (empty) empty.remove();

    let card = id ? document.getElementById(id) : null;
    if (!card) {
      card = document.createElement('div');
      card.className = `msg-card ${cls}`;
      if (id) card.id = id;
      card.innerHTML = `<div class="msg-head"><strong>${esc(title)}</strong><span>${esc(meta || '')}</span></div><div class="msg-body"></div>`;
      stream.appendChild(card);
    } else {
      card.className = `msg-card ${cls}`;
      card.querySelector('.msg-head strong').textContent = title;
      card.querySelector('.msg-head span').textContent = meta || '';
    }
    card.querySelector('.msg-body').textContent = body;
    if (pinnable && !card.querySelector('.pin-btn')) {
      const btn = document.createElement('button');
      btn.className = 'btn tiny pin-btn';
      btn.textContent = 'Save to Report';
      btn.onclick = async () => {
        const ep = state.councilId ? `/api/councils/${state.councilId}/report/add` : '/api/report/add';
        const res = await api(ep, { method: 'POST', body: pinnable });
        btn.textContent = 'Saved';
        btn.disabled = true;
        if (res?.board) renderReport(res.board);
        else loadReport();
      };
      card.querySelector('.msg-head').appendChild(btn);
    }
    stream.scrollTop = stream.scrollHeight;
  }

  // "kilo · kilo/maker/model:free", so every reply says which model wrote it.
  const seatModel = ev => (ev.provider ? `${ev.provider} · ${ev.model || 'default model'}${ev.effort ? ` · thinking: ${ev.effort}` : ''}` : '');
  // A turn in a scheduled round, or one in the round your message started.
  const turnLabel = ev => (ev.chatRound ? 'Chat' : `Round ${ev.round}`);
  const seatMeta = (ev, tail) => [seatModel(ev), turnLabel(ev), tail].filter(Boolean).join(' · ');
  const cardId = ev => (ev.chatRound ? `chat-${ev.chatRound}-${ev.member}` : `turn-${ev.round}-${ev.member}`);
  // Seats' CLIs and models by seat name, so streaming text can be labelled too.
  const seatInfo = new Map();

  // A seat's live work while it answers: the steps it takes (searches, pages,
  // files) and its visible thinking, above its reply. Once the turn ends the
  // panel folds away under "What it did", still there to open.
  function workPanel(ev) {
    const id = cardId(ev);
    let card = document.getElementById(id);
    if (!card) {
      appendMsgCard({ id, title: ev.member, meta: seatMeta({ ...seatInfo.get(ev.member), ...ev }, 'working'), body: '' });
      card = document.getElementById(id);
    }
    let panel = card.querySelector('.msg-work');
    if (!panel) {
      panel = document.createElement('details');
      panel.className = 'msg-work';
      panel.open = true;
      panel.innerHTML = '<summary>Working</summary><ol class="msg-steps"></ol><div class="msg-thinking hidden"></div>';
      card.insertBefore(panel, card.querySelector('.msg-body'));
    }
    return panel;
  }

  function closeWorkPanel(ev) {
    const card = document.getElementById(cardId(ev));
    const panel = card && card.querySelector('.msg-work');
    if (!panel) return;
    const n = panel.querySelectorAll('.msg-steps li').length;
    panel.querySelector('summary').textContent = n ? `What it did (${n} step${n === 1 ? '' : 's'})` : 'Its thinking';
    panel.open = false;
  }

  function handleCouncilEvent(ev) {
    if (ev.type === 'council_started') {
      seatInfo.clear();
      for (const m of ev.members || []) seatInfo.set(m.id, m);
      setChatHint();
      const log = $('council-logfile');
      log.textContent = `Saved to data/councils/${ev.id}.jsonl${ev.folder ? ` · Folder: ${ev.folder}` : ''}`;
      log.classList.remove('hidden');
    } else if (ev.type === 'turn_start') {
      appendMsgCard({ id: cardId(ev), title: ev.member, meta: seatMeta(ev, 'thinking...'), body: '' });
    } else if (ev.type === 'text') {
      appendMsgCard({ id: cardId(ev), title: ev.member, meta: seatMeta({ ...seatInfo.get(ev.member), ...ev }, 'streaming'), body: ev.text });
    } else if (ev.type === 'activity') {
      const li = document.createElement('li');
      li.textContent = ev.step;
      workPanel(ev).querySelector('.msg-steps').appendChild(li);
      $('council-transcript').scrollTop = $('council-transcript').scrollHeight;
    } else if (ev.type === 'thinking') {
      const box = workPanel(ev).querySelector('.msg-thinking');
      box.textContent = ev.text;
      box.classList.remove('hidden');
      box.scrollTop = box.scrollHeight;
    } else if (ev.type === 'report_updated') {
      if (ev.board) renderReport(ev.board);
    } else if (ev.type === 'turn_done') {
      closeWorkPanel(ev);
      appendMsgCard({
        id: cardId(ev),
        title: ev.member,
        meta: seatMeta(ev, `${(ev.ms / 1000).toFixed(1)}s`),
        body: ev.text,
        pinnable: { heading: `${ev.member} (${turnLabel(ev)})`, author: ev.member, round: ev.round ?? ev.chatRound, content: ev.text },
      });
      if (ev.reportChanges) {
        const card = $(cardId(ev));
        if (card && !card.querySelector('.report-badge')) {
          const rc = ev.reportChanges;
          const parts = [
            ...(rc.added || []).map(h => `+${h}`),
            ...(rc.updated || []).map(h => `~${h}`),
            ...(rc.removed || []).map(h => `-${h}`),
          ];
          const badge = document.createElement('button');
          badge.type = 'button';
          badge.className = 'report-badge';
          badge.textContent = `Collective Report rev ${rc.revision}: ${parts.join(', ') || rc.summary || 'updated'}`;
          badge.onclick = () => switchCouncilView('report');
          card.appendChild(badge);
        }
      }
    } else if (ev.type === 'turn_error') {
      closeWorkPanel(ev);
      appendMsgCard({
        id: cardId(ev),
        title: `${ev.member} failed (${ev.kind})`,
        meta: seatMeta(ev, 'skipped'),
        body: ev.text,
        cls: 'error',
      });
    } else if (ev.type === 'note') {
      appendMsgCard({ title: ev.member === 'system' ? 'Note' : `${ev.member} note`, meta: ev.round ? `Round ${ev.round}` : '', body: ev.note, cls: 'note' });
    } else if (ev.type === 'council_error') {
      appendMsgCard({ title: 'Council stopped with an error', meta: '', body: ev.error, cls: 'error' });
      $('council-badge').textContent = 'error';
      $('start-council').disabled = false;
      $('stop-council').disabled = true;
      loadCouncilList();
    } else if (ev.type === 'user_message') {
      // What you wrote, as you wrote it, the moment the server has it.
      appendMsgCard({ title: ev.to && ev.to.length ? `You, to ${ev.to.join(', ')}` : 'You', meta: ev.at ? new Date(ev.at).toLocaleTimeString() : '', body: ev.text, cls: 'user' });
    } else if (ev.type === 'run_started') {
      appendMsgCard({ title: 'Discussion started', meta: `${ev.rounds} round${ev.rounds === 1 ? '' : 's'}`, body: ev.topic, cls: 'command' });
      state.councilRunning = true;
      $('start-council').disabled = true;
    } else if (ev.type === 'run_done') {
      state.councilRan = true;
      state.councilRunning = false;
    } else if (ev.type === 'council_busy') {
      $('council-badge').textContent = 'running';
      $('stop-council').disabled = false;
    } else if (ev.type === 'seats_changed') {
      seatInfo.clear();
      for (const m of ev.members || []) seatInfo.set(m.id, m);
      setChatHint();
    } else if (ev.type === 'command') {
      appendMsgCard({ title: `You: ${ev.input || ev.name}`, meta: 'command', body: ev.systemReply, cls: 'command' });
      const bar = $('directive-bar');
      if (ev.discourse?.activeDirective || ev.discourse?.paused) {
        bar.classList.remove('hidden');
        bar.textContent = ev.discourse.paused ? 'Discussion paused. The seats still answer your messages; Resume carries the discussion on.' : `Active directive: ${ev.discourse.activeDirective}`;
      } else {
        bar.classList.add('hidden');
      }
    } else if (ev.type === 'council_done' || ev.type === 'aborted') {
      $('council-badge').textContent = ev.status || 'stopped';
      state.councilRunning = false;
      $('start-council').disabled = false;
      $('stop-council').disabled = true;
      loadCouncilList();
    }
  }

  // The chat box names the seats you are talking to.
  function setChatHint() {
    const names = [...seatInfo.keys()];
    $('command-input').placeholder = names.length
      ? `Talk to ${names.join(', ')}. They answer one after another and see each other's replies. Start with @${names[0]} to talk to one seat.`
      : "Talk to the seats. They answer one after another and see each other's replies. Start with @seat-name to talk to one seat.";
  }

  // Shows a council's events from the start and keeps following them.
  function followCouncil(id) {
    if (state.councilEs) state.councilEs.close();
    $('council-transcript').innerHTML = '';
    state.councilLive = true;
    state.councilEs = new EventSource(`/api/councils/${id}/events`);
    state.councilEs.onmessage = m => handleCouncilEvent(JSON.parse(m.data));
  }

  // ---- Past discussions ----
  async function loadCouncilList() {
    const root = $('council-list');
    let councils = [];
    try { ({ councils } = await api('/api/councils')); } catch { return; }
    root.replaceChildren();
    if (!councils.length) {
      root.innerHTML = '<div class="help">No discussions yet.</div>';
      return;
    }
    for (const c of councils) {
      const el = document.createElement('div');
      el.className = `run-item${c.id === state.councilId ? ' selected' : ''}`;
      const when = c.createdAt ? new Date(c.createdAt).toLocaleString() : '';
      const seats = c.members.map(m => `${m.provider}${m.model ? `/${m.model.replace(/^kilo\//, '')}` : ''}${m.effort ? ` (${m.effort})` : ''}`).join(', ');
      const counts = `${c.replies} replies${c.errors ? `, ${c.errors} failed` : ''}`;
      el.innerHTML = `<div class="msg-head"><strong>${esc(c.topic || 'Conversation, no topic yet')}</strong><span class="status-tag">${esc(c.status)}</span></div>`
        + `<div class="muted">${esc(when)} · ${esc(counts)}</div><div class="muted">${esc(seats)}</div>`;
      el.onclick = () => openCouncil(c.id);
      root.appendChild(el);
    }
  }

  async function openCouncil(id) {
    showError('council-error', '');
    let c;
    try { c = await api(`/api/councils/${id}`); } catch (err) { showError('council-error', err.message); return; }
    if (state.councilEs) { state.councilEs.close(); state.councilEs = null; }
    state.councilId = id;
    switchCouncilView('chat');
    $('council-transcript').innerHTML = '';
    const running = c.live && c.status === 'running';
    state.councilRan = !!c.ran;
    state.councilRunning = !!c.running;
    $('council-badge').textContent = c.status;
    $('start-council').disabled = !!c.running;
    $('stop-council').disabled = !running;
    if (c.live) {
      // Held by the server: replay what happened so far, then keep following it.
      followCouncil(id);
    } else {
      // From the log. Writing to it brings it back, with each seat's session.
      state.councilLive = false;
      handleCouncilEvent({ type: 'council_started', id: c.id, members: c.members, folder: c.folder || '' });
      if (c.topic) appendMsgCard({ title: 'Topic', meta: c.createdAt ? new Date(c.createdAt).toLocaleString() : '', body: c.topic, cls: 'command' });
      for (const turn of c.turns || []) handleCouncilEvent(turn);
    }
    if (c.report) renderReport(c.report);
    else loadReport();
    loadCouncilList();
  }

  $('refresh-councils').onclick = () => loadCouncilList();

  $('start-council').onclick = async () => {
    showError('council-error', '');
    switchCouncilView('chat');
    const body = {
      members: state.seats,
      topic: $('council-topic').value,
      folder: $('council-folder').value,
      rounds: Number($('council-rounds').value) || 2,
    };
    try {
      if (state.councilId && !state.councilRan && !state.councilRunning) {
        // You have been talking to these seats: the discussion carries on
        // from that conversation, with the same sessions.
        const wasLive = state.councilLive;
        await api(`/api/councils/${state.councilId}/start`, { method: 'POST', body });
        if (!wasLive) followCouncil(state.councilId);
      } else {
        $('council-logfile').classList.add('hidden');
        const { id } = await api('/api/councils', { method: 'POST', body });
        state.councilId = id;
        state.councilRan = false;
        followCouncil(id);
      }
      $('start-council').disabled = true;
      loadReport();
      loadCouncilList();
    } catch (err) {
      showError('council-error', err.message);
    }
  };

  $('stop-council').onclick = () => {
    if (state.councilId) api(`/api/councils/${state.councilId}/stop`, { method: 'POST' });
  };

  $('new-council-chat').onclick = () => {
    if (state.councilEs) { state.councilEs.close(); state.councilEs = null; }
    Object.assign(state, { councilId: null, councilLive: false, councilRan: false, councilRunning: false });
    seatInfo.clear();
    setChatHint();
    $('council-transcript').innerHTML = '<div class="empty-state">Add your seats on the left. Talk with them in the box below, or give them a topic and click <strong>Start Discussion</strong>.</div>';
    $('council-logfile').classList.add('hidden');
    $('directive-bar').classList.add('hidden');
    $('council-badge').textContent = 'idle';
    $('start-council').disabled = false;
    $('stop-council').disabled = true;
    showError('chat-error', '');
    loadCouncilList();
  };

  // The chat box. Before a discussion it sets the seats on the left up so you
  // can talk to them first; after one, or on a past one, it carries on with
  // the same seats. The seats answer in turn, like a round of the discussion.
  async function sendChat() {
    const input = $('command-input');
    const text = input.value.trim();
    if (!text) return;
    showError('chat-error', '');
    try {
      if (!state.councilId) {
        const { id } = await api('/api/councils', {
          method: 'POST',
          body: { members: state.seats, folder: $('council-folder').value, start: false },
        });
        state.councilId = id;
        state.councilRan = false;
        followCouncil(id);
        loadReport();
      }
      const wasLive = state.councilLive;
      await api(`/api/councils/${state.councilId}/message`, { method: 'POST', body: { text } });
      if (!wasLive) followCouncil(state.councilId);
      input.value = '';
      loadCouncilList();
    } catch (err) {
      showError('chat-error', err.message);
    }
  }

  $('command-form').onsubmit = e => { e.preventDefault(); sendChat(); };
  // Enter sends; Shift+Enter starts a new line.
  $('command-input').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendChat(); }
  });

  document.querySelectorAll('[data-cmd]').forEach(btn => {
    btn.onclick = () => {
      $('command-input').value = btn.dataset.cmd;
      if (btn.dataset.send) sendChat();
      else $('command-input').focus();
    };
  });

  // ---- Collective Report Canvas ----
  const reportBase = () => (state.councilId ? `/api/councils/${state.councilId}/report` : '/api/report');

  function renderReport(board) {
    if (!board) return;
    $('report-title').value = board.title || 'Collective Report';
    $('report-count').textContent = String((board.sections || []).length);
    if ($('report-rev')) $('report-rev').textContent = `rev ${board.revision || 0}`;

    const histRoot = $('report-history');
    if (histRoot) {
      const items = [...(board.history || [])].reverse();
      histRoot.innerHTML = '';
      if (!items.length) {
        histRoot.innerHTML = '<div class="help">No previous revisions yet.</div>';
      } else {
        for (const h of items) {
          const row = document.createElement('div');
          row.className = 'history-row';
          const info = document.createElement('div');
          info.innerHTML = `<strong>rev ${esc(h.revision)}</strong> · ${esc(h.author || 'Council')}${h.round ? ` (R${esc(h.round)})` : ''} — <span class="muted">${esc(h.summary || 'snapshot')}</span>`;
          const revBtn = document.createElement('button');
          revBtn.className = 'btn tiny';
          revBtn.textContent = 'Revert here';
          revBtn.onclick = async () => {
            const next = await api(`${reportBase()}/revert`, { method: 'POST', body: { revision: h.revision } });
            renderReport(next);
          };
          row.appendChild(info);
          row.appendChild(revBtn);
          histRoot.appendChild(row);
        }
      }
    }

    const root = $('report-sections');
    root.innerHTML = '';
    if (!board.sections || !board.sections.length) {
      root.innerHTML = '<div class="empty-state">Collective Report is empty. Seats will populate shared findings and totals as they talk, or click <strong>+ Section</strong> / <strong>Save to Report</strong>.</div>';
    }
    for (const sec of (board.sections || [])) {
      const el = document.createElement('div');
      el.className = `sec-card${sec.locked ? ' locked' : ''}`;
      const meta = [sec.author, sec.round ? `Round ${sec.round}` : '', sec.locked ? 'Locked' : ''].filter(Boolean).join(' · ');
      el.innerHTML = `<div class="msg-head"><strong>${esc(sec.heading)}</strong><span>${esc(meta)}</span></div><div class="msg-body">${esc(sec.content)}</div>`;

      const actions = document.createElement('div');
      actions.className = 'sec-actions';

      if (state.councilId) {
        const editBtn = document.createElement('button');
        editBtn.className = 'btn tiny';
        editBtn.textContent = 'Edit';
        editBtn.onclick = () => {
          const hIn = document.createElement('input');
          hIn.type = 'text';
          hIn.value = sec.heading;
          const cIn = document.createElement('textarea');
          cIn.rows = 4;
          cIn.className = 'mt';
          cIn.value = sec.content;
          const saveBtn = document.createElement('button');
          saveBtn.className = 'btn tiny primary';
          saveBtn.textContent = 'Save';
          saveBtn.onclick = async () => {
            const res = await api(`${reportBase()}/${sec.id}`, { method: 'PATCH', body: { heading: hIn.value, content: cIn.value } });
            if (res?.board) renderReport(res.board);
            else loadReport();
          };
          const cancelBtn = document.createElement('button');
          cancelBtn.className = 'btn tiny';
          cancelBtn.textContent = 'Cancel';
          cancelBtn.onclick = () => renderReport(board);
          el.innerHTML = '';
          el.appendChild(hIn);
          el.appendChild(cIn);
          const bar = document.createElement('div');
          bar.className = 'sec-actions';
          bar.appendChild(saveBtn);
          bar.appendChild(cancelBtn);
          el.appendChild(bar);
        };
        actions.appendChild(editBtn);

        const lockBtn = document.createElement('button');
        lockBtn.className = 'btn tiny';
        lockBtn.textContent = sec.locked ? 'Unlock' : 'Lock';
        lockBtn.onclick = async () => {
          const res = await api(`${reportBase()}/${sec.id}`, { method: 'PATCH', body: { locked: !sec.locked } });
          if (res?.board) renderReport(res.board);
          else loadReport();
        };
        actions.appendChild(lockBtn);
      }

      const rm = document.createElement('button');
      rm.className = 'btn tiny danger';
      rm.textContent = 'Remove';
      rm.onclick = async () => {
        const res = await api(`${reportBase()}/${sec.id}`, { method: 'DELETE' });
        if (res?.board) renderReport(res.board);
        else loadReport();
      };
      actions.appendChild(rm);
      el.appendChild(actions);
      root.appendChild(el);
    }
    root.dataset.markdown = board.markdown || '';
  }

  async function loadReport() {
    try {
      const board = await api(reportBase());
      renderReport(board);
    } catch {}
  }

  $('save-report-title').onclick = () => api(`${reportBase()}/start`, { method: 'POST', body: { title: $('report-title').value } }).then(renderReport);
  $('clear-report').onclick = () => api(`${reportBase()}/clear`, { method: 'POST', body: {} }).then(renderReport);
  $('toggle-report-add').onclick = () => $('report-add-form').classList.toggle('hidden');
  $('cancel-report-add').onclick = () => $('report-add-form').classList.add('hidden');
  $('toggle-report-history').onclick = () => $('report-history').classList.toggle('hidden');
  $('report-add-form').onsubmit = async e => {
    e.preventDefault();
    const res = await api(`${reportBase()}/add`, {
      method: 'POST',
      body: {
        heading: $('report-add-heading').value,
        content: $('report-add-content').value,
        author: 'Human',
        locked: $('report-add-locked').checked,
      },
    });
    $('report-add-heading').value = '';
    $('report-add-content').value = '';
    $('report-add-locked').checked = false;
    $('report-add-form').classList.add('hidden');
    if (res?.board) renderReport(res.board);
    else loadReport();
  };
  $('export-report').onclick = () => {
    const md = $('report-sections').dataset.markdown || '';
    const blob = new Blob([md], { type: 'text/markdown' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'delta-report.md';
    a.click();
  };

  // ---- Factory Sub-views ----
  document.querySelectorAll('[data-fpane]').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('[data-fpane]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      ['log', 'audit', 'pool', 'workhorse'].forEach(name => {
        $(`fpane-${name}`).classList.toggle('hidden', name !== btn.dataset.fpane);
      });
      if (btn.dataset.fpane === 'audit') loadAudit();
      if (btn.dataset.fpane === 'pool') loadPool();
      if (btn.dataset.fpane === 'workhorse') loadWorkhorseLog();
    };
  });

  function appendFactoryLog(line) {
    const box = $('factory-log');
    if (box.textContent.startsWith('No run active.')) box.textContent = '';
    box.textContent += (box.textContent ? '\n' : '') + line;
    box.scrollTop = box.scrollHeight;
  }

  function setLiveFactoryLine(agentId, text) {
    const prev = state.liveStreams.get(agentId) || '';
    if (text.startsWith(prev)) {
      const delta = text.slice(prev.length);
      if (delta) {
        const box = $('factory-log');
        if (box.textContent.startsWith('No run active.')) box.textContent = '';
        if (!prev) box.textContent += (box.textContent ? '\n' : '') + `[${agentId}] `;
        box.textContent += delta;
        box.scrollTop = box.scrollHeight;
      }
    } else {
      appendFactoryLog(`[${agentId}] ${text}`);
    }
    state.liveStreams.set(agentId, text);
  }

  function setStage(stage) {
    const order = ['planner', 'builders', 'merge_queue', 'blind_review', 'awaiting_approval'];
    const idx = order.indexOf(stage);
    document.querySelectorAll('#stage-bar span').forEach((el, i) => {
      el.classList.remove('active', 'done');
      if (i < idx) el.classList.add('done');
      else if (i === idx) el.classList.add('active');
    });
  }

  async function selectFactoryRun(runId) {
    state.factoryRunId = runId;
    const run = await api(`/api/factory/runs/${runId}`);
    $('factory-badge').textContent = run.status;
    setStage(run.status === 'awaiting_approval' ? 'awaiting_approval' : run.stage);
    // A failed run whose plan can be reused offers a retry of only what failed.
    const retryBtn = $('retry-factory');
    retryBtn.classList.toggle('hidden', !run.retry);
    retryBtn.disabled = !run.retry;
    if (run.retry) retryBtn.textContent = run.retry.kept.length ? `Retry failed tasks (keeps ${run.retry.kept.join(', ')})` : 'Retry failed tasks';

    const gate = $('merge-gate');
    if (run.status === 'awaiting_approval' && run.candidate) {
      gate.classList.remove('hidden');
      $('merge-meta').textContent = `${run.candidate.candidateBranch} (${run.candidate.headSha || ''})`;
      $('merge-diff').textContent = run.candidate.diff || '(empty diff)';
      $('merge-notests').classList.toggle('hidden', run.noTests !== true);
      const warnings = run.candidate.gamingWarnings || [];
      $('merge-gaming').classList.toggle('hidden', !warnings.length);
      $('merge-gaming').textContent = warnings.length
        ? `These added lines outside test files look like ways to make tests pass without fixing the code. They may be normal code; check them before approving:\n${warnings.map(h => `${h.rule} in ${h.file}: ${h.line}`).join('\n')}`
        : '';
      $('merge-msg').value = `factory: ${run.goal}`;
      const revRoot = $('merge-review');
      revRoot.innerHTML = `<div class="help"><strong>Blind Review:</strong> ${esc(run.review?.summary || 'No comments')}</div>`;
      for (const f of (run.review?.findings || [])) {
        const div = document.createElement('div');
        div.className = `msg-card ${f.blocking ? 'error' : ''}`;
        const tag = f.blocking ? 'BLOCKING REGRESSION' : f.preExisting ? 'pre-existing (fails on base)' : f.reproBlockedByPolicy ? 'repro refused by policy' : 'advisory';
        div.textContent = `[${tag} · ${f.severity || 'info'}] ${f.file || ''}: ${f.summary || ''}`;
        revRoot.appendChild(div);
      }
    } else {
      gate.classList.add('hidden');
    }
    loadAudit();
    loadPool();
  }

  async function loadFactoryRuns() {
    const { runs } = await api('/api/factory/runs');
    const root = $('factory-runs');
    root.innerHTML = '';
    if (!runs.length) {
      root.innerHTML = '<div class="help">No runs yet.</div>';
      return;
    }
    for (const r of runs) {
      const el = document.createElement('div');
      el.className = `run-item ${r.runId === state.factoryRunId ? 'selected' : ''}`;
      const seatText = r.seats
        ? [['plan', r.seats.planner], ...(r.seats.builders || []).map((b, i) => [`b${i + 1}`, b]), ['review', r.seats.reviewer]]
          .filter(([, s]) => s).map(([k, s]) => `${k}: ${s.provider}${s.model ? `/${s.model}` : ''}${s.effort ? ` (${s.effort})` : ''}`).join(' · ')
        : '';
      el.innerHTML = `<div class="msg-head"><strong>${esc(r.runId)}</strong><span class="status-tag">${esc(r.status)}</span></div><div class="help">${esc(r.goal)}</div>${seatText ? `<div class="muted">${esc(seatText)}</div>` : ''}`;
      el.onclick = () => selectFactoryRun(r.runId);
      root.appendChild(el);
    }
  }

  function handleFactoryEvent(ev) {
    if (ev.type === 'stage') setStage(ev.stage);
    else if (ev.type === 'agent_turn_start') { state.liveStreams.delete(ev.agentId); appendFactoryLog(`==> [${ev.role}:${ev.provider}${ev.model ? `/${ev.model}` : ''}${ev.effort ? `, thinking: ${ev.effort}` : ''}] starting turn`); }
    else if (ev.type === 'agent_text') setLiveFactoryLine(ev.agentId, ev.text);
    else if (ev.type === 'agent_turn_done') { state.liveStreams.delete(ev.agentId); appendFactoryLog(`==> [${ev.role}:${ev.provider}] finished (${(ev.ms / 1000).toFixed(1)}s)`); }
    else if (ev.type === 'agent_note') appendFactoryLog(`[note:${ev.agentId}] ${ev.note}`);
    else if (ev.type === 'diff_scan') appendFactoryLog(`[diff_scan:${ev.taskId}] ok=${ev.ok} out=${(ev.outOfScope || []).join(',')} gaming=${(ev.gamingHits || []).map(h => `${h.rule} (${h.file}: ${h.line})`).join('; ') || (ev.gamingFlags || []).join(',')}${ev.gamingWarnings?.length ? ` warnings=${ev.gamingWarnings.map(h => `${h.rule} (${h.file}: ${h.line})`).join('; ')}` : ''}`);
    else if (ev.type === 'verify_gate') appendFactoryLog(`[gate:${ev.taskId}] ${ev.cmd} -> ${ev.ok ? 'PASS' : 'FAIL'}${ev.ok || !ev.output ? '' : `\n${ev.output}`}`);
    else if (ev.type === 'agent_turn_error') { state.liveStreams.delete(ev.agentId); appendFactoryLog(`!!! [${ev.role}:${ev.provider}${ev.model ? `/${ev.model}` : ''}] ${ev.kind}: ${ev.text}${ev.quota?.reason ? ` (${ev.quota.reason})` : ''}`); }
    else if (ev.type === 'setup') appendFactoryLog(`[setup:${ev.where}] ${ev.cmd} -> ${ev.ok ? 'OK' : 'FAIL'}${ev.kept?.length ? ` · not committed: ${ev.kept.join(', ')}` : ''}${ev.restored?.length ? ` · put back: ${ev.restored.join(', ')}` : ''}${ev.ok || !ev.output ? '' : `\n${ev.output}`}`);
    else if (ev.type === 'test_leftovers') appendFactoryLog(`[gate:${ev.taskId}] ${ev.cmd} left files behind; cleared before the next step and never committed: ${ev.files.join(', ')}`);
    else if (ev.type === 'clone_ready') appendFactoryLog(`[clone] ${ev.baseBranch} @ ${ev.baseSha}${ev.workDir ? ` · agents work in ${ev.workDir}` : ''}`);
    else if (ev.type === 'source_dirty') appendFactoryLog(`[warning] your repo has changes nobody committed: ${ev.files.join(', ')}. The agents build on the last commit (${String(ev.baseSha).slice(0, 10)}) without them, and approving needs them committed or stashed first.`);
    else if (ev.type === 'context_warning') appendFactoryLog(`[warning] agents work in ${ev.workDir}, where they can read ${ev.files.join(', ')}. Their work may be shaped by those files.`);
    else if (ev.type === 'verify_combined') appendFactoryLog(`[gate:${ev.taskId}] no check of its own; checked with ${ev.cmd} on all tasks combined`);
    else if (ev.type === 'combined_retry') appendFactoryLog(`[merge_queue] ${ev.cmd} failed on the combined result; another attempt for ${ev.taskIds.join(', ')}`);
    else if (ev.type === 'retry_started') appendFactoryLog(`[retry] same plan; kept work for ${ev.kept.join(', ') || 'no task'}; building again: ${ev.rebuilt.join(', ')}`);
    else if (ev.type === 'work_kept') appendFactoryLog(`[retry] ${ev.failedTaskId} failed; the passing work of ${ev.taskIds.join(', ')} is kept, so "Retry failed tasks" builds only what failed`);
    else if (ev.type === 'verify_skipped') appendFactoryLog(`[gate:${ev.taskId}] no test command; nothing was run`);
    else if (ev.type === 'merge_gate' && ev.noTests && ev.ok) appendFactoryLog('[merge_queue] merged; no test command, so nothing was run');
    else if (ev.type === 'merge_gate') appendFactoryLog(`[merge_queue] ${ev.cmd} -> ${ev.ok ? 'PASS' : ev.conflict ? 'CONFLICT' : ev.empty ? 'NO CHANGES' : 'FAIL'}${ev.ok || !ev.output ? '' : `\n${ev.output}`}`);
    else if (ev.type === 'review_complete') appendFactoryLog(`[blind_review${ev.ok === false ? ' NOT COMPLETED' : ''}] blocking=${ev.blockingCount} · ${ev.summary}`);
    else if (ev.type === 'quota_fallback') { appendFactoryLog(`[quota fallback] ${ev.role} switched ${ev.fromProvider} -> ${ev.toProvider}: ${ev.reason}`); }
    else if (ev.type === 'command_rejected') { appendFactoryLog(`[policy] refused ${ev.role} command "${ev.cmd}": ${ev.reason}`); }
    else if (ev.type === 'merge_error') { appendFactoryLog(`[merge refused] ${ev.error}`); showError('factory-error', ev.error); }
    else if (ev.type === 'run_error') {
      $('factory-badge').textContent = 'error';
      appendFactoryLog(`[error] ${ev.error}`);
      $('start-factory').disabled = false;
      $('stop-factory').disabled = true;
      loadFactoryRuns();
    }
    else if (ev.type === 'run_finished' || ev.type === 'merge_decided') {
      $('factory-badge').textContent = ev.status;
      if (ev.reason) appendFactoryLog(`[${ev.status}] ${ev.reason}`);
      $('start-factory').disabled = false;
      $('stop-factory').disabled = true;
      loadFactoryRuns();
      selectFactoryRun(ev.runId);
    }
  }

  const FACTORY_PREFS_KEY = 'delta.factory.repoPrefs';
  const loadRepoPrefs = () => {
    try { return JSON.parse(localStorage.getItem(FACTORY_PREFS_KEY) || '{}') || {}; } catch { return {}; }
  };
  const saveRepoPref = (repo, prefs) => {
    const clean = String(repo || '').trim();
    if (!clean) return;
    const all = loadRepoPrefs();
    all[clean] = { ...(all[clean] || {}), ...prefs };
    try { localStorage.setItem(FACTORY_PREFS_KEY, JSON.stringify(all)); } catch {}
  };

  function setNoTests(on) {
    $('f-notests').checked = on;
    $('f-verify').disabled = on;
  }
  $('f-notests').addEventListener('change', () => setNoTests($('f-notests').checked));

  async function syncRepoDefaults(repo) {
    const clean = String(repo || '').trim();
    if (!clean) return;
    const saved = loadRepoPrefs()[clean];
    setNoTests(saved?.noTests === true);
    if (saved) {
      if (saved.privacyTier) $('f-privacy').value = saved.privacyTier;
      if (saved.verifyCmd !== undefined) $('f-verify').value = saved.verifyCmd;
      if (saved.setupCmd !== undefined) $('f-setup').value = saved.setupCmd;
      if (saved.verifyCmd !== undefined && saved.setupCmd !== undefined) return;
    }
    try {
      const { verifyCmd, setupCmd } = await api(`/api/factory/detect?repo=${encodeURIComponent(clean)}`);
      if (saved?.verifyCmd === undefined) $('f-verify').value = verifyCmd || '';
      if (saved?.setupCmd === undefined) $('f-setup').value = setupCmd || '';
    } catch {}
  }

  $('f-repo').addEventListener('change', () => syncRepoDefaults($('f-repo').value));
  $('f-repo').addEventListener('blur', () => {
    if (!$('f-verify').value.trim()) syncRepoDefaults($('f-repo').value);
  });

  $('start-factory').onclick = async () => {
    showError('factory-error', '');
    $('factory-log').textContent = '';
    $('merge-gate').classList.add('hidden');
    const mkSeat = (id, selectId) => ({ id, provider: $(selectId).value, model: state.rolePickers[selectId]?.value || '', effort: state.rolePickers[selectId]?.effort || '' });
    const builders = [mkSeat('builder-1', 'f-b1')];
    if ($('f-b2').value !== 'none') builders.push(mkSeat('builder-2', 'f-b2'));
    saveRepoPref($('f-repo').value, {
      privacyTier: $('f-privacy').value,
      verifyCmd: $('f-verify').value,
      setupCmd: $('f-setup').value,
      noTests: $('f-notests').checked,
    });
    try {
      const { runId } = await api('/api/factory/runs', {
        method: 'POST',
        body: {
          goal: $('f-goal').value,
          sourceRepo: $('f-repo').value,
          privacyTier: $('f-privacy').value,
          verifyCmd: $('f-verify').value,
          setupCmd: $('f-setup').value,
          noTests: $('f-notests').checked,
          planner: mkSeat('planner', 'f-planner'),
          builders,
          reviewer: $('f-rev').value === 'auto' ? null : mkSeat('reviewer', 'f-rev'),
        },
      });
      watchFactoryRun(runId);
    } catch (err) {
      showError('factory-error', err.message);
    }
  };

  // Follows a run that just started: its events stream into the log.
  function watchFactoryRun(runId) {
    state.factoryRunId = runId;
    $('factory-badge').textContent = 'running';
    $('start-factory').disabled = true;
    $('stop-factory').disabled = false;
    $('retry-factory').classList.add('hidden');
    if (state.factoryEs) state.factoryEs.close();
    state.factoryEs = new EventSource(`/api/factory/runs/${runId}/events`);
    state.factoryEs.onmessage = m => handleFactoryEvent(JSON.parse(m.data));
    loadFactoryRuns();
  }

  $('retry-factory').onclick = async () => {
    if (!state.factoryRunId) return;
    showError('factory-error', '');
    $('retry-factory').disabled = true;
    try {
      const { runId } = await api(`/api/factory/runs/${state.factoryRunId}/retry`, { method: 'POST' });
      $('factory-log').textContent = '';
      $('merge-gate').classList.add('hidden');
      watchFactoryRun(runId);
    } catch (err) {
      $('retry-factory').disabled = false;
      showError('factory-error', err.message);
    }
  };

  $('stop-factory').onclick = () => {
    if (state.factoryRunId) api(`/api/factory/runs/${state.factoryRunId}/stop`, { method: 'POST' });
  };

  async function decideMerge(decision) {
    if (!state.factoryRunId) return;
    try {
      showError('factory-error', '');
      await api(`/api/factory/runs/${state.factoryRunId}/merge`, {
        method: 'POST',
        body: { decision, commitMessage: $('merge-msg').value },
      });
      selectFactoryRun(state.factoryRunId);
    } catch (err) {
      showError('factory-error', err.message);
    }
  }
  $('approve-merge').onclick = () => decideMerge('approve');
  $('reject-merge').onclick = () => decideMerge('reject');

  async function loadWorkhorseLog() {
    const { text } = await api('/api/factory/workhorse-log');
    $('workhorse-box').textContent = text || '(data/workhorse/live.log is empty)';
    $('workhorse-box').scrollTop = $('workhorse-box').scrollHeight;
  }
  $('refresh-workhorse').onclick = loadWorkhorseLog;

  async function loadAudit() {
    const q = $('audit-q').value.trim();
    const qs = new URLSearchParams();
    if (state.factoryRunId) qs.set('runId', state.factoryRunId);
    if (q) qs.set('q', q);
    const { items } = await api(`/api/factory/audit?${qs.toString()}`);
    const root = $('audit-list');
    root.innerHTML = '';
    if (!items.length) {
      root.innerHTML = '<div class="empty-state">No audit events recorded yet.</div>';
      return;
    }
    for (const item of items.slice().reverse()) {
      const el = document.createElement('div');
      el.className = 'audit-card';
      el.innerHTML = `<div class="msg-head"><strong>${esc(item.eventType)}</strong><span>${esc(item.agentId)} · ${esc(item.createdAt)}</span></div><div class="mono muted wrap">${esc(JSON.stringify(item.payload, null, 2))}</div>`;
      root.appendChild(el);
    }
  }

  async function loadPool() {
    const q = $('pool-q').value.trim();
    const { entries } = await api(`/api/factory/pool?q=${encodeURIComponent(q)}`);
    const root = $('pool-list');
    root.innerHTML = '';
    if (!entries.length) {
      root.innerHTML = '<div class="empty-state">Pool is empty. Verified factory outcomes and agent notes appear here.</div>';
      return;
    }
    for (const entry of entries) {
      const el = document.createElement('div');
      el.className = 'pool-card';
      el.innerHTML = `<div class="msg-head"><strong>${esc(entry.title)}</strong><span class="status-tag">${esc(entry.status)}</span></div><div class="msg-body">${esc(entry.body)}</div>`;
      if (entry.status === 'hypothesis') {
        const vb = document.createElement('button');
        vb.className = 'btn tiny mt';
        vb.textContent = 'Mark Verified';
        vb.onclick = async () => {
          await api(`/api/factory/pool/${entry.id}/verify`, { method: 'POST', body: { evidence: 'Human verified via UI' } });
          loadPool();
        };
        el.appendChild(vb);
      }
      root.appendChild(el);
    }
  }

  $('refresh-audit').onclick = loadAudit;
  $('refresh-pool').onclick = loadPool;

  // Boot
  // ---- Model pickers ----
  // Every model choice is a real dropdown: "Default model", then the models
  // that CLI offers (Kilo's grouped by maker, free ones in their own group),
  // then "Other (type an ID)..." for anything not listed.
  const CUSTOM = '__custom__';

  // Lists come live from each CLI (Kilo: its gateway and models.dev). The
  // server keeps a list 10 minutes; "Refresh models" asks again at once, and
  // open pages re-check every 10 minutes. If a refresh fails, the last list
  // stays, marked as old, rather than any built-in one.
  const MODEL_RECHECK_MS = 10 * 60 * 1000;
  const modelIds = info => (info && info.models ? info.models.map(m => `${m.id}|${m.free ? 1 : 0}`).join('\n') : '');

  async function loadModelList(provider, refresh = false) {
    const before = state.models[provider];
    try {
      const data = await api(`/api/models?provider=${provider}${refresh ? '&refresh=1' : ''}`);
      state.models[provider] = { models: data.models || [], efforts: data.efforts || [], note: data.note || '' };
    } catch (err) {
      state.models[provider] = before && before.models.length
        ? { ...before, note: `Could not refresh ${provider} models (${err.message}); showing the last list.` }
        : { models: [], note: `Could not load ${provider} models: ${err.message}` };
    }
    // Rebuild the dropdowns that were waiting for this list, but only when it
    // changed, so a periodic re-check never resets a seat being edited.
    if (before && modelIds(before) === modelIds(state.models[provider]) && before.note === state.models[provider].note) return;
    if (state.seats.some(s => s.provider === provider)) renderSeats();
    for (const id of ROLE_SELECTS) if ($(id).value === provider) mountRolePicker(id);
  }

  function firstFreeModel(provider) {
    const info = state.models[provider];
    const m = info && info.models.find(x => x.free);
    return m ? m.id : '';
  }

  const MODEL_PROVIDERS = ['claude', 'codex', 'agy', 'kilo'];
  $('refresh-models').onclick = () => MODEL_PROVIDERS.forEach(p => loadModelList(p, true));
  setInterval(() => {
    if (document.visibilityState === 'visible') MODEL_PROVIDERS.forEach(p => loadModelList(p));
  }, MODEL_RECHECK_MS);

  function modelGroup(provider, m) {
    if (m.free) return 'Free (Public repos only in the factory)';
    if (provider !== 'kilo') return '';
    return m.id.replace(/^kilo\//, '').split('/')[0].replace(/^~/, '') || 'other';
  }

  function modelText(provider, m) {
    if (provider !== 'kilo') return m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id;
    return m.id.replace(/^kilo\//, '');
  }

  // Thinking levels on offer for a model: its own list if the CLI reports one,
  // otherwise the CLI's general list (none for Kilo, whose levels vary by model).
  function effortLevels(provider, modelId) {
    const info = state.models[provider];
    if (!info) return { levels: [], def: '' };
    const m = modelId ? info.models.find(x => x.id === modelId) : null;
    if (m && Array.isArray(m.efforts)) return { levels: m.efforts, def: m.defaultEffort || '' };
    return { levels: info.efforts || [], def: '' };
  }

  // Returns { el, effortEl, value, effort }: value is the chosen model ID
  // ('' = default), effort the thinking level ('' = the model's default).
  // effortEl is the Thinking dropdown, for the caller to place.
  function createModelPicker(provider, initial, onChange, initialEffort = '') {
    const wrap = document.createElement('div');
    wrap.className = 'model-picker';
    const sel = document.createElement('select');
    const custom = document.createElement('input');
    custom.type = 'text';
    custom.placeholder = provider === 'kilo' ? 'kilo/maker/model' : 'Model ID';
    wrap.append(sel, custom);

    const info = state.models[provider];
    const models = info ? info.models : [];
    const opt = (parent, value, text, title) => {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = text;
      if (title) o.title = title;
      parent.appendChild(o);
      return o;
    };
    opt(sel, '', 'Default model');
    if (!info) opt(sel, '', 'Loading models...').disabled = true;

    const groups = new Map();
    for (const m of models) {
      const g = modelGroup(provider, m);
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(m);
    }
    const names = [...groups.keys()].sort((a, b) => (a.startsWith('Free') - b.startsWith('Free')) || a.localeCompare(b));
    for (const g of names) {
      const parent = g ? Object.assign(document.createElement('optgroup'), { label: g }) : sel;
      for (const m of groups.get(g)) opt(parent, m.id, modelText(provider, m), m.id);
      if (parent !== sel) sel.appendChild(parent);
    }
    opt(sel, CUSTOM, 'Other (type an ID)...');

    const value = String(initial || '');
    if (!value) sel.value = '';
    else if (models.some(m => m.id === value)) sel.value = value;
    else { sel.value = CUSTOM; custom.value = value; }

    sel.title = info ? (info.note || `${models.length} ${provider} models`) : 'Loading models...';
    const sync = () => custom.classList.toggle('hidden', sel.value !== CUSTOM);

    // The Thinking dropdown follows the model: each model has its own levels.
    const effortSel = document.createElement('select');
    effortSel.className = 'effort-picker';
    effortSel.setAttribute('aria-label', 'Thinking level');
    let effort = String(initialEffort || '');
    const modelValue = () => (sel.value === CUSTOM ? custom.value.trim() : sel.value);
    const fillEfforts = () => {
      const { levels, def } = effortLevels(provider, modelValue());
      // A level the new model doesn't have is dropped, and the seat told so.
      if (effort && !levels.includes(effort)) { effort = ''; onChange?.(modelValue(), effort); }
      effortSel.replaceChildren();
      opt(effortSel, '', def ? `Default (${def})` : 'Default');
      for (const l of levels) opt(effortSel, l, l);
      effortSel.value = effort;
      effortSel.disabled = !levels.length;
      effortSel.title = levels.length
        ? `Levels this model accepts: ${levels.join(', ')}`
        : !info ? 'Loading models...'
          : provider === 'kilo' && (!modelValue() || sel.value === CUSTOM)
            ? 'Pick a listed Kilo model to see its thinking levels'
            : def ? `This model sets its own thinking level: ${def}`
              : 'This model has no thinking levels to choose';
    };

    const picker = {
      el: wrap,
      effortEl: effortSel,
      provider,
      get value() { return modelValue(); },
      get effort() { return effort; },
    };
    sel.addEventListener('change', () => {
      sync();
      if (sel.value === CUSTOM) custom.focus();
      fillEfforts();
      onChange?.(picker.value, effort);
    });
    custom.addEventListener('input', () => { fillEfforts(); onChange?.(picker.value, effort); });
    effortSel.addEventListener('change', () => { effort = effortSel.value; onChange?.(picker.value, effort); });
    sync();
    fillEfforts();
    return picker;
  }

  // Factory roles: the CLI dropdown decides which model list sits beside it.
  const ROLE_SELECTS = ['f-planner', 'f-b1', 'f-b2', 'f-rev'];

  function mountRolePicker(selectId) {
    const prov = $(selectId).value;
    const slot = $($(selectId).dataset.model);
    const old = state.rolePickers[selectId];
    slot.replaceChildren();
    state.rolePickers[selectId] = null;
    if (prov === 'none' || prov === 'auto') {
      const note = document.createElement('span');
      note.className = 'muted';
      note.textContent = prov === 'auto' ? 'Claude, or Codex if Claude built it' : 'Not used';
      slot.appendChild(note);
      return;
    }
    const same = old && old.provider === prov;
    const picker = createModelPicker(prov, same ? old.value : '', null, same ? old.effort : '');
    const thinking = document.createElement('label');
    thinking.className = 'effort-row';
    thinking.append(Object.assign(document.createElement('span'), { textContent: 'Thinking' }), picker.effortEl);
    slot.append(picker.el, thinking);
    state.rolePickers[selectId] = picker;
  }

  for (const id of ROLE_SELECTS) {
    $(id).addEventListener('change', () => mountRolePicker(id));
    mountRolePicker(id);
  }
  MODEL_PROVIDERS.forEach(p => loadModelList(p));

  renderSeats();
  loadStatus();
  loadReport();
  loadCouncilList();
  loadFactoryRuns();
})();
