'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { runner, checkpoint, work, roots, fixture, readCurrent, complete, semantic, runCli } = require('./fixtures.cjs');

test('manual CLI refuses an ambiguous workspace and accepts an explicit thread', () => {
  const f = fixture();
  complete(f, 'turn-a', 'session-a');
  complete(f, 'turn-b', 'session-b');
  const ambiguous = runCli(f, ['status']);
  assert.notEqual(ambiguous.status, 0);
  assert.match(ambiguous.stderr, /multiple threads/i);
  const explicit = runCli(f, ['status', '--thread-id', 'session-a']);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(JSON.parse(explicit.stdout).session_id, 'session-a');
});

test('--thread-id selects one subtask while --session-id remains a root-task alias', () => {
  const f = fixture();
  const parent = f.event('PreCompact');
  const agent1 = { ...parent, agent_id: 'agent-1' };
  const agent2 = { ...parent, agent_id: 'agent-2' };
  for (const input of [parent, agent1, agent2]) {
    checkpoint.handleHook(input, f.env);
    checkpoint.handleHook({ ...input, hook_event_name: 'PostCompact' }, f.env);
  }

  const semanticFile = path.join(f.root, 'semantic.json');
  fs.writeFileSync(semanticFile, JSON.stringify(semantic('Only agent 1')));
  const update = runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'agent:session-1:agent-1']);
  assert.equal(update.status, 0, update.stderr);

  const read = (input) => JSON.parse(fs.readFileSync(checkpoint.resolveContext(input, f.env).current, 'utf8'));
  assert.equal(read(agent1).semantic.goal, 'Only agent 1');
  assert.equal(read(parent).semantic.goal, '');
  assert.equal(read(agent2).semantic.goal, '');
  assert.equal(JSON.parse(runCli(f, ['status', '--session-id', 'session-1']).stdout).agent_id, null);

  const sessions = JSON.parse(runCli(f, ['sessions']).stdout);
  assert.deepEqual(sessions.map(({ selector, kind }) => ({ selector, kind })), [
    { selector: 'agent:session-1:agent-1', kind: 'agent' },
    { selector: 'agent:session-1:agent-2', kind: 'agent' },
    { selector: 'session-1', kind: 'root' },
  ]);
});

test('history lists retained generations and show selects one generation', () => {
  const f = fixture();
  complete(f, 'turn-1');
  fs.appendFileSync(f.transcript, '{"turn":2}\n');
  complete(f, 'turn-2');

  const history = runCli(f, ['history', '--thread-id', 'session-1']);
  assert.equal(history.status, 0, history.stderr);
  assert.deepEqual(JSON.parse(history.stdout).map((item) => item.generation), [1, 2]);
  assert.deepEqual(Object.keys(JSON.parse(history.stdout)[0]), [
    'generation', 'status', 'trigger', 'delta_bytes', 'semantic_source', 'created_at', 'completed_at',
  ]);

  const shown = runCli(f, ['show', '--generation', '1', '--thread-id', 'session-1']);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /Generation: 1/);
});

test('sessions storage reports per-session and workspace byte totals', () => {
  const f = fixture();
  complete(f, 'turn-a', 'session-a');
  complete(f, 'turn-b', 'session-b');

  const result = runCli(f, ['sessions', '--storage']);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.sessions.length, 2);
  assert.ok(report.sessions.every((session) => session.stored_bytes > 0));
  assert.ok(report.sessions.every((session) => typeof session.restore_eligible === 'boolean'));
  assert.ok(report.sessions.every((session) => typeof session.delta_bytes === 'number'));
  assert.ok(report.sessions.every((session) => typeof session.semantic_source === 'string'));
  assert.equal(
    report.workspace_total_bytes,
    report.sessions.reduce((total, session) => total + session.stored_bytes, 0),
  );
});

test('semantic CLI reports lock contention instead of false success', () => {
  const f = fixture();
  complete(f);
  const semanticFile = path.join(f.root, 'semantic.json');
  fs.writeFileSync(semanticFile, JSON.stringify(semantic()));
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), f.env);
  fs.writeFileSync(ctx.lock, 'owner');
  const result = runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /locked/i);
  assert.equal(fs.readFileSync(ctx.lock, 'utf8'), 'owner');
});

test('plugin hooks put raw deltas in PLUGIN_DATA without writing into the workspace', () => {
  const f = fixture();
  const pluginEnv = { ...process.env, CODEX_HOME: f.root, PLUGIN_DATA: f.pluginData };
  complete(f, 'turn-1', 'session-1', pluginEnv);
  const current = readCurrent(f, 'session-1', pluginEnv);
  assert.ok(current.transcript_delta.delta_path.startsWith(f.pluginData + path.sep));
  assert.equal(fs.existsSync(path.join(f.workspace, '.codex')), false);

  const status = runCli(f, ['status'], pluginEnv);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).session_id, 'session-1');
});

test('sessions --discover reports an alternate identity for the same exact workspace root', () => {
  const root = fs.mkdtempSync(path.join(work, 'test-'));
  roots.push(root);
  const workspace = path.join(root, 'repo');
  const pluginData = path.join(root, 'plugin-data');
  const transcript = path.join(root, 'transcript.jsonl');
  fs.mkdirSync(workspace, { recursive: true });
  const gitBoundary = path.join(workspace, '.git');
  fs.writeFileSync(gitBoundary, 'gitdir: missing');
  fs.writeFileSync(transcript, '{"turn":1}\n');
  const env = { ...process.env, CODEX_HOME: root, PLUGIN_DATA: pluginData };
  const event = (name) => ({
    session_id: 'session-1',
    turn_id: 'turn-1',
    cwd: workspace,
    transcript_path: transcript,
    hook_event_name: name,
    trigger: 'auto',
  });
  const oldIdentity = checkpoint.workspaceSnapshot(workspace).identity;
  checkpoint.handleHook(event('PreCompact'), env);
  checkpoint.handleHook(event('PostCompact'), env);

  fs.unlinkSync(gitBoundary);
  const git = spawnSync('git', ['init', '-q'], { cwd: workspace, encoding: 'utf8' });
  assert.equal(git.status, 0, git.stderr);
  const currentIdentity = checkpoint.workspaceSnapshot(workspace).identity;
  assert.notEqual(currentIdentity, oldIdentity);

  const result = spawnSync(process.execPath, [runner, 'sessions', '--discover'], {
    cwd: workspace,
    env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.current_workspace_identity, currentIdentity);
  assert.deepEqual(report.alternate_identities.map((entry) => ({
    identity: entry.identity,
    root: entry.root,
    git: entry.git,
    threads: entry.threads,
    has_bytes: entry.stored_bytes > 0,
  })), [{
    identity: oldIdentity,
    root: path.resolve(workspace),
    git: false,
    threads: 1,
    has_bytes: true,
  }]);
});

test('sessions --discover does not infer alternate identities from a custom data directory', () => {
  const f = fixture();
  complete(f);
  const result = runCli(f, ['sessions', '--discover']);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.alternate_identities, []);
});

test('missing PLUGIN_DATA falls back to user Codex data, never the workspace', () => {
  const f = fixture();
  const codexHome = path.join(f.root, 'codex-home');
  const env = { ...process.env, CODEX_HOME: codexHome };
  complete(f, 'turn-1', 'session-1', env);
  const current = readCurrent(f, 'session-1', env);
  assert.ok(current.transcript_delta.delta_path.startsWith(codexHome + path.sep));
  assert.equal(current.transcript_delta.delta_path.startsWith(f.workspace + path.sep), false);
  assert.equal(fs.existsSync(path.join(f.workspace, '.codex')), false);
});

test('checkpoint directories and transcript data use private POSIX modes', { skip: process.platform === 'win32' }, () => {
  const f = fixture();
  complete(f);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), f.env);
  const mode = (file) => fs.statSync(file).mode & 0o777;
  for (const directory of [
    ctx.sessionDir,
    ctx.history,
    ctx.deltas,
    path.dirname(ctx.recovery),
  ]) assert.equal(mode(directory), 0o700, directory);
  for (const file of [
    ctx.meta,
    ctx.current,
    ctx.markdown,
    path.join(ctx.history, 'generation-0001.json'),
    path.join(ctx.deltas, 'generation-0001.jsonl'),
    ctx.recovery,
  ]) assert.equal(mode(file), 0o600, file);
});

test('oversized transcript deltas skip storage and resume from the skipped end', () => {
  const f = fixture('x'.repeat(1024));
  const env = { ...f.env, CONTEXT_CHECKPOINT_MAX_DELTA_BYTES: '100' };
  checkpoint.handleHook(f.event('PreCompact'), env);
  let current = readCurrent(f, 'session-1', env);
  assert.deepEqual({
    status: current.transcript_delta.status,
    start_offset: current.transcript_delta.start_offset,
    end_offset: current.transcript_delta.end_offset,
    source_bytes: current.transcript_delta.source_bytes,
    stored_bytes: current.transcript_delta.stored_bytes,
    semantic_gap: current.transcript_delta.semantic_gap,
    delta_path: current.transcript_delta.delta_path,
  }, {
    status: 'skipped-too-large',
    start_offset: 0,
    end_offset: 1024,
    source_bytes: 1024,
    stored_bytes: 0,
    semantic_gap: true,
    delta_path: null,
  });
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), env);
  assert.equal(JSON.parse(fs.readFileSync(ctx.meta, 'utf8')).cursor.offset, 0);

  checkpoint.handleHook(f.event('PostCompact'), env);
  assert.equal(JSON.parse(fs.readFileSync(ctx.meta, 'utf8')).cursor.offset, 1024);
  fs.appendFileSync(f.transcript, 'tail');
  checkpoint.handleHook(f.event('PreCompact', 'turn-2'), env);
  current = readCurrent(f, 'session-1', env);
  assert.equal(current.transcript_delta.status, 'captured');
  assert.equal(current.transcript_delta.start_offset, 1024);
  assert.equal(current.transcript_delta.end_offset, 1028);
});

test('a skipped oversized range blocks sidecar coverage until a manual semantic baseline', () => {
  const f = fixture('a');
  const baseEnv = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '2',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  let calls = 0;
  const deps = {
    runSidecar() {
      calls += 1;
      return { status: 'completed', semantic: semantic('Must not advance') };
    },
  };

  complete(f, 'turn-1', 'session-1', baseEnv, deps);
  fs.appendFileSync(f.transcript, 'x'.repeat(200));
  complete(f, 'turn-2', 'session-1', {
    ...baseEnv,
    CONTEXT_CHECKPOINT_MAX_DELTA_BYTES: '100',
  }, deps);
  assert.equal(calls, 0);
  assert.equal(readCurrent(f).semantic_generation, 0);
  const blocked = JSON.parse(runCli(f, ['status', '--thread-id', 'session-1']).stdout);
  assert.equal(blocked.semantic_backlog_complete, false);
  assert.equal(blocked.semantic_backlog_reason, 'delta_skipped-too-large');
  assert.equal(blocked.semantic_backlog_gap_generation, 2);

  fs.appendFileSync(f.transcript, 'tail');
  complete(f, 'turn-3', 'session-1', {
    ...baseEnv,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '3',
    CONTEXT_CHECKPOINT_MAX_DELTA_BYTES: '100',
  }, deps);
  assert.equal(calls, 0);
  assert.equal(readCurrent(f).transcript_delta.status, 'captured');

  const semanticFile = path.join(f.root, 'semantic.json');
  fs.writeFileSync(semanticFile, JSON.stringify(semantic('Manual gap baseline')));
  assert.equal(runCli(f, [
    'semantic', '--input', semanticFile, '--thread-id', 'session-1',
  ]).status, 0);
  const status = JSON.parse(runCli(f, ['status', '--thread-id', 'session-1']).stdout);
  assert.equal(status.semantic_backlog_complete, true);
  assert.equal(status.semantic_backlog_reason, null);
  assert.equal(status.semantic_generation, 3);
});

test('a deleted unseen delta blocks sidecar advancement', () => {
  const f = fixture();
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '3',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  let calls = 0;
  const deps = {
    runSidecar() {
      calls += 1;
      return { status: 'completed', semantic: semantic('Must not advance') };
    },
  };
  complete(f, 'turn-1', 'session-1', env, deps);
  fs.appendFileSync(f.transcript, '{"turn":2}\n');
  complete(f, 'turn-2', 'session-1', env, deps);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), env);
  fs.unlinkSync(path.join(ctx.deltas, 'generation-0001.jsonl'));
  fs.appendFileSync(f.transcript, '{"turn":3}\n');
  checkpoint.handleHook(f.event('PreCompact', 'turn-3'), env, deps);

  assert.equal(calls, 0);
  assert.equal(readCurrent(f).semantic_generation, 0);
  const status = JSON.parse(runCli(f, ['status', '--thread-id', 'session-1']).stdout);
  assert.equal(status.semantic_backlog_complete, false);
  assert.equal(status.semantic_backlog_reason, 'delta_file_missing');
  assert.equal(status.semantic_backlog_gap_generation, 1);
});

test('status reports a missing unseen history generation', () => {
  const f = fixture();
  complete(f, 'turn-1');
  fs.appendFileSync(f.transcript, '{"turn":2}\n');
  complete(f, 'turn-2');
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), f.env);
  fs.unlinkSync(path.join(ctx.history, 'generation-0001.json'));

  const result = runCli(f, ['status', '--thread-id', 'session-1']);
  assert.equal(result.status, 0, result.stderr);
  const status = JSON.parse(result.stdout);
  assert.equal(status.semantic_backlog_complete, false);
  assert.equal(status.semantic_backlog_reason, 'history_missing');
  assert.equal(status.semantic_backlog_gap_generation, 1);
  assert.deepEqual(status.unseen_delta_paths, []);
});

test('a missing reset history cannot be healed by a later append', () => {
  const f = fixture('AAAAAAAA');
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '3',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  let calls = 0;
  const deps = {
    runSidecar() {
      calls += 1;
      return { status: 'completed', semantic: semantic('Must not advance') };
    },
  };
  complete(f, 'turn-1', 'session-1', env, deps);
  fs.writeFileSync(f.transcript, 'BBBBBBBB');
  complete(f, 'turn-2', 'session-1', env, deps);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), env);
  fs.unlinkSync(path.join(ctx.history, 'generation-0002.json'));
  fs.appendFileSync(f.transcript, 'C');
  checkpoint.handleHook(f.event('PreCompact', 'turn-3'), env, deps);

  assert.equal(calls, 0);
  const status = JSON.parse(runCli(f, ['status', '--thread-id', 'session-1'], env).stdout);
  assert.equal(status.semantic_backlog_complete, false);
  assert.equal(status.semantic_backlog_reason, 'history_missing');
  assert.equal(status.semantic_backlog_gap_generation, 2);
});

test('retention removes generations older than the configured window', () => {
  const f = fixture();
  const env = { ...f.env, CONTEXT_CHECKPOINT_RETENTION_GENERATIONS: '2' };
  complete(f, 'turn-1', 'session-1', env);
  const semanticFile = path.join(f.root, 'semantic.json');
  fs.writeFileSync(semanticFile, JSON.stringify(semantic('Covered generation 1')));
  assert.equal(runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'session-1'], env).status, 0);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), env);
  const sidecarDir = path.join(ctx.sessionDir, 'sidecar');
  fs.mkdirSync(sidecarDir, { recursive: true });
  fs.writeFileSync(path.join(sidecarDir, 'generation-0001.json'), '{}');
  fs.writeFileSync(path.join(sidecarDir, 'generation-0002.json'), '{}');
  fs.appendFileSync(f.transcript, '{"turn":2}\n');
  complete(f, 'turn-2', 'session-1', env);
  fs.appendFileSync(f.transcript, '{"turn":3}\n');
  complete(f, 'turn-3', 'session-1', env);
  assert.equal(fs.existsSync(path.join(ctx.history, 'generation-0001.json')), false);
  assert.equal(fs.existsSync(path.join(ctx.deltas, 'generation-0001.jsonl')), false);
  assert.equal(fs.existsSync(path.join(sidecarDir, 'generation-0001.json')), false);
  assert.equal(fs.existsSync(path.join(sidecarDir, 'generation-0002.json')), true);
  assert.equal(fs.existsSync(path.join(ctx.history, 'generation-0002.json')), true);
});
