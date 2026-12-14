'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { checkpoint, fixture, readCurrent, complete, semantic, runCli } = require('./fixtures.cjs');

test('a process that does not own the lock leaves the active lock intact', () => {
  const f = fixture();
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), f.env);
  fs.mkdirSync(ctx.sessionDir, { recursive: true });
  fs.writeFileSync(ctx.lock, 'owner');
  const result = checkpoint.handleHook(f.event('PreCompact'), f.env);
  assert.deepEqual(result, { action: 'locked' });
  assert.equal(fs.readFileSync(ctx.lock, 'utf8'), 'owner');
});

test('generation guard and committed transcript cursor are idempotent', () => {
  const f = fixture();
  assert.deepEqual(checkpoint.handleHook(f.event('PreCompact'), f.env), {
    action: 'prepared', generation: 1,
  });
  assert.deepEqual(checkpoint.handleHook(f.event('PreCompact'), f.env), {
    action: 'duplicate', generation: 1,
  });
  assert.equal(checkpoint.handleHook(f.event('PostCompact', 'wrong'), f.env).action, 'stale-postcompact');
  checkpoint.handleHook(f.event('PostCompact'), f.env);
  assert.equal(readCurrent(f).completion_source, 'postcompact');

  fs.appendFileSync(f.transcript, '{"turn":2}\n');
  checkpoint.handleHook(f.event('PreCompact', 'turn-2'), f.env);
  const current = readCurrent(f);
  assert.equal(current.generation, 2);
  assert.equal(current.transcript_delta.mode, 'append');
  assert.equal(current.transcript_delta.bytes, Buffer.byteLength('{"turn":2}\n'));
});

test('a replaced transcript at the same path resets the delta cursor', () => {
  const f = fixture('AAAA');
  complete(f);
  const semanticFile = path.join(f.root, 'semantic.json');
  fs.writeFileSync(semanticFile, JSON.stringify(semantic('Old task')));
  assert.equal(runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']).status, 0);
  fs.writeFileSync(f.transcript, 'BBBBBBBB');
  checkpoint.handleHook(f.event('PreCompact', 'turn-2'), f.env);
  checkpoint.handleHook(f.event('PostCompact', 'turn-2'), f.env);
  const current = readCurrent(f);
  assert.equal(current.transcript_delta.mode, 'reset');
  assert.equal(current.transcript_delta.bytes, 8);
  assert.equal(fs.readFileSync(current.transcript_delta.delta_path, 'utf8'), 'BBBBBBBB');
  assert.equal(checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, f.env), null);
});

test('an in-place rewrite near the committed cursor resets the delta', () => {
  const f = fixture('A'.repeat(10000));
  complete(f);
  const fd = fs.openSync(f.transcript, 'r+');
  try {
    fs.writeSync(fd, Buffer.from('BBBB'), 0, 4, 8000);
  } finally {
    fs.closeSync(fd);
  }
  checkpoint.handleHook(f.event('PreCompact', 'turn-2'), f.env);
  assert.equal(readCurrent(f).transcript_delta.mode, 'reset');
});

test('empty mechanical checkpoints are not injected after native compaction', () => {
  const f = fixture();
  complete(f);
  const restored = checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, f.env);
  assert.equal(restored, null);
  assert.equal(fs.existsSync(checkpoint.resolveContext(f.event('PreCompact'), f.env).recovery), false);
});

test('semantic restoration keeps every bounded checkpoint section', () => {
  const f = fixture();
  complete(f);
  const semanticFile = path.join(f.root, 'semantic.json');
  const value = semantic('Restore this task', 'TAIL-NEXT-ACTION');
  value.constraints = new Array(3).fill('x'.repeat(50));
  fs.writeFileSync(semanticFile, JSON.stringify(value));
  const update = runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']);
  assert.equal(update.status, 0, update.stderr);
  const restored = checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, f.env);
  assert.match(restored.hookSpecificOutput.additionalContext, /TAIL-NEXT-ACTION/);
  assert.doesNotMatch(restored.hookSpecificOutput.additionalContext, /Generation|Workspace|Transcript|Semantic source/);
});

test('a legacy multibyte semantic checkpoint remains restorable', () => {
  const f = fixture();
  complete(f);
  const semanticFile = path.join(f.root, 'semantic.json');
  const value = { goal: '目'.repeat(200) };
  const characters = {
    acceptance_criteria: '验',
    constraints: '限',
    decisions: '决',
    current_progress: '进',
    negative_knowledge: '禁',
    open_questions: '问',
    next_actions: '行',
  };
  for (const [key, character] of Object.entries(characters)) {
    value[key] = [1, 2, 3].map((index) => `${character.repeat(79)}${index}`);
  }
  fs.writeFileSync(semanticFile, JSON.stringify(value));
  assert.equal(runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']).status, 0);

  const restored = checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, f.env);
  const payload = restored.hookSpecificOutput.additionalContext;
  assert.ok(Buffer.byteLength(payload, 'utf8') > 2500);
  assert.match(payload, /## Goal/);
  assert.ok(payload.includes(value.goal));
  for (const items of Object.values(value).filter(Array.isArray)) {
    for (const item of items) assert.ok(payload.includes(item));
  }
  for (const heading of [
    'Acceptance criteria', 'Constraints', 'Decisions', 'Current progress',
    'Do not retry', 'Open questions', 'Next actions',
  ]) assert.ok(payload.includes(`## ${heading}`));
  assert.doesNotMatch(payload, /Generation|Workspace|Transcript|Semantic source/);
});

test('show-context prints the exact restore payload in execution order', () => {
  const f = fixture();
  complete(f);
  const semanticFile = path.join(f.root, 'semantic.json');
  const value = semantic('Inspect recovery payload');
  value.open_questions = ['Keep unknown facts unknown.'];
  fs.writeFileSync(semanticFile, JSON.stringify(value));
  assert.equal(runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']).status, 0);

  const shown = runCli(f, ['show-context', '--thread-id', 'session-1']);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout, checkpoint.renderRestoreContext(readCurrent(f)));
  const headings = [
    'Goal', 'Constraints', 'Do not retry', 'Acceptance criteria',
    'Next actions', 'Current progress', 'Decisions', 'Open questions',
  ];
  assert.deepEqual(
    [...shown.stdout.matchAll(/^## (.+)$/gm)].map((match) => match[1]),
    headings,
  );
  assert.doesNotMatch(shown.stdout, /Generation|Workspace|Transcript|Semantic source/);
  const diagnostic = runCli(f, ['show', '--thread-id', 'session-1']);
  assert.match(diagnostic.stdout, /Semantic source: manual/);
  assert.match(diagnostic.stdout, /Semantic verification: unreviewed/);
  const legacy = semantic('Legacy duplicate state');
  legacy.constraints = ['Keep one exact item.', 'Keep one exact item.'];
  assert.equal(checkpoint.renderRestoreContext({ semantic: legacy })
    .match(/^- Keep one exact item\.$/gm).length, 1);
});

test('SessionStart trusts a same-source append without parsing transcript records', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Fresh compact goal') }; },
  });
  checkpoint.handleHook(f.event('PostCompact'), env);
  fs.appendFileSync(f.transcript, 'opaque-host-tail\n');
  const status = JSON.parse(runCli(f, ['status', '--thread-id', 'session-1'], env).stdout);
  assert.equal(status.restore_reason, 'unexpected_transcript_tail');
  const restored = checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, env);
  assert.match(restored.hookSpecificOutput.additionalContext, /Fresh compact goal/);
  assert.equal(checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, env), null);
});

test('the first observed UserPromptSubmit trusts a same-source append', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Fresh compact goal') }; },
  });
  checkpoint.handleHook(f.event('PostCompact'), env);
  fs.appendFileSync(f.transcript, 'opaque-prompt-tail\n');
  const restored = checkpoint.handleHook(f.event('UserPromptSubmit', 'prompt-turn'), env);
  assert.match(restored.hookSpecificOutput.additionalContext, /Fresh compact goal/);
  assert.equal(checkpoint.handleHook(f.event('UserPromptSubmit', 'later-turn'), env), null);
});

test('same-path transcript replacement after PostCompact makes recovery stale', () => {
  const f = fixture('AAAA');
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Fresh compact goal') }; },
  });
  checkpoint.handleHook(f.event('PostCompact'), env);
  fs.writeFileSync(f.transcript, 'BBBB');
  assert.equal(checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, env), null);
});

test('same-length transcript replacement between PreCompact and PostCompact is stale', () => {
  const f = fixture('AAAA');
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Old source') }; },
  });
  fs.writeFileSync(f.transcript, 'BBBB');
  checkpoint.handleHook(f.event('PostCompact'), env);
  const status = JSON.parse(runCli(f, ['status', '--thread-id', 'session-1'], env).stdout);
  assert.equal(status.restore_eligible, false);
  assert.equal(status.restore_reason, 'semantic_source_changed');
  assert.equal(checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, env), null);
});
