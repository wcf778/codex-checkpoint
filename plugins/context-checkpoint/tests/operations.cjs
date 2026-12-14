'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {fixture,readCurrent,checkpoint,publicLine,complete,semantic,runCli,runner,asEnv,astra} = require('./fixtures.cjs');
const {decide} = require('../hooks/policy.cjs');

function report(result, expected = 0) {
  assert.equal(result.status, expected, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

test('operations: doctor validates settings and a single provider receives model and timeout', () => {
  const f = fixture(publicLine('save this'));
  const file = path.join(f.root,'context-checkpoint.json');
  const config = {mode:'astra',roots:[f.workspace],every:3,model:'gpt-6.2-sol',timeoutMs:1234};
  fs.writeFileSync(file, JSON.stringify(config));
  const env = {...asEnv(f),CONTEXT_CHECKPOINT_SIDECAR_EVERY:'1',CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES:'1'};
  const check = report(runCli(f,['doctor'],env));
  assert.equal(check.ok,true);
  assert.equal(check.scope,'fixed');
  assert.equal(typeof check.sqlite,'boolean');
  assert.equal(fs.existsSync(f.data),false);
  env.astraProfile = astra.profile(f.event('PreCompact'),env);
  const calls = [];
  complete(f,'turn','session-1',env,{
    spawnSync(_bin,args,options) {
      calls.push([args[args.indexOf('--model')+1],options.timeout]);
      fs.writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify(semantic()));
      return {status:0};
    },
    runSidecar() { calls.push('unexpected'); },
  });
  assert.deepEqual(calls,[['gpt-6.2-sol',1234]]);
  assert.equal(readCurrent(f).sidecar.status,'completed');
  for (const [patch,pattern] of [[{timeoutMs:0},/timeoutMs/],[{timeoutMs:150001},/timeoutMs/],
    [{summaryModel:'gpt-6.3-astra'},/disagree/],[{typo:true},/typo/],[null,/JSON/]]) {
    fs.writeFileSync(file,patch ? JSON.stringify({...config,...patch}) : '{');
    const invalid = report(runCli(f,['doctor'],env),1);
    assert.match(invalid.errors.join(' '),pattern);
  }
});

test('operations: missing sqlite gives actionable diagnostics only when needed', () => {
  const f = fixture();
  const script = "const m=require('node:module'),load=m._load;m._load=function(id,...a){if(id==='node:sqlite')throw Error();return load.call(this,id,...a)};require(process.argv[1]).main(process.argv.slice(2))";
  const invoke = cmd => spawnSync(process.execPath,['-e',script,runner,cmd],
    {cwd:f.workspace,env:f.env,encoding:'utf8'});
  assert.equal(report(invoke('doctor')).sqlite,false);
  for (const cmd of ['record','events']) {
    const r = invoke(cmd);
    assert.equal(r.status,1);
    assert.match(r.stderr,/node:sqlite.*Node.js/);
  }
  fs.writeFileSync(path.join(f.root,'context-checkpoint.json'),JSON.stringify({
    mode:'astra',roots:[f.workspace],every:3,strategy:'adaptive'}));
  assert.match(report(invoke('doctor'),1).errors.join(' '),/node:sqlite.*fixed/);
});

test('operations: distinguish corrections from incidental words and progress queries', () => {
  for (const text of ['mustard','Is the result correct?','progress?']) assert.equal(decide(1,1,[],[text]),null);
  for (const text of ['请把目标从 1310 切到 1550','Please correct the version','We must keep the API']) {
    assert.equal(decide(1,1,[],[text]),'correction');
  }
});

test('operations: prune previews only old references, refuses live state and keeps generation zero', () => {
  const f = fixture(publicLine('register'));
  const env = {...f.env,astraProfile:{localOnly:true}};
  const args = ['prune','--thread-id','session-1','--keep','1'];
  checkpoint.handleHook(f.event('UserPromptSubmit'),env);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'),env);
  for (let i=1;i<=3;i++) {
    fs.appendFileSync(f.transcript,publicLine('message '+i));
    complete(f,'turn-'+i,'session-1',env);
    if (i===3) assert.notEqual(runCli(f,[...args,'--apply']).status,0);
    checkpoint.handleHook(f.event('UserPromptSubmit','next-'+i),env);
  }
  fs.writeFileSync(ctx.lock,'held');
  assert.notEqual(runCli(f,[...args,'--apply']).status,0);
  fs.unlinkSync(ctx.lock);
  for (const bad of [['prune','--apply'],[...args.slice(0,-1),'0','--apply']]) assert.notEqual(runCli(f,bad).status,0);
  const preview = report(runCli(f,args));
  assert.equal(preview.files.length,2);
  assert.ok(preview.bytes>0);
  for (const file of preview.files) assert.ok(fs.existsSync(path.join(ctx.sessionDir,file)));
  assert.equal(fs.existsSync(ctx.lock),false);
  const applied = report(runCli(f,[...args,'--apply']));
  assert.deepEqual(applied,{...preview,apply:true});
  assert.deepEqual(fs.readdirSync(ctx.history).sort(),['generation-0000.json','generation-0003.json']);
  assert.equal(readCurrent(f).generation,3);
});

test('operations: prune preserves raw deltas without a covering summary', () => {
  const f = fixture();
  for (let i=1;i<=2;i++) {
    fs.appendFileSync(f.transcript,publicLine('raw '+i));
    complete(f,'turn-'+i);
    checkpoint.handleHook(f.event('UserPromptSubmit','next-'+i),f.env);
  }
  assert.deepEqual(report(runCli(f,['prune','--thread-id','session-1','--keep','1','--apply'])).files,[]);
});

test('operations: gc requires a missing workspace, exact ID, idle sessions and known files', () => {
  const f = fixture();
  delete f.env.CONTEXT_CHECKPOINT_DATA_DIR;
  delete f.env.PLUGIN_DATA;
  complete(f);
  checkpoint.handleHook(f.event('UserPromptSubmit'),f.env);
  const ctx = checkpoint.resolveContext(f.event('PreCompact'),f.env);
  const id = ctx.workspace.identity;
  const args = ['gc','--orphan-workspace',id];
  assert.notEqual(runCli(f,[...args,'--apply']).status,0);
  fs.renameSync(f.workspace,f.workspace+'-moved');
  const run = argv => runCli({...f,workspace:f.root},argv);
  assert.notEqual(run(['gc','--apply']).status,0);
  assert.notEqual(run(['gc','--orphan-workspace',id.slice(0,8),'--apply']).status,0);
  for (const file of [ctx.lock,path.join(ctx.sessionDir,'unrelated')]) {
    fs.writeFileSync(file,'keep');
    assert.notEqual(run([...args,'--apply']).status,0);
    assert.equal(fs.readFileSync(file,'utf8'),'keep');
    fs.unlinkSync(file);
    assert.equal(fs.existsSync(ctx.lock),false);
  }
  const preview = report(run(args));
  assert.deepEqual(report(run(['gc'])).orphans,[preview]);
  assert.ok(fs.existsSync(ctx.current));
  assert.deepEqual(report(run([...args,'--apply'])),{...preview,apply:true});
  assert.equal(fs.existsSync(ctx.base),false);
  assert.ok(fs.existsSync(f.transcript));
  assert.ok(fs.existsSync(f.workspace+'-moved'));
});
