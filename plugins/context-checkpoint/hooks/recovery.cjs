'use strict';

/** @typedef {import('./types').Env} Env */
/** @typedef {import('./types').HookInput} HookInput */
/** @typedef {import('./types').Context} Context */
/** @typedef {import('./types').HookContext} HookContext */
/** @typedef {import('./types').State} State */
/** @typedef {import('./types').Checkpoint} Checkpoint */
/** @typedef {import('./types').Dependencies} Dependencies */

const fs = require('node:fs');
const path = require('node:path');
const { keys: SEMANTIC_KEYS, validateSemantic } = require('./contract.cjs');
const { message, errorCode, sha256, now, readJson, writeJson, withLock } = require('./storage.cjs');
const { verifiedLegacyRecoveryPath, resolveContext, sameResolvedPath, resolveLifecycleContext } = require('./workspace.cjs');
const { transcriptIdentity, sameTranscriptSource } = require('./transcript.cjs');
const { emptySemantic, renderRestoreContext, writeCheckpoint } = require('./format.cjs');

const {pruneOldGenerations} = require('./maintenance.cjs');

/** @param {string} file */
function clearRecovery(file) {
  try { fs.unlinkSync(file); } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
}

/** @param {HookContext} ctx @param {Checkpoint} checkpoint */
function armRecovery(ctx, checkpoint) {
  writeJson(ctx.recovery, {
    generation: checkpoint.generation,
    session_id: checkpoint.session_id,
    agent_id: checkpoint.agent_id,
    thread_id: checkpoint.thread_id,
    turn_id: checkpoint.turn_id,
    created_at: now(),
  });
}

/** @param {Context} ctx @param {Checkpoint} checkpoint @param {string} state */
function writeRecoveryState(ctx, checkpoint, state) {
  checkpoint.recovery_state = state;
  writeJson(ctx.current, checkpoint);
}

/** @param {Checkpoint} checkpoint @param {State} meta @param {string[]} recoveryFiles */
function recoveryState(checkpoint, meta, recoveryFiles) {
  if (['pending', 'delivered', 'retired'].includes(checkpoint.recovery_state || '')) {
    return checkpoint.recovery_state;
  }
  if (meta.last_recovery_delivery?.generation === checkpoint.generation
    && meta.last_recovery_delivery.status === 'local_output_succeeded') return 'delivered';
  for (const file of recoveryFiles) {
    try {
      if (readJson(file)?.generation === checkpoint.generation) return 'pending';
    } catch {}
  }
  return meta.pending_turn_id === checkpoint.turn_id ? 'pending' : 'retired';
}

/** @param {HookContext} ctx @param {HookInput} input @param {Env} env @param {Checkpoint} checkpoint @param {State} meta */
function reconcileCompletedCheckpoint(ctx, input, env, checkpoint, meta) {
  const legacyRecovery = verifiedLegacyRecoveryPath(input, env);
  const recoveryFiles = [ctx.recovery, legacyRecovery].filter(file => file !== null);
  const completedNow = meta.pending_turn_id === checkpoint.turn_id;
  checkpoint.recovery_state = recoveryState(checkpoint, meta, recoveryFiles);
  meta.pending_turn_id = null;
  if (completedNow) meta.completed_generations = (meta.completed_generations || 0) + 1;
  meta.semantic_generation = Math.max(meta.semantic_generation || 0, checkpoint.semantic_generation || 0);
  if (checkpoint.transcript_delta.path && ['captured', 'skipped-too-large', 'referenced'].includes(checkpoint.transcript_delta.status)) {
    meta.cursor = {
      path: checkpoint.transcript_delta.path,
      offset: checkpoint.transcript_delta.end_offset,
      source_identity: checkpoint.transcript_delta.source_identity,
    };
  }
  writeCheckpoint(ctx, checkpoint);
  writeJson(ctx.meta, meta);
  if (checkpoint.recovery_state === 'pending') {
    armRecovery(ctx, checkpoint);
    if (legacyRecovery) clearRecovery(legacyRecovery);
  } else {
    for (const file of recoveryFiles) clearRecovery(file);
  }
  pruneOldGenerations(ctx, checkpoint.generation, meta.semantic_generation, env);
}

/** @param {HookContext} ctx @param {HookInput} input @param {Env} env @param {string} completionSource */
function finishCheckpoint(ctx, input, env, completionSource) {
  const stale = completionSource === 'postcompact' ? 'stale-postcompact' : 'stale-sessionstart';
  return withLock(ctx.lock, () => {
    const meta = readJson(ctx.meta);
    const checkpoint = readJson(ctx.current);
    if (!meta
      || !checkpoint
      || meta.generation !== checkpoint.generation
      || checkpoint.session_id !== input.session_id
      || !sameResolvedPath(checkpoint.transcript_delta?.path, input.transcript_path)
      || (completionSource === 'postcompact' && checkpoint.turn_id !== input.turn_id)
      || (completionSource === 'sessionstart-fallback' && (input.agent_id || checkpoint.agent_id))) {
      return { action: stale };
    }
    if (checkpoint.status === 'complete') {
      reconcileCompletedCheckpoint(ctx, input, env, checkpoint, meta);
      return { action: 'already-complete', generation: checkpoint.generation };
    }
    if (checkpoint.status !== 'preparing') return { action: stale };
    checkpoint.status = 'complete';
    checkpoint.recovery_state = 'pending';
    checkpoint.completed_at = now();
    checkpoint.completion_source = completionSource;
    checkpoint.workspace_after = ctx.workspace;
    const transcript = input.transcript_path ? path.resolve(input.transcript_path) : null;
    checkpoint.postcompact_transcript = null;
    if (transcript) {
      try {
        const stat = fs.statSync(transcript);
        checkpoint.postcompact_transcript = {
          path: transcript,
          end_offset: stat.size,
          source_identity: transcriptIdentity(transcript, stat),
        };
      } catch {}
    }
    reconcileCompletedCheckpoint(ctx, input, env, checkpoint, meta);
    return { action: 'completed', generation: checkpoint.generation };
  });
}

/** @param {HookInput} input @param {Env} env */
function handlePostCompact(input, env) {
  const ctx = resolveLifecycleContext(input, env);
  if (!ctx) return { action: 'stale-postcompact' };
  return finishCheckpoint(ctx, input, env, 'postcompact');
}

/** @param {Checkpoint} checkpoint @param {Pick<Context,'workspace'>} ctx */
function assessRestore(checkpoint, ctx, allowAppend = false) {
  if (!checkpoint) return { restore_eligible: false, restore_reason: 'checkpoint_missing' };
  if (checkpoint.status !== 'complete') return { restore_eligible: false, restore_reason: 'checkpoint_incomplete' };
  if (checkpoint.workspace_before.identity !== ctx.workspace.identity) {
    return { restore_eligible: false, restore_reason: 'workspace_mismatch' };
  }
  if (checkpoint.semantic_source === 'astra' && checkpoint.semantic_generation !== checkpoint.generation) {
    return { restore_eligible: false, restore_reason: 'astra_not_refreshed' };
  }
  const semantic = checkpoint.semantic || emptySemantic();
  if (!semantic.goal && !SEMANTIC_KEYS.some((key) => semantic[key]?.length)) {
    return { restore_eligible: false, restore_reason: 'semantic_empty' };
  }
  if (typeof semantic.goal !== 'string' || !/\S/.test(semantic.goal)) {
    return { restore_eligible: false, restore_reason: 'goal_missing' };
  }
  if (!Array.isArray(semantic.next_actions)
    || semantic.next_actions.length === 0
    || semantic.next_actions.every((item) => typeof item !== 'string' || !/\S/.test(item))) {
    return { restore_eligible: false, restore_reason: 'next_action_missing' };
  }
  try {
    validateSemantic(semantic);
  } catch {
    return { restore_eligible: false, restore_reason: 'semantic_invalid' };
  }
  const coverage = checkpoint.semantic_transcript;
  if (!coverage?.path) return { restore_eligible: false, restore_reason: 'coverage_missing' };
  if (coverage.end_offset !== checkpoint.transcript_delta.end_offset) {
    return { restore_eligible: false, restore_reason: 'coverage_mismatch' };
  }
  const snapshot = checkpoint.semantic_snapshot || checkpoint.postcompact_transcript;
  if (!snapshot) return { restore_eligible: false, restore_reason: 'postcompact_snapshot_missing' };
  const transcript = snapshot.path;
  if (!transcript || !fs.existsSync(transcript)) {
    return { restore_eligible: false, restore_reason: 'transcript_missing' };
  }
  let stat;
  try { stat = fs.statSync(transcript); } catch {
    return { restore_eligible: false, restore_reason: 'transcript_unavailable' };
  }
  if (stat.size < snapshot.end_offset || (!allowAppend && stat.size > snapshot.end_offset)) {
    return { restore_eligible: false, restore_reason: 'unexpected_transcript_tail' };
  }
  let semanticSource = false;
  try {
    semanticSource = sameTranscriptSource(path.resolve(transcript), stat, {
      path: coverage.path,
      offset: coverage.end_offset,
      source_identity: coverage.source_identity,
    });
  } catch {}
  if (!semanticSource) {
    return { restore_eligible: false, restore_reason: 'semantic_source_changed' };
  }
  let sameSource = false;
  try {
    sameSource = sameTranscriptSource(path.resolve(transcript), stat, {
      path: transcript,
      offset: snapshot.end_offset,
      source_identity: snapshot.source_identity,
    });
  } catch {}
  if (!sameSource) {
    return { restore_eligible: false, restore_reason: 'transcript_source_changed' };
  }
  return { restore_eligible: true, restore_reason: 'eligible' };
}

/** @param {HookInput} input @param {Env} env @param {string} hookEventName @param {Dependencies['emitHookOutput']} emitHookOutput @param {HookContext|null} resolvedContext */
function deliverRecovery(input, env, hookEventName, emitHookOutput, resolvedContext = null) {
  const ctx = resolvedContext || (hookEventName === 'UserPromptSubmit'
    ? resolveLifecycleContext(input, env, false)
    : resolveContext(input, env, false));
  if (!ctx) return null;
  const storedIdentity = readJson(ctx.current);
  const recoveryInput = storedIdentity
    ? {
      ...input,
      session_id: storedIdentity.session_id,
      agent_id: storedIdentity.agent_id || undefined,
    }
    : input;
  const legacyRecovery = verifiedLegacyRecoveryPath(recoveryInput, env);
  const clearPending = () => {
    clearRecovery(ctx.recovery);
    if (legacyRecovery) clearRecovery(legacyRecovery);
  };
  const result = withLock(ctx.lock, () => {
    const checkpoint = readJson(ctx.current);
    if (!checkpoint) return null;
    const meta = readJson(ctx.meta, {});
    if (checkpoint.status === 'complete'
      && meta.generation === checkpoint.generation
      && meta.pending_turn_id === checkpoint.turn_id) {
      reconcileCompletedCheckpoint(ctx, recoveryInput, env, checkpoint, meta);
    }
    if (checkpoint.recovery_state === 'delivered') {
      const receipt = meta.last_recovery_delivery;
      if (receipt?.generation === checkpoint.generation && receipt.status === 'attempting') {
        receipt.status = 'local_output_succeeded';
        receipt.local_output_succeeded_at = checkpoint.recovery_delivered_at || now();
        writeJson(ctx.meta, meta);
      }
      clearPending();
      return null;
    }
    if (checkpoint.recovery_state === 'retired') {
      clearPending();
      return null;
    }
    let recovery = fs.existsSync(ctx.recovery) ? ctx.recovery : legacyRecovery;
    if (!recovery && checkpoint.recovery_state === 'pending') {
      armRecovery(ctx, checkpoint);
      recovery = ctx.recovery;
    }
    if (!recovery) return null;
    const pending = readJson(recovery);
    if (!pending || pending.generation !== checkpoint.generation) return null;
    const legacyThreadId = String(checkpoint.agent_id || checkpoint.session_id);
    if (pending.thread_id && ![ctx.threadId, legacyThreadId].includes(pending.thread_id)) return null;
    if (!sameResolvedPath(checkpoint.transcript_delta?.path, input.transcript_path)) return null;
    if (checkpoint.recovery_state !== 'pending') {
      writeRecoveryState(ctx, checkpoint, 'pending');
    }
    const allowAppend = hookEventName === 'SessionStart'
      || hookEventName === 'UserPromptSubmit';
    if (hookEventName === 'UserPromptSubmit'
      && (typeof input.turn_id !== 'string' || !input.turn_id)) {
      writeRecoveryState(ctx, checkpoint, 'retired');
      clearPending();
      return null;
    }
    const assessment = assessRestore(checkpoint, ctx, allowAppend);
    if (!assessment.restore_eligible) {
      writeRecoveryState(ctx, checkpoint, 'retired');
      clearPending();
      return null;
    }
    const additionalContext = renderRestoreContext(checkpoint);
    const output = {
      hookSpecificOutput: {
        hookEventName,
        additionalContext,
      },
    };
    const previous = meta.last_recovery_delivery;
    const receipt = {
      local_output_succeeded_at: /** @type {string|undefined} */ (undefined),
      generation: checkpoint.generation,
      event: hookEventName,
      attempt_count: previous?.generation === checkpoint.generation
        ? (previous.attempt_count || 0) + 1
        : 1,
      attempted_at: now(),
      payload_bytes: Buffer.byteLength(additionalContext, 'utf8'),
      payload_sha256: sha256(additionalContext),
      status: 'attempting',
      error: /** @type {string|null} */ (null),
    };
    meta.last_recovery_delivery = receipt;
    writeJson(ctx.meta, meta);
    if (emitHookOutput) {
      try {
        emitHookOutput(output);
      } catch (error) {
        receipt.status = 'output_failed';
        receipt.error = String(message(error)).slice(0, 2000);
        writeJson(ctx.meta, meta);
        throw error;
      }
    }
    receipt.status = 'local_output_succeeded';
    receipt.local_output_succeeded_at = now();
    checkpoint.recovery_delivered_at = receipt.local_output_succeeded_at;
    writeRecoveryState(ctx, checkpoint, 'delivered');
    writeJson(ctx.meta, meta);
    clearPending();
    return emitHookOutput ? { action: 'delivered' } : output;
  });
  return result && 'action' in result && result.action === 'locked' ? null : result;
}

/** @param {HookContext|null} ctx */
function clearManualSemanticAnchor(ctx) {
  if (!ctx) return;
  withLock(ctx.lock, () => {
    const meta = readJson(ctx.meta);
    if (!meta?.manual_semantic_anchor) return;
    delete meta.manual_semantic_anchor;
    writeJson(ctx.meta, meta);
  });
}


module.exports = { clearRecovery, writeRecoveryState, reconcileCompletedCheckpoint, finishCheckpoint, handlePostCompact, assessRestore, deliverRecovery, clearManualSemanticAnchor };
