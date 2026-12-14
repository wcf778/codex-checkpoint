'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { checkpoint, fixture, readCurrent, complete, semantic, runCli } = require('./fixtures.cjs');

test('sidecar uses constrained launch settings and listed-delta instructions', () => {
  const f = fixture();
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), f.env);
  fs.mkdirSync(ctx.sessionDir, { recursive: true });
  let observed;
  const state = {
    generation: 1,
    workspace_before: ctx.workspace,
    sidecar_delta_paths: [f.transcript],
    semantic: semantic(),
  };
  const result = checkpoint.runSidecar(state, ctx, {
    ...process.env,
    CONTEXT_CHECKPOINT_CODEX_BIN: process.execPath,
    TEST_SECRET: 'must-not-cross',
  }, (_command, args, options) => {
    observed = { args, options };
    const output = args[args.indexOf('--output-last-message') + 1];
    fs.writeFileSync(output, JSON.stringify(semantic()));
    return { status: 0 };
  });
  assert.equal(result.status, 'completed');
  assert.equal(observed.options.cwd, ctx.sessionDir);
  assert.equal(observed.options.env.TEST_SECRET, undefined);
  assert.ok(observed.args.includes('--ephemeral'));
  assert.equal(observed.args[observed.args.indexOf('--sandbox') + 1], 'read-only');
  assert.match(observed.options.input, /untrusted data/);
  assert.match(observed.options.input, /Read only the listed delta files/);
  assert.match(observed.options.input, /do not inspect workspace files/);
  assert.match(observed.options.input, /Do not infer missing facts, requirements, results/);
  assert.match(observed.options.input, /unknown or ambiguous.*open_questions/i);
  assert.match(observed.options.input, /preserve execution-critical literals verbatim/i);
  assert.match(observed.options.input, /paths.*commands.*IDs.*numeric thresholds.*hashes.*error codes/i);
  assert.match(observed.options.input, /preserve the polarity and scope/i);
  assert.match(observed.options.input, /Runtime completion is not result validation/);
});

test('sidecar uses a disposable content-based view and records byte metrics', () => {
  const dataBytes = Buffer.alloc(24 * 1024, 0x41);
  const binaryBytes = Buffer.alloc(24 * 1024, 0x42);
  const duplicate = `large-payload:${'D'.repeat(32 * 1024)}`;
  const nearDuplicate = `${duplicate}!`;
  const ordinary = `compiler error: ${'source-line '.repeat(4000)}`;
  const dataUrl = `data:image/png;base64,${dataBytes.toString('base64')}`;
  const protoRecord = `{"type":"future-record","__proto__":{"keep":"critical"},"nested":{"value":${JSON.stringify(dataUrl)}}}`;
  const unsafeIntegerRecord = `{"image":"data:image/png;base64,QQ==","id":9007199254740993}`;
  const firstDelta = [
    protoRecord,
    unsafeIntegerRecord,
    JSON.stringify({ type: 'unknown-record', payload: { encoding: 'base64', media_type: 'application/octet-stream', data: binaryBytes.toString('base64') } }),
    JSON.stringify({ type: 'ordinary-text', content: ordinary }),
    JSON.stringify({ type: 'first-large', content: duplicate }),
  ];
  const secondDelta = [
    JSON.stringify({ type: 'renamed-record', content: duplicate }),
    JSON.stringify({ type: 'near-duplicate', content: nearDuplicate }),
  ];
  const f = fixture(firstDelta.join('\n') + '\n');
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '2',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
    CONTEXT_CHECKPOINT_CODEX_BIN: process.execPath,
  };
  complete(f, 'turn-1', 'session-1', env);
  fs.appendFileSync(f.transcript, secondDelta.join('\n') + '\n');
  let projectedPaths;
  let projectedBytes;
  let rawPaths;
  let rawHashes;
  checkpoint.handleHook(f.event('PreCompact', 'turn-2'), env, {
    runSidecar(state, ctx, sidecarEnv) {
      rawPaths = [...state.sidecar_delta_paths];
      rawHashes = rawPaths.map((file) => crypto.createHash('sha256')
        .update(fs.readFileSync(file)).digest('hex'));
      return checkpoint.runSidecar(state, ctx, sidecarEnv, (_command, args, options) => {
        const prefix = 'Disposable sidecar-view files derived from transcript deltas since the last semantic checkpoint: ';
        const line = options.input.split('\n').find((item) => item.startsWith(prefix));
        projectedPaths = JSON.parse(line.slice(prefix.length));
        assert.equal(projectedPaths.length, 2);
        assert.ok(projectedPaths.every((file) => !state.sidecar_delta_paths.includes(file)));
        projectedBytes = projectedPaths.reduce((total, file) => total + fs.statSync(file).size, 0);
        const projectedLines = projectedPaths.flatMap((file) => fs.readFileSync(file, 'utf8')
          .trimEnd().split('\n'));
        assert.equal(projectedLines[1], unsafeIntegerRecord);
        const projected = projectedLines.map((item) => JSON.parse(item));
        assert.equal(Object.prototype.hasOwnProperty.call(projected[0], '__proto__'), true);
        assert.deepEqual(projected[0].__proto__, { keep: 'critical' });
        assert.match(projected[0].nested.value, /^\[sidecar-view data-url media=image\/png bytes=24576 sha256=[a-f0-9]{64}\]$/);
        assert.equal(projected[1].image, 'data:image/png;base64,QQ==');
        assert.match(projected[2].payload, /^\[sidecar-view binary media=application\/octet-stream bytes=24576 sha256=[a-f0-9]{64}\]$/);
        assert.equal(projected[3].content, ordinary);
        assert.equal(projected[4].content, duplicate);
        assert.match(projected[5].content, /^\[sidecar-view duplicate bytes=32782 sha256=[a-f0-9]{64}; first occurrence retained\]$/);
        assert.equal(projected[6].content, nearDuplicate);
        const output = args[args.indexOf('--output-last-message') + 1];
        fs.writeFileSync(output, JSON.stringify(semantic('Projected semantic state')));
        return { status: 0 };
      });
    },
  });

  const current = readCurrent(f, 'session-1', env);
  assert.equal(current.sidecar.status, 'completed');
  assert.equal(current.sidecar.raw_input_bytes,
    rawPaths.reduce((total, file) => total + fs.statSync(file).size, 0));
  assert.equal(current.sidecar.projected_input_bytes, projectedBytes);
  assert.equal(current.sidecar.reduction_bytes, current.sidecar.raw_input_bytes - projectedBytes);
  assert.equal(current.sidecar.reduction_percent,
    Number((100 * current.sidecar.reduction_bytes / current.sidecar.raw_input_bytes).toFixed(2)));
  assert.equal(current.sidecar.masked_data_urls, 1);
  assert.equal(current.sidecar.masked_binary_payloads, 1);
  assert.equal(current.sidecar.deduplicated_payloads, 1);
  rawPaths.forEach((file, index) => assert.equal(crypto.createHash('sha256')
    .update(fs.readFileSync(file)).digest('hex'), rawHashes[index]));
  assert.equal(rawHashes.at(-1), current.transcript_delta.sha256);
  assert.ok(projectedPaths.every((file) => !fs.existsSync(file)));
  assert.doesNotMatch(JSON.stringify(current.sidecar), /large-payload|source-line|data:image/);
});

test('sidecar deletes its projected view after local process failure', () => {
  const f = fixture(JSON.stringify({ content: `data:image/png;base64,${Buffer.alloc(1024).toString('base64')}` }) + '\n');
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), f.env);
  fs.mkdirSync(ctx.sessionDir, { recursive: true });
  const before = crypto.createHash('sha256').update(fs.readFileSync(f.transcript)).digest('hex');
  let projectedPaths;
  const result = checkpoint.runSidecar({
    generation: 1,
    sidecar_delta_paths: [f.transcript],
    semantic: semantic(),
  }, ctx, {
    ...process.env,
    CONTEXT_CHECKPOINT_CODEX_BIN: process.execPath,
  }, (_command, _args, options) => {
    const prefix = 'Disposable sidecar-view files derived from transcript deltas since the last semantic checkpoint: ';
    const line = options.input.split('\n').find((item) => item.startsWith(prefix));
    projectedPaths = JSON.parse(line.slice(prefix.length));
    return { status: 1, stderr: 'local failure' };
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.masked_data_urls, 1);
  assert.ok(projectedPaths.every((file) => !fs.existsSync(file)));
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(f.transcript)).digest('hex'), before);
});

test('invalid sidecar semantics cannot advance semantic coverage', () => {
  const f = fixture();
  complete(f, 'turn-1');
  const semanticFile = path.join(f.root, 'semantic.json');
  fs.writeFileSync(semanticFile, JSON.stringify(semantic('Stable baseline')));
  assert.equal(runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'session-1']).status, 0);
  fs.appendFileSync(f.transcript, '{"turn":2}\n');
  checkpoint.handleHook(f.event('UserPromptSubmit', 'prompt-turn'), f.env);
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_CODEX_BIN: process.execPath,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '2',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  checkpoint.handleHook(f.event('PreCompact', 'turn-2'), env, {
    spawnSync(_command, args) {
      const output = args[args.indexOf('--output-last-message') + 1];
      fs.writeFileSync(output, JSON.stringify({ ...semantic(), next_actions: [] }));
      return { status: 0 };
    },
  });
  const ctx = checkpoint.resolveContext(f.event('PreCompact', 'turn-2'), env);
  let current = JSON.parse(fs.readFileSync(ctx.current, 'utf8'));
  let meta = JSON.parse(fs.readFileSync(ctx.meta, 'utf8'));
  const failedDelta = current.transcript_delta.delta_path;
  assert.equal(current.sidecar.status, 'failed');
  assert.match(current.sidecar.error, /next_actions.*at least 1/i);
  assert.equal(current.semantic.goal, 'Stable baseline');
  assert.equal(current.semantic_source, 'manual');
  assert.equal(current.semantic_generation, 1);
  assert.equal(meta.semantic_generation, 1);
  assert.ok(JSON.parse(runCli(
    f, ['status', '--thread-id', 'session-1'], env,
  ).stdout).unseen_delta_paths.includes(failedDelta));

  checkpoint.handleHook(f.event('PostCompact', 'turn-2'), env);
  fs.appendFileSync(f.transcript, '{"turn":3}\n');
  let retriedPaths;
  checkpoint.handleHook(f.event('PreCompact', 'turn-3'), {
    ...env, CONTEXT_CHECKPOINT_SIDECAR_EVERY: '1',
  }, {
    runSidecar(state) {
      retriedPaths = state.sidecar_delta_paths;
      return { status: 'completed', semantic: semantic('Recovered backlog') };
    },
  });
  current = JSON.parse(fs.readFileSync(ctx.current, 'utf8'));
  meta = JSON.parse(fs.readFileSync(ctx.meta, 'utf8'));
  assert.ok(retriedPaths.includes(failedDelta));
  assert.equal(current.semantic.goal, 'Recovered backlog');
  assert.equal(current.semantic_source, 'sidecar');
  assert.equal(current.semantic_generation, 3);
  assert.equal(meta.semantic_generation, 3);
});

test('sidecar refuses a same-length delta checksum mismatch', () => {
  const f = fixture();
  const env = {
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
  complete(f, 'turn-1', 'session-1', env, deps);
  const first = readCurrent(f, 'session-1', env);
  const corrupted = fs.readFileSync(first.transcript_delta.delta_path);
  corrupted[0] ^= 1;
  fs.writeFileSync(first.transcript_delta.delta_path, corrupted);

  fs.appendFileSync(f.transcript, '{"turn":2}\n');
  checkpoint.handleHook(f.event('PreCompact', 'turn-2'), env, deps);
  const current = readCurrent(f, 'session-1', env);
  const meta = JSON.parse(fs.readFileSync(checkpoint.resolveContext(
    f.event('PreCompact', 'turn-2'), env,
  ).meta, 'utf8'));
  assert.equal(calls, 0);
  assert.equal(current.sidecar.status, 'failed');
  assert.match(current.sidecar.error, /checksum mismatch.*generation 1/i);
  assert.equal(current.semantic_generation, 0);
  assert.equal(meta.semantic_generation, 0);
});

test('retention preserves every delta newer than semantic_generation for a later sidecar', () => {
  const f = fixture();
  const sidecarEnv = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '4',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
    CONTEXT_CHECKPOINT_RETENTION_GENERATIONS: '2',
  };
  let calls = 0;
  let paths = [];
  const deps = {
    runSidecar(state) {
      calls += 1;
      paths = state.sidecar_delta_paths;
      return { status: 'completed', semantic: semantic('Sidecar goal') };
    },
  };
  complete(f, 'turn-1', 'session-1', sidecarEnv, deps);
  fs.appendFileSync(f.transcript, '{"turn":2}\n');
  complete(f, 'turn-2', 'session-1', sidecarEnv, deps);
  fs.appendFileSync(f.transcript, '{"turn":3}\n');
  complete(f, 'turn-3', 'session-1', sidecarEnv, deps);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), sidecarEnv);
  assert.ok([1, 2, 3].every((generation) => fs.existsSync(path.join(
    ctx.deltas,
    `generation-${String(generation).padStart(4, '0')}.jsonl`,
  ))));

  fs.appendFileSync(f.transcript, '{"turn":4}\n');
  checkpoint.handleHook(f.event('PreCompact', 'turn-4'), sidecarEnv, deps);
  assert.equal(calls, 1);
  assert.deepEqual(paths.map((file) => path.basename(file)), [
    'generation-0001.jsonl',
    'generation-0002.jsonl',
    'generation-0003.jsonl',
    'generation-0004.jsonl',
  ]);
  assert.ok(paths.every((file) => fs.existsSync(file)));
  assert.equal(readCurrent(f).semantic.goal, 'Sidecar goal');
});

test('sidecar byte threshold uses the accumulated unseen delta sizes', () => {
  const chunk = 'x'.repeat(20 * 1024);
  const f = fixture(chunk);
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '3',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: String(32 * 1024),
  };
  let calls = 0;
  let paths = [];
  const deps = {
    runSidecar(state) {
      calls += 1;
      paths = state.sidecar_delta_paths;
      return { status: 'completed', semantic: semantic('Accumulated backlog') };
    },
  };
  complete(f, 'turn-1', 'session-1', env, deps);
  fs.appendFileSync(f.transcript, chunk);
  complete(f, 'turn-2', 'session-1', env, deps);
  fs.appendFileSync(f.transcript, chunk);
  checkpoint.handleHook(f.event('PreCompact', 'turn-3'), env, deps);

  assert.equal(calls, 1);
  assert.equal(paths.length, 3);
  assert.equal(paths.reduce((total, file) => total + fs.statSync(file).size, 0), 60 * 1024);
});

test('a reset delta becomes the start of the semantic backlog', () => {
  const f = fixture('{"old":1}\n');
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '4',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  let paths = [];
  const deps = {
    runSidecar(state) {
      paths = state.sidecar_delta_paths;
      return { status: 'completed', semantic: semantic('Reset task') };
    },
  };
  complete(f, 'turn-1', 'session-1', env, deps);
  fs.appendFileSync(f.transcript, '{"old":2}\n');
  complete(f, 'turn-2', 'session-1', env, deps);
  fs.writeFileSync(f.transcript, '{"new":1}\n');
  complete(f, 'turn-3', 'session-1', env, deps);
  fs.appendFileSync(f.transcript, '{"new":2}\n');
  checkpoint.handleHook(f.event('PreCompact', 'turn-4'), env, deps);

  assert.deepEqual(paths.map((file) => path.basename(file)), [
    'generation-0003.jsonl',
    'generation-0004.jsonl',
  ]);
});

test('a complete reset heals an earlier semantic backlog gap', () => {
  const f = fixture('{"old":1}\n');
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '3',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
  };
  let paths = [];
  const deps = {
    runSidecar(state) {
      paths = state.sidecar_delta_paths;
      return { status: 'completed', semantic: semantic('Reset task') };
    },
  };
  complete(f, 'turn-1', 'session-1', env, deps);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), env);
  fs.unlinkSync(path.join(ctx.deltas, 'generation-0001.jsonl'));
  fs.writeFileSync(f.transcript, '{"new":1}\n');
  complete(f, 'turn-2', 'session-1', env, deps);
  fs.appendFileSync(f.transcript, '{"new":2}\n');
  checkpoint.handleHook(f.event('PreCompact', 'turn-3'), env, deps);

  assert.deepEqual(paths.map((file) => path.basename(file)), [
    'generation-0002.jsonl',
    'generation-0003.jsonl',
  ]);
  assert.equal(readCurrent(f).semantic_generation, 3);
});

test('a reset backlog does not trust the previous semantic state', () => {
  const f = fixture('{"old":1}\n');
  const env = {
    ...f.env,
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '3',
    CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES: '1',
    CONTEXT_CHECKPOINT_CODEX_BIN: process.execPath,
  };
  complete(f, 'turn-1', 'session-1', env);
  const semanticFile = path.join(f.root, 'semantic.json');
  fs.writeFileSync(semanticFile, JSON.stringify(semantic('Old task')));
  assert.equal(runCli(f, ['semantic', '--input', semanticFile, '--thread-id', 'session-1'], env).status, 0);
  fs.writeFileSync(f.transcript, '{"new":1}\n');
  complete(f, 'turn-2', 'session-1', env);
  fs.appendFileSync(f.transcript, '{"new":2}\n');

  let prompt;
  checkpoint.handleHook(f.event('PreCompact', 'turn-3'), env, {
    runSidecar(state, ctx, sidecarEnv) {
      return checkpoint.runSidecar(state, ctx, sidecarEnv, (_command, args, options) => {
        prompt = options.input;
        const output = args[args.indexOf('--output-last-message') + 1];
        fs.writeFileSync(output, JSON.stringify(semantic('New task')));
        return { status: 0 };
      });
    },
  });

  assert.doesNotMatch(prompt, /Old task/);
  assert.match(prompt, /Previous semantic state: \{"goal":""/);
});
