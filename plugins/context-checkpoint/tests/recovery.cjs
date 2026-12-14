'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { checkpoint, fixture, readCurrent, complete, semantic, runCli } = require('./fixtures.cjs');

test('one-shot recovery consumes a compacted root checkpoint after local output succeeds', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('One-shot root') }; },
  });
  checkpoint.handleHook(f.event('PostCompact'), env);

  const input = { ...f.event('SessionStart'), source: 'compact' };
  let first;
  assert.deepEqual(checkpoint.handleHook(input, env, {
    emitHookOutput(output) { first = output; },
  }), { action: 'delivered' });
  assert.match(first.hookSpecificOutput.additionalContext, /One-shot root/);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), env);
  const receipt = JSON.parse(fs.readFileSync(ctx.meta, 'utf8')).last_recovery_delivery;
  assert.deepEqual({
    generation: receipt.generation,
    event: receipt.event,
    attempt_count: receipt.attempt_count,
    status: receipt.status,
    payload_bytes: receipt.payload_bytes,
    payload_sha256_length: receipt.payload_sha256.length,
    error: receipt.error,
  }, {
    generation: 1,
    event: 'SessionStart',
    attempt_count: 1,
    status: 'local_output_succeeded',
    payload_bytes: Buffer.byteLength(first.hookSpecificOutput.additionalContext, 'utf8'),
    payload_sha256_length: 64,
    error: null,
  });
  assert.match(receipt.local_output_succeeded_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.doesNotMatch(JSON.stringify(receipt), /One-shot root/);
  assert.equal(checkpoint.handleHook(input, env), null);
});

test('a delivered recovery repairs an interrupted success receipt without reinjection', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Repair success receipt') }; },
  });
  checkpoint.handleHook(f.event('PostCompact'), env);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), env);
  const rename = fs.renameSync;
  let metaWrites = 0;
  fs.renameSync = (source, target) => {
    if (target === ctx.meta && ++metaWrites === 2) throw new Error('injected receipt crash');
    return rename(source, target);
  };
  let outputs = 0;
  try {
    assert.throws(() => checkpoint.handleHook(f.event('UserPromptSubmit', 'prompt-turn'), env, {
      emitHookOutput() { outputs += 1; },
    }), /injected receipt crash/);
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(outputs, 1);
  assert.equal(JSON.parse(fs.readFileSync(ctx.current, 'utf8')).recovery_state, 'delivered');
  assert.equal(JSON.parse(fs.readFileSync(ctx.meta, 'utf8')).last_recovery_delivery.status, 'attempting');

  assert.equal(checkpoint.handleHook(f.event('UserPromptSubmit', 'later-turn'), env), null);
  const receipt = JSON.parse(fs.readFileSync(ctx.meta, 'utf8')).last_recovery_delivery;
  assert.equal(receipt.status, 'local_output_succeeded');
  assert.match(receipt.local_output_succeeded_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(
    receipt.local_output_succeeded_at,
    JSON.parse(fs.readFileSync(ctx.current, 'utf8')).recovery_delivered_at,
  );
  assert.equal(outputs, 1);
  assert.equal(fs.existsSync(ctx.recovery), false);
});

test('one-shot recovery retries a same-source append after local output failure', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Retry delivery') }; },
  });
  checkpoint.handleHook(f.event('PostCompact'), env);
  fs.appendFileSync(f.transcript, 'opaque-host-tail\n');
  const input = { ...f.event('SessionStart'), source: 'compact' };
  assert.throws(() => checkpoint.handleHook(input, env, {
    emitHookOutput() { throw new Error('broken stdout'); },
  }), /broken stdout/);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), env);
  assert.ok(fs.existsSync(ctx.recovery));
  let receipt = JSON.parse(fs.readFileSync(ctx.meta, 'utf8')).last_recovery_delivery;
  assert.equal(receipt.status, 'output_failed');
  assert.equal(receipt.attempt_count, 1);
  assert.match(receipt.error, /broken stdout/);
  assert.equal(receipt.local_output_succeeded_at, undefined);
  assert.doesNotMatch(JSON.stringify(receipt), /Retry delivery/);

  let retry;
  assert.deepEqual(checkpoint.handleHook(f.event('UserPromptSubmit', 'retry-turn'), env, {
    emitHookOutput(output) { retry = output; },
  }), { action: 'delivered' });
  assert.match(retry.hookSpecificOutput.additionalContext, /Retry delivery/);
  receipt = JSON.parse(fs.readFileSync(ctx.meta, 'utf8')).last_recovery_delivery;
  assert.equal(receipt.event, 'UserPromptSubmit');
  assert.equal(receipt.status, 'local_output_succeeded');
  assert.equal(receipt.attempt_count, 2);
  assert.equal(receipt.error, null);
  assert.equal(fs.existsSync(ctx.recovery), false);
});

test('SessionStart accepts a large opaque postcompact tail', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Prompt fallback') }; },
  });
  checkpoint.handleHook(f.event('PostCompact'), env);
  fs.appendFileSync(f.transcript, 'x'.repeat(70 * 1024));

  const status = JSON.parse(runCli(f, ['status', '--thread-id', 'session-1'], env).stdout);
  assert.equal(status.restore_reason, 'unexpected_transcript_tail');
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), env);
  const restored = checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, env);
  assert.match(restored.hookSpecificOutput.additionalContext, /Prompt fallback/);
  const receipt = JSON.parse(fs.readFileSync(ctx.meta, 'utf8')).last_recovery_delivery;
  assert.equal(receipt.event, 'SessionStart');
  assert.equal(receipt.attempt_count, 1);
  assert.equal(fs.existsSync(ctx.recovery), false);
  assert.equal(checkpoint.handleHook(f.event('UserPromptSubmit', 'later-turn'), env), null);
});

test('postcompact user prompt recovery requires an explicit turn id', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Do not restore') }; },
  });
  checkpoint.handleHook(f.event('PostCompact'), env);
  fs.appendFileSync(f.transcript, 'opaque-prompt-tail\n');

  const input = { ...f.event('UserPromptSubmit'), turn_id: undefined };
  assert.equal(checkpoint.handleHook(input, env), null);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), env);
  assert.equal(JSON.parse(fs.readFileSync(ctx.current, 'utf8')).recovery_state, 'retired');
  assert.equal(fs.existsSync(ctx.recovery), false);
});

test('root SessionStart compact finalizes a missing PostCompact before recovery', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Fallback completion') }; },
  });
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), env);
  assert.equal(readCurrent(f, 'session-1', env).status, 'preparing');

  const restored = checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, env);
  assert.match(restored.hookSpecificOutput.additionalContext, /Fallback completion/);
  const current = readCurrent(f, 'session-1', env);
  const meta = JSON.parse(fs.readFileSync(ctx.meta, 'utf8'));
  assert.equal(current.status, 'complete');
  assert.equal(current.completion_source, 'sessionstart-fallback');
  assert.equal(meta.completed_generations, 1);
  assert.equal(meta.cursor.offset, fs.statSync(f.transcript).size);

  assert.deepEqual(checkpoint.handleHook(f.event('PostCompact'), env), {
    action: 'already-complete', generation: 1,
  });
  assert.equal(JSON.parse(fs.readFileSync(ctx.meta, 'utf8')).completed_generations, 1);
  assert.equal(checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, env), null);
});

test('a completed checkpoint repairs metadata after an interrupted state write', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Repair state crash') }; },
  });
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), env);
  const rename = fs.renameSync;
  fs.renameSync = (source, target) => {
    if (target === ctx.meta) throw new Error('injected state crash');
    return rename(source, target);
  };
  try {
    assert.throws(() => checkpoint.handleHook(f.event('PostCompact'), env), /injected state crash/);
  } finally {
    fs.renameSync = rename;
  }

  assert.equal(JSON.parse(fs.readFileSync(ctx.current, 'utf8')).status, 'complete');
  assert.equal(fs.existsSync(ctx.recovery), false);
  fs.unlinkSync(ctx.markdown);
  fs.unlinkSync(path.join(ctx.history, 'generation-0001.json'));
  const restored = checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, env);
  assert.match(restored.hookSpecificOutput.additionalContext, /Repair state crash/);
  const meta = JSON.parse(fs.readFileSync(ctx.meta, 'utf8'));
  assert.equal(meta.completed_generations, 1);
  assert.equal(meta.cursor.offset, fs.statSync(f.transcript).size);
  assert.equal(JSON.parse(fs.readFileSync(ctx.current, 'utf8')).recovery_state, 'delivered');
  assert.ok(fs.existsSync(ctx.markdown));
  assert.ok(fs.existsSync(path.join(ctx.history, 'generation-0001.json')));
});

test('a pending recovery marker is rebuilt after an interrupted marker write', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Repair marker crash') }; },
  });
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), env);
  const rename = fs.renameSync;
  fs.renameSync = (source, target) => {
    if (target === ctx.recovery) throw new Error('injected marker crash');
    return rename(source, target);
  };
  try {
    assert.throws(() => checkpoint.handleHook(f.event('PostCompact'), env), /injected marker crash/);
  } finally {
    fs.renameSync = rename;
  }

  assert.equal(JSON.parse(fs.readFileSync(ctx.current, 'utf8')).recovery_state, 'pending');
  assert.equal(fs.existsSync(ctx.recovery), false);
  const restored = checkpoint.handleHook(f.event('UserPromptSubmit', 'prompt-turn'), env);
  assert.match(restored.hookSpecificOutput.additionalContext, /Repair marker crash/);
  assert.equal(JSON.parse(fs.readFileSync(ctx.current, 'utf8')).recovery_state, 'delivered');
  assert.equal(fs.existsSync(ctx.recovery), false);
});

test('a child prompt reconciles an interrupted completed checkpoint before recovery', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  const child = { ...f.event('PreCompact', 'child-turn'), agent_id: 'agent-1' };
  checkpoint.handleHook(child, env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Repair child state') }; },
  });
  const ctx = checkpoint.resolveContext(child, env);
  const rename = fs.renameSync;
  fs.renameSync = (source, target) => {
    if (target === ctx.meta) throw new Error('injected child state crash');
    return rename(source, target);
  };
  try {
    assert.throws(() => checkpoint.handleHook({
      ...child, hook_event_name: 'PostCompact',
    }, env), /injected child state crash/);
  } finally {
    fs.renameSync = rename;
  }

  const restored = checkpoint.handleHook({
    ...child, hook_event_name: 'UserPromptSubmit', turn_id: 'prompt-turn',
  }, env);
  assert.match(restored.hookSpecificOutput.additionalContext, /Repair child state/);
  const meta = JSON.parse(fs.readFileSync(ctx.meta, 'utf8'));
  assert.equal(meta.completed_generations, 1);
  assert.equal(meta.pending_turn_id, null);
  assert.equal(meta.cursor.offset, fs.statSync(f.transcript).size);
});

test('the next PreCompact reconciles an interrupted completion before capturing', () => {
  const f = fixture();
  checkpoint.handleHook(f.event('PreCompact', 'turn-1'), f.env);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), f.env);
  const firstEnd = fs.statSync(f.transcript).size;
  const rename = fs.renameSync;
  fs.renameSync = (source, target) => {
    if (target === ctx.meta) throw new Error('injected state crash before next compact');
    return rename(source, target);
  };
  try {
    assert.throws(() => checkpoint.handleHook(
      f.event('PostCompact', 'turn-1'), f.env,
    ), /injected state crash before next compact/);
  } finally {
    fs.renameSync = rename;
  }

  fs.appendFileSync(f.transcript, '{"turn":2}\n');
  checkpoint.handleHook(f.event('PreCompact', 'turn-2'), f.env);
  const current = JSON.parse(fs.readFileSync(ctx.current, 'utf8'));
  const meta = JSON.parse(fs.readFileSync(ctx.meta, 'utf8'));
  assert.equal(current.generation, 2);
  assert.equal(current.transcript_delta.start_offset, firstEnd);
  assert.equal(meta.completed_generations, 1);
  assert.equal(meta.cursor.offset, firstEnd);
});

test('SessionStart fallback is root-only, compact-only, and transcript-exact', () => {
  const f = fixture();
  checkpoint.handleHook(f.event('PreCompact'), f.env);
  assert.equal(checkpoint.handleHook({ ...f.event('SessionStart'), source: 'resume' }, f.env), null);
  assert.equal(readCurrent(f).status, 'preparing');

  const otherTranscript = path.join(f.root, 'other.jsonl');
  fs.writeFileSync(otherTranscript, fs.readFileSync(f.transcript));
  assert.equal(checkpoint.handleHook({
    ...f.event('SessionStart'), source: 'compact', transcript_path: otherTranscript,
  }, f.env), null);
  assert.equal(readCurrent(f).status, 'preparing');

  const child = { ...f.event('PreCompact', 'child-turn'), agent_id: 'agent-1' };
  checkpoint.handleHook(child, f.env);
  assert.equal(checkpoint.handleHook({
    ...child, hook_event_name: 'SessionStart', source: 'compact',
  }, f.env), null);
  const childCurrent = JSON.parse(fs.readFileSync(checkpoint.resolveContext(child, f.env).current, 'utf8'));
  assert.equal(childCurrent.status, 'preparing');
});

test('a terminal freshness rejection retires its pending recovery', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Stale delivery') }; },
  });
  checkpoint.handleHook(f.event('PostCompact'), env);
  fs.writeFileSync(f.transcript, '{"turn":2}\n');
  assert.equal(checkpoint.handleHook(f.event('UserPromptSubmit'), env), null);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), env);
  assert.equal(JSON.parse(fs.readFileSync(ctx.current, 'utf8')).recovery_state, 'retired');
  assert.equal(fs.existsSync(ctx.recovery), false);
});

test('semantic refresh does not re-arm an already consumed generation', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Initial delivery') }; },
  });
  checkpoint.handleHook(f.event('PostCompact'), env);
  assert.ok(checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, env));

  const semanticFile = path.join(f.root, 'semantic.json');
  fs.writeFileSync(semanticFile, JSON.stringify(semantic('Refreshed after delivery')));
  assert.equal(runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'session-1'], env).status, 0);
  assert.equal(checkpoint.handleHook(f.event('UserPromptSubmit'), env), null);
});
