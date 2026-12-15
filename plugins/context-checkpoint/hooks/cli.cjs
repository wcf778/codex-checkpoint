'use strict';

/** @typedef {import('./types').Workspace} Workspace */
/** @typedef {import('./types').Env} Env */
/** @typedef {import('./types').Context} Context */

const fs = require('node:fs');
const settings = require('./settings.cjs');
const path = require('node:path');
const { schema, total, validateSemantic } = require('./contract.cjs');
const { errorCode, now, readJson, writeJson, withLock, historyPath, listSessions, directorySize } = require('./storage.cjs');
const { workspaceSnapshot, logicalThreadId, defaultDataBase, sameResolvedPath, discoverWorkspaceIdentities, cliContext } = require('./workspace.cjs');
const { transcriptIdentity, sameTranscriptSource, collectUnseenDeltas, verifyDeltaChecksums } = require('./transcript.cjs');
const { renderMarkdown, renderRestoreContext, writeCheckpoint } = require('./format.cjs');
const { assessRestore } = require('./recovery.cjs');

/** @param {Env} env @param {Workspace} workspace */
function cliBase(env, workspace) {
  return defaultDataBase(env, workspace);
}

/** @param {Context} ctx */
function listHistory(ctx) {
  let entries;
  try { entries = fs.readdirSync(ctx.history); } catch (error) {
    if (errorCode(error) === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((entry) => /^generation-\d+\.json$/.test(entry))
    .map((entry) => readJson(path.join(ctx.history, entry)))
    .filter(Boolean)
    .sort((left, right) => left.generation - right.generation);
}

/** @param {string[]} argv @param {string} name */
function option(argv, name) {
  const index = argv.indexOf(name);
  return index === -1 ? null : argv[index + 1];
}

const help = `Usage: node context-checkpoint.cjs COMMAND [options]
  doctor                         Check runtime and user configuration
  init --root DIR [--root DIR ...] [--model ID] [--every N] [--timeout-ms N]
       [--strategy fixed|adaptive] [--apply]
                                 Preview automatic summaries for these roots.
                                 --apply creates a new user config and enables
                                 future model calls that may consume quota.
  sessions [--storage | --discover]
  status | history | show [--generation N] | show-context
  refresh [--schema | --input FILE]   Save a note (default input is stdin)
  semantic --input FILE              Replace a committed note
  record [--schema] | events         Add an event from stdin or read the journal
  prune --thread-id ID [--keep N] [--apply]
  gc [--orphan-workspace FULL_ID [--apply]]
Select a thread with --thread-id ID. Cleanup defaults to preview.
`;

/** @param {string[]} args @param {Env} env */
function init(args, env) {
  /** @type {string[]} */
  const roots = [];
  /** @type {Map<string,string>} */
  const options = new Map();
  const apply = args.at(-1)==='--apply';
  const flags = apply ? args.slice(0,-1) : args;
  for (let i=0; i<flags.length; i+=2) {
    const key = flags[i], value = flags[i+1];
    if (!value || value.startsWith('--')) throw Error('missing value for '+key);
    if (key==='--root') {
      const dir = fs.realpathSync(value);
      if (!fs.statSync(dir).isDirectory()) throw Error('expected a project directory');
      if (!roots.includes(dir)) roots.push(dir);
      continue;
    }
    if (!['--every','--strategy','--model','--timeout-ms'].includes(key) || options.has(key)) {
      throw Error('unexpected or repeated option '+key);
    }
    if ((key==='--every' || key==='--timeout-ms') && !/^[1-9]\d*$/.test(value)) throw Error('invalid '+key);
    options.set(key,value);
  }
  if (!roots.length) throw Error('init requires --root DIR (see --help)');
  const config = {mode:'astra', roots, every:Number(options.get('--every') ?? 3),
    strategy:options.get('--strategy') ?? 'fixed', model:options.get('--model') ?? settings.DEFAULT_MODEL,
    timeoutMs:Number(options.get('--timeout-ms') ?? settings.DEFAULT_TIMEOUT), fallback:'local'};
  settings.validateConfig(config);
  if (config.strategy==='adaptive') settings.sqlite();
  const file = settings.configPath(env);
  if (apply) {
    fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
    // Publish only a fully written file and never replace an existing config.
    const temp = fs.mkdtempSync(file+'.');
    const draft = path.join(temp,'config.json');
    try {
      fs.writeFileSync(draft,JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:0o600});
      fs.linkSync(draft,file);
    } catch (error) {
      if (errorCode(error)==='EEXIST') throw Error('context-checkpoint.json already exists, use doctor to inspect it');
      throw error;
    } finally { fs.rmSync(temp,{recursive:true,force:true}); }
  }
  return {file,created:apply,config,notice:'Automatic summaries may consume model quota.'};
}

/** @param {string[]} argv @param {Env} env */
function runCli(argv, env) {
  const command = argv[0];
  if (command==='help' || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(help);
    return;
  }
  if (!['init','doctor','sessions','status','history','show','show-context','refresh','semantic','record','events','prune','gc'].includes(command)) {
    throw Error('unknown command, use --help');
  }
  if (command==='doctor' || command==='init') {
    const result = command==='doctor' ? settings.doctor(env) : init(argv.slice(1),env);
    process.stdout.write(JSON.stringify(result,null,2)+'\n');
    if ('ok' in result && !result.ok) process.exitCode = 1;
    return;
  }
  if (['events','record'].includes(command) && !argv.includes('--schema')) settings.sqlite();
  // CLI shells may lack PLUGIN_DATA. Use the same storage as the scoped hooks.
  const scoped = settings.profile({cwd:process.cwd()},env,true);
  if (scoped) env = {...env,astraProfile:scoped,PLUGIN_DATA:undefined};
  if (command === 'prune' || command === 'gc') {
    process.stdout.write(JSON.stringify(require('./maintenance.cjs').maintenance(argv,env),null,2)+'\n');
    return;
  }
  if (command === 'sessions') {
    const workspace = workspaceSnapshot(process.cwd());
    const base = cliBase(env, workspace);
    if (argv.includes('--discover')) {
      process.stdout.write(`${JSON.stringify({
        current_workspace_identity: workspace.identity,
        alternate_identities: discoverWorkspaceIdentities(env, workspace),
      }, null, 2)}\n`);
      return;
    }
    const includeStorage = argv.includes('--storage');
    const sessions = listSessions(base).map((storage) => {
      const sessionDir = path.join(base, 'sessions', storage);
      const current = readJson(path.join(sessionDir, 'current.json'));
      const threadId = current ? logicalThreadId(current) : storage;
      const summary = {
        stored_bytes: includeStorage ? directorySize(sessionDir) : undefined,
        selector: threadId,
        kind: current?.agent_id ? 'agent' : 'root',
        session_id: current?.session_id || storage,
        agent_id: current?.agent_id || null,
        thread_id: threadId,
        generation: current?.generation || 0,
        status: current?.status || 'unknown',
        delta_bytes: current?.transcript_delta?.bytes || 0,
        semantic_source: current?.semantic_source || 'empty',
        updated_at: current?.completed_at || current?.created_at || null,
      };
      if (includeStorage) {
        Object.assign(summary, assessRestore(current, { workspace }));
      }
      return summary;
    }).sort((left, right) => left.selector.localeCompare(right.selector));
    const output = includeStorage
      ? {
        sessions,
        workspace_total_bytes: sessions.reduce((total, session) => total + (session.stored_bytes || 0), 0),
      }
      : sessions;
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    return;
  }
  if (command === 'refresh' && argv.includes('--schema')) {
    process.stdout.write(JSON.stringify({ schema, maxTotalCharacters: total }) + '\n');
    return;
  }
  const event = command === 'record' || command === 'events';
  if (event && argv.includes('--schema')) {
    process.stdout.write(JSON.stringify(require('./policy.cjs').schema)+'\n');
    return;
  }
  const refresh = command === 'refresh' || event;
  const requested = option(argv, '--thread-id');
  const selector = requested || (refresh && env.CODEX_THREAD_ID) || null;
  if (refresh && (!selector || argv.includes('--session-id') ||
    (requested && env.CODEX_THREAD_ID && env.CODEX_THREAD_ID !== requested))) {
    throw new Error('refresh requires a matching thread id');
  }
  if (command === 'semantic' && !requested && !option(argv, '--session-id')) {
    throw new Error('semantic requires an explicit thread selector');
  }
  const ctx = cliContext(env, selector, option(argv, '--session-id'));
  const checkpoint = readJson(ctx.current);
  if (!checkpoint) throw new Error('checkpoint state is missing');
  if (event) {
    if (!env.astraProfile?.adaptive || checkpoint.agent_id || logicalThreadId(checkpoint)!==selector ||
      checkpoint.workspace_before.identity !== ctx.workspace.identity) throw Error('adaptive root thread required');
    const journal = require('./journal.cjs');
    const result = withLock(ctx.lock,()=>{
      const current = readJson(ctx.current);
      if (!['complete','registered'].includes(current.status)) throw Error('checkpoint in progress');
      const d = current.transcript_delta;
      const stat = fs.statSync(d.path);
      if (!sameTranscriptSource(d.path,stat,{path:d.path,offset:d.end_offset,source_identity:d.source_identity})) throw Error('changed transcript');
      if (command==='events') return journal.history(ctx,{...d,end_offset:stat.size},sameTranscriptSource);
      return journal.record(ctx,JSON.parse(fs.readFileSync(0,'utf8')),
        {path:d.path,offset:stat.size,source_identity:transcriptIdentity(d.path,stat)});
    });
    if ('action' in result && result.action==='locked') throw Error('checkpoint locked');
    process.stdout.write(JSON.stringify(result)+'\n');
    return;
  }
  if (command === 'status') {
    const backlog = collectUnseenDeltas(ctx, checkpoint.semantic_generation || 0, checkpoint);
    const meta = readJson(ctx.meta, {});
    const anchor = meta.manual_semantic_anchor;
    process.stdout.write(`${JSON.stringify({
      ...checkpoint,
      ...assessRestore(checkpoint, ctx),
      manual_pending: !!anchor && anchor.generation === checkpoint.generation,
      completed_compactions: meta.completed_generations || 0,
      semantic_backlog_complete: backlog.complete,
      semantic_backlog_reason: backlog.complete ? null : backlog.reason,
      semantic_backlog_gap_generation: backlog.complete ? null : backlog.generation,
      unseen_delta_paths: backlog.complete ? backlog.paths : [],
    }, null, 2)}\n`);
    return;
  }
  if (command === 'show-context') {
    process.stdout.write(renderRestoreContext(checkpoint));
    return;
  }
  if (command === 'show') {
    const generationText = option(argv, '--generation');
    if (generationText === null) {
      process.stdout.write(fs.readFileSync(ctx.markdown, 'utf8'));
      return;
    }
    const generation = Number(generationText);
    if (!/^\d+$/.test(generationText) || !Number.isSafeInteger(generation)) {
      throw new Error('--generation must be a non-negative safe integer');
    }
    const selected = readJson(historyPath(ctx, generation));
    if (!selected) throw new Error(`generation ${generation} is not retained`);
    process.stdout.write(renderMarkdown(selected));
    return;
  }
  if (command === 'history') {
    const history = listHistory(ctx).map((item) => ({
      generation: item.generation,
      status: item.status,
      trigger: item.trigger,
      delta_bytes: item.transcript_delta?.bytes || 0,
      semantic_source: item.semantic_source || 'empty',
      created_at: item.created_at || null,
      completed_at: item.completed_at || null,
    }));
    process.stdout.write(`${JSON.stringify(history, null, 2)}\n`);
    return;
  }
  if (refresh || command === 'semantic') {
    const inputPath = option(argv, '--input') || (refresh ? '-' : null);
    if (!inputPath) throw new Error('semantic requires --input <file|->');
    const raw = inputPath === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(path.resolve(inputPath), 'utf8');
    const semantic = validateSemantic(JSON.parse(raw));
    const result = withLock(ctx.lock, () => {
      const current = readJson(ctx.current);
      const meta = readJson(ctx.meta);
      if (!current || !['complete', 'registered'].includes(current.status)) {
        throw new Error('semantic requires a complete checkpoint');
      }
      if (refresh && logicalThreadId(current) !== selector) throw new Error('thread selector mismatch');
      if (current.generation !== meta?.generation || current.workspace_before.identity !== ctx.workspace.identity) {
        throw new Error('generation or workspace changed');
      }
      const backlog = collectUnseenDeltas(ctx, current.semantic_generation || 0, current);
      if (!backlog.complete && !['delta_referenced', 'delta_skipped-too-large'].includes(backlog.reason)) {
        throw new Error('unusable history: ' + backlog.reason);
      }
      if (backlog.complete) {
        const failure = verifyDeltaChecksums(backlog.deltas);
        if (failure) throw new Error(failure.error);
      }
      const cursor = current.status === 'registered'
        ? { path: current.transcript_delta.path, offset: current.transcript_delta.end_offset,
          source_identity: current.transcript_delta.source_identity } : meta?.cursor;
      if (!cursor?.path
        || !cursor.source_identity
        || !Number.isInteger(cursor.offset)
        || !sameResolvedPath(cursor.path, current.transcript_delta?.path)
        || cursor.offset !== current.transcript_delta?.end_offset
        || !fs.existsSync(cursor.path)) {
        throw new Error('semantic requires a committed transcript cursor');
      }
      const transcript = path.resolve(cursor.path);
      const stat = fs.statSync(transcript);
      if (!sameTranscriptSource(transcript, stat, cursor)) {
        throw new Error('committed transcript source has changed');
      }
      const liveIdentity = transcriptIdentity(transcript, stat);
      current.semantic = semantic;
      current.semantic_generation = current.generation;
      current.semantic_source = 'manual';
      current.semantic_updated_at = now();
      current.semantic_transcript = {
        path: transcript,
        end_offset: cursor.offset,
        source_identity: cursor.source_identity,
      };
      current.semantic_snapshot = {
        path: transcript,
        end_offset: stat.size,
        source_identity: liveIdentity,
      };
      meta.semantic_generation = current.generation;
      meta.manual_semantic_anchor = {
        generation: current.generation,
        path: transcript,
        offset: stat.size,
        source_identity: liveIdentity,
      };
      writeCheckpoint(ctx, current);
      writeJson(ctx.meta, meta);
      const saved = readJson(ctx.current);
      const state = readJson(ctx.meta);
      const registered = current.status === 'registered';
      if (state.manual_semantic_anchor?.generation !== current.generation ||
        saved.semantic_generation !== current.generation || saved.semantic_source !== 'manual' ||
        !saved.semantic_transcript || JSON.stringify(saved.semantic) !== JSON.stringify(semantic) ||
        (!registered && !assessRestore(saved, ctx, true).restore_eligible)) {
        throw new Error('manual checkpoint readback failed');
      }
      return { thread: logicalThreadId(saved), generation: current.generation,
        state: registered ? 'seed' : 'saved', compact_before_next_prompt: true,
        coverage: backlog.complete ? (registered ? 'live-only' : 'available') : backlog.reason,
        payload: renderRestoreContext(saved) };
    });
    if (result && 'action' in result && result.action === 'locked') throw new Error('checkpoint is locked by another process');
    process.stdout.write((refresh ? JSON.stringify(result) : ctx.markdown) + '\n');
    return;
  }
  throw new Error(`unknown command: ${command}`);
}

module.exports = { runCli };
