'use strict';

const os = require('os');
const path = require('path');

const HOME = os.homedir();

const CURSOR_USER_DIR = path.join(HOME, 'Library', 'Application Support', 'Cursor', 'User');
const WORKSPACE_STORAGE_DIR = path.join(CURSOR_USER_DIR, 'workspaceStorage');
const MULTI_WORKSPACES_DIR = path.join(HOME, 'Library', 'Application Support', 'Cursor', 'Workspaces');
const CURSOR_PROJECTS_DIR = path.join(HOME, '.cursor', 'projects');
const CURSOR_CLI = '/Applications/Cursor.app/Contents/Resources/app/bin/cursor';
const USER_HOOKS_FILE = path.join(HOME, '.cursor', 'hooks.json');
const USER_HOOKS_DIR = path.join(HOME, '.cursor', 'hooks');

function fileUriToPath(uri) {
  if (!uri) return null;
  if (!uri.startsWith('file://')) return uri;
  try {
    return decodeURIComponent(uri.replace(/^file:\/\//, ''));
  } catch (_) {
    return uri.replace(/^file:\/\//, '');
  }
}

function projectIdFromFolder(folderPath) {
  if (!folderPath) return null;
  return folderPath.replace(/^\//, '').replace(/\//g, '-');
}

module.exports = {
  HOME,
  CURSOR_USER_DIR,
  WORKSPACE_STORAGE_DIR,
  MULTI_WORKSPACES_DIR,
  CURSOR_PROJECTS_DIR,
  CURSOR_CLI,
  USER_HOOKS_FILE,
  USER_HOOKS_DIR,
  fileUriToPath,
  projectIdFromFolder,
};
