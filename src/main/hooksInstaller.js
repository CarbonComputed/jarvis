'use strict';

const fs = require('fs');
const path = require('path');

const { USER_HOOKS_FILE, USER_HOOKS_DIR } = require('../shared/paths');

const HOOK_SCRIPT_NAME = 'jarvis-notify.sh';
const HOOK_TAG = 'jarvis-notify';

// All Cursor agent-loop events Jarvis cares about. We register the same
// forwarder script for each, passing the event name as $1 so a single HTTP
// endpoint per event lets the HUD distinguish lifecycle phases (start of
// turn, tool use, thought block, completion, etc.).
//
// `preToolUse` is included so the HUD can show *which* tool is running the
// instant it starts, not only after it finishes (afterShellExecution, etc.).
// The script is a few ms (localhost HTTP + echo); Cursor fails open on
// timeout. stdout for preToolUse must be `{"permission":"allow"}`.
const FORWARDED_EVENTS = [
  'sessionStart',
  'beforeSubmitPrompt',
  'preToolUse',
  'afterAgentThought',
  'afterAgentResponse',
  'afterShellExecution',
  'afterMCPExecution',
  'afterFileEdit',
  'subagentStart',
  'subagentStop',
  'stop',
  'sessionEnd',
];

// `~/.cursor/hooks.json` resolves command paths relative to `~/.cursor/`, so
// `./hooks/<script>` works as the registered command.
function buildHookScript(port) {
  return `#!/bin/bash
# ${HOOK_TAG} -- forwards Cursor agent lifecycle events to the Jarvis HUD.
# Invoked as: jarvis-notify.sh <event-name>
# Hook JSON arrives on stdin; we stream it to curl (@-) so the shell never
# re-parses it (unlike input=$(cat) and "\$input", which break on large JSON).
set +e
EVENT="\${1:-unknown}"
PORT="\${JARVIS_HOOK_PORT:-${port}}"
curl -sS -m 2 -X POST "http://127.0.0.1:$PORT/hook/$EVENT" \\
  -H "Content-Type: application/json" \\
  --data-binary @- \\
  >/dev/null 2>&1 || true
if [ "$EVENT" = "preToolUse" ]; then
  echo '{"permission":"allow"}'
else
  echo '{}'
fi
exit 0
`;
}

function ensureHookFiles(port) {
  if (!fs.existsSync(USER_HOOKS_DIR)) {
    fs.mkdirSync(USER_HOOKS_DIR, { recursive: true });
  }
  const scriptPath = path.join(USER_HOOKS_DIR, HOOK_SCRIPT_NAME);
  fs.writeFileSync(scriptPath, buildHookScript(port), { mode: 0o755 });
  try {
    fs.chmodSync(scriptPath, 0o755);
  } catch (_) {}
  return scriptPath;
}

function readHooksJson() {
  if (!fs.existsSync(USER_HOOKS_FILE)) {
    return { version: 1, hooks: {} };
  }
  try {
    const raw = fs.readFileSync(USER_HOOKS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed.hooks) parsed.hooks = {};
    if (!parsed.version) parsed.version = 1;
    return parsed;
  } catch (_) {
    return { version: 1, hooks: {} };
  }
}

function writeHooksJson(obj) {
  fs.writeFileSync(USER_HOOKS_FILE, JSON.stringify(obj, null, 2));
}

// Strip every Jarvis-tagged entry across every event before re-adding the
// current set. Without this, switching ports or adding/removing events
// across upgrades would leave dead entries (or duplicates) behind.
function stripJarvisEntries(hooksJson) {
  for (const event of Object.keys(hooksJson.hooks || {})) {
    hooksJson.hooks[event] = (hooksJson.hooks[event] || []).filter(
      (h) => !(h && h.command && h.command.includes(HOOK_SCRIPT_NAME))
    );
    if (hooksJson.hooks[event].length === 0) delete hooksJson.hooks[event];
  }
}

function installHook(port) {
  const scriptPath = ensureHookFiles(port);
  const hooksJson = readHooksJson();
  stripJarvisEntries(hooksJson);

  const relativeCommand = `./hooks/${HOOK_SCRIPT_NAME}`;
  for (const event of FORWARDED_EVENTS) {
    if (!Array.isArray(hooksJson.hooks[event])) hooksJson.hooks[event] = [];
    hooksJson.hooks[event].push({ command: `${relativeCommand} ${event}` });
  }

  writeHooksJson(hooksJson);
  return { scriptPath, hooksFile: USER_HOOKS_FILE, events: FORWARDED_EVENTS.slice() };
}

function isInstalled() {
  if (!fs.existsSync(USER_HOOKS_FILE)) return false;
  const hooksJson = readHooksJson();
  // Treat the integration as "installed" if our forwarder is registered for
  // ANY event — `installHook` always re-registers the full set, so a partial
  // install only happens if a stale config is sitting on disk from an older
  // Jarvis build. Reporting installed=true triggers a re-install on launch
  // (via main.js's startup check) which heals the config.
  for (const event of Object.keys(hooksJson.hooks || {})) {
    const arr = hooksJson.hooks[event] || [];
    if (arr.some((h) => h && h.command && h.command.includes(HOOK_SCRIPT_NAME))) {
      return true;
    }
  }
  return false;
}

function uninstallHook() {
  if (!fs.existsSync(USER_HOOKS_FILE)) return;
  const hooksJson = readHooksJson();
  stripJarvisEntries(hooksJson);
  writeHooksJson(hooksJson);
}

module.exports = { installHook, uninstallHook, isInstalled, FORWARDED_EVENTS };
