'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { clipboard, systemPreferences } = require('electron');
const { CURSOR_CLI } = require('../shared/paths');

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function runOsascript(script) {
  return new Promise((resolve) => {
    const args = [];
    const lines = script.split('\n');
    for (const ln of lines) {
      args.push('-e', ln);
    }
    const child = spawn('osascript', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (err) => resolve({ ok: false, error: err.message }));
    child.on('exit', (code) => {
      const trimmedOut = stdout.trim();
      const trimmedErr = stderr.trim();
      if (code === 0) resolve({ ok: true, out: trimmedOut, err: trimmedErr });
      else resolve({
        ok: false,
        error: trimmedErr || `osascript exited ${code}`,
        out: trimmedOut,
        code,
      });
    });
  });
}

function listCursorProcesses() {
  return runOsascript([
    'tell application "System Events"',
    '  set nameList to name of every application process whose name contains "Cursor"',
    '  set bundleList to bundle identifier of every application process whose name contains "Cursor"',
    '  return (nameList as string) & " | " & (bundleList as string)',
    'end tell',
  ].join('\n'));
}

function isAccessibilityTrusted({ prompt = false } = {}) {
  try {
    if (typeof systemPreferences.isTrustedAccessibilityClient === 'function') {
      return systemPreferences.isTrustedAccessibilityClient(!!prompt);
    }
  } catch (_) {}
  return true;
}

function focusWorkspace(folderPath) {
  return new Promise((resolve) => {
    if (!folderPath) return resolve({ ok: false, error: 'no folder' });

    const args = ['-r', folderPath];
    const cli = fs.existsSync(CURSOR_CLI) ? CURSOR_CLI : 'cursor';
    const child = spawn(cli, args, { detached: true, stdio: 'ignore' });
    child.on('error', (err) => {
      const fallback = spawn('open', ['-a', 'Cursor', folderPath], {
        detached: true,
        stdio: 'ignore',
      });
      fallback.on('error', (e2) => resolve({ ok: false, error: e2.message }));
      fallback.on('spawn', () => {
        fallback.unref();
        resolve({ ok: true, via: 'open' });
      });
    });
    child.on('spawn', () => {
      child.unref();
      resolve({ ok: true, via: 'cursor-cli' });
    });
  });
}

function activateCursorApp() {
  return new Promise((resolve) => {
    const child = spawn('osascript', ['-e', 'tell application "Cursor" to activate'], {
      stdio: 'ignore',
    });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}

function findCursorAgentBin() {
  const candidates = [
    path.join(os.homedir(), '.local', 'bin', 'cursor-agent'),
    path.join(os.homedir(), '.cursor', 'bin', 'cursor-agent'),
    '/usr/local/bin/cursor-agent',
    '/opt/homebrew/bin/cursor-agent',
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch (_) {}
  }
  return null;
}

function buildAgentEnv() {
  const extraPath = [
    path.join(os.homedir(), '.local', 'bin'),
    path.join(os.homedir(), '.cursor', 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/usr/bin',
    '/bin',
  ].join(':');
  return {
    ...process.env,
    PATH: `${extraPath}:${process.env.PATH || ''}`,
    HOME: os.homedir(),
  };
}

function sendToAgent(folderPath, prompt, opts = {}) {
  return new Promise((resolve) => {
    if (!folderPath) return resolve({ ok: false, error: 'no folder' });
    if (!prompt || !prompt.trim()) return resolve({ ok: false, error: 'empty prompt' });

    const text = prompt.trim();

    const direct = findCursorAgentBin();
    let bin;
    let args;
    if (direct) {
      bin = direct;
      args = ['--workspace', folderPath, '--force', '--trust'];
    } else {
      const cli = fs.existsSync(CURSOR_CLI) ? CURSOR_CLI : 'cursor';
      bin = cli;
      args = ['agent', '--workspace', folderPath, '--force', '--trust'];
    }

    if (opts.print !== false) args.push('--print');
    if (opts.model) args.push('--model', opts.model);
    if (opts.mode) args.push('--mode', opts.mode);

    args.push(text);

    const child = spawn(bin, args, {
      cwd: folderPath,
      detached: true,
      stdio: 'ignore',
      env: buildAgentEnv(),
    });
    child.on('error', (err) => resolve({ ok: false, error: err.message, bin, args }));
    child.on('spawn', () => {
      child.unref();
      resolve({ ok: true, via: direct ? 'cursor-agent' : 'cursor-cli', bin, pid: child.pid });
    });
  });
}

function checkAgentLogin() {
  return new Promise((resolve) => {
    const direct = findCursorAgentBin();
    const bin = direct || (fs.existsSync(CURSOR_CLI) ? CURSOR_CLI : 'cursor');
    const args = direct ? ['status'] : ['agent', 'status'];
    const child = spawn(bin, args, { env: buildAgentEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (out += d.toString()));
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      resolve({ installed: !!direct || fs.existsSync(CURSOR_CLI), loggedIn: false, error: 'timeout' });
    }, 5000);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ installed: false, loggedIn: false, error: err.message });
    });
    child.on('exit', () => {
      clearTimeout(timer);
      const installed = !!direct || fs.existsSync(CURSOR_CLI);
      const text = out.toLowerCase();
      const loggedIn = !text.includes('not logged in') && !text.includes('not authenticated');
      resolve({ installed, loggedIn, raw: out.trim().slice(0, 400) });
    });
  });
}

function loginAgent() {
  return new Promise((resolve) => {
    try {
      const direct = findCursorAgentBin();
      const cmd = direct ? `"${direct}" login` : 'cursor agent login';
      const scriptPath = path.join(os.tmpdir(), 'jarvis-cursor-agent-login.command');
      const body =
        '#!/bin/zsh\n' +
        'echo "Logging in to cursor-agent…"\n' +
        'echo "(close this window when done)"\n' +
        'echo\n' +
        `${cmd}\n` +
        'echo\n' +
        'echo "Done. You can close this window."\n';
      fs.writeFileSync(scriptPath, body, { mode: 0o755 });
      const child = spawn('open', ['-a', 'Terminal', scriptPath], { stdio: 'ignore' });
      child.on('error', (err) => resolve({ ok: false, error: `open failed: ${err.message}` }));
      child.on('exit', (code) => {
        if (code === 0) resolve({ ok: true, scriptPath });
        else resolve({ ok: false, error: `open exited ${code}` });
      });
    } catch (e) {
      resolve({ ok: false, error: e.message });
    }
  });
}

function escapeAppleScriptString(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

const FRONTMOST_HEAD = [
  'tell application "Cursor" to activate',
  'delay 0.4',
  'tell application "System Events"',
  '  set procs to (every application process whose name is "Cursor")',
  '  if (count of procs) is 0 then',
  '    set procs to (every application process whose bundle identifier contains "todesktop")',
  '  end if',
  '  if (count of procs) is 0 then',
  '    error "No Cursor application process found via System Events."',
  '  end if',
  '  set proc to item 1 of procs',
  '  set frontmost of proc to true',
  '  delay 0.2',
];

function classifyAccessibilityError(err) {
  return /not allowed assistive access|1002|-1719|osascript is not allowed|not authorized/i.test(
    err || '',
  );
}

async function waitForCursorFrontmost(timeoutMs = 2500) {
  const start = Date.now();
  const checkScript = [
    'tell application "System Events"',
    '  set procs to (every application process whose name is "Cursor")',
    '  if (count of procs) is 0 then return "no-proc"',
    '  set proc to item 1 of procs',
    '  if frontmost of proc then',
    '    return "yes"',
    '  else',
    '    set frontmost of proc to true',
    '    return "set"',
    '  end if',
    'end tell',
  ].join('\n');
  let last = null;
  while (Date.now() - start < timeoutMs) {
    const r = await runOsascript(checkScript);
    last = r;
    if (r.ok && r.out === 'yes') return { ok: true, attempts: Math.floor((Date.now() - start) / 100) };
    await delay(120);
  }
  return { ok: false, error: last && last.error ? last.error : 'timeout waiting for Cursor frontmost', last };
}

async function sendToAgentViaIDE(folderPath, prompt, opts = {}) {
  if (!folderPath) return { ok: false, error: 'no folder' };
  const text = (prompt || '').trim();
  if (!text) return { ok: false, error: 'empty prompt' };

  if (!isAccessibilityTrusted({ prompt: true })) {
    return {
      ok: false,
      error:
        'Accessibility permission required. Grant Jarvis (or Electron) access in System Settings → Privacy & Security → Accessibility, then retry.',
      needsAccessibility: true,
    };
  }

  const focus = await focusWorkspace(folderPath);
  if (!focus.ok) return { ok: false, error: `focus failed: ${focus.error || 'unknown'}` };
  await activateCursorApp();
  await delay(opts.warmupMs || 900);

  // Wait until Cursor is actually the frontmost app (the `cursor -r` CLI can
  // race against keystroke injection because focus is in transit). This is
  // the missing ingredient that made Cmd+L work in the diagnostic (no CLI
  // call before it) but fail in the real dispatch.
  const frontRes = await waitForCursorFrontmost(opts.frontmostTimeoutMs || 2500);
  if (!frontRes.ok) {
    return {
      ok: false,
      error: `Cursor never became frontmost (${frontRes.error}). Is the Cursor window minimized or on a different Space?`,
      step: 'frontmost',
    };
  }
  await delay(150);

  // Strategy: type the text directly via System Events instead of using the
  // clipboard. macOS occasionally blocks synthesized paste (Cmd+V) into custom
  // input widgets, and Cursor's chat composer falls into that bucket. Direct
  // keystroke is slower for long prompts but unambiguously delivers the text.
  // We still seed the clipboard as a safety net for very long prompts and so
  // the user can retry with Cmd+V if needed.
  try {
    clipboard.writeText(text);
  } catch (_) {}

  // Step 1: open chat. Strategy in priority order:
  //   1. Command Palette → "New Chat" — always opens a fresh chat with input
  //      focused, regardless of current sidebar state. Non-toggling.
  //   2. Click an "Open Chat" / "New Chat" / etc. menu item via AppleScript.
  //   3. Fall back to Cmd+L (which toggles — only correct if sidebar is closed).
  // Cursor's Cmd+L is a toggle, so naive Cmd+L closes the sidebar when it was
  // already open and our keystrokes get swallowed by the editor. The palette
  // path avoids that entirely.
  let openVia = 'palette';
  const paletteRes = await openChatViaCommandPalette('New Chat');
  if (!paletteRes.ok) {
    console.log('[focus] palette open failed, trying menu fallback:', paletteRes.error);
    const menuRes = await clickCursorChatMenu();
    if (!menuRes.ok || !menuRes.out || menuRes.out === 'no-match' || menuRes.out === 'no-menu-bar') {
      console.log('[focus] menu-click for chat failed/missing, falling back to Cmd+L. menuRes=', menuRes);
      openVia = 'cmd-l';
      const openChatScript = [
        ...FRONTMOST_HEAD,
        '  keystroke "l" using {command down}',
        'end tell',
        'return "ok"',
      ].join('\n');
      let openRes = await runOsascript(openChatScript);
      if (!openRes.ok && !classifyAccessibilityError(openRes.error)) {
        console.log('[focus] open-chat first attempt failed, retrying:', openRes.error);
        await delay(400);
        openRes = await runOsascript(openChatScript);
      }
      if (!openRes.ok) {
        if (classifyAccessibilityError(openRes.error)) {
          isAccessibilityTrusted({ prompt: true });
          return {
            ok: false,
            error:
              'macOS denied keystroke injection. Enable Jarvis (or Electron) under System Settings → Privacy & Security → Accessibility and toggle the entry off/on.',
            needsAccessibility: true,
            raw: openRes.error,
            step: 'open-chat',
          };
        }
        return { ok: false, error: `open-chat keystroke failed: ${openRes.error}`, step: 'open-chat' };
      }
    } else {
      openVia = 'menu';
      console.log('[focus] chat opened via menu:', menuRes.out);
    }
  } else {
    console.log('[focus] chat opened via command palette');
  }

  // Palette path needs more time: Cursor closes the palette, mounts the
  // chat panel (if it wasn't already mounted), and focuses the input.
  const postOpenDelay =
    typeof opts.openChatDelayMs === 'number'
      ? opts.openChatDelayMs
      : openVia === 'palette'
        ? 700
        : 450;
  await delay(postOpenDelay);

  // Step 2: type the prompt characters directly (no clipboard paste).
  const escaped = escapeAppleScriptString(text);
  const typeScript = [
    'tell application "System Events"',
    `  keystroke "${escaped}"`,
    'end tell',
    'return "ok"',
  ].join('\n');
  const typeRes = await runOsascript(typeScript);
  if (!typeRes.ok) {
    if (classifyAccessibilityError(typeRes.error)) {
      return {
        ok: false,
        error:
          'macOS denied keystroke for the prompt text. Re-check Accessibility for Jarvis/Electron.',
        needsAccessibility: true,
        raw: typeRes.error,
        step: 'type-prompt',
      };
    }
    // Fallback: try clipboard paste.
    const pasteScript = [
      'tell application "System Events"',
      '  keystroke "v" using {command down}',
      'end tell',
      'return "ok"',
    ].join('\n');
    const pasteRes = await runOsascript(pasteScript);
    if (!pasteRes.ok) {
      return {
        ok: false,
        error: `type failed (${typeRes.error}) and paste fallback also failed (${pasteRes.error})`,
        step: 'type-prompt',
      };
    }
  }

  await delay(opts.beforeReturnDelayMs || 200);

  // Step 3: press Return to submit.
  const submitScript = [
    'tell application "System Events"',
    '  key code 36',
    'end tell',
    'return "ok"',
  ].join('\n');
  const submitRes = await runOsascript(submitScript);
  if (!submitRes.ok) {
    return { ok: false, error: `submit (Return) failed: ${submitRes.error}`, step: 'submit' };
  }

  return {
    ok: true,
    via: 'ide-keystroke',
    method: typeRes.ok ? 'typed' : 'pasted',
    openVia,
  };
}

async function discoverCursorChatMenus() {
  const script = [
    'tell application "Cursor" to activate',
    'delay 0.4',
    'tell application "System Events"',
    '  tell (first application process whose name is "Cursor")',
    '    set hits to {}',
    '    set bars to menu bars',
    '    if (count of bars) is 0 then return "no-menu-bar"',
    '    repeat with mb in menu bar items of item 1 of bars',
    '      try',
    '        set mbName to name of mb',
    '        repeat with mi in menu items of menu 1 of mb',
    '          try',
    '            set miName to name of mi',
    '            if (miName contains "Chat") or (miName contains "Composer") or (miName contains "Agent") or (miName contains "AI") then',
    '              set end of hits to (mbName & " ▸ " & miName)',
    '            end if',
    '          end try',
    '        end repeat',
    '      end try',
    '    end repeat',
    '    if (count of hits) is 0 then return "(no chat-related menu items found)"',
    '    set AppleScript\'s text item delimiters to " | "',
    '    return hits as string',
    '  end tell',
    'end tell',
  ].join('\n');
  return runOsascript(script);
}

async function openChatViaCommandPalette(commandName) {
  const cmd = commandName || 'New Chat';
  const escaped = escapeAppleScriptString(cmd);
  const script = [
    'tell application "Cursor" to activate',
    'delay 0.4',
    'tell application "System Events"',
    '  tell (first application process whose name is "Cursor")',
    '    set frontmost to true',
    '    delay 0.25',
    // DO NOT press Escape — in Cursor a focused chat input treats Escape as
    // "close the chat panel", which is the exact failure mode we're trying to
    // avoid.
    // Open command palette.
    '    keystroke "p" using {command down, shift down}',
    '    delay 0.55',
    // Type the command name (fuzzy match — Cursor will rank "New Chat" first
    // since the prefix matches exactly).
    `    keystroke "${escaped}"`,
    '    delay 0.4',
    // Execute the highlighted command.
    '    key code 36',
    '    delay 0.45',
    '  end tell',
    'end tell',
    'return "ok"',
  ].join('\n');
  return runOsascript(script);
}

async function clickCursorChatMenu(preferredNames) {
  const names = preferredNames || ['Open Chat', 'New Chat', 'New Composer', 'Open Composer', 'Toggle Chat'];
  const namesAS = names.map((n) => `"${escapeAppleScriptString(n)}"`).join(', ');
  const script = [
    'tell application "Cursor" to activate',
    'delay 0.3',
    'tell application "System Events"',
    '  tell (first application process whose name is "Cursor")',
    `    set wantList to {${namesAS}}`,
    '    set bars to menu bars',
    '    if (count of bars) is 0 then return "no-menu-bar"',
    '    repeat with want in wantList',
    '      repeat with mb in menu bar items of item 1 of bars',
    '        try',
    '          repeat with mi in menu items of menu 1 of mb',
    '            try',
    '              if (name of mi) is (want as string) then',
    '                click mi',
    '                return ("clicked: " & (name of mb) & " ▸ " & (name of mi))',
    '              end if',
    '            end try',
    '          end repeat',
    '        end try',
    '      end repeat',
    '    end repeat',
    '    return "no-match"',
    '  end tell',
    'end tell',
  ].join('\n');
  return runOsascript(script);
}

async function runIdeKeystrokeDiagnostic() {
  const procDiag = await listCursorProcesses();
  const cursorProcs = procDiag.ok ? procDiag.out : `(diag failed: ${procDiag.error})`;

  const openScript = [
    ...FRONTMOST_HEAD,
    '  keystroke "l" using {command down}',
    'end tell',
    'return "ok"',
  ].join('\n');
  const keystroke = await runOsascript(openScript);
  if (!keystroke.ok) return { cursorProcs, keystroke };

  await delay(450);

  // Type a clearly-marked sentinel so the user can see whether typing reaches
  // the chat input. We do NOT press Return so it stays as draft text the user
  // can inspect / delete.
  const sentinel = '[jarvis diagnostic — delete me]';
  const typeScript = [
    'tell application "System Events"',
    `  keystroke "${escapeAppleScriptString(sentinel)}"`,
    'end tell',
    'return "ok"',
  ].join('\n');
  const typed = await runOsascript(typeScript);

  return { cursorProcs, keystroke, typed, sentinel };
}

module.exports = {
  focusWorkspace,
  activateCursorApp,
  sendToAgent,
  sendToAgentViaIDE,
  checkAgentLogin,
  loginAgent,
  isAccessibilityTrusted,
  runIdeKeystrokeDiagnostic,
  discoverCursorChatMenus,
  openChatViaCommandPalette,
};
