// Battlefront General admin panel: a small hash-routed page over /admin/api.

const app = document.getElementById('app');
const TOKEN_KEY = 'bfg-admin-token';
let refreshTimer = null;

// ── Helpers ─────────────────────────────────────────────────────────────

const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]
  );

function token() {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}
function setToken(t) {
  try {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* storage blocked */
  }
}

async function api(path, opts = {}) {
  const res = await fetch(`/admin/api/${path}`, {
    method: opts.method || 'GET',
    headers: {
      Authorization: `Bearer ${opts.token ?? token()}`,
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !opts.token) {
    setToken('');
    route();
    throw new Error('Please sign in');
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

let toastTimer;
function toast(msg, error = false) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = `show${error ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ''), error ? 6000 : 2500);
}

const when = (iso) => (iso ? new Date(iso).toLocaleString() : '');
const ago = (iso) => {
  if (!iso) return '';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};
const fmt = (n) => Number(n || 0).toLocaleString();
const badge = (status) =>
  `<span class="badge st-${esc(status)}">${esc(status)}</span>`;
const sideClass = (side) => (side === 'Allies' ? 'allies' : 'axis');

/** Reads a form into an object; numbers stay text (the server checks them). */
function formData(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') out[el.name] = el.checked;
    else out[el.name] = el.value;
  }
  return out;
}

async function guarded(button, fn) {
  if (button) button.disabled = true;
  try {
    await fn();
  } catch (err) {
    toast(err.message, true);
  } finally {
    if (button) button.disabled = false;
  }
}

// ── Router ──────────────────────────────────────────────────────────────

const routes = [
  [/^#?\/?$/, dashboard],
  [/^#\/matches$/, matchesPage],
  [/^#\/matches\/(\d+)$/, matchPage],
  [/^#\/players$/, playersPage],
  [/^#\/providers$/, providersPage],
  [/^#\/settings$/, settingsPage],
];

async function route() {
  clearInterval(refreshTimer);
  refreshTimer = null;
  document.getElementById('signout').hidden = !token();
  document.body.classList.toggle('signed-out', !token());
  if (!token()) return login();
  const hash = location.hash || '#/';
  for (const a of document.querySelectorAll('#nav a')) {
    const h = a.getAttribute('href');
    a.classList.toggle(
      'active',
      h === '#/' ? hash === '#/' || hash === '' : hash.startsWith(h)
    );
  }
  for (const [re, page] of routes) {
    const m = hash.match(re);
    if (m) {
      try {
        await page(...m.slice(1));
      } catch (err) {
        app.innerHTML = `<div class="panel bad">${esc(err.message)}</div>`;
      }
      return;
    }
  }
  app.innerHTML = '<div class="panel">Page not found.</div>';
}
window.addEventListener('hashchange', route);
document.getElementById('signout').onclick = () => {
  setToken('');
  route();
};

function login() {
  app.innerHTML = `
    <div class="login">
      <h1>Battlefront</h1>
      <p class="muted"><i>General headquarters · sign in</i></p>
      <form class="stack" id="login">
        <label>Admin token<input name="token" type="password" autocomplete="current-password" required autofocus></label>
        <p class="hint">The ADMIN_TOKEN this app was started with (printed in its log when unset).</p>
        <button>Sign in</button>
      </form>
    </div>`;
  document.getElementById('login').onsubmit = (e) => {
    e.preventDefault();
    const t = e.target.token.value.trim();
    guarded(e.submitter, async () => {
      await api('session', { token: t });
      setToken(t);
      route();
    });
  };
}

// ── Dashboard ───────────────────────────────────────────────────────────

async function dashboard() {
  const [d, , game] = await Promise.all([
    api('dashboard'),
    loadAgentNames(),
    api('game/check', { method: 'POST' }).catch((e) => ({ error: e.message })),
  ]);
  const healthy = game.health && game.health.ok;
  app.innerHTML = `
    <h1>Dashboard</h1>
    <div class="panel spread">
      <div>
        <h3>Game server</h3>
        <span class="${healthy ? 'ok' : 'bad'}">${healthy ? 'Online' : 'Not reachable'}</span>
        <span class="muted mono">${esc(game.base || '')}</span>
        ${game.adminToken ? '' : '<div class="hint">No game admin token: the harness joins open games but cannot create games or players.</div>'}
      </div>
      <a href="#/matches"><button>New match</button></a>
    </div>
    <h2>Leaderboard</h2>
    <div class="panel table-wrap">${leaderboardTable(d.leaderboard)}</div>
    <h2>Recent matches</h2>
    <div class="panel table-wrap">${matchesTable(d.matches, {})}</div>`;
  bindMatchRows();
}

function leaderboardTable(rows) {
  if (!rows.length)
    return '<div class="empty">No players yet. Add a provider, then a player.</div>';
  return `<table>
    <tr><th>Player</th><th>Model</th><th>Played</th><th>Won</th><th>Lost</th><th>Win rate</th>
        <th>Refused</th><th title="Commands the harness corrected before sending">Adjusted</th><th>Autopilot</th><th>Tokens in / out</th><th>Avg latency</th></tr>
    ${rows
      .map(
        (r) => `<tr>
        <td>${esc(r.name)}</td><td class="mono">${esc(r.model)}</td>
        <td>${r.played}</td><td>${r.won}</td><td>${r.lost}</td>
        <td>${r.played ? Math.round((100 * r.won) / r.played) + '%' : '–'}</td>
        <td>${r.actions ? `${r.refused} (${Math.round((100 * r.refused) / r.actions)}%)` : '–'}</td>
        <td>${r.adjusted || 0}</td>
        <td>${r.autopilot || 0}</td>
        <td>${fmt(r.promptTokens)} / ${fmt(r.completionTokens)}</td>
        <td>${r.avgLatencyMs ? (r.avgLatencyMs / 1000).toFixed(1) + ' s' : '–'}</td>
      </tr>`
      )
      .join('')}
  </table>`;
}

// ── Matches ─────────────────────────────────────────────────────────────

let agentNames = {};
async function loadAgentNames() {
  const { agents } = await api('agents');
  agentNames = Object.fromEntries(agents.map((a) => [a.id, a.name]));
  return agents;
}

function matchesTable(matches) {
  if (!matches.length) return '<div class="empty">No matches yet.</div>';
  return `<table>
    <tr><th>#</th><th>Scenario</th><th class="allies">Allies</th><th class="axis">Axis</th>
        <th>Status</th><th>Result</th><th>Created</th></tr>
    ${matches
      .map(
        (m) => `<tr class="click" data-match="${m.id}">
        <td>${m.id}</td>
        <td>${esc(m.scenario || (m.options?.scenario ? `(${m.options.scenario})` : '…'))}</td>
        <td>${m.alliesAgentId ? esc(agentNames[m.alliesAgentId] || `#${m.alliesAgentId}`) : '<span class="muted">open seat</span>'}</td>
        <td>${m.axisAgentId ? esc(agentNames[m.axisAgentId] || `#${m.axisAgentId}`) : '<span class="muted">open seat</span>'}</td>
        <td>${badge(m.status)}</td>
        <td>${m.status === 'finished' ? `<b class="${m.winner ? sideClass(m.winner) : ''}">${esc(m.winner || 'Draw')}</b> ${m.alliesMedals}–${m.axisMedals}` : m.error ? `<span class="bad">${esc(m.error.slice(0, 80))}</span>` : ''}</td>
        <td title="${esc(when(m.createdAt))}">${ago(m.createdAt)}</td>
      </tr>`
      )
      .join('')}
  </table>`;
}

function bindMatchRows() {
  for (const tr of app.querySelectorAll('tr[data-match]'))
    tr.onclick = () => (location.hash = `#/matches/${tr.dataset.match}`);
}

async function matchesPage() {
  const [agents, { matches }, scen] = await Promise.all([
    loadAgentNames(),
    api('matches'),
    api('game/scenarios').catch(() => ({ scenarios: [] })),
  ]);
  const { settings } = await api('settings');
  // With the game admin token, players without a key get one when the match starts
  const ready = agents.filter(
    (a) => a.enabled && (a.gamePlayerKeyHint || settings.gameAdminTokenHint)
  );
  const opts = (sel) =>
    `<option value="">— open seat (anyone may join) —</option>` +
    ready
      .map(
        (a) =>
          `<option value="${a.id}" ${sel === a.id ? 'selected' : ''}>${esc(a.name)} · ${esc(a.model)}</option>`
      )
      .join('');
  app.innerHTML = `
    <h1>Matches</h1>
    <div class="panel">
      <h3>New match</h3>
      ${
        ready.length < 1
          ? '<p class="empty">Add an enabled player with a game player key first (Players).</p>'
          : `<form class="stack" id="newmatch">
        <div class="fields">
          <label><span class="allies">Allies (Player1)</span><select name="alliesAgentId">${opts(ready[0]?.id)}</select></label>
          <label><span class="axis">Axis (Player2)</span><select name="axisAgentId">${opts(ready[1]?.id)}</select></label>
          <label>Scenario
            <select name="scenario">
              <option value="">Any open game on the server</option>
              ${scen.scenarios
                .filter((s) => s.enabled !== false)
                .map(
                  (s) =>
                    `<option value="${esc(s.id)}">${esc(s.name)}${s.collection ? ` · ${esc(s.collection)}` : ''}</option>`
                )
                .join('')}
            </select>
            ${scen.needsAdminToken ? '<span class="hint">Set the game admin token in Settings to choose a scenario.</span>' : ''}
          </label>
          <label>How many matches<input name="count" type="number" min="1" max="20" value="1"></label>
        </div>
        <label class="check"><input type="checkbox" name="reflection" checked> Each player writes a reflection in its diary when the game ends</label>
        <div><button>Start</button></div>
      </form>`
      }
    </div>
    <div class="panel table-wrap">${matchesTable(matches)}</div>`;
  bindMatchRows();
  const form = document.getElementById('newmatch');
  if (form)
    form.onsubmit = (e) => {
      e.preventDefault();
      const f = formData(form);
      guarded(e.submitter, async () => {
        const r = await api('matches', {
          method: 'POST',
          body: {
            alliesAgentId: f.alliesAgentId || null,
            axisAgentId: f.axisAgentId || null,
            scenario: f.scenario || undefined,
            count: f.count,
            reflection: f.reflection,
          },
        });
        toast(`Started ${r.matches.length} match(es)`);
        location.hash =
          r.matches.length === 1 ? `#/matches/${r.match.id}` : '#/matches';
        if (r.matches.length > 1) route();
      });
    };
  refreshTimer = setInterval(async () => {
    if (document.activeElement && form?.contains(document.activeElement)) return;
    const { matches: fresh } = await api('matches').catch(() => ({}));
    const panel = app.querySelector('.panel.table-wrap');
    if (fresh && panel) {
      panel.innerHTML = matchesTable(fresh);
      bindMatchRows();
    }
  }, 5000);
}

// ── One match: replay, diaries, action log ─────────────────────────────

const view = { tab: 'replay', turnId: null, follow: true, showReasoning: false };
const KIND_TITLE = {
  plan: 'Plan',
  thought: 'Thought',
  rationale: 'Why',
  reasoning: 'Model reasoning',
  autopilot: 'Autopilot',
  reflection: 'Reflection',
};

async function matchPage(idText) {
  const id = Number(idText);
  if (view.matchId !== id) {
    Object.assign(view, { matchId: id, tab: 'replay', turnId: null, follow: true });
  }
  await loadAgentNames();
  let data = await api(`matches/${id}`);
  const stateCache = new Map();

  const render = () => {
    const m = data.match;
    const name = (aid) => esc(agentNames[aid] || (aid ? `#${aid}` : 'open seat'));
    const usage = Object.fromEntries(data.usage.map((u) => [u.agentId, u]));
    const usageLine = (aid) => {
      const u = usage[aid];
      if (!u) return '';
      return `<div class="hint">${u.calls} calls · ${fmt(u.promptTokens)} in / ${fmt(u.completionTokens)} out tokens · ${(u.avgLatencyMs / 1000).toFixed(1)} s avg${u.failed ? ` · <span class="bad">${u.failed} failed</span>` : ''}</div>`;
    };
    const active = ['pending', 'joining', 'waiting', 'running'].includes(m.status);
    app.innerHTML = `
      <div class="spread">
        <h1>Match ${m.id}: ${esc(m.scenario || 'finding a game…')} ${badge(m.status)}</h1>
        <div class="row">
          ${active ? '<button class="secondary" id="stop">Stop</button><button class="danger" id="resign">Stop and resign</button>' : ''}
          ${['error', 'stopped'].includes(m.status) && m.gameId ? '<button class="secondary" id="restart">Resume</button>' : ''}
          ${!active ? '<button class="danger" id="delete">Delete</button>' : ''}
        </div>
      </div>
      ${m.error ? `<div class="panel bad">${esc(m.error)}</div>` : ''}
      <div class="panel grid2">
        <div><h3 class="allies">Allies: ${name(m.alliesAgentId)}</h3>${usageLine(m.alliesAgentId)}</div>
        <div><h3 class="axis">Axis: ${name(m.axisAgentId)}</h3>${usageLine(m.axisAgentId)}</div>
        <div class="stats">
          <div class="stat"><b>${m.status === 'finished' ? esc(m.winner || 'Draw') : '–'}</b><span>Winner</span></div>
          <div class="stat"><b>${m.alliesMedals ?? '–'} – ${m.axisMedals ?? '–'}</b><span>Medals</span></div>
          <div class="stat"><b>${data.turns.length}</b><span>Turns</span></div>
          <div class="stat"><b>${data.actions.length}</b><span>Actions</span></div>
        </div>
        <div class="hint">Game <span class="mono">${esc(m.gameId || '–')}</span><br>
          Started ${esc(when(m.startedAt) || '–')}${m.finishedAt ? ` · ended ${esc(when(m.finishedAt))}` : ''}${m.endReason ? `<br>${esc(m.endReason)}` : ''}</div>
      </div>
      <div class="tabs">
        ${['replay', 'diaries', 'log']
          .map(
            (t) =>
              `<button data-tab="${t}" class="${view.tab === t ? 'active' : ''}">${{ replay: 'Replay', diaries: 'Diaries', log: 'Action log' }[t]}</button>`
          )
          .join('')}
      </div>
      <div id="tab"></div>`;
    for (const b of app.querySelectorAll('[data-tab]'))
      b.onclick = () => {
        view.tab = b.dataset.tab;
        render();
      };
    const stop = (resign) => (e) =>
      guarded(e.target, async () => {
        if (resign && !confirm('Resign this game on the server? The opponent wins.')) return;
        await api(`matches/${id}/stop`, { method: 'POST', body: { resign } });
        toast('Stopped');
        await reload();
      });
    if (document.getElementById('stop')) document.getElementById('stop').onclick = stop(false);
    if (document.getElementById('resign')) document.getElementById('resign').onclick = stop(true);
    const restart = document.getElementById('restart');
    if (restart)
      restart.onclick = (e) =>
        guarded(e.target, async () => {
          await api(`matches/${id}/restart`, { method: 'POST' });
          await reload();
        });
    const del = document.getElementById('delete');
    if (del)
      del.onclick = (e) =>
        guarded(e.target, async () => {
          if (!confirm('Delete this match and its log and diaries?')) return;
          await api(`matches/${id}`, { method: 'DELETE' });
          location.hash = '#/matches';
        });
    const tab = document.getElementById('tab');
    if (view.tab === 'replay') renderReplay(tab);
    else if (view.tab === 'diaries') renderDiaries(tab);
    else renderLog(tab);
  };

  const entriesOfTurn = (turnId) => {
    const items = [
      ...data.diary.filter((d) => d.turnId === turnId).map((d) => ({ ...d, t: 'diary' })),
      ...data.actions.filter((a) => a.turnId === turnId).map((a) => ({ ...a, t: 'action' })),
    ];
    // Diary rows are written right after their action: order by time, actions first on ties
    return items.sort(
      (a, b) =>
        new Date(a.createdAt) - new Date(b.createdAt) ||
        (a.t === b.t ? a.id - b.id : a.t === 'action' ? -1 : 1)
    );
  };

  const diaryHtml = (d, withAction = false) => {
    if (d.kind === 'reasoning')
      return `<details class="entry reasoning"><summary>${KIND_TITLE.reasoning}</summary><div class="text">${esc(d.content)}</div></details>`;
    const action =
      withAction && d.actionId
        ? data.actions.find((a) => a.id === d.actionId)
        : null;
    const title = action
      ? `${KIND_TITLE[d.kind]}: ${esc(action.label || action.command.kind)}${action.accepted ? '' : ' (refused)'}`
      : esc(KIND_TITLE[d.kind] || d.kind);
    return `<div class="entry ${esc(d.kind)}"><div class="kind">${title}</div><div class="text">${esc(d.content)}</div></div>`;
  };

  const actionHtml = (a) => `
    <div class="entry action ${a.accepted ? '' : 'refused'}">
      <div class="kind">${a.source === 'autopilot' ? 'Autopilot action' : 'Action'}${a.actionNo ? ` #${a.actionNo}` : ''} ${a.accepted ? '' : '<span class="bad">refused</span>'}${a.adjusted ? ` <span class="badge" title="${esc(a.adjusted)}">adjusted: ${esc(a.adjusted)}</span>` : ''}</div>
      <div><b>${esc(a.label || a.command.kind)}</b> <span class="mono muted">${esc(JSON.stringify(a.command))}</span></div>
      ${a.events.length ? `<ul class="events">${a.events.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}
      ${a.accepted ? '' : `<details><summary>Server answer</summary><pre>${esc(a.response.split('\n\n')[0])}</pre></details>`}
    </div>`;

  function renderReplay(el) {
    const turns = data.turns;
    if (!turns.length) {
      el.innerHTML = '<div class="empty">No turns yet.</div>';
      return;
    }
    if (view.follow || !turns.some((t) => t.id === view.turnId))
      view.turnId = turns[turns.length - 1].id;
    const idx = turns.findIndex((t) => t.id === view.turnId);
    const turn = turns[idx];
    const reflections = data.diary.filter((d) => d.turnId === null && d.kind === 'reflection');
    el.innerHTML = `
      <div class="replay">
        <div>
          <label class="check" style="margin-bottom:8px"><input type="checkbox" id="follow" ${view.follow ? 'checked' : ''}> Follow the latest turn</label>
          <div class="turnlist">
            ${turns
              .map(
                (t) =>
                  `<button data-turn="${t.id}" class="${t.id === view.turnId ? 'active' : ''}"><span class="${sideClass(t.side)}">${esc(t.side)}</span> · turn ${t.turnNo}${t.round ? ` · round ${t.round}` : ''}</button>`
              )
              .join('')}
          </div>
        </div>
        <div>
          <div class="spread">
            <h2 style="margin:0"><span class="${sideClass(turn.side)}">${esc(turn.side)}</span>, ${esc(agentNames[turn.agentId] || '')}: turn ${turn.turnNo}${turn.round ? `, round ${turn.round}` : ''}</h2>
            <div class="row">
              <button class="secondary" id="prev" ${idx === 0 ? 'disabled' : ''}>← Previous</button>
              <button class="secondary" id="next" ${idx === turns.length - 1 ? 'disabled' : ''}>Next →</button>
            </div>
          </div>
          <details id="board"><summary>Board as the player saw it at the start of the turn</summary><pre id="boardtext">Loading…</pre></details>
          <div class="panel paper ${sideClass(turn.side)}-edge">${entriesOfTurn(turn.id).map((x) => (x.t === 'action' ? actionHtml(x) : diaryHtml(x))).join('') || '<div class="empty">Thinking…</div>'}</div>
          ${
            idx === turns.length - 1 && reflections.length
              ? `<h2>After the game</h2><div class="panel paper">${reflections.map((r) => `<div class="entry reflection"><div class="kind"><span class="${sideClass(r.side)}">${esc(r.side)}</span> reflection</div><div class="text">${esc(r.content)}</div></div>`).join('')}</div>`
              : ''
          }
        </div>
      </div>`;
    const go = (turnId) => {
      view.turnId = turnId;
      view.follow = turnId === turns[turns.length - 1].id && view.follow;
      renderReplay(el);
    };
    for (const b of el.querySelectorAll('[data-turn]'))
      b.onclick = () => {
        view.follow = false;
        go(Number(b.dataset.turn));
      };
    el.querySelector('#follow').onchange = (e) => {
      view.follow = e.target.checked;
      renderReplay(el);
    };
    el.querySelector('#prev').onclick = () => {
      view.follow = false;
      go(turns[idx - 1].id);
    };
    el.querySelector('#next').onclick = () => {
      view.follow = false;
      go(turns[idx + 1].id);
    };
    const board = el.querySelector('#board');
    board.ontoggle = async () => {
      if (!board.open) return;
      view.boardOpen = true;
      const pre = el.querySelector('#boardtext');
      if (!stateCache.has(turn.id))
        stateCache.set(
          turn.id,
          (await api(`matches/${id}/turns/${turn.id}`)).stateText
        );
      pre.textContent = stateCache.get(turn.id);
    };
    if (view.boardOpen) board.open = true;
    board.addEventListener('toggle', () => {
      if (!board.open) view.boardOpen = false;
    });
    el.querySelector('.turnlist .active')?.scrollIntoView({ block: 'nearest' });
  }

  function renderDiaries(el) {
    const turnNo = Object.fromEntries(data.turns.map((t) => [t.id, t]));
    const column = (side, agentId) => {
      const entries = data.diary.filter(
        (d) => d.side === side && (view.showReasoning || d.kind !== 'reasoning')
      );
      let last = null;
      const html = entries
        .map((d) => {
          const t = d.turnId ? turnNo[d.turnId] : null;
          const head =
            t && t.id !== last
              ? `<h3 style="margin-top:16px">Turn ${t.turnNo}${t.round ? `, round ${t.round}` : ''}</h3>`
              : !t && last !== 'end'
                ? '<h3 style="margin-top:16px">After the game</h3>'
                : '';
          last = t ? t.id : 'end';
          return head + diaryHtml(d, true);
        })
        .join('');
      return `<div class="panel paper ${sideClass(side)}-edge"><h2 class="${sideClass(side)}" style="margin-top:0">${esc(side)}: ${esc(agentNames[agentId] || 'open seat')}</h2>${html || '<div class="empty">Nothing written yet.</div>'}</div>`;
    };
    el.innerHTML = `
      <label class="check" style="margin-bottom:12px"><input type="checkbox" id="showr" ${view.showReasoning ? 'checked' : ''}> Show the models' native reasoning</label>
      <div class="diaries">${column('Allies', data.match.alliesAgentId)}${column('Axis', data.match.axisAgentId)}</div>`;
    el.querySelector('#showr').onchange = (e) => {
      view.showReasoning = e.target.checked;
      renderDiaries(el);
    };
  }

  function renderLog(el) {
    const turns = Object.fromEntries(data.turns.map((t) => [t.id, t]));
    const why = Object.fromEntries(
      data.diary.filter((d) => d.actionId).map((d) => [d.actionId, d.content])
    );
    el.innerHTML = data.actions.length
      ? `<div class="panel table-wrap"><table>
        <tr><th>#</th><th>Side</th><th>Turn</th><th>Action</th><th>Command</th><th>Result</th><th>Why</th></tr>
        ${data.actions
          .map(
            (a, i) => `<tr>
            <td>${i + 1}</td>
            <td class="${sideClass(a.side)}">${esc(a.side)}</td>
            <td>${turns[a.turnId]?.turnNo ?? ''}</td>
            <td>${esc(a.label || '')}${a.source === 'autopilot' ? ' <span class="badge st-error">autopilot</span>' : ''}${a.adjusted ? ` <span class="badge" title="${esc(a.adjusted)}">adjusted</span>` : ''}</td>
            <td class="mono">${esc(JSON.stringify(a.command))}</td>
            <td>${a.accepted ? `<span class="ok">ok</span>${a.events.length ? `<div class="hint">${a.events.map(esc).join('<br>')}</div>` : ''}` : '<span class="bad">refused</span>'}</td>
            <td>${esc(why[a.id] || '')}</td>
          </tr>`
          )
          .join('')}
      </table></div>`
      : '<div class="empty">No actions yet.</div>';
  }

  const reload = async () => {
    data = await api(`matches/${id}`);
    render();
  };
  render();
  refreshTimer = setInterval(async () => {
    if (!data.match.live && !['pending', 'joining', 'waiting', 'running'].includes(data.match.status)) return;
    const scroll = window.scrollY;
    try {
      const lastAction = data.actions.at(-1)?.id ?? 0;
      const lastDiary = data.diary.at(-1)?.id ?? 0;
      const fresh = await api(
        `matches/${id}?actionsAfter=${lastAction}&diaryAfter=${lastDiary}`
      );
      const changed =
        fresh.actions.length ||
        fresh.diary.length ||
        fresh.turns.length !== data.turns.length ||
        fresh.match.status !== data.match.status;
      data = {
        ...fresh,
        actions: data.actions.concat(fresh.actions),
        diary: data.diary.concat(fresh.diary),
      };
      if (!changed) return;
    } catch {
      return;
    }
    if (view.tab === 'replay' || view.tab === 'diaries' || view.tab === 'log') {
      render();
      window.scrollTo(0, scroll);
    }
  }, 3000);
}

// ── Players ─────────────────────────────────────────────────────────────

async function playersPage() {
  const [{ agents }, { providers }, { settings }] = await Promise.all([
    api('agents'),
    api('providers'),
    api('settings'),
  ]);
  const canCreate = Boolean(settings.gameAdminTokenHint);
  app.innerHTML = `
    <h1>Players</h1>
    <p class="muted">A player is one model on one provider, sitting in the game with its own game player key.</p>
    <div class="panel table-wrap">
      ${
        agents.length
          ? `<table><tr><th>Name</th><th>Model</th><th>Provider</th><th>Mode</th><th>Game key</th><th></th></tr>
        ${agents
          .map(
            (a) => `<tr>
            <td>${esc(a.name)}${a.enabled ? '' : ' <span class="badge st-stopped">disabled</span>'}</td>
            <td class="mono">${esc(a.model)}</td>
            <td>${esc(providers.find((p) => p.id === a.providerId)?.name || '')}</td>
            <td>${esc(a.toolMode)}</td>
            <td>${a.gamePlayerKeyHint ? `${esc(a.gamePlayerName || '')} <span class="mono muted">${esc(a.gamePlayerKeyHint)}</span>` : '<span class="bad">none</span>'}</td>
            <td class="row">
              <button class="secondary" data-edit="${a.id}">Edit</button>
              <button class="secondary" data-test="${a.id}">Test</button>
              ${!a.gamePlayerKeyHint && canCreate ? `<button class="secondary" data-gp="${a.id}">Create game player</button>` : ''}
            </td>
          </tr>`
          )
          .join('')}</table>`
          : '<div class="empty">No players yet.</div>'
      }
      <div id="testout"></div>
    </div>
    <div class="panel" id="editor"></div>`;

  const editor = document.getElementById('editor');
  const edit = (a) => {
    if (!providers.length) {
      editor.innerHTML = '<p class="empty">Add a provider first (Providers).</p>';
      return;
    }
    a = a || { toolMode: 'native', maxStepsPerTurn: 60, enabled: true, extraParams: {}, providerId: providers[0].id };
    editor.innerHTML = `
      <h3>${a.id ? `Edit ${esc(a.name)}` : 'New player'}</h3>
      <form class="stack" id="agentform">
        <div class="fields">
          <label>Name<input name="name" value="${esc(a.name || '')}" required></label>
          <label>Provider<select name="providerId">${providers.map((p) => `<option value="${p.id}" ${p.id === a.providerId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
          <label>Model<input name="model" list="models" value="${esc(a.model || '')}" required placeholder="e.g. gpt-5-mini, qwen3:14b"><datalist id="models"></datalist>
            <button type="button" class="link" id="loadmodels">Load the provider's models</button></label>
          <label>Tool mode<select name="toolMode">
            <option value="native" ${a.toolMode === 'native' ? 'selected' : ''}>native (function calling)</option>
            <option value="json" ${a.toolMode === 'json' ? 'selected' : ''}>json (for models without tools)</option></select></label>
          <label>Temperature<input name="temperature" type="number" step="0.1" min="0" max="2" value="${a.temperature ?? ''}" placeholder="provider default"></label>
          <label>Max tokens per answer<input name="maxTokens" type="number" min="1" value="${a.maxTokens ?? ''}" placeholder="provider default"></label>
          <label>Model calls per turn<input name="maxStepsPerTurn" type="number" min="1" max="500" value="${a.maxStepsPerTurn}"></label>
          <label>Game player key<input name="gamePlayerKey" type="password" placeholder="${a.gamePlayerKeyHint ? `kept (${esc(a.gamePlayerKeyHint)})` : 'bfp_…'}" autocomplete="off"></label>
        </div>
        <label>Extra request parameters (JSON, merged into every request)
          <textarea name="extraParams" class="mono" placeholder='{"reasoning_effort": "medium"}'>${esc(Object.keys(a.extraParams || {}).length ? JSON.stringify(a.extraParams, null, 2) : '')}</textarea></label>
        <label>Orders from the staff (persona or strategy, added to the system prompt)
          <textarea name="instructions" placeholder="e.g. You are a cautious commander: keep units in cover and only attack with the odds in your favour.">${esc(a.instructions || '')}</textarea></label>
        <label class="check"><input type="checkbox" name="enabled" ${a.enabled ? 'checked' : ''}> Enabled</label>
        <div class="row">
          <button>${a.id ? 'Save' : 'Add player'}</button>
          ${a.id ? '<button type="button" class="secondary" id="cancel">New player instead</button><button type="button" class="danger" id="del">Delete</button>' : ''}
        </div>
      </form>`;
    const form = document.getElementById('agentform');
    document.getElementById('loadmodels').onclick = (e) =>
      guarded(e.target, async () => {
        const { models } = await api(`providers/${form.providerId.value}/models`);
        document.getElementById('models').innerHTML = models.map((m) => `<option value="${esc(m)}">`).join('');
        toast(`${models.length} models; start typing in the Model field`);
      });
    form.onsubmit = (e) => {
      e.preventDefault();
      guarded(e.submitter, async () => {
        const body = formData(form);
        await api(a.id ? `agents/${a.id}` : 'agents', { method: a.id ? 'PUT' : 'POST', body });
        toast('Saved');
        route();
      });
    };
    if (a.id) {
      document.getElementById('cancel').onclick = () => edit(null);
      document.getElementById('del').onclick = (e) =>
        guarded(e.target, async () => {
          if (!confirm(`Delete ${a.name}? Its matches stay, without the player.`)) return;
          await api(`agents/${a.id}`, { method: 'DELETE' });
          route();
        });
    }
  };
  edit(null);
  for (const b of app.querySelectorAll('[data-edit]'))
    b.onclick = () => {
      edit(agents.find((a) => a.id === Number(b.dataset.edit)));
      editor.scrollIntoView({ behavior: 'smooth' });
    };
  for (const b of app.querySelectorAll('[data-gp]'))
    b.onclick = (e) =>
      guarded(e.target, async () => {
        await api(`agents/${b.dataset.gp}/game-player`, { method: 'POST', body: {} });
        toast('Player created on the game server');
        route();
      });
  for (const b of app.querySelectorAll('[data-test]'))
    b.onclick = (e) =>
      guarded(e.target, async () => {
        const out = document.getElementById('testout');
        out.innerHTML = '<p class="muted">Testing…</p>';
        const r = await api(`agents/${b.dataset.test}/test`, { method: 'POST' });
        out.innerHTML = `<h3 style="margin-top:12px">Test</h3>
          <p>Model: ${r.llm.ok ? `<span class="ok">answered</span> in ${(r.llm.latencyMs / 1000).toFixed(1)} s: “${esc(r.llm.answer)}”` : `<span class="bad">${esc(r.llm.error)}</span>`}</p>
          <p>Game: ${r.game.ok ? `<span class="ok">${esc(r.game.answer)}</span> · ${r.game.openGames} open games` : `<span class="bad">${esc(r.game.error || r.game.answer)}</span>`}</p>`;
      });
}

// ── Providers ───────────────────────────────────────────────────────────

const PRESETS = [
  ['Ollama (on this machine)', 'http://host.docker.internal:11434/v1'],
  ['Unsloth (on this machine)', 'http://host.docker.internal:8888/v1'],
];

async function providersPage() {
  const { providers } = await api('providers');
  app.innerHTML = `
    <h1>Providers</h1>
    <p class="muted">Any OpenAI-compatible chat completions endpoint.</p>
    <div class="panel table-wrap">
      ${
        providers.length
          ? `<table><tr><th>Name</th><th>Base URL</th><th>API key</th><th></th></tr>
        ${providers
          .map(
            (p) => `<tr><td>${esc(p.name)}</td><td class="mono">${esc(p.baseUrl)}</td>
            <td class="mono muted">${esc(p.apiKeyHint || 'none')}</td>
            <td class="row"><button class="secondary" data-edit="${p.id}">Edit</button><button class="secondary" data-models="${p.id}">List models</button></td></tr>`
          )
          .join('')}</table>`
          : '<div class="empty">No providers yet.</div>'
      }
      <div id="modelsout"></div>
    </div>
    <div class="panel" id="editor"></div>`;
  const editor = document.getElementById('editor');
  const edit = (p) => {
    p = p || { headers: {} };
    editor.innerHTML = `
      <h3>${p.id ? `Edit ${esc(p.name)}` : 'New provider'}</h3>
      <form class="stack" id="pform">
        ${p.id ? '' : `<div class="row">${PRESETS.map(([n, u], i) => `<button type="button" class="secondary" data-preset="${i}">${esc(n)}</button>`).join('')}</div>`}
        <div class="fields">
          <label>Name<input name="name" value="${esc(p.name || '')}" required></label>
          <label>Base URL<input name="baseUrl" value="${esc(p.baseUrl || '')}" required placeholder="https://api.openai.com/v1"></label>
          <label>API key<input name="apiKey" type="password" autocomplete="off" placeholder="${p.apiKeyHint ? `kept (${esc(p.apiKeyHint)})` : 'none for local servers'}"></label>
        </div>
        <label>Extra headers (JSON)<textarea name="headers" class="mono" placeholder='{"HTTP-Referer": "https://example.com"}'>${esc(Object.keys(p.headers || {}).length ? JSON.stringify(p.headers, null, 2) : '')}</textarea></label>
        <div class="row"><button>${p.id ? 'Save' : 'Add provider'}</button>
          ${p.id ? '<button type="button" class="secondary" id="cancel">New provider instead</button><button type="button" class="danger" id="del">Delete</button>' : ''}</div>
      </form>`;
    const form = document.getElementById('pform');
    for (const b of form.querySelectorAll('[data-preset]'))
      b.onclick = () => {
        const [n, u] = PRESETS[Number(b.dataset.preset)];
        form.name.value = n.replace(/ \(.*\)$/, '');
        form.baseUrl.value = u;
      };
    form.onsubmit = (e) => {
      e.preventDefault();
      guarded(e.submitter, async () => {
        await api(p.id ? `providers/${p.id}` : 'providers', { method: p.id ? 'PUT' : 'POST', body: formData(form) });
        toast('Saved');
        route();
      });
    };
    if (p.id) {
      document.getElementById('cancel').onclick = () => edit(null);
      document.getElementById('del').onclick = (e) =>
        guarded(e.target, async () => {
          if (!confirm(`Delete ${p.name}?`)) return;
          await api(`providers/${p.id}`, { method: 'DELETE' });
          route();
        });
    }
  };
  edit(null);
  for (const b of app.querySelectorAll('[data-edit]'))
    b.onclick = () => edit(providers.find((p) => p.id === Number(b.dataset.edit)));
  for (const b of app.querySelectorAll('[data-models]'))
    b.onclick = (e) =>
      guarded(e.target, async () => {
        const { models } = await api(`providers/${b.dataset.models}/models`);
        document.getElementById('modelsout').innerHTML = `<h3 style="margin-top:12px">${models.length} models</h3><pre>${esc(models.join('\n'))}</pre>`;
      });
}

// ── Settings ────────────────────────────────────────────────────────────

async function settingsPage() {
  const { settings: s } = await api('settings');
  app.innerHTML = `
    <h1>Settings</h1>
    <form class="stack" id="sform">
      <div class="panel">
        <h3>Game server</h3>
        <div class="fields">
          <label>MCP URL<input name="gameMcpUrl" value="${esc(s.gameMcpUrl)}" required></label>
          <label>Admin token<input name="gameAdminToken" type="password" autocomplete="off" placeholder="${s.gameAdminTokenHint ? `kept (${esc(s.gameAdminTokenHint)}); “-” removes it` : 'optional'}"></label>
        </div>
        <p class="hint">With the game server's admin token the harness can create players and games from a chosen scenario. Without it, it joins open games from the server's pool.</p>
        <div class="row"><button type="button" class="secondary" id="check">Check the connection</button><span id="checkout"></span></div>
      </div>
      <div class="panel">
        <h3>Play</h3>
        <div class="fields">
          <label>Model timeout (seconds)<input name="llmTimeoutSec" type="number" min="10" max="3600" value="${s.llmTimeoutSec}"></label>
          <label>Failures before the autopilot steps in<input name="maxTurnErrors" type="number" min="1" max="50" value="${s.maxTurnErrors}"></label>
          <label>Diary entries remembered each turn<input name="diaryMemory" type="number" min="0" max="100" value="${s.diaryMemory}"></label>
        </div>
        <label class="check"><input type="checkbox" name="reflection" ${s.reflection ? 'checked' : ''}> Players write a reflection when the game ends (default for new matches)</label>
      </div>
      <div><button>Save settings</button></div>
    </form>`;
  const form = document.getElementById('sform');
  form.onsubmit = (e) => {
    e.preventDefault();
    guarded(e.submitter, async () => {
      await api('settings', { method: 'PUT', body: formData(form) });
      toast('Saved');
      route();
    });
  };
  document.getElementById('check').onclick = (e) =>
    guarded(e.target, async () => {
      const r = await api('game/check', { method: 'POST' });
      document.getElementById('checkout').innerHTML =
        r.health && r.health.ok
          ? `<span class="ok">Online</span> <span class="muted mono">${esc(r.base)}</span>`
          : `<span class="bad">Not reachable: ${esc(r.health?.error || 'no answer')}</span>`;
    });
}

route();
