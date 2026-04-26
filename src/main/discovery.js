'use strict';

const fs = require('fs');
const path = require('path');

const {
  WORKSPACE_STORAGE_DIR,
  CURSOR_PROJECTS_DIR,
  fileUriToPath,
  projectIdFromFolder,
} = require('../shared/paths');

function safeReadJson(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function safeStat(p) {
  try {
    return fs.statSync(p);
  } catch (_) {
    return null;
  }
}

function readDirSafe(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true });
  } catch (_) {
    return [];
  }
}

function repoNameFromFolder(folderPath) {
  if (!folderPath) return null;
  return path.basename(folderPath.replace(/\/$/, ''));
}

function detectGitRepo(folderPath) {
  if (!folderPath) return false;
  const gitDir = path.join(folderPath, '.git');
  const st = safeStat(gitDir);
  return !!st;
}

function readMultiRootFolders(workspaceJsonPath) {
  const data = safeReadJson(workspaceJsonPath);
  if (!data || !Array.isArray(data.folders)) return [];
  return data.folders
    .map((f) => (typeof f === 'string' ? f : f && (f.path || (f.uri && fileUriToPath(f.uri)))))
    .filter(Boolean);
}

function buildWorkspaceLabel(folders) {
  const valid = folders.filter(Boolean).map(repoNameFromFolder).filter(Boolean);
  if (valid.length === 0) return 'Untitled Workspace';
  if (valid.length === 1) return valid[0];
  if (valid.length <= 3) return valid.join(' + ');
  return `${valid.slice(0, 2).join(' + ')} +${valid.length - 2} more`;
}

function listWorkspaces() {
  const workspaceDirs = readDirSafe(WORKSPACE_STORAGE_DIR).filter((d) => d.isDirectory());

  const workspaces = [];
  for (const d of workspaceDirs) {
    const wsDir = path.join(WORKSPACE_STORAGE_DIR, d.name);
    const wsJsonPath = path.join(wsDir, 'workspace.json');
    const wsJson = safeReadJson(wsJsonPath);
    if (!wsJson) continue;

    let folders = [];
    let kind = 'unknown';

    if (wsJson.folder) {
      const folderPath = fileUriToPath(wsJson.folder);
      if (folderPath) {
        folders = [folderPath];
        kind = 'folder';
      }
    } else if (wsJson.workspace) {
      const multiPath = fileUriToPath(wsJson.workspace);
      if (multiPath) {
        folders = readMultiRootFolders(multiPath);
        kind = 'multi-root';
      }
    }

    if (folders.length === 0) continue;

    const dbPath = path.join(wsDir, 'state.vscdb');
    const dbStat = safeStat(dbPath);
    const lastTouched = dbStat ? dbStat.mtimeMs : 0;

    const label = buildWorkspaceLabel(folders);
    const id = d.name;

    workspaces.push({
      id,
      label,
      kind,
      folders,
      primaryFolder: folders[0],
      hasGit: folders.some(detectGitRepo),
      lastTouched,
      storageDir: wsDir,
    });
  }

  workspaces.sort((a, b) => b.lastTouched - a.lastTouched);
  return workspaces;
}

function projectDirsForWorkspace(ws) {
  const dirs = [];
  for (const folder of ws.folders) {
    const pid = projectIdFromFolder(folder);
    if (!pid) continue;
    const projectDir = path.join(CURSOR_PROJECTS_DIR, pid);
    if (safeStat(projectDir)) {
      dirs.push({ folder, projectDir });
    }
  }
  return dirs;
}

function listAgentTranscriptsForProject(projectDir) {
  const transcriptRoot = path.join(projectDir, 'agent-transcripts');
  if (!safeStat(transcriptRoot)) return [];

  const out = [];
  const entries = readDirSafe(transcriptRoot);
  for (const e of entries) {
    if (e.isDirectory()) {
      const inner = path.join(transcriptRoot, e.name);
      const innerEntries = readDirSafe(inner);
      for (const f of innerEntries) {
        if (f.isFile() && f.name.endsWith('.jsonl')) {
          const filePath = path.join(inner, f.name);
          const st = safeStat(filePath);
          out.push({
            id: e.name,
            file: filePath,
            mtimeMs: st ? st.mtimeMs : 0,
            size: st ? st.size : 0,
          });
        }
      }
    } else if (e.isFile() && e.name.endsWith('.jsonl')) {
      const filePath = path.join(transcriptRoot, e.name);
      const st = safeStat(filePath);
      out.push({
        id: e.name.replace(/\.jsonl$/, ''),
        file: filePath,
        mtimeMs: st ? st.mtimeMs : 0,
        size: st ? st.size : 0,
      });
    }
  }
  return out;
}

function listAgentsForWorkspace(ws) {
  const dirs = projectDirsForWorkspace(ws);
  const agents = [];
  for (const { folder, projectDir } of dirs) {
    const transcripts = listAgentTranscriptsForProject(projectDir);
    for (const t of transcripts) {
      agents.push({
        ...t,
        folder,
        repoName: repoNameFromFolder(folder),
        projectDir,
        workspaceId: ws.id,
      });
    }
  }
  agents.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return agents;
}

function discover() {
  const workspaces = listWorkspaces();
  return workspaces.map((ws) => {
    const agents = listAgentsForWorkspace(ws);
    return { ...ws, agents };
  });
}

module.exports = {
  discover,
  listWorkspaces,
  listAgentsForWorkspace,
  listAgentTranscriptsForProject,
  projectDirsForWorkspace,
  buildWorkspaceLabel,
  repoNameFromFolder,
};
