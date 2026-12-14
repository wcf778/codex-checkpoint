'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { after, test } = require('node:test');

const project = path.resolve(__dirname, '..');
const runner = path.join(project, 'hooks', 'context-checkpoint.cjs');
const checkpoint = require(runner);
const work = path.join(project, 'work');
const roots = [];
fs.mkdirSync(work, { recursive: true });

function spawnHookCommand(command, options) {
  return process.platform === 'win32'
    ? spawnSync(command, { ...options, shell: process.env.ComSpec })
    : spawnSync(command, { ...options, shell: true });
}

after(() => {
  for (const root of roots) {
    assert.ok(root.startsWith(work + path.sep));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function fixture(content = '{"turn":1}\n') {
  const root = fs.mkdtempSync(path.join(work, 'test-'));
  roots.push(root);
  const workspace = path.join(root, 'repo');
  const data = path.join(root, 'state');
  const pluginData = path.join(root, 'plugin-data');
  const transcript = path.join(root, 'transcript.jsonl');
  fs.mkdirSync(workspace, { recursive: true });
  const git = spawnSync('git', ['init', '-q'], { cwd: workspace, encoding: 'utf8' });
  assert.equal(git.status, 0, git.stderr);
  fs.writeFileSync(transcript, content);
  const env = {
    ...process.env,
    CONTEXT_CHECKPOINT_DATA_DIR: data,
    CODEX_HOME: root,
    CONTEXT_CHECKPOINT_CODEX_BIN: path.join(root, 'no-real-model-in-unit-tests'),
    CONTEXT_CHECKPOINT_SIDECAR_EVERY: '0',
  };
  function event(name, turn = 'turn-1', session = 'session-1', cwd = workspace) {
    return {
      session_id: session,
      turn_id: turn,
      cwd,
      transcript_path: transcript,
      hook_event_name: name,
      trigger: 'auto',
      model: 'test-model',
    };
  }
  return { root, workspace, data, pluginData, transcript, env, event };
}

function readCurrent(f, session = 'session-1', env = f.env) {
  const ctx = checkpoint.resolveContext(f.event('PreCompact', 'turn', session), env);
  return JSON.parse(fs.readFileSync(ctx.current, 'utf8'));
}

function complete(f, turn = 'turn-1', session = 'session-1', env = f.env, deps) {
  checkpoint.handleHook(f.event('PreCompact', turn, session), env, deps);
  checkpoint.handleHook(f.event('PostCompact', turn, session), env);
}

function semantic(goal = 'Current goal', next = 'Do the exact next action') {
  return {
    goal,
    acceptance_criteria: ['Focused checks pass.'],
    constraints: ['Keep hooks deterministic by default.'],
    decisions: ['Use command hooks only.'],
    current_progress: ['Checkpoint captured.'],
    negative_knowledge: ['Agent hooks are parsed but skipped.'],
    open_questions: [],
    next_actions: [next],
  };
}

function runCli(f, args, env = f.env) {
  return spawnSync(process.execPath, [runner, ...args], {
    cwd: f.workspace,
    env,
    encoding: 'utf8',
  });
}

const astra = require('../hooks/astra.cjs');
function publicLine(text, type = 'UserMessage') {
  return JSON.stringify({type: 'event_msg', payload: {type:'item_completed',
    item: {type, content: [{type: 'text', text}, {type:'image', text:'discard'}]}}}) + '\n';
}

function asEnv(f) {
  return { ...f.env, astraProfile: {every:3}, CONTEXT_CHECKPOINT_CODEX_BIN: process.execPath,
    CONTEXT_CHECKPOINT_RETENTION_GENERATIONS:'2' };
}

module.exports = { project, runner, checkpoint, work, roots, astra, spawnHookCommand, fixture, readCurrent, complete, semantic, runCli, publicLine, asEnv };
