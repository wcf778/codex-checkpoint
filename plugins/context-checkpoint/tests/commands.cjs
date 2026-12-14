'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { project, checkpoint, spawnHookCommand, fixture, semantic } = require('./fixtures.cjs');

test('recursion guard exits without creating checkpoint state', () => {
  const f = fixture();
  const manifest = JSON.parse(fs.readFileSync(path.join(project, 'hooks', 'hooks.json'), 'utf8'));
  const handler = manifest.hooks.PreCompact[0].hooks[0];
  const command = process.platform === 'win32' ? handler.commandWindows : handler.command;
  const guardedData = path.join(f.root, 'guarded-state');
  const result = spawnHookCommand(command, {
    cwd: f.workspace,
    input: JSON.stringify(f.event('PreCompact')),
    encoding: 'utf8',
    env: {
      ...process.env,
      PLUGIN_ROOT: project,
      CODEX_HOME: f.root,
      CONTEXT_CHECKPOINT_DATA_DIR: guardedData,
      CONTEXT_CHECKPOINT_HOOK_ACTIVE: '1',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(guardedData), false);
});

test('hook command accepts Codex JSON on stdin', () => {
  const f = fixture();
  const manifest = JSON.parse(fs.readFileSync(path.join(project, 'hooks', 'hooks.json'), 'utf8'));
  const handler = manifest.hooks.PreCompact[0].hooks[0];
  const command = process.platform === 'win32' ? handler.commandWindows : handler.command;
  const commandData = path.join(f.root, 'command-state');
  const result = spawnHookCommand(command, {
    cwd: f.workspace,
    input: JSON.stringify(f.event('PreCompact', 'command-turn', 'command-session')),
    encoding: 'utf8',
    env: {
      ...process.env,
      PLUGIN_ROOT: project,
      CODEX_HOME: f.root,
      CONTEXT_CHECKPOINT_DATA_DIR: commandData,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.ok(fs.existsSync(path.join(commandData, 'sessions', 'command-session', 'current.json')));
});

test('Windows hook launcher ignores a workspace-provided node command', { skip: process.platform !== 'win32' }, () => {
  const f = fixture();
  const marker = path.join(f.root, 'hijacked');
  fs.writeFileSync(path.join(f.workspace, 'node.cmd'), `@echo off\r\ntype nul > "${marker}"\r\n`);
  const manifest = JSON.parse(fs.readFileSync(path.join(project, 'hooks', 'hooks.json'), 'utf8'));
  const command = manifest.hooks.PreCompact[0].hooks[0].commandWindows;
  const result = spawnHookCommand(command, {
    cwd: f.workspace,
    input: JSON.stringify(f.event('PreCompact')),
    encoding: 'utf8',
    env: { ...f.env, PLUGIN_ROOT: project },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(marker), false);
});

test('workspace fingerprint is explicitly a cheap status marker', () => {
  const f = fixture();
  const snapshot = checkpoint.workspaceSnapshot(f.workspace);
  const subdir = path.join(f.workspace, 'nested');
  fs.mkdirSync(subdir);
  const nested = checkpoint.workspaceSnapshot(subdir);
  assert.equal(snapshot.fingerprint_kind, 'git-status-v2');
  assert.match(snapshot.status_fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(nested.identity, snapshot.identity);
  assert.equal('fingerprint' in snapshot, false);
});

test('semantic schema rejects unbounded or unknown content', () => {
  const schema = require('../schemas/semantic-checkpoint.schema.json');
  assert.equal(schema.properties.goal.minLength, 1);
  assert.equal(schema.properties.goal.maxLength, 200);
  assert.equal(schema.properties.goal.pattern, '^[^\\r\\n]*\\S[^\\r\\n]*$');
  assert.equal(schema.properties.next_actions.minItems, 1);
  assert.equal(schema.properties.next_actions.maxItems, 3);
  assert.equal(schema.properties.next_actions.items.minLength, 1);
  assert.equal(schema.properties.next_actions.items.pattern, '^[^\\r\\n]*\\S[^\\r\\n]*$');
  assert.equal(schema.properties.next_actions.items.maxLength, 512);
  assert.equal(schema.$defs.items.maxItems, 3);
  assert.equal(schema.$defs.items.items.minLength, 1);
  assert.equal(schema.$defs.items.items.maxLength, 512);
  assert.equal(schema.$defs.items.items.pattern, '^[^\\r\\n]*\\S[^\\r\\n]*$');
  assert.throws(() => checkpoint.validateSemantic({ goal: '', extra: true }), /unsupported/);
  assert.throws(() => checkpoint.validateSemantic({
    ...checkpoint.emptySemantic(),
    goal: '',
    next_actions: ['Continue'],
  }), /goal.*non-empty/i);
  assert.throws(() => checkpoint.validateSemantic({
    ...semantic(), goal: '   ',
  }), /goal.*non-whitespace/i);
  assert.throws(() => checkpoint.validateSemantic({
    ...semantic(), goal: 'Real goal\n## Next actions',
  }), /goal.*single-line/i);
  assert.throws(() => checkpoint.validateSemantic({
    ...checkpoint.emptySemantic(),
    goal: 'Continue task',
  }), /next_actions.*at least 1/i);
  assert.throws(() => checkpoint.validateSemantic({
    ...semantic(), next_actions: ['\t'],
  }), /items.*non-whitespace/i);
  assert.throws(() => checkpoint.validateSemantic({
    ...semantic(),
    next_actions: ['one', 'two', 'three', 'four'],
  }), /at most 3/);
  const multibyte = { ...semantic(), goal: '目'.repeat(200) };
  for (const key of Object.keys(multibyte).filter((key) => Array.isArray(multibyte[key]))) {
    multibyte[key] = new Array(3).fill('验'.repeat(80));
  }
  assert.doesNotThrow(() => checkpoint.validateSemantic(multibyte));
  const astral = {
    ...semantic(),
    goal: '😀'.repeat(200),
    constraints: ['🚧'.repeat(80)],
  };
  assert.doesNotThrow(() => checkpoint.validateSemantic(astral));
  assert.throws(() => checkpoint.validateSemantic({
    ...semantic(), constraints: ['x'.repeat(513)],
  }), /512 characters/);
  assert.throws(() => checkpoint.validateSemantic({
    ...semantic(), decisions: ['Decision\n## Goal'],
  }), /single-line/);
  assert.doesNotThrow(() => checkpoint.validateSemantic({
    ...semantic(),
    constraints: [],
    acceptance_criteria: [],
    decisions: ['plugins/context-checkpoint/hooks/context-checkpoint.cjs'],
    current_progress: ['sha256:'.concat('a'.repeat(64))],
  }));
  const duplicated = semantic();
  duplicated.negative_knowledge = ['Do not rerun', 'do not rerun', 'Do not rerun'];
  duplicated.constraints = ['Do not rerun', 'Do not rerun '];
  assert.deepEqual(checkpoint.validateSemantic(duplicated).negative_knowledge,
    ['Do not rerun', 'do not rerun']);
  assert.deepEqual(checkpoint.validateSemantic(duplicated).constraints,
    ['Do not rerun', 'Do not rerun ']);
});

test('package and plugin manifest versions match', () => {
  const pkg = require('../package.json');
  const plugin = require('../.codex-plugin/plugin.json');
  assert.equal(plugin.version, pkg.version);
});

test('semantic quality benchmark has a model-free self-check', () => {
  const result = spawnSync(process.execPath, [
    path.join(project, 'bench', 'semantic-quality.cjs'), '--self-test',
  ], { cwd: project, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    benchmark: 'context-checkpoint-sidecar-semantic-quality',
    mode: 'self-test',
    model_or_network_calls: 0,
    fixtures: 3,
    status: 'passed',
  });
});
