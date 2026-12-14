'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { runner, checkpoint, work, roots, astra, fixture, readCurrent, complete, semantic, runCli, publicLine, asEnv } = require('./fixtures.cjs');

test('Astra allowlist matches real directory boundaries and excludes agents', () => {
  const f = fixture();
  const env = { CODEX_HOME: f.root };
  const e = f.event('PreCompact');
  assert.equal(astra.profile(e, env), undefined);
  const cfg = path.join(f.root, 'context-checkpoint.json');
  fs.writeFileSync(cfg, JSON.stringify({mode:'astra', roots:[f.workspace], every:3}));
  assert.deepEqual(astra.profile(e, env), {every:3});
  fs.mkdirSync(f.workspace + '2');
  assert.equal(astra.profile({...e,cwd:f.workspace + '2'}, env), null);
  assert.equal(astra.profile({...e,agent_id:'child'}, env), null);
  fs.writeFileSync(cfg, '{"mode":"astra","roots":["."],"every":0}');
  assert.throws(() => astra.profile(e, env), /invalid/);
});

test('Astra streams complete bounded chat, ignoring tools, hidden input, images and oversized lines', () => {
  const f = fixture('a'.repeat(300000) + '\n' + JSON.stringify({type:'response_item',
    payload:{type:'message',role:'user',content:[{type:'text',text:'discard'}]}}) + '\n' +
    publicLine('固定 Si') + publicLine('未验证', 'AgentMessage') + publicLine('discard','ToolCall'));
  const v = astra.evidence(f.transcript,0,fs.statSync(f.transcript).size);
  assert.deepEqual(v.records,[{role:'user',text:'固定 Si'},{role:'assistant',text:'未验证'}]);
  assert.equal(v.dropped,1);
  assert.ok(v.bytes < 128);
});

test('Astra first and every third subsequent compact, one-shot, no raw copies, bounded history', () => {
  const f = fixture(publicLine('keep Si fixed'));
  const env = asEnv(f);
  const calls = [];
  const long = '/Volumes/测试/器件数据/' + 'x'.repeat(175) + '/端口.csv';
  const deps = {spawnSync(cmd,args,options) {
    calls.push(options.input);
    assert.equal(args[args.indexOf('--model') + 1], 'gpt-6.3-astra');
    assert.ok(args.includes('--ephemeral') && args.includes('hooks') && args.includes('--ignore-user-config'));
    assert.equal(options.env.CONTEXT_CHECKPOINT_HOOK_ACTIVE,'1');
    fs.writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify(semantic('test',long)));
    return {status:0};
  }};
  for(let i=1;i<=7;i++){
    fs.appendFileSync(f.transcript, publicLine('task-' + i));
    complete(f, 'turn-' + i, 'session-1', env, deps);
    const c=readCurrent(f);
    assert.equal(c.transcript_delta.stored_bytes,0);
    assert.equal(c.transcript_delta.status,'referenced');
    const e={...f.event('SessionStart'),source:'compact'};
    const result=checkpoint.handleHook(e,env);
    if ([1,4,7].includes(i)) assert.ok(result.hookSpecificOutput.additionalContext.includes(long));
    else assert.equal(result,null);
    assert.equal(checkpoint.handleHook(e,env),null);
  }
  assert.equal(calls.length,3);
  assert.ok(calls[1].includes('task-2') && calls[1].includes('task-4') && !calls[1].includes('task-1'));
  const ctx=checkpoint.resolveContext(f.event('PreCompact'),env);
  assert.equal(fs.readdirSync(ctx.history).length,2);
  assert.equal(fs.existsSync(ctx.deltas),false);
  assert.ok(!fs.readdirSync(ctx.sessionDir).some(n=>n.startsWith('response-')));
});

test('First prompt can seed a manual note before compact without an extra model call', () => {
  const f = fixture(publicLine('seed'));
  const env=asEnv(f);
  checkpoint.handleHook(f.event('UserPromptSubmit'),env);
  const file=path.join(f.root,'seed.json');
  fs.writeFileSync(file,JSON.stringify(semantic('first seed')));
  const r=runCli(f,['semantic','--thread-id','session-1','--input',file],env);
  assert.equal(r.status,0,r.stderr);
  fs.appendFileSync(f.transcript,publicLine('saved','AgentMessage'));
  complete(f,'turn-1','session-1',env,{spawnSync(){throw new Error('unexpected call');}});
  const c=readCurrent(f);
  assert.equal(c.semantic_source,'manual');
  assert.equal(c.sidecar.status,'disabled');
  assert.match(checkpoint.handleHook({...f.event('SessionStart'),source:'compact'},env)
    .hookSpecificOutput.additionalContext,/first seed/);
});

test('Astra failure and oversized metadata never create a recovery', () => {
  const f=fixture(publicLine('work'));
  const env=asEnv(f);
  complete(f,'turn-1','session-1',env,{spawnSync(){return {status:1,stderr:'private details'};}});
  assert.equal(readCurrent(f).sidecar.status,'failed');
  assert.ok(!JSON.stringify(readCurrent(f)).includes('private details'));
  assert.equal(checkpoint.handleHook({...f.event('SessionStart'),source:'compact'},env),null);
  assert.throws(()=>checkpoint.validateSemantic({...semantic(),constraints:['1','2','3'].map(x=>x.repeat(510)),
    decisions:['z'.repeat(500)]}),/2000/);
});

test('Scoped command and CLI share one root and ignore an unrelated workspace', () => {
  const f = fixture(publicLine('first'));
  const env = { ...f.env, PLUGIN_DATA: f.pluginData };
  delete env.CONTEXT_CHECKPOINT_DATA_DIR;
  fs.writeFileSync(path.join(f.root, 'context-checkpoint.json'),
    JSON.stringify({ mode: 'astra', roots: [f.workspace], every: 3 }));
  const call = (cwd) => spawnSync(process.execPath, [runner], { cwd, env, encoding: 'utf8',
    input: JSON.stringify(f.event('UserPromptSubmit','first','session-1',cwd)) });
  assert.equal(call(f.root).stderr, '');
  assert.equal(fs.existsSync(path.join(f.root,'plugin-data','context-checkpoint')),false);
  assert.equal(call(f.workspace).stderr, '');
  delete env.PLUGIN_DATA;
  const visible = runCli(f, ['sessions'], env);
  assert.equal(visible.status,0,visible.stderr);
  assert.equal(JSON.parse(visible.stdout)[0].status,'registered');
  assert.equal(fs.existsSync(path.join(f.pluginData,'workspaces')),false);
});

test('refresh binds the active thread, verifies saved payload and fails closed on bad evidence', () => {
  const f = fixture();
  complete(f);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'), f.env);
  const before = fs.readFileSync(ctx.current);
  const run = (id, args=[]) => spawnSync(process.execPath,[runner,'refresh',...args], {
    cwd: f.workspace, env:{...f.env,CODEX_THREAD_ID:id}, encoding:'utf8', input:JSON.stringify(semantic())
  });
  assert.notEqual(run('').status,0);
  assert.notEqual(run('other',['--thread-id','session-1']).status,0);
  const delta = readCurrent(f).transcript_delta.delta_path;
  const bytes = fs.readFileSync(delta);
  fs.writeFileSync(delta,Buffer.alloc(bytes.length,65));
  assert.match(run('session-1').stderr,/checksum mismatch/);
  fs.unlinkSync(delta);
  assert.match(run('session-1').stderr,/delta_file_missing/);
  assert.deepEqual(fs.readFileSync(ctx.current),before);
  fs.writeFileSync(delta,bytes);
  const r = run('session-1');
  assert.equal(r.status,0,r.stderr);
  const receipt = JSON.parse(r.stdout);
  assert.equal(receipt.thread,'session-1');
  assert.equal(receipt.state,'saved');
  assert.equal(receipt.payload,checkpoint.renderRestoreContext(readCurrent(f)));
  assert.ok(receipt.compact_before_next_prompt);
});

test('schema help and live validation agree on total and single-line Unicode', () => {
  const f = fixture();
  const r = JSON.parse(runCli(f,['refresh','--schema']).stdout);
  assert.deepEqual(r.schema,require('../schemas/semantic-checkpoint.schema.json'));
  assert.equal(r.maxTotalCharacters,2000);
  assert.throws(()=>checkpoint.validateSemantic(semantic('invisible\u2028heading')),/single-line/);
});
