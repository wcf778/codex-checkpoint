'use strict';

/** @typedef {import('./types').Env} Env */
/** @typedef {import('./types').HookContext} HookContext */
/** @typedef {import('./types').State} State */
/** @typedef {import('./types').Summary} Summary */
/** @typedef {import('./types').Checkpoint} Checkpoint */
/** @typedef {import('./types').Dependencies} Dependencies */
/** @typedef {import('./types').Request} Request */

const fs = require('node:fs');
const { sidecarDue, shouldRunSidecar } = require('./sidecar.cjs');
const astra = require('./astra.cjs');
const { validateSemantic } = require('./contract.cjs');
const { writeJson, executableOnPath } = require('./storage.cjs');
const { sameTranscriptSource, collectUnseenDeltas, verifyDeltaChecksums } = require('./transcript.cjs');
const { writeCheckpoint } = require('./format.cjs');

/** @param {Request} request @returns {Summary|undefined} */
function chatSummary({checkpoint, ctx, env, deps, meta}) {
  const delta = checkpoint.transcript_delta;
  if (!env.astraProfile?.every || !delta.path || delta.status !== 'referenced' || checkpoint.semantic_generation === checkpoint.generation) return;
  let plan;
  if (env.astraProfile.adaptive) {
    plan = require('./journal.cjs').plan(ctx, checkpoint, meta, sameTranscriptSource);
    checkpoint.pending_signal = plan.pending;
    if (!plan.reason) {
      checkpoint.sidecar = {status:'skipped', reason:'no-material-change'};
      return checkpoint.sidecar;
    }
  } else if ((meta.completed_generations || 0) % env.astraProfile.every !== 0) return;
  const prior = checkpoint.semantic_transcript;
  let usePrior = false;
  if (checkpoint.semantic_generation > 0 && prior?.path && delta.mode === 'append' && prior.end_offset <= delta.end_offset) {
    usePrior = sameTranscriptSource(delta.path, fs.statSync(delta.path), {
      path: prior.path, offset: prior.end_offset, source_identity: prior.source_identity,
    });
  }
  const started = Date.now();
  checkpoint.sidecar = astra.summarize({
    delta, previous: usePrior && !plan?.corrected ? checkpoint.semantic : null,
    changes: plan?.changes, start: usePrior && prior ? prior.end_offset : 0,
    ctx, env, codex: env.CONTEXT_CHECKPOINT_CODEX_BIN || executableOnPath('codex', env),
    spawn: deps.spawnSync, validate: validateSemantic,
  });
  checkpoint.sidecar.duration_ms = Date.now() - started;
  if (plan) {
    if (plan.reason) checkpoint.sidecar.reason = plan.reason;
    if (checkpoint.sidecar.status === 'completed') {
      checkpoint.event_cursor = plan.cursor;
      checkpoint.last_note_at = (meta.completed_generations || 0) + 1;
      checkpoint.pending_signal = false;
      delete checkpoint.retry;
    } else if (checkpoint.sidecar.status === 'failed' && plan.pending) {
      // Keep the successful cursor intact. A later priority event can preempt the delay.
      checkpoint.retry = {cursor:plan.cursor, after:(meta.completed_generations || 0)+4, corrected:plan.corrected};
    }
  }
  return checkpoint.sidecar;
}

/** @param {Request} request @returns {Summary|undefined} */
function deltaSummary({checkpoint, ctx, env, deps, meta}) {
  if (!sidecarDue(checkpoint, meta, env)) return;
  const backlog = collectUnseenDeltas(ctx, meta.semantic_generation || 0, checkpoint);
  if (!backlog.complete || !shouldRunSidecar(checkpoint, meta, env, backlog)) return;
  return verifyDeltaChecksums(backlog.deltas) || deps.runSidecar({
    ...checkpoint, sidecar_delta_paths: backlog.paths, sidecar_backlog_reset: backlog.reset,
  }, ctx, env, deps.spawnSync);
}

// A profile selects exactly one provider. A local-only profile never falls
// through to the legacy environment-driven sidecar, even on failure.
/** @param {Checkpoint} checkpoint @param {HookContext} ctx @param {Env} env @param {Dependencies} deps @param {State} meta */
function summarizeCheckpoint(checkpoint, ctx, env, deps, meta) {
  if (env.astraProfile?.localOnly) return;
  const summarize = env.astraProfile ? chatSummary : deltaSummary;
  let result;
  try {
    result = summarize({checkpoint, ctx, env, deps, meta});
  } catch (error) {
    result = {status:'failed', error: error instanceof Error && 'code' in error ? String(error.code) : 'local-policy'};
  }
  if (!result) return;
  checkpoint.sidecar = result;
  if (result.status === 'completed' && result.semantic) {
    const delta = checkpoint.transcript_delta;
    checkpoint.semantic = result.semantic;
    delete result.semantic;
    checkpoint.semantic_generation = checkpoint.generation;
    checkpoint.semantic_source = env.astraProfile ? 'astra' : 'sidecar';
    checkpoint.semantic_transcript = { path: delta.path, end_offset: delta.end_offset, source_identity: delta.source_identity };
    meta.semantic_generation = checkpoint.generation;
  }
  writeCheckpoint(ctx, checkpoint);
  if (!env.astraProfile) writeJson(ctx.meta, meta);
}

module.exports = { summarizeCheckpoint };
