'use strict';

/** @typedef {import('./types').Env} Env */
/** @typedef {import('./types').HookInput} HookInput */
/** @typedef {import('./types').HookContext} HookContext */
/** @typedef {import('./types').Dependencies} Dependencies */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const astra = require('./astra.cjs');
const { validateSemantic } = require('./contract.cjs');
const { message, now, readJson, writeJson, withLock } = require('./storage.cjs');
const { idlePrompt, workspaceSnapshot, verifiedLegacyRecoveryPath, resolveContext, resolveLifecycleContext } = require('./workspace.cjs');
const { transcriptIdentity, semanticCoversDelta, manualAnchorCoversDelta, captureTranscriptDelta } = require('./transcript.cjs');
const { emptySemantic, renderMarkdown, renderRestoreContext, writeCheckpoint } = require('./format.cjs');
const { shouldRunSidecar, runSidecar } = require('./sidecar.cjs');
const { clearRecovery, writeRecoveryState, reconcileCompletedCheckpoint, finishCheckpoint, handlePostCompact, deliverRecovery, clearManualSemanticAnchor } = require('./recovery.cjs');
const { summarizeCheckpoint } = require('./summarizer.cjs');
const { runCli } = require('./cli.cjs');

const SCHEMA_VERSION = 1;

/** @param {HookInput} input @param {Env} env @param {Dependencies} deps */
function handlePreCompact(input, env, deps) {
  const ctx = resolveContext(input, env);
  return withLock(ctx.lock, () => {
    const meta = readJson(ctx.meta, {
      schema_version: SCHEMA_VERSION,
      session_id: input.session_id,
      agent_id: input.agent_id || null,
      thread_id: ctx.threadId,
      generation: 0,
      completed_generations: 0,
      semantic_generation: 0,
      cursor: { path: null, offset: 0 },
    });
    const previous = readJson(ctx.current);
    if (previous?.status === 'complete'
      && meta.generation === previous.generation
      && meta.pending_turn_id === previous.turn_id) {
      reconcileCompletedCheckpoint(ctx, input, env, previous, meta);
    }
    const legacyRecovery = verifiedLegacyRecoveryPath(input, env);
    if (previous?.status === 'complete' && previous.recovery_state === 'pending') {
      writeRecoveryState(ctx, previous, 'retired');
    }
    clearRecovery(ctx.recovery);
    if (legacyRecovery) clearRecovery(legacyRecovery);
    if (!Number.isInteger(meta.completed_generations)) {
      meta.completed_generations = previous?.status === 'complete'
        ? meta.generation
        : Math.max(0, meta.generation - 1);
    }
    if (previous?.status === 'preparing'
      && previous.turn_id === input.turn_id
      && previous.trigger === input.trigger) {
      return { action: 'duplicate', generation: previous.generation };
    }
    if (previous?.status === 'preparing') {
      previous.status = 'interrupted';
      previous.interrupted_at = now();
      writeCheckpoint(ctx, previous);
    }

    const generation = meta.generation + 1;
    const transcriptDelta = captureTranscriptDelta(input, meta, ctx, generation, env);
    const manualCarry = previous?.semantic_source === 'manual'
      && meta.manual_semantic_anchor?.generation === previous.generation
      && manualAnchorCoversDelta(meta.manual_semantic_anchor, transcriptDelta);
    delete meta.manual_semantic_anchor;
    const checkpoint = {
      schema_version: SCHEMA_VERSION,
      session_id: input.session_id,
      agent_id: input.agent_id || null,
      thread_id: ctx.threadId,
      turn_id: input.turn_id,
      generation,
      status: 'preparing',
      trigger: input.trigger,
      model: input.model || null,
      created_at: now(),
      workspace_before: ctx.workspace,
      transcript_delta: transcriptDelta,
      semantic: previous?.semantic || emptySemantic(),
      semantic_generation: previous?.semantic_generation || 0,
      semantic_source: previous?.semantic_source || 'empty',
      semantic_transcript: previous?.semantic_transcript || null,
      sidecar: { status: 'disabled' },
      ...(env.astraProfile?.adaptive && transcriptDelta.mode === 'append' ? {
        event_cursor:previous?.event_cursor || 0, last_note_at:previous?.last_note_at || 0,
        pending_signal:previous?.pending_signal || false,
        retry:previous?.retry,
      } : {}),
    };
    meta.generation = generation;
    meta.pending_turn_id = input.turn_id;
    writeJson(ctx.meta, meta);
    writeCheckpoint(ctx, checkpoint);

    if (manualCarry || (previous?.status !== 'registered' && semanticCoversDelta(checkpoint.semantic_transcript, checkpoint.transcript_delta))) {
      checkpoint.semantic_generation = generation;
      checkpoint.semantic_transcript = {
        path: checkpoint.transcript_delta.path,
        end_offset: checkpoint.transcript_delta.end_offset,
        source_identity: checkpoint.transcript_delta.source_identity,
      };
      meta.semantic_generation = generation;
      writeCheckpoint(ctx, checkpoint);
      writeJson(ctx.meta, meta);
    }

    summarizeCheckpoint(checkpoint, ctx, env, deps, meta);
    return { action: 'prepared', generation };
  });
}

// Generation zero binds the first manual note without advancing the capture cursor.
/** @param {HookInput} input @param {HookContext} ctx */
function registerFirstPrompt(input, ctx) {
  if (fs.existsSync(ctx.current) || !fs.existsSync(input.transcript_path)) return;
  withLock(ctx.lock, () => {
    if (fs.existsSync(ctx.current) || fs.existsSync(ctx.meta)) return;
    const file = path.resolve(input.transcript_path);
    const stat = fs.statSync(file);
    const source = transcriptIdentity(file, stat);
    const base = { schema_version: SCHEMA_VERSION, session_id: input.session_id, agent_id: null,
      thread_id: ctx.threadId, generation: 0, semantic_generation: 0 };
    writeJson(ctx.meta, { ...base, completed_generations: 0, cursor: { path: null, offset: 0 } });
    writeCheckpoint(ctx, { ...base, workspace_before: ctx.workspace, status: 'registered', trigger: 'prompt',
      created_at: now(), semantic_source: 'empty', semantic: emptySemantic(),
      transcript_delta: { status: 'registered', path: file, bytes: 0, start_offset: 0, end_offset: stat.size, source_identity: source } });
  });
}

/** @param {HookInput} input @param {Env} env @param {Partial<Dependencies>} deps */
function handleHook(input, env = process.env, deps = {}) {
  const resolved = { spawnSync, runSidecar, ...deps };
  if (input.hook_event_name === 'PreCompact') return handlePreCompact(input, env, resolved);
  if (input.hook_event_name === 'PostCompact') return handlePostCompact(input, env);
  if (input.hook_event_name === 'SessionStart' && input.source === 'compact') {
    let ctx = null;
    if (!input.agent_id) {
      ctx = resolveContext(input, env);
      finishCheckpoint(ctx, input, env, 'sessionstart-fallback');
    }
    return deliverRecovery(input, env, 'SessionStart', resolved.emitHookOutput, ctx);
  }
  if (input.hook_event_name === 'UserPromptSubmit') {
    if (idlePrompt(input, env)) return null;
    const root = resolveContext(input, env, false);
    if (env.astraProfile) registerFirstPrompt(input, root);
    const ctx = resolveLifecycleContext(input, env, false, root);
    if (!ctx) return null;
    try {
      return deliverRecovery(input, env, 'UserPromptSubmit', resolved.emitHookOutput, ctx);
    } finally {
      clearManualSemanticAnchor(ctx);
    }
  }
  return null;
}

/** @param {Env} env */
function main(argv = process.argv.slice(2), env = process.env) {
  const cli = ['doctor', 'prune', 'gc', 'sessions', 'status', 'show', 'show-context', 'history', 'semantic', 'refresh', 'record', 'events'].includes(argv[0]);
  try {
    // Skill shells may lack PLUGIN_DATA. Scoped hooks and the CLI must select
    // the same user-level workspace even when launched by different hosts.
    if (argv[0] === 'doctor') {
      const report = require('./settings.cjs').doctor(env);
      process.stdout.write(JSON.stringify(report, null, 2)+'\n');
      if (!report.ok) process.exitCode = 1;
      return;
    }
    if (cli) {
      if (['events','record'].includes(argv[0]) && !argv.includes('--schema')) require('./settings.cjs').sqlite();
      const scoped = astra.profile({cwd: process.cwd()}, env, true);
      return runCli(argv, scoped ? { ...env, astraProfile:scoped, PLUGIN_DATA: undefined } : env);
    }
    if (env.CONTEXT_CHECKPOINT_HOOK_ACTIVE === '1') return;
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const selected = astra.profile(input, env);
    if (selected === null) return;
    if (selected) env = { ...env, PLUGIN_DATA: undefined, astraProfile: selected, CONTEXT_CHECKPOINT_RETENTION_GENERATIONS: '12' };
    const output = handleHook(input, env, {
      emitHookOutput(payload) {
        fs.writeSync(1, `${JSON.stringify(payload)}\n`);
      },
    });
    if (output && 'hookSpecificOutput' in output) {
      process.stdout.write(`${JSON.stringify(output)}\n`);
    }
  } catch (error) {
    process.stderr.write(`context-checkpoint: ${message(error)}\n`);
    if (cli) process.exitCode = 1;
  }
}

module.exports = {
  captureTranscriptDelta,
  emptySemantic,
  handleHook,
  main,
  renderMarkdown,
  renderRestoreContext,
  resolveContext,
  runSidecar,
  shouldRunSidecar,
  validateSemantic,
  workspaceSnapshot,
};

if (require.main === module) main();
