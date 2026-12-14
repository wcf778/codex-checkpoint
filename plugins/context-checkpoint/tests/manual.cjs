'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { checkpoint, work, fixture, readCurrent, complete, semantic, runCli } = require('./fixtures.cjs');

test('status lists every delta unseen by the semantic checkpoint', () => {
  const f = fixture();
  complete(f, 'turn-1');
  fs.appendFileSync(f.transcript, '{"turn":2}\n');
  complete(f, 'turn-2');
  fs.appendFileSync(f.transcript, '{"turn":3}\n');
  checkpoint.handleHook(f.event('PreCompact', 'turn-3'), f.env);
  const status = runCli(f, ['status', '--thread-id', 'session-1']);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).unseen_delta_paths.length, 3);
});

test('status explains whether the current checkpoint can be restored', () => {
  const f = fixture();
  complete(f);

  const empty = runCli(f, ['status', '--thread-id', 'session-1']);
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(JSON.parse(empty.stdout).restore_eligible, false);
  assert.equal(JSON.parse(empty.stdout).restore_reason, 'semantic_empty');

  const semanticFile = path.join(f.root, 'semantic.json');
  fs.writeFileSync(semanticFile, JSON.stringify(semantic('Diagnosable restore')));
  assert.equal(runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']).status, 0);
  const ready = JSON.parse(runCli(f, ['status', '--thread-id', 'session-1']).stdout);
  assert.equal(ready.restore_eligible, true);
  assert.equal(ready.restore_reason, 'eligible');

  fs.appendFileSync(f.transcript, '{"newer":true}\n');
  const stale = JSON.parse(runCli(f, ['status', '--thread-id', 'session-1']).stdout);
  assert.equal(stale.restore_eligible, false);
  assert.equal(stale.restore_reason, 'unexpected_transcript_tail');
});

test('semantic writes and legacy restore require a goal and next action only', () => {
  const writable = fixture();
  complete(writable);
  const semanticFile = path.join(writable.root, 'semantic.json');
  const missingGoal = semantic();
  missingGoal.goal = '';
  fs.writeFileSync(semanticFile, JSON.stringify(missingGoal));
  let result = runCli(writable, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /goal.*non-empty/i);

  const missingNext = semantic();
  missingNext.next_actions = [];
  fs.writeFileSync(semanticFile, JSON.stringify(missingNext));
  result = runCli(writable, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /next_actions.*at least 1/i);

  missingNext.next_actions = [''];
  fs.writeFileSync(semanticFile, JSON.stringify(missingNext));
  result = runCli(writable, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /next_actions.*non-empty/i);

  const minimal = semantic();
  minimal.constraints = [];
  minimal.acceptance_criteria = [];
  fs.writeFileSync(semanticFile, JSON.stringify(minimal));
  result = runCli(writable, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(runCli(
    writable, ['status', '--thread-id', 'session-1'],
  ).stdout).restore_reason, 'eligible');

  for (const [field, value, reason] of [
    ['goal', '', 'goal_missing'],
    ['goal', '   ', 'goal_missing'],
    ['next_actions', [], 'next_action_missing'],
    ['next_actions', ['\t'], 'next_action_missing'],
  ]) {
    const legacy = fixture();
    complete(legacy);
    const file = path.join(legacy.root, 'semantic.json');
    fs.writeFileSync(file, JSON.stringify(semantic('Legacy semantic')));
    assert.equal(runCli(legacy, ['semantic', '--input', file, '--thread-id', 'session-1']).status, 0);
    const ctx = checkpoint.resolveContext(legacy.event('PreCompact'), legacy.env);
    const current = JSON.parse(fs.readFileSync(ctx.current, 'utf8'));
    current.semantic[field] = value;
    delete current.recovery_state;
    fs.writeFileSync(ctx.current, JSON.stringify(current));
    assert.equal(fs.existsSync(ctx.recovery), true);
    const status = JSON.parse(runCli(legacy, ['status', '--thread-id', 'session-1']).stdout);
    assert.equal(status.restore_reason, reason);
    assert.equal(checkpoint.handleHook({ ...legacy.event('SessionStart'), source: 'compact' }, legacy.env), null);
    assert.equal(JSON.parse(fs.readFileSync(ctx.current, 'utf8')).recovery_state, 'retired');
    assert.equal(fs.existsSync(ctx.recovery), false);
  }
});

test('manual semantic coverage uses the committed cursor after compact transcript growth', () => {
  const f = fixture('before-compact');
  checkpoint.handleHook(f.event('PreCompact'), f.env);
  const committedEnd = fs.statSync(f.transcript).size;
  fs.appendFileSync(f.transcript, '-compact-metadata');
  checkpoint.handleHook(f.event('PostCompact'), f.env);

  const semanticFile = path.join(f.root, 'semantic.json');
  fs.writeFileSync(semanticFile, JSON.stringify(semantic('Committed semantic baseline')));
  const update = runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']);
  assert.equal(update.status, 0, update.stderr);
  const status = JSON.parse(runCli(f, ['status', '--thread-id', 'session-1']).stdout);
  assert.equal(status.semantic_transcript.end_offset, committedEnd);
  assert.equal(status.restore_eligible, true);
});

test('manual semantic restores after an opaque host append following PostCompact', () => {
  const f = fixture('generation-one');
  complete(f);
  assert.equal(checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, f.env), null);
  const semanticFile = path.join(f.root, 'semantic.json');
  fs.writeFileSync(semanticFile, JSON.stringify(semantic('Manual then compact')));
  assert.equal(runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']).status, 0);
  assert.equal(JSON.parse(runCli(f, ['status', '--thread-id', 'session-1']).stdout).restore_eligible, true);

  fs.appendFileSync(f.transcript, '-assistant-output');
  complete(f, 'turn-2');
  fs.appendFileSync(f.transcript, 'opaque-host-tail\n');
  const restored = checkpoint.handleHook({ ...f.event('SessionStart', 'turn-2'), source: 'compact' }, f.env);
  assert.match(restored.hookSpecificOutput.additionalContext, /Manual then compact/);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), f.env);
  const receipt = JSON.parse(fs.readFileSync(ctx.meta, 'utf8')).last_recovery_delivery;
  assert.equal(receipt.status, 'local_output_succeeded');
});

test('a later user prompt invalidates a pending manual semantic carry-forward', () => {
  const f = fixture('generation-one');
  complete(f);
  checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, f.env);
  const semanticFile = path.join(f.root, 'semantic.json');
  fs.writeFileSync(semanticFile, JSON.stringify(semantic('Must become stale')));
  assert.equal(runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']).status, 0);

  assert.equal(checkpoint.handleHook(f.event('UserPromptSubmit', 'new-prompt'), f.env), null);
  fs.appendFileSync(f.transcript, '-new-user-work');
  complete(f, 'turn-2');
  const status = JSON.parse(runCli(f, ['status', '--thread-id', 'session-1']).stdout);
  assert.equal(status.restore_eligible, false);
  assert.equal(status.restore_reason, 'coverage_mismatch');
});

test('failed UserPrompt recovery still invalidates manual semantic carry-forward', () => {
  const f = fixture('generation-one');
  const sidecarEnv = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), sidecarEnv, {
    runSidecar() { return { status: 'completed', semantic: semantic('Initial pending') }; },
  });
  checkpoint.handleHook(f.event('PostCompact'), sidecarEnv);
  const semanticFile = path.join(f.root, 'semantic.json');
  fs.writeFileSync(semanticFile, JSON.stringify(semantic('Manual before failed output')));
  assert.equal(runCli(f, [
    'semantic', '--input', semanticFile, '--thread-id', 'session-1',
  ], sidecarEnv).status, 0);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), sidecarEnv);

  assert.throws(() => checkpoint.handleHook(f.event('UserPromptSubmit', 'new-prompt'), sidecarEnv, {
    emitHookOutput() { throw new Error('broken stdout'); },
  }), /broken stdout/);
  assert.ok(fs.existsSync(ctx.recovery));
  assert.equal(JSON.parse(fs.readFileSync(ctx.meta, 'utf8')).manual_semantic_anchor, undefined);

  fs.appendFileSync(f.transcript, '-new-user-work');
  complete(f, 'turn-2');
  const status = JSON.parse(runCli(f, ['status', '--thread-id', 'session-1']).stdout);
  assert.equal(status.restore_eligible, false);
  assert.equal(status.restore_reason, 'coverage_mismatch');
});

test('manual semantic update refuses an uncommitted preparing checkpoint', () => {
  const f = fixture();
  checkpoint.handleHook(f.event('PreCompact'), f.env);
  const semanticFile = path.join(f.root, 'semantic.json');
  fs.writeFileSync(semanticFile, JSON.stringify(semantic('Must remain absent')));
  const update = runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']);
  assert.notEqual(update.status, 0);
  assert.match(update.stderr, /complete checkpoint/i);
  assert.equal(readCurrent(f).semantic.goal, '');
});

test('sidecar skips the duplicated delta from an interrupted generation', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  let calls = 0;
  let secondPaths;
  const deps = {
    runSidecar(state) {
      calls += 1;
      if (calls === 2) secondPaths = state.sidecar_delta_paths;
      return { status: 'failed', error: 'test failure' };
    },
  };
  checkpoint.handleHook(f.event('PreCompact', 'turn-1'), env, deps);
  checkpoint.handleHook(f.event('PreCompact', 'turn-2'), env, deps);
  assert.equal(calls, 2);
  assert.equal(secondPaths.length, 1);
});

test('an interrupted generation does not repeat a successful sidecar call', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  let calls = 0;
  let secondPaths;
  const deps = {
    runSidecar(state) {
      calls += 1;
      if (calls === 2) secondPaths = state.sidecar_delta_paths;
      return { status: 'completed', semantic: semantic('Already current') };
    },
  };
  checkpoint.handleHook(f.event('PreCompact', 'turn-1'), env, deps);
  checkpoint.handleHook(f.event('PreCompact', 'turn-2'), env, deps);
  assert.equal(calls, 1);
  checkpoint.handleHook(f.event('PostCompact', 'turn-2'), env);
  const status = runCli(f, ['status', '--thread-id', 'session-1'], env);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).unseen_delta_paths.length, 0);
  fs.appendFileSync(f.transcript, '{"turn":3}\n');
  checkpoint.handleHook(f.event('PreCompact', 'turn-3'), env, deps);
  assert.equal(calls, 2);
  assert.equal(secondPaths.length, 1);
});

test('failed semantic checkpoint write does not advance semantic metadata', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), env);
  const rename = fs.renameSync;
  let currentWrites = 0;
  fs.renameSync = (source, target) => {
    if (target === ctx.current && ++currentWrites === 2) throw new Error('injected write failure');
    return rename(source, target);
  };
  try {
    assert.throws(() => checkpoint.handleHook(f.event('PreCompact'), env, {
      runSidecar() { return { status: 'completed', semantic: semantic() }; },
    }), /injected write failure/);
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(JSON.parse(fs.readFileSync(ctx.meta, 'utf8')).semantic_generation, 0);
});
