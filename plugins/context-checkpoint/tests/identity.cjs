'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { checkpoint, fixture, readCurrent, complete, semantic, runCli } = require('./fixtures.cjs');

test('a compacted subtask falls back to the next user prompt without sharing parent state', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  const subtask = (name) => ({ ...f.event(name), agent_id: 'agent-1' });
  checkpoint.handleHook(subtask('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Subtask restore') }; },
  });
  checkpoint.handleHook(subtask('PostCompact'), env);

  const parent = checkpoint.resolveContext(f.event('PreCompact'), env);
  const child = checkpoint.resolveContext(subtask('PreCompact'), env);
  assert.notEqual(child.sessionDir, parent.sessionDir);

  const prompt = checkpoint.handleHook(subtask('UserPromptSubmit'), env);
  assert.equal(prompt.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(prompt.hookSpecificOutput.additionalContext, /Subtask restore/);
  assert.equal(checkpoint.handleHook(subtask('UserPromptSubmit'), env), null);
});

test('subtask lifecycle stays isolated when later hook payloads omit agent_id', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  complete(f, 'parent-turn', 'session-1', f.env);
  const childTranscript = path.join(f.root, 'child-transcript.jsonl');
  fs.writeFileSync(childTranscript, '{"child":true}\n');
  const child = {
    ...f.event('PreCompact', 'child-turn'),
    agent_id: 'agent-1',
    transcript_path: childTranscript,
  };
  checkpoint.handleHook(child, env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Child without later agent id') }; },
  });

  const post = checkpoint.handleHook({
    ...child,
    hook_event_name: 'PostCompact',
    agent_id: undefined,
  }, env);
  assert.equal(post.action, 'completed');
  const prompt = checkpoint.handleHook({
    ...child,
    hook_event_name: 'UserPromptSubmit',
    agent_id: undefined,
  }, env);
  assert.match(prompt.hookSpecificOutput.additionalContext, /Child without later agent id/);
  assert.equal(readCurrent(f, 'session-1', env).turn_id, 'parent-turn');
});

test('an unmatched transcript cannot consume parent recovery when agent_id is absent', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact'), env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Parent restore') }; },
  });
  checkpoint.handleHook(f.event('PostCompact'), env);
  const parent = checkpoint.resolveContext(f.event('PreCompact'), env);
  assert.ok(fs.existsSync(parent.recovery));

  const unrelated = path.join(f.root, 'unrelated-transcript.jsonl');
  fs.writeFileSync(unrelated, '{"other":true}\n');
  assert.equal(checkpoint.handleHook({
    ...f.event('UserPromptSubmit'),
    transcript_path: unrelated,
  }, env), null);
  assert.ok(fs.existsSync(parent.recovery));
});

test('the same agent id under two parent sessions has isolated state and recovery', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  const child = (session, event) => ({
    ...f.event(event, 'turn-1', session),
    agent_id: 'shared-agent',
  });
  const childA = child('session-a', 'PreCompact');
  const childB = child('session-b', 'PreCompact');
  checkpoint.handleHook(childA, env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Child A') }; },
  });
  checkpoint.handleHook({ ...childA, hook_event_name: 'PostCompact' }, env);
  checkpoint.handleHook(childB, env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Child B') }; },
  });
  checkpoint.handleHook({ ...childB, hook_event_name: 'PostCompact' }, env);

  const contextA = checkpoint.resolveContext(childA, env);
  const contextB = checkpoint.resolveContext(childB, env);
  assert.notEqual(contextA.sessionDir, contextB.sessionDir);
  assert.notEqual(contextA.recovery, contextB.recovery);
  assert.match(
    checkpoint.handleHook(child('session-a', 'UserPromptSubmit'), env)
      .hookSpecificOutput.additionalContext,
    /Child A/,
  );
  assert.match(
    checkpoint.handleHook(child('session-b', 'UserPromptSubmit'), env)
      .hookSpecificOutput.additionalContext,
    /Child B/,
  );
  const ambiguous = runCli(f, ['status', '--thread-id', 'shared-agent'], env);
  assert.notEqual(ambiguous.status, 0);
  assert.match(ambiguous.stderr, /multiple threads/i);
  const selected = JSON.parse(runCli(
    f,
    ['status', '--thread-id', 'agent:session-a:shared-agent'],
    env,
  ).stdout);
  assert.equal(selected.session_id, 'session-a');
});

test('unsafe and colliding identifiers stay inside distinct storage paths', () => {
  const f = fixture();
  const sessionsRoot = path.join(f.data, 'sessions');
  const inputs = [
    f.event('PreCompact', 'turn-1', '.'),
    f.event('PreCompact', 'turn-1', '..'),
    { ...f.event('PreCompact'), agent_id: 'a/b' },
    { ...f.event('PreCompact'), agent_id: 'a_b' },
    { ...f.event('PreCompact', 'turn-1', 'a:b'), agent_id: 'c' },
    { ...f.event('PreCompact', 'turn-1', 'a'), agent_id: 'b:c' },
    f.event('PreCompact', 'turn-1', 'CON'),
  ];
  const directories = inputs.map((input) => checkpoint.resolveContext(input, f.env).sessionDir);
  assert.equal(new Set(directories).size, directories.length);
  for (const directory of directories) {
    const relative = path.relative(sessionsRoot, directory);
    assert.ok(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`));
  }
});

test('legacy dot identifiers cannot escape the sessions directory', () => {
  for (const session of ['.', '..']) {
    const f = fixture();
    const sessionsRoot = path.join(f.data, 'sessions');
    const legacyDir = session === '.' ? sessionsRoot : f.data;
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'current.json'), JSON.stringify({
      session_id: session,
      agent_id: null,
      thread_id: session,
    }));

    const ctx = checkpoint.resolveContext(f.event('PreCompact', 'turn-1', session), f.env);
    const relative = path.relative(sessionsRoot, ctx.sessionDir);
    assert.ok(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`));
    assert.notEqual(ctx.sessionDir, legacyDir);
  }
});

test('legacy child storage is reused only for the matching parent session', () => {
  const f = fixture();
  const legacyDir = path.join(f.data, 'sessions', 'legacy-agent');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'current.json'), JSON.stringify({
    session_id: 'session-a',
    agent_id: 'legacy-agent',
    thread_id: 'legacy-agent',
  }));
  const input = (session) => ({
    ...f.event('PreCompact', 'turn-1', session),
    agent_id: 'legacy-agent',
  });

  assert.equal(checkpoint.resolveContext(input('session-a'), f.env).sessionDir, legacyDir);
  assert.notEqual(checkpoint.resolveContext(input('session-b'), f.env).sessionDir, legacyDir);
});

test('v0.3.1 child state and pending recovery remain usable after thread-id migration', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  const child = { ...f.event('PreCompact'), agent_id: 'legacy-agent' };
  checkpoint.handleHook(child, env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Legacy child restore') }; },
  });
  checkpoint.handleHook({ ...child, hook_event_name: 'PostCompact' }, env);
  const canonical = checkpoint.resolveContext(child, env);
  const legacyDir = path.join(f.data, 'sessions', 'legacy-agent');
  const legacyRecovery = path.join(f.data, 'recovery-pending', 'legacy-agent.json');
  fs.renameSync(canonical.sessionDir, legacyDir);
  const currentFile = path.join(legacyDir, 'current.json');
  const current = JSON.parse(fs.readFileSync(currentFile, 'utf8'));
  current.thread_id = 'legacy-agent';
  fs.writeFileSync(currentFile, `${JSON.stringify(current, null, 2)}\n`);
  const pending = JSON.parse(fs.readFileSync(canonical.recovery, 'utf8'));
  pending.thread_id = 'legacy-agent';
  fs.mkdirSync(path.dirname(legacyRecovery), { recursive: true });
  fs.writeFileSync(legacyRecovery, `${JSON.stringify(pending, null, 2)}\n`);
  fs.unlinkSync(canonical.recovery);

  const restored = checkpoint.handleHook({
    ...child, hook_event_name: 'UserPromptSubmit', agent_id: undefined,
  }, env);
  assert.match(restored.hookSpecificOutput.additionalContext, /Legacy child restore/);
  assert.equal(checkpoint.resolveContext(child, env).sessionDir, legacyDir);
  assert.equal(fs.existsSync(legacyRecovery), false);
});

test('v0.3.1 unsafe root ids reuse verified state and pending recovery', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  const root = f.event('PreCompact', 'turn-1', 'root:a/b');
  checkpoint.handleHook(root, env, {
    runSidecar() { return { status: 'completed', semantic: semantic('Legacy root restore') }; },
  });
  checkpoint.handleHook({ ...root, hook_event_name: 'PostCompact' }, env);
  const canonical = checkpoint.resolveContext(root, env);
  const legacyDir = path.join(f.data, 'sessions', 'root_a_b');
  const legacyRecovery = path.join(f.data, 'recovery-pending', 'root_a_b.json');
  fs.renameSync(canonical.sessionDir, legacyDir);
  const currentFile = path.join(legacyDir, 'current.json');
  const current = JSON.parse(fs.readFileSync(currentFile, 'utf8'));
  current.thread_id = 'root:a/b';
  fs.writeFileSync(currentFile, `${JSON.stringify(current, null, 2)}\n`);
  const pending = JSON.parse(fs.readFileSync(canonical.recovery, 'utf8'));
  pending.thread_id = 'root:a/b';
  fs.writeFileSync(legacyRecovery, `${JSON.stringify(pending, null, 2)}\n`);
  fs.unlinkSync(canonical.recovery);

  const restored = checkpoint.handleHook({
    ...root, hook_event_name: 'SessionStart', source: 'compact',
  }, env);
  assert.match(restored.hookSpecificOutput.additionalContext, /Legacy root restore/);
  assert.equal(checkpoint.resolveContext(root, env).sessionDir, legacyDir);
  assert.equal(fs.existsSync(legacyRecovery), false);
});

test('stale semantic state is never auto-injected', () => {
  const f = fixture();
  complete(f);
  assert.equal(checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, f.env), null);
  const semanticFile = path.join(f.root, 'semantic.json');
  fs.writeFileSync(semanticFile, JSON.stringify(semantic('Durable handoff')));
  const update = runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']);
  assert.equal(update.status, 0, update.stderr);

  assert.equal(checkpoint.handleHook(f.event('UserPromptSubmit', 'new-prompt'), f.env), null);
  fs.appendFileSync(f.transcript, '{"newer":true}\n');
  complete(f, 'turn-2');
  const compact = checkpoint.handleHook({ ...f.event('SessionStart'), source: 'compact' }, f.env);
  assert.equal(compact, null);
  const resume = checkpoint.handleHook({ ...f.event('SessionStart'), source: 'resume' }, f.env);
  assert.equal(resume, null);
});
