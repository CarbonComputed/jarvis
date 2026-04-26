'use strict';

const path = require('path');
const {
  app,
  BrowserWindow,
  ipcMain,
  powerMonitor,
  screen,
  Tray,
  Menu,
  nativeImage,
  globalShortcut,
  shell,
  systemPreferences,
  session,
} = require('electron');

const { discover } = require('./discovery');
const { AgentTracker } = require('./agentTracker');
const {
  focusWorkspace,
  activateCursorApp,
  sendToAgent,
  sendToAgentViaIDE,
  checkAgentLogin,
  loginAgent,
  isAccessibilityTrusted,
} = require('./focus');
const { HookServer } = require('./hookServer');
const hooksInstaller = require('./hooksInstaller');

let mainWindow = null;
let tray = null;
let tracker = null;
let hookServer = null;
let store = null;
let agentCliStatus = { installed: false, loggedIn: false };

const REFRESH_INTERVAL_MS = 5000;
let refreshTimer = null;
/** Debounced: macOS often loses transparent / vibrancy layers after sleep–wake. */
let compositingRepairTimer = null;

const DEFAULT_SETTINGS = {
  alwaysOnTop: true,
  opacity: 0.92,
  playSound: true,
  soundVolume: 0.7,
  voiceEnabled: false,
  voiceWakeWord: 'jarvis',
  hudWidth: 360,
  hudHeight: 520,
  showInDock: false,
  hooksInstalled: false,
  hooksOptOut: false,
  voiceDispatchMode: 'ide',
};

async function loadStore() {
  const mod = await import('electron-store');
  const Store = mod.default;
  store = new Store({
    name: 'jarvis-settings',
    defaults: DEFAULT_SETTINGS,
  });
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    if (store.get(k) === undefined) store.set(k, v);
  }
  if (!store.get('_migrated_dispatch_default_to_ide')) {
    store.set('voiceDispatchMode', 'ide');
    store.set('_migrated_dispatch_default_to_ide', true);
  }
}

function getSettings() {
  if (!store) return { ...DEFAULT_SETTINGS };
  return Object.fromEntries(Object.keys(DEFAULT_SETTINGS).map((k) => [k, store.get(k)]));
}

function setSetting(key, value) {
  if (!store) return;
  store.set(key, value);
  applySettingsToWindow();
}

function applySettingsToWindow() {
  if (!mainWindow) return;
  const s = getSettings();
  mainWindow.setAlwaysOnTop(!!s.alwaysOnTop, 'floating');
  mainWindow.setOpacity(typeof s.opacity === 'number' ? s.opacity : 0.92);
  mainWindow.webContents.send('settings:changed', s);
}

/**
 * After sleep or screen unlock, Electron/macOS can leave the window with an
 * opaque or wrong-tinted backing until transparent + vibrancy are set again.
 */
function repairWindowCompositing() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.setBackgroundColor('#00000000');
    if (process.platform === 'darwin' && typeof mainWindow.setVibrancy === 'function') {
      mainWindow.setVibrancy('under-window');
    }
    const s = getSettings();
    mainWindow.setOpacity(typeof s.opacity === 'number' ? s.opacity : 0.92);
  } catch (e) {
    console.error('[main] repairWindowCompositing failed:', e);
  }
}

function scheduleCompositingRepair() {
  if (compositingRepairTimer) clearTimeout(compositingRepairTimer);
  compositingRepairTimer = setTimeout(() => {
    compositingRepairTimer = null;
    repairWindowCompositing();
  }, 300);
}

function createMainWindow() {
  const display = screen.getPrimaryDisplay();
  const { width: sw, height: sh } = display.workArea;
  const s = getSettings();
  const w = s.hudWidth;
  const h = s.hudHeight;

  mainWindow = new BrowserWindow({
    width: w,
    height: h,
    x: sw - w - 24,
    y: 24,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: true,
    minWidth: 220,
    minHeight: 140,
    alwaysOnTop: !!s.alwaysOnTop,
    skipTaskbar: true,
    fullscreenable: false,
    show: false,
    title: 'Jarvis',
    vibrancy: 'under-window',
    visualEffectState: 'active',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });

  mainWindow.setAlwaysOnTop(!!s.alwaysOnTop, 'floating');
  mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  mainWindow.setOpacity(typeof s.opacity === 'number' ? s.opacity : 0.92);

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  if (process.argv.includes('--enable-logging') || process.env.JARVIS_DEVTOOLS === '1') {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    pushFullState();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function collectAgentFiles(workspaces) {
  const out = [];
  for (const ws of workspaces) {
    for (const a of ws.agents || []) {
      if (a && a.file) out.push(a.file);
    }
  }
  return out;
}

function pushFullState() {
  if (!mainWindow) return;
  const workspaces = discover();
  if (tracker) tracker.notifyKnownFiles(collectAgentFiles(workspaces));
  mainWindow.webContents.send('state:workspaces', workspaces);
  mainWindow.webContents.send('settings:changed', getSettings());
  mainWindow.webContents.send('hooks:status', { installed: hooksInstaller.isInstalled() });
}

function startRefreshTimer() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = setInterval(() => {
    const workspaces = discover();
    if (tracker) tracker.notifyKnownFiles(collectAgentFiles(workspaces));
    if (mainWindow) mainWindow.webContents.send('state:workspaces', workspaces);
  }, REFRESH_INTERVAL_MS);
}

function startAgentTracker() {
  tracker = new AgentTracker();
  tracker.on('activity', (evt) => {
    if (mainWindow) mainWindow.webContents.send('agent:activity', evt);
  });
  tracker.on('completed', (evt) => {
    if (mainWindow) mainWindow.webContents.send('agent:completed', evt);
  });
  tracker.start();
}

async function startHookServer() {
  hookServer = new HookServer();
  try {
    await hookServer.start(53117);
  } catch (_) {
    return;
  }
  // Forward every hook event over a single channel so the renderer can switch
  // on event name without us having to add a per-event IPC channel each time
  // Cursor introduces a new lifecycle hook.
  hookServer.on('event', (e) => {
    if (mainWindow) mainWindow.webContents.send('hook:event', e);
  });
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    {
      label: 'Show Jarvis HUD',
      click: () => {
        if (!mainWindow) createMainWindow();
        else {
          mainWindow.show();
          mainWindow.focus();
        }
      },
    },
    {
      label: 'Hide HUD',
      click: () => {
        if (mainWindow) mainWindow.hide();
      },
    },
    { type: 'separator' },
    {
      label: 'Always on Top',
      type: 'checkbox',
      checked: getSettings().alwaysOnTop,
      click: (item) => {
        setSetting('alwaysOnTop', item.checked);
        if (mainWindow) mainWindow.setAlwaysOnTop(item.checked, 'floating');
      },
    },
    {
      label: 'Play Sound on Completion',
      type: 'checkbox',
      checked: getSettings().playSound,
      click: (item) => setSetting('playSound', item.checked),
    },
    {
      label: 'Voice Control (Always Listening)',
      type: 'checkbox',
      checked: getSettings().voiceEnabled,
      click: (item) => setSetting('voiceEnabled', item.checked),
    },
    { type: 'separator' },
    {
      label: agentCliStatus.installed
        ? agentCliStatus.loggedIn
          ? 'Cursor Agent: Logged in ✓'
          : 'Cursor Agent: Login…'
        : 'Cursor Agent: Install',
      click: async () => {
        if (!agentCliStatus.installed) {
          shell.openExternal('https://cursor.com/cli');
          return;
        }
        if (!agentCliStatus.loggedIn) {
          await loginAgent();
          setTimeout(async () => {
            agentCliStatus = await checkAgentLogin();
            if (tray) tray.setContextMenu(buildTrayMenu());
            if (mainWindow) mainWindow.webContents.send('agent:cli-status', agentCliStatus);
          }, 30_000);
        }
      },
    },
    {
      label: hooksInstaller.isInstalled()
        ? 'Disable Cursor Hook Integration'
        : 'Enable Cursor Hook Integration',
      click: () => {
        if (hooksInstaller.isInstalled()) {
          hooksInstaller.uninstallHook();
          if (store) store.set('hooksOptOut', true);
        } else {
          hooksInstaller.installHook(hookServer && hookServer.port ? hookServer.port : 53117);
          if (store) store.set('hooksOptOut', false);
        }
        setSetting('hooksInstalled', hooksInstaller.isInstalled());
        if (tray) tray.setContextMenu(buildTrayMenu());
        if (mainWindow) mainWindow.webContents.send('hooks:status', { installed: hooksInstaller.isInstalled() });
      },
    },
    { type: 'separator' },
    {
      label: 'Diagnose IDE Keystroke',
      click: async () => {
        const { runIdeKeystrokeDiagnostic } = require('./focus');
        const result = await runIdeKeystrokeDiagnostic();
        const trusted = isAccessibilityTrusted({ prompt: false });
        const lines = [
          `Accessibility trusted: ${trusted}`,
          `Cmd+L (open chat): ${result.keystroke.ok ? 'OK' : `FAIL — ${result.keystroke.error}`}`,
        ];
        if (result.typed) {
          lines.push(
            `Type sentinel: ${result.typed.ok ? `OK — look in Cursor's chat for "${result.sentinel}"` : `FAIL — ${result.typed.error}`}`,
          );
        }
        const msg = lines.join(' || ');
        console.log('[diagnostic]\n' + lines.join('\n'));
        if (mainWindow) {
          mainWindow.webContents.send('app:diagnostic', { kind: 'ide-keystroke', message: msg, ...result });
        }
      },
    },
    {
      label: 'Discover Cursor Chat Menus',
      click: async () => {
        const { discoverCursorChatMenus } = require('./focus');
        const r = await discoverCursorChatMenus();
        const text = r.ok
          ? `chat menus: ${r.out || '(none)'}`
          : `discover failed: ${r.error}`;
        console.log('[diagnostic] ' + text);
        if (mainWindow) {
          mainWindow.webContents.send('app:diagnostic', {
            kind: 'cursor-menus',
            message: text,
            ...r,
          });
        }
      },
    },
    {
      label: 'Test Open Chat via Palette',
      click: async () => {
        const focus = require('./focus');
        const r = await focus.openChatViaCommandPalette('New Chat');
        const text = r.ok
          ? 'palette open: OK — Cursor should now show a fresh chat. If not, the command name needs tuning.'
          : `palette open: FAIL — ${r.error}`;
        console.log('[diagnostic] ' + text);
        if (mainWindow) {
          mainWindow.webContents.send('app:diagnostic', {
            kind: 'palette-open',
            message: text,
            ...r,
          });
        }
      },
    },
    { type: 'separator' },
    { label: 'Quit Jarvis', click: () => app.quit() },
  ]);
}

function createTray() {
  const iconPath = path.join(__dirname, '..', '..', 'assets', 'tray-icon.png');
  let img;
  try {
    img = nativeImage.createFromPath(iconPath);
    if (img.isEmpty()) img = nativeImage.createEmpty();
  } catch (_) {
    img = nativeImage.createEmpty();
  }
  if (img.isEmpty()) {
    img = nativeImage.createFromBuffer(makeFallbackTrayIcon());
  }
  img.setTemplateImage(true);
  tray = new Tray(img);
  tray.setToolTip('Jarvis HUD');
  tray.setContextMenu(buildTrayMenu());
  tray.on('click', () => {
    if (!mainWindow) createMainWindow();
    else if (mainWindow.isVisible()) mainWindow.hide();
    else {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function makeFallbackTrayIcon() {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAAXNSR0IArs4c6QAAAGNJREFUOE9jZGBg+M+ABM' +
      'AYwMDAwAAGwMVxsoyMDPABDQ0NDdYwjmjBoaAGwRgvTcgwaQwUYBBgZGBgYAJiEMNgAQHJgQ4WMDAwMDIyMjLgAt' +
      'gAvgGwAxhwGoIvAACTwAYy6w5pHwAAAABJRU5ErkJggg==',
    'base64'
  );
  return png;
}

function registerIpc() {
  ipcMain.handle('app:get-state', async () => {
    return {
      workspaces: discover(),
      settings: getSettings(),
      hooks: { installed: hooksInstaller.isInstalled() },
      hookPort: hookServer && hookServer.port,
    };
  });

  ipcMain.handle('app:focus-workspace', async (_e, folderPath) => {
    const r = await focusWorkspace(folderPath);
    await activateCursorApp();
    return r;
  });

  ipcMain.handle('app:send-to-agent', async (_e, folderPath, prompt, opts) => {
    const settings = getSettings();
    const requestedMode = (opts && opts.mode) || settings.voiceDispatchMode || 'headless';
    const mode = requestedMode === 'ide' ? 'ide' : 'headless';
    console.log(`[main] dispatch mode=${mode} folder=${folderPath} prompt="${(prompt || '').slice(0, 60)}"`);

    let r;
    if (mode === 'ide') {
      r = await sendToAgentViaIDE(folderPath, prompt, opts || {});
      if (!r.ok) {
        console.error('[main] sendToAgentViaIDE failed:', r);
      } else {
        console.log('[main] sendToAgentViaIDE ok via', r.via);
      }
    } else {
      if (!agentCliStatus.loggedIn) {
        agentCliStatus = await checkAgentLogin();
        if (mainWindow) mainWindow.webContents.send('agent:cli-status', agentCliStatus);
      }
      if (!agentCliStatus.installed) {
        r = {
          ok: false,
          error: 'cursor-agent CLI not found. Install via: curl https://cursor.com/install -fsS | bash',
        };
      } else if (!agentCliStatus.loggedIn) {
        r = {
          ok: false,
          error: 'cursor-agent not logged in. Use the tray menu → "Cursor Agent: Login…".',
        };
      } else {
        r = await sendToAgent(folderPath, prompt, opts || {});
      }
    }

    if (mainWindow) {
      mainWindow.webContents.send('agent:dispatched', {
        folder: folderPath,
        prompt,
        mode,
        ok: !!r.ok,
        error: r.error || null,
        needsAccessibility: !!r.needsAccessibility,
      });
    }
    return { ...r, mode };
  });

  ipcMain.handle('app:check-accessibility', async (_e, opts) => {
    return { trusted: isAccessibilityTrusted({ prompt: !!(opts && opts.prompt) }) };
  });

  ipcMain.handle('app:open-accessibility-settings', async () => {
    await shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
    return true;
  });

  ipcMain.handle('app:agent-cli-status', async () => {
    agentCliStatus = await checkAgentLogin();
    if (mainWindow) mainWindow.webContents.send('agent:cli-status', agentCliStatus);
    return agentCliStatus;
  });

  ipcMain.handle('app:agent-cli-login', async () => {
    const r = await loginAgent();
    setTimeout(async () => {
      agentCliStatus = await checkAgentLogin();
      if (mainWindow) mainWindow.webContents.send('agent:cli-status', agentCliStatus);
      if (tray) tray.setContextMenu(buildTrayMenu());
    }, 30_000);
    return r;
  });

  ipcMain.handle('app:set-setting', async (_e, key, value) => {
    setSetting(key, value);
    if (key === 'voiceEnabled' && value === true) {
      try {
        await systemPreferences.askForMediaAccess('microphone');
      } catch (_) {}
    }
    return getSettings();
  });

  ipcMain.handle('app:request-mic', async () => {
    try {
      return await systemPreferences.askForMediaAccess('microphone');
    } catch (_) {
      return false;
    }
  });

  ipcMain.handle('app:get-settings', async () => getSettings());

  ipcMain.handle('app:install-hooks', async () => {
    const port = hookServer && hookServer.port ? hookServer.port : 53117;
    const r = hooksInstaller.installHook(port);
    setSetting('hooksInstalled', true);
    if (store) store.set('hooksOptOut', false);
    if (tray) tray.setContextMenu(buildTrayMenu());
    return { ...r, installed: true };
  });

  ipcMain.handle('app:uninstall-hooks', async () => {
    hooksInstaller.uninstallHook();
    setSetting('hooksInstalled', false);
    if (store) store.set('hooksOptOut', true);
    if (tray) tray.setContextMenu(buildTrayMenu());
    return { installed: false };
  });

  ipcMain.handle('app:open-external', async (_e, url) => {
    await shell.openExternal(url);
    return true;
  });

  ipcMain.handle('app:quit', async () => app.quit());

  ipcMain.handle('app:resize', async (_e, w, h) => {
    if (!mainWindow) return false;
    const [, , bx, by] = [...mainWindow.getBounds(), 0, 0];
    mainWindow.setBounds({
      x: mainWindow.getBounds().x,
      y: mainWindow.getBounds().y,
      width: Math.max(220, Math.floor(w)),
      height: Math.max(140, Math.floor(h)),
    });
    setSetting('hudWidth', Math.floor(w));
    setSetting('hudHeight', Math.floor(h));
    return true;
  });

  ipcMain.handle('app:hide', async () => {
    if (mainWindow) mainWindow.hide();
  });
}

function registerShortcuts() {
  globalShortcut.register('Control+Alt+J', () => {
    if (!mainWindow) {
      createMainWindow();
      return;
    }
    if (mainWindow.isVisible()) mainWindow.hide();
    else {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

app.whenReady().then(async () => {
  await loadStore();
  if (!getSettings().showInDock && app.dock) app.dock.hide();
  await startHookServer();
  // Hooks are how Jarvis gets reliable, push-based agent status from Cursor.
  // Auto-install on first launch (and re-install on every subsequent launch
  // so the script's baked-in port matches whatever port the server actually
  // grabbed). The user can disable it from the tray, in which case we won't
  // re-install and we fall back to JSONL tail-parsing for status.
  const hooksOptOut = store && store.get('hooksOptOut') === true;
  if (!hooksOptOut && hookServer && hookServer.port) {
    try {
      hooksInstaller.installHook(hookServer.port);
      setSetting('hooksInstalled', true);
    } catch (e) {
      console.error('[main] hook install failed:', e);
    }
  }

  try {
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      if (permission === 'media' || permission === 'microphone') return callback(true);
      callback(false);
    });
  } catch (_) {}

  registerIpc();
  createMainWindow();
  createTray();
  startAgentTracker();
  startRefreshTimer();
  registerShortcuts();

  powerMonitor.on('resume', scheduleCompositingRepair);
  powerMonitor.on('unlock-screen', scheduleCompositingRepair);

  checkAgentLogin().then((s) => {
    agentCliStatus = s;
    if (tray) tray.setContextMenu(buildTrayMenu());
    if (mainWindow) mainWindow.webContents.send('agent:cli-status', agentCliStatus);
  });

  if (getSettings().voiceDispatchMode === 'ide' && getSettings().voiceEnabled) {
    setTimeout(() => isAccessibilityTrusted({ prompt: true }), 1500);
  }
});

app.on('window-all-closed', (e) => {
  e.preventDefault();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (tracker) tracker.stop();
  if (hookServer) hookServer.stop();
  if (refreshTimer) clearInterval(refreshTimer);
});
