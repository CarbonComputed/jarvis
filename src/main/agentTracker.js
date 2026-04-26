'use strict';

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const chokidar = require('chokidar');

const { CURSOR_PROJECTS_DIR } = require('../shared/paths');

// JSONL-based completion is a *fallback* heuristic. Cursor agents commonly
// emit text-only assistant entries mid-run ("Now I'll check..."), then pause
// 5–15s while the model reasons before issuing the next tool call, so a
// short idle window produces frequent FALSE completion events. The Cursor
// `Stop` hook (when installed) is the fast & accurate completion signal;
// this 45s timer is a safety net in case the hook is missed (cancelled run,
// hook script error, workspace mismatch). The renderer deduplicates so a
// hook-driven completion followed by the JSONL fallback within ~90s won't
// double-chime.
const IDLE_AFTER_MS = 45_000;
const ACTIVE_POLL_INTERVAL_MS = 750;
const ACTIVE_POLL_TTL_MS = 30_000;
const KNOWN_FILE_POLL_TTL_MS = 10 * 60 * 1000;

function tail(filePath, fromOffset, maxBytes = 256 * 1024) {
  return new Promise((resolve) => {
    fs.stat(filePath, (err, st) => {
      if (err) return resolve({ buffer: '', endOffset: fromOffset, size: 0, mtimeMs: 0 });
      const size = st.size;
      const mtimeMs = st.mtimeMs;
      if (size < fromOffset) {
        // File was truncated/rotated; restart from the beginning.
        fromOffset = 0;
      }
      const start = Math.max(fromOffset, Math.max(0, size - maxBytes));
      if (start >= size) return resolve({ buffer: '', endOffset: size, size, mtimeMs });
      const stream = fs.createReadStream(filePath, { start, end: size - 1, encoding: 'utf8' });
      let buf = '';
      stream.on('data', (chunk) => (buf += chunk));
      stream.on('end', () => resolve({ buffer: buf, endOffset: size, size, readStart: start, mtimeMs }));
      stream.on('error', () => resolve({ buffer: '', endOffset: size, size, readStart: start, mtimeMs }));
    });
  });
}

function parseLines(buffer) {
  const lines = buffer.split('\n').filter((l) => l.length > 0);
  const parsed = [];
  for (const line of lines) {
    try {
      parsed.push(JSON.parse(line));
    } catch (_) {
    }
  }
  return parsed;
}

function summarizeEntry(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const msg = entry.message;
  if (msg && Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part && part.type === 'text' && typeof part.text === 'string') {
        return part.text.replace(/\s+/g, ' ').trim();
      }
    }
  }
  if (typeof entry.text === 'string') return entry.text;
  return '';
}

function isToolUse(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const msg = entry.message;
  if (!msg || !Array.isArray(msg.content)) return false;
  return msg.content.some((p) => p && (p.type === 'tool_use' || p.type === 'tool_result'));
}

class AgentTracker extends EventEmitter {
  constructor() {
    super();
    this.watcher = null;
    this.fileState = new Map();
    this.idleTimers = new Map();
    this.activePollTimer = null;
    this.inFlight = new Set();
    this.knownFiles = new Map();
  }

  notifyKnownFiles(files) {
    const now = Date.now();
    const seen = new Set();
    for (const f of files || []) {
      if (typeof f !== 'string') continue;
      seen.add(f);
      const prev = this.knownFiles.get(f);
      this.knownFiles.set(f, { lastSeenAt: now, registeredAt: prev ? prev.registeredAt : now });
    }
    for (const k of [...this.knownFiles.keys()]) {
      if (!seen.has(k) && now - this.knownFiles.get(k).lastSeenAt > KNOWN_FILE_POLL_TTL_MS) {
        this.knownFiles.delete(k);
      }
    }
  }

  start() {
    if (this.watcher) return;
    const isMatch = (p) =>
      typeof p === 'string' &&
      p.endsWith('.jsonl') &&
      p.includes(`${path.sep}agent-transcripts${path.sep}`);

    // NOTE: do NOT enable `awaitWriteFinish`. Cursor streams JSONL output
    // continuously while an agent is running, so a stability window would
    // suppress every 'change' event until the agent stops writing — meaning
    // the HUD would only ever see the final completion, not in-flight
    // thinking/tool activity. We tail-parse with a partial-line buffer
    // below, so reading mid-write is safe.
    this.watcher = chokidar.watch(CURSOR_PROJECTS_DIR, {
      ignoreInitial: false,
      depth: 6,
      ignored: (entryPath, stats) => {
        if (!stats) return false;
        if (stats.isDirectory()) return false;
        return !isMatch(entryPath);
      },
    });
    this.watcher.on('add', (file) => isMatch(file) && this._onWrite(file, 'add'));
    this.watcher.on('change', (file) => isMatch(file) && this._onWrite(file, 'change'));
    this.watcher.on('unlink', (file) => {
      this.fileState.delete(file);
      const t = this.idleTimers.get(file);
      if (t) {
        clearTimeout(t);
        this.idleTimers.delete(file);
      }
    });

    // Belt-and-suspenders: macOS fsevents can coalesce rapid appends, so we
    // also poll any file we've seen activity on within the last ACTIVE_POLL_TTL_MS
    // and re-read if its size has grown. This guarantees status updates land
    // even if the watcher misses an event mid-stream.
    this.activePollTimer = setInterval(() => this._pollActiveFiles(), ACTIVE_POLL_INTERVAL_MS);
    if (this.activePollTimer.unref) this.activePollTimer.unref();
  }

  stop() {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
    if (this.activePollTimer) {
      clearInterval(this.activePollTimer);
      this.activePollTimer = null;
    }
    for (const t of this.idleTimers.values()) clearTimeout(t);
    this.idleTimers.clear();
    this.fileState.clear();
    this.inFlight.clear();
  }

  _pollActiveFiles() {
    const now = Date.now();
    const candidates = new Set();
    for (const [file, state] of this.fileState) {
      if (state.lastActivityAt && now - state.lastActivityAt <= ACTIVE_POLL_TTL_MS) {
        candidates.add(file);
      }
    }
    for (const file of this.knownFiles.keys()) candidates.add(file);

    for (const file of candidates) {
      const state = this.fileState.get(file);
      try {
        const st = fs.statSync(file);
        if (!state || st.size !== state.offset) {
          this._onWrite(file, 'poll');
        }
      } catch (_) {}
    }
  }

  async _onWrite(filePath, kind) {
    // Coalesce overlapping reads of the same file so we don't double-advance offsets.
    if (this.inFlight.has(filePath)) return;
    this.inFlight.add(filePath);
    try {
      await this._readAndEmit(filePath, kind);
    } finally {
      this.inFlight.delete(filePath);
    }
  }

  async _readAndEmit(filePath, kind) {
    const state = this.fileState.get(filePath) || {
      offset: 0,
      lastRole: null,
      initialized: false,
      partial: '',
    };

    // Resume reading from one byte past where we last stopped. `state.offset`
    // is "current size at last read"; the bytes belonging to the carried
    // partial line live at positions [offset - partial.length, offset).
    const { buffer, endOffset, size, readStart, mtimeMs } = await tail(filePath, state.offset);

    // If `tail` had to clamp to a window near EOF (file grew past maxBytes
    // since we last read), the gap means our carried partial no longer
    // connects to the new bytes. Drop it.
    const partial = readStart === state.offset ? state.partial || '' : '';

    if (!buffer && !partial) {
      this.fileState.set(filePath, { ...state, offset: endOffset, lastSize: size, mtimeMs });
      return;
    }

    const combined = partial + buffer;

    // Only treat data up to the last newline as committed; keep the trailing
    // partial line for the next read so we never lose a half-written entry.
    const lastNewline = combined.lastIndexOf('\n');
    let committed = '';
    let nextPartial = combined;
    if (lastNewline >= 0) {
      committed = combined.slice(0, lastNewline);
      nextPartial = combined.slice(lastNewline + 1);
    }

    const newEntries = committed ? parseLines(committed) : [];

    // Offset advances to the end of what we just read; the carried `partial`
    // accounts for any unterminated trailing line at that position.
    const nextOffset = endOffset;
    const advanced = nextOffset > state.offset;

    if (newEntries.length === 0) {
      this.fileState.set(filePath, {
        ...state,
        offset: nextOffset,
        partial: nextPartial,
        lastSize: size,
        mtimeMs,
        lastActivityAt: advanced ? Date.now() : state.lastActivityAt,
      });
      return;
    }

    const lastEntry = newEntries[newEntries.length - 1];
    const lastRole = lastEntry && lastEntry.role ? lastEntry.role : state.lastRole;
    const lastSummary = summarizeEntry(lastEntry) || state.lastSummary || '';
    const isTool = isToolUse(lastEntry);

    const initialized = state.initialized;
    this.fileState.set(filePath, {
      offset: nextOffset,
      lastRole,
      lastSummary,
      initialized: true,
      lastSize: size,
      mtimeMs,
      partial: nextPartial,
      lastActivityAt: Date.now(),
    });

    this.emit('activity', {
      file: filePath,
      kind,
      lastRole,
      lastSummary,
      isToolUse: isTool,
      isInitialScan: !initialized,
      // The transcript file's actual on-disk mtime at the moment we read it.
      // The renderer uses this (not its cached workspace data, which is up
      // to 5s stale) to decide whether the agent is currently in flight.
      mtimeMs,
    });

    const existingTimer = this.idleTimers.get(filePath);
    if (existingTimer) clearTimeout(existingTimer);

    // Schedule a long-delay JSONL-idle completion fallback. The renderer
    // dedupes against the faster hook-driven completion within ~90s, so it
    // only actually fires a chime when no hook event arrived.
    if (lastRole === 'assistant' && !isTool && initialized) {
      const timer = setTimeout(() => {
        this.idleTimers.delete(filePath);
        // Re-check the file size at fire time; if it has grown since we
        // scheduled the timer, the agent is still active and we should bail
        // instead of emitting a stale completion.
        try {
          const st = fs.statSync(filePath);
          const cur = this.fileState.get(filePath);
          if (cur && st.size !== cur.offset) {
            // File grew; let the next read cycle handle it.
            this._onWrite(filePath, 'idle-recheck');
            return;
          }
        } catch (_) {}
        this.emit('completed', {
          file: filePath,
          summary: lastSummary,
        });
      }, IDLE_AFTER_MS);
      this.idleTimers.set(filePath, timer);
    }
  }
}

module.exports = { AgentTracker };
