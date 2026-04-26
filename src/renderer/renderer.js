'use strict';

const state = {
  workspaces: [],
  settings: {},
  hooks: { installed: false },
  // Per-transcript-file kind from JSONL tail-parsing. Used as the FALLBACK
  // signal for the very brief window before a hook fires (or when hooks are
  // disabled/uninstalled). Hook-driven status takes precedence in statusFor().
  agentStatus: new Map(),
  lastSummary: new Map(),
  lastCompletion: new Map(),
  pulseUntil: new Map(),
  // Per-workspace status driven by Cursor hooks. Shape:
  //   wsId -> { kind, ts, lastTool, lastCommand, conversationId, generationId }
  // `kind` is the same vocabulary as agentStatus ('thinking' | 'tool' | 'done'
  // | 'idle'). Hooks give us authoritative state without filesystem inference.
  wsHookStatus: new Map(),
  // workspace id -> last time we saw *agent* activity (hooks, transcript, completion, voice dispatch).
  // Sort is by agent use only — not focused/last-opened IDE window. Persisted across restarts.
  workspaceRecency: new Map(),
};

const els = {
  list: document.getElementById('workspace-list'),
  empty: document.getElementById('empty'),
  panel: document.getElementById('settings-panel'),
  voiceBar: document.getElementById('voice-bar'),
  voiceStatus: document.getElementById('voice-status'),
  voiceLabel: document.getElementById('voice-label'),
  voiceTranscript: document.getElementById('voice-transcript'),
  voiceDot: document.getElementById('voice-dot'),
  brandOrb: document.getElementById('brand-orb'),
  btnSettings: document.getElementById('btn-settings'),
  btnListen: document.getElementById('btn-listen'),
  btnHide: document.getElementById('btn-hide'),
  btnHooks: document.getElementById('btn-hooks'),
  btnQuit: document.getElementById('btn-quit'),
  hooksHint: document.getElementById('hooks-hint'),
  footerStatus: document.getElementById('footer-status'),
  footerCount: document.getElementById('footer-count'),
  cardTpl: document.getElementById('tmpl-card'),
};

function fmtAgo(ms) {
  if (!ms) return '';
  const diff = Math.max(0, Date.now() - ms);
  const s = Math.floor(diff / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// Two staleness windows govern when a status decays to 'idle':
//
//  - HOOK_STALE_MS: Cursor's hooks fire reliably while an agent loop runs
//    (sessionStart, preToolUse, postToolUse, afterAgentThought,
//    afterAgentResponse, etc., all in succession). If we haven't heard a peep
//    for this long, the agent has either finished without our `stop` hook
//    being delivered (rare) or is wedged. Fall back to idle so the card
//    doesn't show a misleading "Thinking" forever.
//
//  - JSONL_STALE_MS: The JSONL fallback is much less reliable — the tracker
//    scans existing transcripts at startup and reports their last-entry
//    kind, which is often "tool" for a long-since-finished run. We use the
//    file's actual mtime (carried in the activity event, not the cached
//    workspace data) to avoid misrepresenting stale transcripts as active.
const HOOK_STALE_MS = 90_000;
const JSONL_STALE_MS = 60_000;

function effectiveJsonlKind(file, kind) {
  if (kind !== 'thinking' && kind !== 'tool') return kind;
  const s = state.agentStatus.get(file);
  const mtime = s && s.mtimeMs;
  if (mtime && Date.now() - mtime > JSONL_STALE_MS) return 'idle';
  return kind;
}

function effectiveHookKind(wsId) {
  const h = state.wsHookStatus.get(wsId);
  if (!h) return null;
  if (h.kind === 'thinking' || h.kind === 'tool') {
    if (Date.now() - h.ts > HOOK_STALE_MS) return 'idle';
  }
  return h.kind;
}

function jsonlStatusForWorkspace(ws) {
  let bestStatus = 'idle';
  let bestPriority = 0;
  for (const a of ws.agents) {
    const s = state.agentStatus.get(a.file);
    if (!s) continue;
    const kind = effectiveJsonlKind(a.file, s.kind);
    const p = priority(kind);
    if (p > bestPriority) {
      bestPriority = p;
      bestStatus = kind;
    }
  }
  return bestStatus;
}

function statusFor(ws) {
  const hookKind = effectiveHookKind(ws.id);
  const jsonlKind = jsonlStatusForWorkspace(ws);
  // JSONL updates on every transcript append (fast). Hooks arrive a few ms
  // later and add labels (preToolUse, afterShellExecution, …). Merge so the
  // card shows Thinking/Tool as soon as the file moves, not only when hooks fire.
  const inFlight =
    hookKind === 'thinking' ||
    hookKind === 'tool' ||
    jsonlKind === 'thinking' ||
    jsonlKind === 'tool';

  // Done pulse, unless a new turn already started (transcript or hooks).
  if (state.pulseUntil.get(ws.id) && Date.now() < state.pulseUntil.get(ws.id)) {
    if (!inFlight) return 'done';
  }

  // Prefer hook state when it has an active or terminal signal — same priority
  // as JSONL for thinking/tool, but hook carries `lastTool` for the label.
  if (hookKind === 'thinking' || hookKind === 'tool' || hookKind === 'done') {
    return hookKind;
  }

  if (jsonlKind === 'thinking' || jsonlKind === 'tool' || jsonlKind === 'done') {
    return jsonlKind;
  }

  return 'idle';
}

function priority(kind) {
  switch (kind) {
    case 'thinking': return 4;
    case 'tool': return 3;
    case 'done': return 2;
    case 'idle':
    default: return 1;
  }
}

function statusLabel(kind, ws) {
  if (kind === 'tool' && ws) {
    const h = state.wsHookStatus.get(ws.id);
    if (h && h.lastTool) {
      // For shell we show the start of the command; other tools (Read, Grep, …)
      // come from preToolUse with human-readable `tool_name`.
      if (h.lastTool === 'Shell' && h.lastCommand) {
        const cmd = h.lastCommand.split('\n')[0].slice(0, 40);
        return `Shell: ${cmd}`;
      }
      return h.lastTool;
    }
  }
  switch (kind) {
    case 'thinking': return 'Thinking';
    case 'tool': return 'Running tool';
    case 'done': return 'Done';
    case 'idle':
    default: return 'Idle';
  }
}

const RECENCY_STORAGE_KEY = 'jarvisWorkspaceRecency';

function loadWorkspaceRecency() {
  try {
    const raw = localStorage.getItem(RECENCY_STORAGE_KEY);
    if (!raw) return;
    const o = JSON.parse(raw);
    if (o && typeof o === 'object') {
      for (const [k, v] of Object.entries(o)) {
        if (typeof v === 'number' && v > 0) state.workspaceRecency.set(k, v);
      }
    }
  } catch (_) {}
}

let recencySaveTimer = null;
function saveWorkspaceRecencyDebounced() {
  if (recencySaveTimer) clearTimeout(recencySaveTimer);
  recencySaveTimer = setTimeout(() => {
    recencySaveTimer = null;
    try {
      localStorage.setItem(RECENCY_STORAGE_KEY, JSON.stringify(Object.fromEntries(state.workspaceRecency)));
    } catch (_) {}
  }, 400);
}

function bumpWorkspaceRecency(wsId) {
  if (!wsId) return;
  state.workspaceRecency.set(wsId, Date.now());
  saveWorkspaceRecencyDebounced();
}

/** Max mtime of agent JSONL transcripts in this workspace (from discovery). Tracks last agent chat activity on disk. */
function lastAgentTranscriptMtime(ws) {
  let m = 0;
  for (const a of ws.agents || []) {
    if (a.mtimeMs && a.mtimeMs > m) m = a.mtimeMs;
  }
  return m;
}

function workspaceActivityScore(ws) {
  const fromSession = state.workspaceRecency.get(ws.id) || 0;
  return Math.max(fromSession, lastAgentTranscriptMtime(ws));
}

/** Most recent *agent* use first (not last focused window). */
function sortedWorkspaces() {
  return [...state.workspaces].sort((a, b) => workspaceActivityScore(b) - workspaceActivityScore(a));
}

function findWorkspaceForFolder(folderPath) {
  if (!folderPath) return null;
  return state.workspaces.find(
    (w) => w.folders && w.folders.some((f) => f === folderPath || folderPath.startsWith(f + '/'))
  );
}

function renderWorkspaces() {
  const all = sortedWorkspaces();

  if (!all.length) {
    els.empty.hidden = false;
    els.empty.textContent = 'No Cursor workspaces found yet.';
    [...els.list.querySelectorAll('.card')].forEach((n) => n.remove());
    els.footerCount.textContent = '';
    return;
  }
  els.empty.hidden = true;

  const seen = new Set();
  for (const ws of all) {
    seen.add(ws.id);
    let card = els.list.querySelector(`.card[data-id="${ws.id}"]`);
    if (!card) {
      const node = els.cardTpl.content.firstElementChild.cloneNode(true);
      node.dataset.id = ws.id;
      els.list.appendChild(node);
      card = node;
      bindCard(card, ws);
    }
    updateCard(card, ws);
  }

  for (const node of [...els.list.querySelectorAll('.card')]) {
    if (!seen.has(node.dataset.id)) node.remove();
  }

  // Keep DOM order aligned with recency sort (appendChild reorders existing nodes).
  for (const ws of all) {
    const card = els.list.querySelector(`.card[data-id="${ws.id}"]`);
    if (card) els.list.appendChild(card);
  }

  els.footerCount.textContent = `${all.length} workspace${all.length === 1 ? '' : 's'}`;
}

function showCardTapFeedback(_element) {
  // After re-sorting, :hover can jump to another row; suppress briefly (no animation).
  try {
    els.list.classList.add('reorder-hover-lock');
  } catch (_) {}
  window.setTimeout(() => {
    try {
      els.list.classList.remove('reorder-hover-lock');
    } catch (_) {}
  }, 300);
}

function bindCard(card, ws) {
  card.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    showCardTapFeedback(e.currentTarget);
    jumpTo(ws);
  });
  card.querySelector('.btn-pulse').addEventListener('click', (e) => {
    e.stopPropagation();
    acknowledgeWs(ws);
  });
}

function updateCard(card, ws) {
  card.querySelector('.card-label').textContent = ws.label;

  const folderEl = card.querySelector('.card-folder');
  if (ws.folders && ws.folders.length === 1) {
    folderEl.textContent = ws.primaryFolder.replace(/^\/Users\/[^/]+/, '~');
  } else if (ws.folders && ws.folders.length > 1) {
    folderEl.textContent = `${ws.folders.length} folders · multi-root`;
  } else {
    folderEl.textContent = '';
  }

  const kind = statusFor(ws);
  const dot = card.querySelector('.status-dot');
  dot.classList.remove('idle', 'thinking', 'tool', 'done');
  dot.classList.add(kind);
  card.querySelector('.status-text').textContent = statusLabel(kind, ws);

  // In-flight state is only shown in the status dot + label — no whole-card
  // highlight, or the “running” row (often sorted first) looks permanently
  // “selected” when you click another card.

  const meta = card.querySelector('.meta-agents');
  meta.textContent = `${ws.agents.length} agent${ws.agents.length === 1 ? '' : 's'}`;

  const last = card.querySelector('.meta-last');
  const lastTs = ws.agents[0]?.mtimeMs || ws.lastTouched;
  last.textContent = fmtAgo(lastTs);

  const summaryEl = card.querySelector('.card-summary');
  let summary = '';
  for (const a of ws.agents) {
    const s = state.lastSummary.get(a.file);
    if (s) {
      summary = s;
      break;
    }
  }
  summaryEl.textContent = summary;

  const pulse = state.pulseUntil.get(ws.id) || 0;
  card.querySelector('.btn-pulse').hidden = Date.now() >= pulse;
}

function jumpTo(ws) {
  if (!ws || !ws.primaryFolder) return;
  window.jarvis.focusWorkspace(ws.primaryFolder);
  state.pulseUntil.delete(ws.id);
  renderWorkspaces();
}

function acknowledgeWs(ws) {
  state.pulseUntil.delete(ws.id);
  clearCompletionCardGlow(ws.id);
  renderWorkspaces();
}

function findWorkspaceForFile(file) {
  for (const ws of state.workspaces) {
    for (const a of ws.agents) {
      if (a.file === file) return ws;
    }
  }
  for (const ws of state.workspaces) {
    if (ws.folders.some((f) => file.includes(f.replace(/\//g, '-')))) return ws;
  }
  return null;
}

function applySettingsToUi(s) {
  state.settings = s;
  refreshBanner();
  document.getElementById('set-alwaysOnTop').checked = !!s.alwaysOnTop;
  document.getElementById('set-playSound').checked = !!s.playSound;
  document.getElementById('set-voiceEnabled').checked = !!s.voiceEnabled;
  document.getElementById('set-voiceWakeWord').value = s.voiceWakeWord || 'jarvis';
  document.getElementById('set-soundVolume').value = s.soundVolume ?? 0.7;
  document.getElementById('set-opacity').value = s.opacity ?? 0.92;
  const dm = document.getElementById('set-voiceDispatchMode');
  if (dm) dm.value = s.voiceDispatchMode || 'ide';

  const badge = document.getElementById('voice-mode-badge');
  if (badge) {
    const mode = s.voiceDispatchMode || 'ide';
    badge.textContent = mode === 'ide' ? 'IDE' : 'HEADLESS';
    badge.classList.toggle('headless', mode === 'headless');
    badge.title = `Voice dispatch: ${mode === 'ide'
      ? 'IDE chat (Cmd+L → paste → Enter)'
      : 'Headless cursor-agent CLI'} — change in Settings`;
  }

  els.voiceBar.hidden = !s.voiceEnabled;
  els.btnListen.classList.toggle('active', !!s.voiceEnabled);
  els.brandOrb.classList.toggle('listening', !!s.voiceEnabled);

  if (window.JarvisVoice) window.JarvisVoice.applySettings(s);
}

function applyHooksStatus(h) {
  state.hooks = h || { installed: false };
  els.btnHooks.textContent = state.hooks.installed ? 'Uninstall' : 'Install';
}

async function refreshBanner() {
  const banner = document.getElementById('agent-cli-banner');
  if (!banner) return;
  const mode = state.settings.voiceDispatchMode || 'ide';
  const cli = state.agentCli || { installed: false, loggedIn: false };

  if (mode === 'ide') {
    let trusted = true;
    try {
      const r = await window.jarvis.checkAccessibility({ prompt: false });
      trusted = !!(r && r.trusted);
    } catch (_) {}
    if (!trusted) {
      banner.hidden = false;
      banner.textContent = 'IDE mode needs Accessibility permission for Jarvis. Click to open System Settings.';
      banner.dataset.action = 'accessibility';
    } else {
      banner.hidden = true;
      banner.textContent = '';
    }
    return;
  }

  if (!cli.installed) {
    banner.hidden = false;
    banner.textContent = 'cursor-agent CLI not installed — headless dispatch disabled. Click for instructions.';
    banner.dataset.action = 'install';
  } else if (!cli.loggedIn) {
    banner.hidden = false;
    banner.textContent = 'cursor-agent: not logged in — headless dispatch disabled. Click to log in.';
    banner.dataset.action = 'login';
  } else {
    banner.hidden = true;
    banner.textContent = '';
  }
}

function applyAgentCliStatus(s) {
  state.agentCli = s || { installed: false, loggedIn: false };
  refreshBanner();
}

function setFooter(text, ttlMs) {
  els.footerStatus.textContent = text;
  if (ttlMs) {
    setTimeout(() => {
      if (els.footerStatus.textContent === text) els.footerStatus.textContent = 'Ready';
    }, ttlMs);
  }
}

function playChime() {
  if (!state.settings.playSound) return;
  const vol = state.settings.soundVolume ?? 0.7;
  try {
    playSynthesizedChime(vol);
  } catch (_) {}
}

let audioCtx = null;
function playSynthesizedChime(volume) {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  const now = audioCtx.currentTime;
  const notes = [880, 1318.5, 1760];
  for (let i = 0; i < notes.length; i++) {
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = 'sine';
    o.frequency.value = notes[i];
    o.connect(g);
    g.connect(audioCtx.destination);
    const start = now + i * 0.085;
    g.gain.setValueAtTime(0, start);
    g.gain.linearRampToValueAtTime(volume * 0.35, start + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, start + 0.55);
    o.start(start);
    o.stop(start + 0.6);
  }
}

function handleActivity(evt) {
  let kind = 'idle';
  if (evt.lastRole === 'assistant') kind = evt.isToolUse ? 'tool' : 'thinking';
  else if (evt.lastRole === 'user') kind = 'idle';
  // Carry the file's actual mtime through; effectiveAgentKind reads it to
  // decide whether an in-flight kind is fresh or stale. Without this, the
  // staleness check would fall back to the cached workspace mtime (refreshed
  // every 5s) and could downgrade a brand-new activity event to "idle".
  state.agentStatus.set(evt.file, { kind, ts: Date.now(), mtimeMs: evt.mtimeMs || Date.now() });
  if (evt.lastSummary) state.lastSummary.set(evt.file, evt.lastSummary);

  // Any post-init activity — assistant streaming OR a fresh user query —
  // means the previous run's 60s "Done" pulse is no longer relevant for
  // this workspace. Without this, a card that just completed will remain
  // pinned to Done even after the user fires off a new prompt.
  if (!evt.isInitialScan) {
    const ws = findWorkspaceForFile(evt.file);
    if (ws) {
      bumpWorkspaceRecency(ws.id);
      if (state.pulseUntil.has(ws.id)) state.pulseUntil.delete(ws.id);
      clearCompletionCardGlow(ws.id);
      // A new user line starts a new turn; reset dedupe so the next
      // completion can chime (see isDuplicateCompletion).
      if (evt.lastRole === 'user') clearCompletionDedupeForWorkspace(ws.id);
    }
  }

  renderWorkspaces();
}

// Suppress duplicate chime if another completion already landed for
// this workspace within this window. Hooks fire fast and accurately; the
// 45s JSONL-idle fallback fires later as a safety net. Without this dedupe,
// every real completion would chime twice (once for each signal).
//
// `lastCompletion` is cleared when a *new* run starts (user message, session
// hooks) so the dedupe only applies to hook + JSONL for the *same* finish,
// not to back-to-back agent runs in the same workspace within 90s.
const COMPLETION_DEDUPE_MS = 90_000;

function isDuplicateCompletion(wsId) {
  if (!wsId) return false;
  const last = state.lastCompletion.get(wsId) || 0;
  return last > 0 && Date.now() - last < COMPLETION_DEDUPE_MS;
}

function clearCompletionDedupeForWorkspace(wsId) {
  if (wsId) state.lastCompletion.delete(wsId);
}

const completionGlowTimers = new Map();

function showCompletionCardGlow(wsId) {
  if (!wsId) return;
  const prev = completionGlowTimers.get(wsId);
  if (prev) clearTimeout(prev);
  const card = els.list.querySelector(`.card[data-id="${wsId}"]`);
  if (card) card.classList.add('completion-glow');
  const t = setTimeout(() => {
    completionGlowTimers.delete(wsId);
    const c = els.list.querySelector(`.card[data-id="${wsId}"]`);
    if (c) c.classList.remove('completion-glow');
  }, 20_000);
  completionGlowTimers.set(wsId, t);
}

function clearCompletionCardGlow(wsId) {
  if (!wsId) return;
  const prev = completionGlowTimers.get(wsId);
  if (prev) {
    clearTimeout(prev);
    completionGlowTimers.delete(wsId);
  }
  const card = els.list.querySelector(`.card[data-id="${wsId}"]`);
  if (card) card.classList.remove('completion-glow');
}

function applyCompletionUi(ws, label, fileToMark) {
  if (fileToMark) state.agentStatus.set(fileToMark, { kind: 'done', ts: Date.now() });
  if (ws) {
    bumpWorkspaceRecency(ws.id);
    state.lastCompletion.set(ws.id, Date.now());
    state.pulseUntil.set(ws.id, Date.now() + 60_000);
    setFooter(`✓ ${ws.label} agent finished${label ? ' ' + label : ''}`, 4000);
    queueMicrotask(() => showCompletionCardGlow(ws.id));
  } else {
    setFooter(`✓ Agent completed${label ? ' ' + label : ''}`, 3000);
  }
  playChime();
  if (window.JarvisVoice && state.settings.voiceEnabled) {
    window.JarvisVoice.announceCompletion(ws ? ws.label : 'an agent');
  }
}

function handleCompletion(file, summary, source) {
  const ws = findWorkspaceForFile(file);
  if (summary) state.lastSummary.set(file, summary);

  // Always reflect the per-file 'done' state so the workspace status stops
  // showing thinking/tool — but skip the chime/glow if a hook already
  // signaled this same completion moments ago.
  state.agentStatus.set(file, { kind: 'done', ts: Date.now() });
  if (isDuplicateCompletion(ws ? ws.id : null)) {
    renderWorkspaces();
    return;
  }
  applyCompletionUi(ws, source === 'tail' ? '' : `(${source})`, file);
  renderWorkspaces();
}

// Resolve which workspace card a hook event belongs to. Cursor includes
// `workspace_roots` (array) on every hook payload; some hooks also carry
// `cwd`. We match a workspace if any of its folders prefix-matches one of
// these. Falls back to null if we can't identify it (e.g., the user has
// Cursor open on a folder we haven't discovered yet).
function findWorkspaceForHook(payload) {
  if (!payload) return null;
  const candidates = [];
  if (Array.isArray(payload.workspace_roots)) candidates.push(...payload.workspace_roots);
  if (payload.cwd) candidates.push(payload.cwd);
  if (payload.workspace && payload.workspace.path) candidates.push(payload.workspace.path);
  if (!candidates.length) return null;

  for (const ws of state.workspaces) {
    for (const root of candidates) {
      if (!root) continue;
      if (ws.folders.some((f) => f === root || root.startsWith(f + '/') || f.startsWith(root + '/'))) {
        return ws;
      }
    }
  }
  return null;
}

function setWsHookStatus(wsId, patch) {
  const prev = state.wsHookStatus.get(wsId) || {};
  state.wsHookStatus.set(wsId, { ...prev, ...patch, ts: Date.now() });
}

// Cursor agent lifecycle hook router. Each event maps to a status transition
// on the owning workspace card. See https://cursor.com/docs/hooks for the
// full event catalog and payload shapes.
function handleHookEvent(envelope) {
  if (!envelope || !envelope.event) return;
  const { event, payload } = envelope;
  const ws = findWorkspaceForHook(payload);
  const wsId = ws ? ws.id : null;
  if (wsId) bumpWorkspaceRecency(wsId);

  switch (event) {
    case 'sessionStart':
    case 'beforeSubmitPrompt':
      // User just started/sent a turn — clear any leftover Done pulse so
      // this run's status takes over immediately, then mark thinking.
      if (wsId) {
        state.pulseUntil.delete(wsId);
        clearCompletionDedupeForWorkspace(wsId);
        clearCompletionCardGlow(wsId);
        setWsHookStatus(wsId, { kind: 'thinking', lastTool: null, lastCommand: null });
      }
      break;

    case 'preToolUse': {
      // Fires the moment a tool is invoked — fastest way to show "Read",
      // "Shell", etc. (before the slow "after*" hooks). stdout from the
      // forwarder must be { permission: allow }.
      if (!wsId) break;
      const toolName = (payload && payload.tool_name) || 'Tool';
      let lastCommand = null;
      if (payload && payload.tool_input && typeof payload.tool_input === 'object') {
        if (typeof payload.tool_input.command === 'string') {
          lastCommand = payload.tool_input.command;
        }
      }
      setWsHookStatus(wsId, {
        kind: 'tool',
        lastTool: toolName,
        lastCommand: toolName === 'Shell' ? lastCommand : null,
      });
      break;
    }

    case 'afterAgentThought':
    case 'afterAgentResponse':
      if (wsId) setWsHookStatus(wsId, { kind: 'thinking' });
      break;

    case 'afterShellExecution':
      if (wsId) {
        setWsHookStatus(wsId, {
          kind: 'thinking',
          lastTool: 'Shell',
          lastCommand: payload && payload.command ? payload.command : null,
        });
      }
      break;

    case 'afterMCPExecution':
      if (wsId) {
        setWsHookStatus(wsId, {
          kind: 'thinking',
          lastTool: payload && payload.tool_name ? `MCP:${payload.tool_name}` : 'MCP',
          lastCommand: null,
        });
      }
      break;

    case 'afterFileEdit':
      if (wsId) {
        const file = payload && payload.file_path ? payload.file_path.split('/').pop() : null;
        setWsHookStatus(wsId, {
          kind: 'thinking',
          lastTool: file ? `Edit ${file}` : 'Edit',
          lastCommand: null,
        });
      }
      break;

    case 'subagentStart':
      if (wsId) {
        setWsHookStatus(wsId, {
          kind: 'tool',
          lastTool: payload && payload.subagent_type ? `Task:${payload.subagent_type}` : 'Task',
          lastCommand: null,
        });
      }
      break;

    case 'subagentStop':
      // Subagent finishing doesn't end the parent turn; mark the parent as
      // thinking again so the card doesn't false-positive into "Done".
      if (wsId) setWsHookStatus(wsId, { kind: 'thinking' });
      break;

    case 'stop': {
      // Authoritative end of the agent loop. Mark done, chime, static green glow.
      const summary = payload && (payload.last_message || payload.summary || '');
      const fileToMark = ws && ws.agents[0] ? ws.agents[0].file : null;
      if (fileToMark && summary) state.lastSummary.set(fileToMark, summary);
      if (wsId) setWsHookStatus(wsId, { kind: 'done', lastTool: null, lastCommand: null });

      // Status was 'aborted' or 'error'? Still mark done so the card stops
      // showing in-flight state, but skip the chime — the user already knows.
      const status = payload && payload.status;
      const isCleanCompletion = !status || status === 'completed';

      if (isDuplicateCompletion(wsId)) {
        renderWorkspaces();
        return;
      }
      if (isCleanCompletion) {
        applyCompletionUi(ws, '', fileToMark);
      } else if (ws) {
        // Aborted/errored — visually mark done (no chime, no completion glow) and let
        // the user dismiss the card themselves.
        state.lastCompletion.set(ws.id, Date.now());
        setFooter(`✗ ${ws.label} agent ${status}`, 4000);
      }
      break;
    }

    case 'sessionEnd':
      // Session truly ended. If the most recent hook status is still 'thinking'
      // or 'tool' (no `stop` was delivered), treat as idle.
      if (wsId) {
        const cur = state.wsHookStatus.get(wsId);
        if (cur && (cur.kind === 'thinking' || cur.kind === 'tool')) {
          setWsHookStatus(wsId, { kind: 'idle', lastTool: null, lastCommand: null });
        }
      }
      break;

    default:
      break;
  }

  renderWorkspaces();
}

function bindUi() {
  els.btnSettings.addEventListener('click', () => {
    els.panel.hidden = !els.panel.hidden;
  });
  els.btnHide.addEventListener('click', () => window.jarvis.hide());
  els.btnListen.addEventListener('click', async () => {
    const next = !state.settings.voiceEnabled;
    await window.jarvis.setSetting('voiceEnabled', next);
  });

  document.getElementById('set-alwaysOnTop').addEventListener('change', (e) =>
    window.jarvis.setSetting('alwaysOnTop', e.target.checked)
  );
  document.getElementById('set-playSound').addEventListener('change', (e) =>
    window.jarvis.setSetting('playSound', e.target.checked)
  );
  document.getElementById('set-voiceEnabled').addEventListener('change', (e) =>
    window.jarvis.setSetting('voiceEnabled', e.target.checked)
  );
  document.getElementById('set-voiceWakeWord').addEventListener('change', (e) =>
    window.jarvis.setSetting('voiceWakeWord', e.target.value.trim().toLowerCase() || 'jarvis')
  );
  document.getElementById('set-soundVolume').addEventListener('input', (e) =>
    window.jarvis.setSetting('soundVolume', parseFloat(e.target.value))
  );
  document.getElementById('set-opacity').addEventListener('input', (e) =>
    window.jarvis.setSetting('opacity', parseFloat(e.target.value))
  );
  const dm = document.getElementById('set-voiceDispatchMode');
  if (dm) {
    dm.addEventListener('change', async (e) => {
      const v = e.target.value === 'ide' ? 'ide' : 'headless';
      await window.jarvis.setSetting('voiceDispatchMode', v);
      if (v === 'ide') {
        const r = await window.jarvis.checkAccessibility({ prompt: true });
        if (!r.trusted) {
          setFooter('Grant Accessibility access to Jarvis (System Settings → Privacy & Security → Accessibility), then retry.', 10000);
        }
      }
    });
  }

  els.btnHooks.addEventListener('click', async () => {
    if (state.hooks.installed) {
      await window.jarvis.uninstallHooks();
    } else {
      await window.jarvis.installHooks();
    }
  });

  els.btnQuit.addEventListener('click', () => window.jarvis.quit());

  const banner = document.getElementById('agent-cli-banner');
  if (banner) {
    banner.addEventListener('click', async () => {
      const action = banner.dataset.action;
      try {
        if (action === 'login') {
          banner.textContent = 'Opening cursor-agent login in Terminal…';
          const r = await window.jarvis.agentCliLogin();
          if (!r || !r.ok) {
            banner.textContent = `Login launch failed: ${(r && r.error) || 'unknown'} — try running "cursor-agent login" manually in Terminal.`;
          } else {
            setFooter('Complete the login in the Terminal window that just opened.', 8000);
          }
        } else if (action === 'install') {
          await window.jarvis.openExternal('https://cursor.com/cli');
        } else if (action === 'accessibility') {
          await window.jarvis.checkAccessibility({ prompt: true });
          await window.jarvis.openAccessibilitySettings();
          setFooter('In Privacy & Security → Accessibility, enable the Jarvis (or Electron) entry, then re-toggle voice.', 12000);
          setTimeout(refreshBanner, 1500);
        }
      } catch (e) {
        banner.textContent = `Action failed: ${e && e.message ? e.message : e}`;
      }
    });
  }
}

async function bootstrap() {
  bindUi();
  loadWorkspaceRecency();

  const initial = await window.jarvis.getState();
  state.workspaces = initial.workspaces || [];
  applySettingsToUi(initial.settings || {});
  applyHooksStatus(initial.hooks || { installed: false });
  renderWorkspaces();

  window.jarvis.onWorkspaces((wss) => {
    state.workspaces = wss || [];
    renderWorkspaces();
  });

  window.jarvis.onSettings((s) => applySettingsToUi(s));
  window.jarvis.onHooksStatus((h) => applyHooksStatus(h));

  window.jarvis.onActivity((evt) => handleActivity(evt));
  window.jarvis.onCompleted((evt) => handleCompletion(evt.file, evt.summary, 'tail'));
  if (window.jarvis.onHookEvent) {
    window.jarvis.onHookEvent((envelope) => handleHookEvent(envelope));
  }
  window.jarvis.onAgentDispatched((evt) => {
    if (evt.folder) {
      const w = findWorkspaceForFolder(evt.folder);
      if (w) bumpWorkspaceRecency(w.id);
    }
    if (evt.ok) {
      const folder = (evt.folder || '').split('/').pop();
      setFooter(`→ Sent to ${folder}: "${(evt.prompt || '').slice(0, 80)}"`, 6000);
    } else {
      setFooter(`✗ Dispatch failed: ${evt.error || 'unknown'}`, 12000);
      if (evt.needsAccessibility) {
        refreshBanner();
        setTimeout(async () => {
          await window.jarvis.openAccessibilitySettings();
        }, 200);
      }
    }
  });

  window.jarvis.onAgentCliStatus((s) => applyAgentCliStatus(s));
  window.jarvis.agentCliStatus().then((s) => applyAgentCliStatus(s));

  if (window.jarvis.onDiagnostic) {
    window.jarvis.onDiagnostic((d) => {
      const oneLine = (d.message || '').replace(/\s+/g, ' ').trim();
      setFooter(`Diagnostic — ${oneLine}`, 30000);
      console.log('[diagnostic]', d);
    });
  }

  setInterval(renderWorkspaces, 10_000);
}

window.JarvisRenderer = {
  state,
  jumpTo,
  getWorkspaces: () => sortedWorkspaces(),
  setFooter,
};

document.addEventListener('DOMContentLoaded', bootstrap);
