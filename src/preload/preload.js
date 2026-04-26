'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Map();

function on(channel, handler) {
  const wrapped = (_e, ...args) => handler(...args);
  ipcRenderer.on(channel, wrapped);
  if (!listeners.has(channel)) listeners.set(channel, new Set());
  listeners.get(channel).add(wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

contextBridge.exposeInMainWorld('jarvis', {
  getState: () => ipcRenderer.invoke('app:get-state'),
  getSettings: () => ipcRenderer.invoke('app:get-settings'),
  setSetting: (key, value) => ipcRenderer.invoke('app:set-setting', key, value),
  focusWorkspace: (folderPath) => ipcRenderer.invoke('app:focus-workspace', folderPath),
  sendToAgent: (folderPath, prompt, opts) =>
    ipcRenderer.invoke('app:send-to-agent', folderPath, prompt, opts),
  agentCliStatus: () => ipcRenderer.invoke('app:agent-cli-status'),
  agentCliLogin: () => ipcRenderer.invoke('app:agent-cli-login'),
  checkAccessibility: (opts) => ipcRenderer.invoke('app:check-accessibility', opts),
  openAccessibilitySettings: () => ipcRenderer.invoke('app:open-accessibility-settings'),
  installHooks: () => ipcRenderer.invoke('app:install-hooks'),
  uninstallHooks: () => ipcRenderer.invoke('app:uninstall-hooks'),
  openExternal: (url) => ipcRenderer.invoke('app:open-external', url),
  quit: () => ipcRenderer.invoke('app:quit'),
  resize: (w, h) => ipcRenderer.invoke('app:resize', w, h),
  hide: () => ipcRenderer.invoke('app:hide'),
  requestMic: () => ipcRenderer.invoke('app:request-mic'),

  onWorkspaces: (cb) => on('state:workspaces', cb),
  onSettings: (cb) => on('settings:changed', cb),
  onActivity: (cb) => on('agent:activity', cb),
  onCompleted: (cb) => on('agent:completed', cb),
  onAgentDispatched: (cb) => on('agent:dispatched', cb),
  onAgentCliStatus: (cb) => on('agent:cli-status', cb),
  // Single channel: payload is { event, payload, receivedAt } where `event` is
  // the Cursor hook name (sessionStart, preToolUse, stop, etc.). The renderer
  // switches on event name; new hook events don't require preload changes.
  onHookEvent: (cb) => on('hook:event', cb),
  onHooksStatus: (cb) => on('hooks:status', cb),
  onDiagnostic: (cb) => on('app:diagnostic', cb),
});
