'use strict';

/** @typedef {import('./types').Env} Env */
/** @typedef {import('./types').Context} Context */
/** @typedef {import('./types').State} State */
/** @typedef {import('./types').Checkpoint} Checkpoint */

const fs = require('node:fs');
const path = require('node:path');
const {readJson, withLock, pathInside} = require('./storage.cjs');
const {cliContext, logicalThreadId, defaultDataBase, recoveryPath, verifiedLegacyRecoveryPath} = require('./workspace.cjs');

/** @param {string} dir */
function entries(dir) {
  const stat = fs.lstatSync(dir,{throwIfNoEntry:false});
  if (!stat) return [];
  if (!stat.isDirectory()) throw Error('expected a directory, refusing links');
  return fs.readdirSync(dir,{withFileTypes:true});
}

// Both automatic retention and manual cleanup must preserve uncovered raw data.
/** @param {string} session @param {number} generation @param {number} covered @param {number} keep @param {boolean} references */
function candidates(session, generation, covered, keep, references) {
  /** @type {string[]} */
  const files = [];
  if (!Number.isSafeInteger(generation) || !Number.isSafeInteger(covered) || covered < 0 || covered > generation ||
      !Number.isSafeInteger(keep) || keep < 1 || generation <= keep) return files;
  const limit = generation - keep;
  for (const sub of ['history','deltas','sidecar']) {
    if (references && sub!=='history') continue;
    const dir = path.join(session, sub);
    for (const entry of entries(dir)) {
      const match = /^generation-(\d+)\.(jsonl?)$/.exec(entry.name);
      if (!entry.isFile() || !match || match[2] !== (sub==='deltas'?'jsonl':'json')) continue;
      const n = Number(match[1]);
      if (!n || n > limit) continue;
      const file = path.join(dir,entry.name);
      if (references ? readJson(file)?.transcript_delta?.status==='referenced' : n <= covered) files.push(file);
    }
  }
  return files;
}

/** @param {Context} ctx @param {number} generation @param {number} semanticGeneration @param {Env} env */
function pruneOldGenerations(ctx, generation, semanticGeneration, env) {
  const keep = Number(env.CONTEXT_CHECKPOINT_RETENTION_GENERATIONS || 50);
  for (const file of candidates(ctx.sessionDir,generation,semanticGeneration,keep,Boolean(env.astraProfile))) {
    fs.unlinkSync(file);
  }
}

/** @param {Checkpoint} state @param {State} meta @param {Env} env */
function assertIdle(state, meta, env) {
  if (!state || !meta || !Number.isSafeInteger(state.generation) || state.generation < 1 ||
      !state.session_id || meta.session_id !== state.session_id ||
      !['retired','delivered'].includes(state.recovery_state || '') || meta.generation !== state.generation || meta.pending_turn_id ||
      meta.manual_semantic_anchor || state.status !== 'complete' ||
      meta.last_recovery_delivery?.status==='attempting' || fs.existsSync(recoveryPath(state,env)) ||
      verifiedLegacyRecoveryPath(state,env)) throw Error('active, pending or inconsistent checkpoint');
}

/** @param {string} id @param {number} keep @param {boolean} apply @param {Env} env */
function prune(id, keep, apply, env) {
  const ctx = cliContext(env, id, null);
  if (!pathInside(fs.realpathSync(ctx.base),fs.realpathSync(ctx.sessionDir))) throw Error('unsafe session path');
  const inspect = () => {
    const state = readJson(ctx.current);
    const meta = readJson(ctx.meta);
    assertIdle(state,meta,env);
    if (logicalThreadId(state)!==id || state.workspace_before?.identity!==ctx.workspace.identity) throw Error('selector mismatch');
    const files = candidates(ctx.sessionDir,state.generation,meta.semantic_generation,keep,
      state.transcript_delta.status==='referenced');
    const bytes = files.reduce((sum,file)=>sum+fs.statSync(file).size,0);
    if (apply) for (const file of files) fs.unlinkSync(file);
    return {thread:id,keep,apply,bytes,files:files.map(f=>path.relative(ctx.sessionDir,f))};
  };
  if (fs.existsSync(ctx.lock)) throw Error('checkpoint locked');
  const result = apply ? withLock(ctx.lock,inspect) : inspect();
  if ('action' in result) throw Error('checkpoint locked');
  return result;
}

// Only exact storage IDs from the standard layout. Never traverse the project
// directory or follow a link, including when a previously mounted volume is absent.
/** @param {string} id @param {boolean} apply @param {Env} env */
function orphan(id, apply, env) {
  if (env.CONTEXT_CHECKPOINT_DATA_DIR || !/^[a-f0-9]{64}$/.test(id)) throw Error('expected a full workspace ID in standard storage');
  const base = defaultDataBase(env,{identity:id});
  const folder = env.PLUGIN_DATA ? path.dirname(base) : base;
  if (!fs.lstatSync(path.dirname(folder)).isDirectory() || !fs.lstatSync(folder).isDirectory()) throw Error('unsafe workspace path');
  const top = entries(base);
  if (top.length!==1 || top[0].name!=='sessions' || !top[0].isDirectory()) throw Error('unknown workspace content');
  const sessions = path.join(base,'sessions');
  const items = entries(sessions);
  if (!items.length) throw Error('no sessions');
  const locks = [];
  try {
    if (apply) {
      for (const item of items) {
        if (!item.isDirectory()) throw Error('unexpected session entry');
        const lock = path.join(sessions,item.name,'.lock');
        fs.writeFileSync(lock,'',{flag:'wx',mode:0o600});
        locks.push(lock);
      }
    }
    const {root,bytes,files,dirs} = inspectOrphan(sessions,items,id,env,apply);
    if (apply) {
      for (const file of files) fs.unlinkSync(file);
      while (locks.length) {
        fs.unlinkSync(locks[locks.length - 1]);
        locks.pop();
      }
      for (const dir of [...dirs,sessions,base]) fs.rmdirSync(dir);
      if (folder !== base && entries(folder).length===0) fs.rmdirSync(folder);
    }
    return {workspace:id,root,apply,bytes,sessions:items.length};
  } finally {
    for (const lock of locks) fs.unlinkSync(lock);
  }
}

/** @param {string} sessions @param {import('node:fs').Dirent[]} items @param {string} id @param {Env} env @param {boolean} locked */
function inspectOrphan(sessions,items,id,env,locked) {
  let root = '';
  let bytes = 0;
  /** @type {string[]} */
  const files = [];
  const dirs = [];
  for (const item of items) {
    if (!item.isDirectory()) throw Error('unexpected session entry');
    const dir = path.join(sessions,item.name);
    const parts = entries(dir);
    for (const part of parts) {
      if (locked && part.name==='.lock' && part.isFile()) continue;
      const f = path.join(dir,part.name);
      if (part.isDirectory() && ['history','deltas','sidecar'].includes(part.name)) {
        for (const child of entries(f)) {
          if (!child.isFile() || !/^generation-\d+\.jsonl?$/.test(child.name)) throw Error('unexpected generation entry');
          files.push(path.join(f,child.name));
        }
        dirs.push(f);
      } else if (part.isFile() && /^(?:current\.json|current\.md|state\.json|events\.sqlite)$/.test(part.name)) files.push(f);
      else throw Error('locked or unknown session content');
    }
    const state = readJson(path.join(dir,'current.json'));
    assertIdle(state,readJson(path.join(dir,'state.json')),env);
    const ws = state.workspace_before;
    if (ws?.identity!==id || !path.isAbsolute(ws.root) || (root && root!==ws.root)) throw Error('workspace identity mismatch');
    root = ws.root;
    dirs.push(dir);
  }
  if (fs.lstatSync(root,{throwIfNoEntry:false}) || !fs.statSync(path.dirname(root),{throwIfNoEntry:false})?.isDirectory()) {
    throw Error('workspace still exists or parent unavailable');
  }
  for (const file of files) bytes += fs.statSync(file).size;
  return {root,bytes,files,dirs};
}

/** @param {Env} env */
function listOrphans(env) {
  if (env.CONTEXT_CHECKPOINT_DATA_DIR) throw Error('gc requires standard storage');
  const base = defaultDataBase(env,{identity:'0'.repeat(64)});
  const workspaces = path.dirname(env.PLUGIN_DATA ? path.dirname(base) : base);
  const orphans = [];
  for (const item of entries(workspaces)) {
    if (!item.isDirectory()) continue;
    try { orphans.push(orphan(item.name,false,env)); }
    catch { /* Only fully validated, idle workspaces are eligible. */ }
  }
  return {orphans};
}

/** @param {string[]} argv @param {Env} env */
function maintenance(argv,env) {
  const [command,...args] = argv;
  const apply = args.at(-1)==='--apply';
  if (apply) args.pop();
  if (command==='prune' && (args.length===2 || (args.length===4 && args[2]==='--keep' && /^[1-9]\d*$/.test(args[3]))) &&
      args[0]==='--thread-id' && args[1] && Number.isSafeInteger(Number(args[3]||12))) {
    return prune(args[1],Number(args[3]||12),apply,env);
  }
  if (command==='gc' && !apply && args.length===0) return listOrphans(env);
  if (command==='gc' && args.length===2 && args[0]==='--orphan-workspace') return orphan(args[1],apply,env);
  throw Error('usage: prune --thread-id ID [--keep N] [--apply] | gc --orphan-workspace ID [--apply]');
}

module.exports={maintenance,pruneOldGenerations};
