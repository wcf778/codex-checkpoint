'use strict';

/** @typedef {import('./types').Workspace} Workspace */
/** @typedef {import('./types').Env} Env */
/** @typedef {import('./types').HookInput} HookInput */
/** @typedef {import('./types').Checkpoint} Checkpoint */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { errorCode, sha256, executableOnPath, readJson, listSessions, directorySize, pathInside } = require('./storage.cjs');

/** @param {string} cwd @param {string[]} args */
function runGit(cwd, args) {
  const git = executableOnPath('git');
  if (!git) return null;
  const result = spawnSync(git, args, {
    cwd,
    encoding: 'utf8',
    timeout: 3000,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** @param {string} root @param {string|null} gitDir */
function workspaceIdentity(root, gitDir) {
  const identityMaterial = [
    process.platform === 'win32' ? root.toLowerCase() : root,
    gitDir || 'no-git',
  ].join('\n');
  return sha256(identityMaterial);
}

/** @param {string} cwd */
function workspaceSnapshot(cwd, includeStatus = true) {
  const requested = path.resolve(cwd || process.cwd());
  const gitMetadata = runGit(requested, ['rev-parse', '--show-toplevel', '--absolute-git-dir']);
  const [gitRoot, gitDir] = gitMetadata ? gitMetadata.split(/\r?\n/) : [null, null];
  const root = path.resolve(gitRoot || requested);
  const status = gitRoot && includeStatus ? runGit(root, ['status', '--porcelain=v2', '--branch']) : '';
  const statusLines = (status || '').split(/\r?\n/).filter(Boolean);
  const head = statusLines.find((line) => line.startsWith('# branch.oid '))?.slice(13) || null;
  const branch = statusLines.find((line) => line.startsWith('# branch.head '))?.slice(14) || null;
  const changedFiles = statusLines.filter((line) => !line.startsWith('# '));
  const statusText = status || '';
  return {
    root,
    git: Boolean(gitRoot),
    head,
    branch,
    changed_files: changedFiles.slice(0, 200),
    status_sha256: sha256(statusText),
    identity: workspaceIdentity(root, gitDir),
    status_fingerprint: sha256([head || '', branch || '', statusText].join('\n')),
    fingerprint_kind: gitRoot && includeStatus ? 'git-status-v2' : 'identity-only',
  };
}

/** @param {unknown} value */
function legacyStorageKey(value) {
  return String(value || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

/** @param {Pick<HookInput,'session_id'|'agent_id'>} input */
function logicalThreadId(input) {
  const sessionId = String(input.session_id || 'unknown');
  if (input.agent_id) {
    return `agent:${encodeURIComponent(sessionId)}:${encodeURIComponent(String(input.agent_id))}`;
  }
  return sessionId.includes(':') ? `session:${encodeURIComponent(sessionId)}` : sessionId;
}

/** @param {unknown} value */
function storageKey(value) {
  const raw = String(value || 'unknown');
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
  if (raw !== '.'
    && raw !== '..'
    && !raw.endsWith('.')
    && !reserved.test(raw)
    && /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(raw)) {
    return raw;
  }
  return `id-${sha256(raw).slice(0, 32)}`;
}

/** @param {Env} env @param {{identity:string}} workspace */
function defaultDataBase(env, workspace) {
  if (env.CONTEXT_CHECKPOINT_DATA_DIR) return path.resolve(env.CONTEXT_CHECKPOINT_DATA_DIR);
  if (env.PLUGIN_DATA) {
    return path.resolve(env.PLUGIN_DATA, 'workspaces', workspace.identity, 'context-checkpoint');
  }
  const codexHome = path.resolve(env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  return path.join(codexHome, 'plugin-data', 'context-checkpoint', 'workspaces', workspace.identity);
}

/** @param {Env} env */
function recoveryDirectory(env = process.env) {
  if (env.CONTEXT_CHECKPOINT_DATA_DIR) {
    return path.join(path.resolve(env.CONTEXT_CHECKPOINT_DATA_DIR), 'recovery-pending');
  }
  if (env.PLUGIN_DATA) {
    return path.join(path.resolve(env.PLUGIN_DATA), 'recovery-pending', 'context-checkpoint');
  }
  const codexHome = path.resolve(env.CODEX_HOME || path.join(os.homedir(), '.codex'));
  return path.join(codexHome, 'plugin-data', 'context-checkpoint', 'recovery-pending');
}

/** @param {Pick<HookInput,'session_id'|'agent_id'>} input @param {Env} env */
function recoveryPath(input, env = process.env) {
  return path.join(recoveryDirectory(env), `${storageKey(logicalThreadId(input))}.json`);
}

/** @param {Pick<HookInput,'session_id'|'agent_id'>} input @param {Env} env */
function verifiedLegacyRecoveryPath(input, env = process.env) {
  const legacy = path.join(
    recoveryDirectory(env),
    `${legacyStorageKey(input.agent_id || input.session_id)}.json`,
  );
  if (sameResolvedPath(legacy, recoveryPath(input, env))) return null;
  let pending;
  try { pending = readJson(legacy); } catch { return null; }
  return pending?.session_id === input.session_id
    && (pending.agent_id || null) === (input.agent_id || null)
    ? legacy
    : null;
}

/** @param {HookInput} input @param {Env} env */
function resolveContext(input, env = process.env, includeStatus = true) {
  const workspace = workspaceSnapshot(input.cwd, includeStatus);
  return contextAt(input, env, workspace);
}

/** @param {HookInput} input @param {Env} env @param {Workspace} workspace */
function contextAt(input, env, workspace) {
  const base = defaultDataBase(env, workspace);
  const threadId = logicalThreadId(input);
  const sessionsDir = path.join(base, 'sessions');
  const canonicalDir = path.join(sessionsDir, storageKey(threadId));
  let sessionDir = canonicalDir;
  if (!fs.existsSync(canonicalDir)) {
    const legacyDir = path.join(
      sessionsDir,
      legacyStorageKey(input.agent_id || input.session_id),
    );
    let legacy;
    if (pathInside(sessionsDir, legacyDir)) {
      try { legacy = readJson(path.join(legacyDir, 'current.json')); } catch {}
    }
    if (legacy?.session_id === input.session_id
      && (legacy.agent_id || null) === (input.agent_id || null)) {
      sessionDir = legacyDir;
    }
  }
  return {
    workspace,
    threadId,
    base,
    sessionDir,
    meta: path.join(sessionDir, 'state.json'),
    current: path.join(sessionDir, 'current.json'),
    markdown: path.join(sessionDir, 'current.md'),
    history: path.join(sessionDir, 'history'),
    deltas: path.join(sessionDir, 'deltas'),
    lock: path.join(sessionDir, '.lock'),
    recovery: recoveryPath(input, env),
  };
}

/** @param {string|null|undefined} left @param {string|null|undefined} right */
function sameResolvedPath(left, right) {
  if (!left || !right) return false;
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === 'win32'
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

/** @param {Checkpoint|null} checkpoint @param {HookInput} input */
function checkpointMatchesEvent(checkpoint, input) {
  if (!checkpoint || !sameResolvedPath(checkpoint.transcript_delta?.path, input.transcript_path)) return false;
  return input.hook_event_name !== 'PostCompact'
    || (['preparing', 'complete'].includes(checkpoint.status) && checkpoint.turn_id === input.turn_id);
}

/** @param {HookInput} input @param {Env} env */
function resolveLifecycleContext(input, env = process.env, includeStatus = true, root = resolveContext(input, env, includeStatus)) {
  if (input.agent_id || !input.transcript_path) return root;
  if (checkpointMatchesEvent(readJson(root.current), input)) return root;

  const children = listSessions(root.base).map((storage) => {
    try {
      return readJson(path.join(root.base, 'sessions', storage, 'current.json'));
    } catch {
      return null;
    }
  }).filter((current) => current?.session_id === input.session_id
    && current.agent_id
    && checkpointMatchesEvent(current, input));
  if (children.length !== 1) return null;
  return contextAt({ ...input, agent_id: children[0].agent_id }, env, root.workspace);
}

/** @param {Env} env @param {Workspace} workspace */
function discoverWorkspaceIdentities(env, workspace) {
  if (env.CONTEXT_CHECKPOINT_DATA_DIR) return [];
  const pluginLayout = env.PLUGIN_DATA;
  const root = pluginLayout
    ? path.join(path.resolve(pluginLayout), 'workspaces')
    : path.join(
      path.resolve(env.CODEX_HOME || path.join(os.homedir(), '.codex')),
      'plugin-data', 'context-checkpoint', 'workspaces',
    );
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
  const alternates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === workspace.identity) continue;
    const base = pluginLayout
      ? path.join(root, entry.name, 'context-checkpoint')
      : path.join(root, entry.name);
    const matches = listSessions(base)
      .map((storage) => readJson(path.join(base, 'sessions', storage, 'current.json')))
      .filter((current) => current?.workspace_before?.root
        && sameResolvedPath(current.workspace_before.root, workspace.root));
    if (!matches.length) continue;
    alternates.push({
      identity: entry.name,
      root: path.resolve(matches[0].workspace_before.root),
      git: Boolean(matches[0].workspace_before.git),
      threads: matches.length,
      stored_bytes: directorySize(base),
    });
  }
  return alternates.sort((left, right) => left.identity.localeCompare(right.identity));
}

/** @param {Env} env @param {string|null|undefined} threadId @param {string|null|undefined} sessionId */
function cliContext(env, threadId, sessionId) {
  const workspace = workspaceSnapshot(process.cwd());
  const base = defaultDataBase(env, workspace);
  const sessions = listSessions(base);
  if (threadId && sessionId) throw new Error('pass either --thread-id or --session-id, not both');
  const records = sessions.map((storage) => ({
    storage,
    current: readJson(path.join(base, 'sessions', storage, 'current.json')),
  }));
  if (!threadId && !sessionId && records.length > 1) {
    const selectors = records.map(({ current, storage }) => (
      current ? logicalThreadId(current) : storage
    ));
    throw new Error(`multiple threads found; pass --thread-id (${selectors.join(', ')})`);
  }
  let selectedRecord = records.length === 1 && !threadId && !sessionId ? records[0] : null;
  if (threadId) {
    const exact = records.filter(({ current }) => current
      && (logicalThreadId(current) === threadId
        || current.thread_id === threadId
        || (!current.agent_id && current.session_id === threadId)
        || (current.agent_id && `${current.session_id}:${current.agent_id}` === threadId)));
    if (exact.length > 1) throw new Error(`multiple threads match ${threadId}`);
    [selectedRecord] = exact;
    if (!selectedRecord) {
      const aliases = records.filter(({ current }) => current?.agent_id === threadId);
      if (aliases.length > 1) {
        throw new Error(`multiple threads match ${threadId}; use the canonical selector from sessions`);
      }
      [selectedRecord] = aliases;
    }
  }
  if (sessionId) {
    const rootTasks = records.filter(({ current }) => current?.session_id === sessionId && !current.agent_id);
    if (rootTasks.length !== 1) throw new Error(`no root task found for session ${sessionId}`);
    [selectedRecord] = rootTasks;
  }
  const selected = selectedRecord ? path.join(base, 'sessions', selectedRecord.storage) : null;
  if (!selectedRecord || !selected || !pathInside(base, selected)) {
    throw new Error('no checkpoint found for this workspace');
  }
  return {
    workspace,
    base,
    sessionDir: selected,
    current: path.join(selected, 'current.json'),
    markdown: path.join(selected, 'current.md'),
    meta: path.join(selected, 'state.json'),
    history: path.join(selected, 'history'),
    lock: path.join(selected, '.lock'),
    recovery: recoveryPath(selectedRecord.current, env),
  };
}

// This hint is read-only. Registration, recovery and every write still use
// Git's authoritative workspace identity. Worktrees and overrides take the slow path.
/** @param {HookInput} input @param {Env} env */
function idlePrompt(input, env) {
  if (!input.session_id || !input.cwd || !input.transcript_path || input.agent_id ||
      process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_CEILING_DIRECTORIES ||
      fs.existsSync(recoveryPath(input, env)) || verifiedLegacyRecoveryPath(input, env)) return false;
  try {
    const cwd = fs.realpathSync(input.cwd);
    let root = cwd;
    let gitDir = null;
    for (;;) {
      const marker = path.join(root, '.git');
      const entry = fs.lstatSync(marker, {throwIfNoEntry:false});
      if (entry) {
        if (!entry.isDirectory() || !fs.existsSync(path.join(marker, 'HEAD'))) return false;
        gitDir = process.platform === 'win32' ? marker.replaceAll('\\', '/') : marker;
        break;
      }
      const parent = path.dirname(root);
      if (parent === root) { root = cwd; break; }
      root = parent;
    }
    const identity = workspaceIdentity(root, gitDir);
    const base = defaultDataBase(env, {identity});
    const sessions = path.join(base, 'sessions');
    if (!fs.existsSync(sessions)) return !env.astraProfile;
    const dir = path.join(sessions, storageKey(logicalThreadId(input)));
    const current = readJson(path.join(dir, 'current.json'));
    if (!current && !env.astraProfile) {
      // Some hosts omit agent_id. A matching legacy or child session may
      // still need recovery or manual anchor invalidation on the slow path.
      return !listSessions(base).some(name =>
        readJson(path.join(sessions,name,'current.json'))?.session_id === input.session_id);
    }
    if (!current || current.workspace_before?.identity !== identity ||
        current.session_id !== input.session_id || current.agent_id ||
        !checkpointMatchesEvent(current, input)) return false;
    const meta = readJson(path.join(dir, 'state.json'));
    if (!meta || meta.generation !== current.generation || meta.manual_semantic_anchor ||
        meta.pending_turn_id || meta.last_recovery_delivery?.status === 'attempting') return false;
    return current.status === 'registered' || (current.status === 'complete' &&
      ['delivered', 'retired'].includes(current.recovery_state));
  } catch { return false; }
}

module.exports = { recoveryPath, idlePrompt, workspaceSnapshot, logicalThreadId, defaultDataBase, verifiedLegacyRecoveryPath, resolveContext, sameResolvedPath, resolveLifecycleContext, discoverWorkspaceIdentities, cliContext };
