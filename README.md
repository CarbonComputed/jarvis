# Jarvis — HUD for your Cursor agents

A semi-transparent, always-on-top macOS HUD that:

- **Lists every Cursor workspace you have open** with smart labels derived from the repo names (no more "Untitled Workspace").
- **Shows live agent status per workspace** (idle / thinking / running tool / done) by tailing the JSONL transcripts Cursor writes under `~/.cursor/projects/`.
- **Plays a chime** the moment any agent completes, even if that workspace is on a different desktop.
- **Click any card to jump to that Cursor window.**
- **Always-listening voice control** — say "Jarvis, switch to chiplanner" and the HUD focuses that window. Wake word, sound and opacity are configurable.
- **Optional Cursor hooks integration** — Cursor itself notifies Jarvis the instant `stop` / `subagentStop` events fire, so completion detection is bulletproof regardless of file-watcher timing.

Built with Electron 33. macOS only (uses NSVisualEffectView vibrancy + AppleScript activation). No external services.

---

## Run it

```bash
npm install
npm start
```

That's it. The HUD will appear in the top-right corner of your primary display. A menu-bar (tray) icon also appears for quick toggles.

Global shortcut: **⌃ ⌥ J** to show/hide the HUD.

### First run

1. macOS will prompt for **Microphone access** the first time you toggle voice on. Grant it (System Settings → Privacy & Security → Microphone → Jarvis / Electron).
2. Open the **Settings** panel (gear icon) and click **Install** next to "Cursor hooks integration" if you want zero-latency completion notifications driven by Cursor itself.
3. Resize the HUD by dragging its bottom-right corner. Move it by dragging the title bar.

---

## How workspace labeling works

Cursor stores one folder per `~/Library/Application Support/Cursor/User/workspaceStorage/<hash>/workspace.json`. Jarvis:

- Reads each `workspace.json`.
- For single-folder workspaces, labels with the folder basename (e.g. `chiplanner`).
- For multi-root workspaces, follows the `workspace` reference into `~/Library/Application Support/Cursor/Workspaces/<id>/workspace.json` and joins all repo names (`smalltalk-ios + smalltalk-be + ImaginAgent`).
- Sorts by most recently touched (mtime of `state.vscdb`) so your active workspace is always on top.

---

## How agent completion detection works

Two parallel mechanisms (you can use either or both):

1. **File watcher** (default, no setup): A `chokidar` watcher follows every `agent-transcripts/**/*.jsonl` under `~/.cursor/projects/`. New JSONL lines are tail-parsed; if the last entry is an `assistant` message with no further tool use within 4 s, it counts as a completion.
2. **Cursor hooks** (optional, instant): Click **Install** in Settings and Jarvis writes:
   - `~/.cursor/hooks/jarvis-notify.sh` — POSTs the event JSON to `http://127.0.0.1:53117/hook/stop`.
   - Adds a `stop` and `subagentStop` entry to `~/.cursor/hooks.json`.
   Cursor reloads `hooks.json` automatically.

Either path triggers the HUD's chime + visual flash + (optional) spoken announcement.

---

## Voice commands

Voice runs **fully on-device** using Silero VAD (speech detection) + OpenAI Whisper-tiny.en (transcription) via ONNX Runtime. The first time you toggle voice on, Jarvis downloads the Whisper model (~150 MB, fp32) from HuggingFace and caches it via the browser Cache API; subsequent launches are offline.

> **Why fp32 and not a quantized variant?** The bundled ORT 1.26-dev has known issues with Whisper's q4 (`MatMulNBits` missing scale tensor) and fp16 (`SimplifiedLayerNormFusion` graph-utils crash) variants. fp32 is the only dtype that decodes cleanly. The model only downloads once.

> **Why not the browser's built-in speech API?** Chromium's `webkitSpeechRecognition` calls Google's speech servers using a key that ships with official Chrome. Electron strips that key, so it always errors with `network`. Local Whisper sidesteps this entirely.

When voice is on, Jarvis listens continuously. Say the wake word (default **"jarvis"**), pause briefly, then issue one of:

**Window control**
- `switch to <repo>` / `open <repo>` / `jump to <repo>` / `focus <repo>` — focuses the matching Cursor workspace.
- `list` / `status` — Jarvis speaks the workspaces it's tracking.
- `hide` — hides the HUD.
- `quiet` / `stop listening` — turns voice off.

**Dispatch a prompt to a Cursor agent in a specific repo**
- `tell <repo> to <prompt…>` — e.g. _"jarvis, tell chiplanner to refactor the toolbar to use icon buttons"_
- `in <repo>, <prompt…>` — e.g. _"jarvis, in jarvis, add a settings panel for chime sounds"_
- `<repo>: <prompt…>` — e.g. _"jarvis, smalltalk-ios: fix the crash when reopening a thread"_

Two dispatch modes (toggle in Settings; default **IDE**):

1. **IDE mode (default)** — Jarvis focuses the matching workspace's Cursor window, sends `Cmd+L` (open AI chat sidebar), pastes the prompt, and presses Enter. Full agent reasoning streams into Cursor's chat sidebar as if you'd typed it yourself. Requires **macOS Accessibility permission** for Jarvis (System Settings → Privacy & Security → Accessibility).
2. **Headless mode** — Spawns `cursor-agent --workspace <folder> --force --trust --print "<prompt>"` in the background. The HUD tracks activity (Thinking / Running tool) and chimes on completion, but the agent's reasoning lives only in the per-project JSONL transcript — it does **not** appear in the IDE chat sidebar (Cursor's chat sidebar only renders UI-initiated sessions; there is no programmatic way to bridge a local CLI session into it). Requires `cursor-agent` installed + `cursor-agent login`.

Per-command override: append _"in chat"_ to force IDE mode, or _"in background"_ to force headless. E.g. _"jarvis, tell chiplanner in background to run all tests"_.

> **Headless first-run requirement:** Jarvis uses the [`cursor-agent`](https://cursor.com/docs/cli/overview) CLI. If it isn't installed/logged-in, an amber banner appears in the HUD — click it to install (`https://cursor.com/cli`) or log in (login opens in Terminal.app so you can complete the browser auth flow).

Workspace matching is fuzzy: "chip planner" → `chiplanner`, "small talk back end" → `smalltalk-be`. Confidence threshold is 0.45.

**Status indicator** (next to the dot in the title bar):
- yellow `Loading voice engine…` / `Downloading model: NN%` — first-run model fetch
- green `Listening for "jarvis…"` — VAD is armed, no speech detected
- light-blue `● Hearing speech…` / `… transcribing` — VAD picked up audio, Whisper is running
- blue `✓ Yes?` — wake word detected, listening for the actual command (8 s window)

---

## Files / architecture

```
src/
  main/
    main.js               Electron main: window, tray, IPC, lifecycle
    discovery.js          Cursor workspace + agent enumeration
    agentTracker.js       JSONL tail watcher + completion detection
    focus.js              `cursor -r <folder>` + AppleScript activate + `cursor-agent` dispatch
    hookServer.js         Local HTTP listener for Cursor hook events
    hooksInstaller.js     Writes ~/.cursor/hooks.json + script
  preload/preload.js      contextBridge -> window.jarvis
  renderer/
    index.html            HUD layout
    renderer.js           State, cards, completion handling
    voice.js              VAD → Whisper → wake-word + command parsing
    transformers-loader.mjs   ESM bridge that exposes window.transformers
    voice-assets/         Silero VAD + ONNX runtime + bundled transformers.js (auto-generated)
    styles/hud.css        Glassmorphic dark UI
  shared/paths.js         Shared filesystem locations
assets/                   Tray icon (template image)
build/entitlements.mac.plist  Mic + AppleEvents entitlements
scripts/make-tray-icon.js Procedural PNG generator for the menu-bar icon
```

---

## Build a signed `.app` (optional)

```bash
npm run build
```

Outputs to `dist/`. Sign + notarize with your developer certificate via electron-builder env vars (`CSC_LINK`, `APPLE_ID`, etc.).

---

## Known limits / next ideas

- Dispatched agents run **headless** via `cursor-agent --print`. They don't surface in the IDE chat panel — but their transcripts land in the same per-project transcript directory, so the HUD shows their progress and you can resume them from the IDE with `cursor agent resume`.
- Workspace activation uses the Cursor CLI in `-r` mode, which focuses the existing window when the folder is already open. If the workspace isn't currently loaded, it opens it.
- Workspace discovery is based on Cursor's per-workspace storage hashes — closed workspaces still appear (they're real workspaces, not historical entries). Future filter: only show workspaces whose `state.vscdb` was touched in the last N days.
