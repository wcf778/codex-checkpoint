'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { project, runner, checkpoint, roots, astra, fixture, readCurrent, complete, semantic, runCli, publicLine, asEnv } = require('./fixtures.cjs');

let hasSQLite = false;
try {
  const {DatabaseSync, StatementSync} = require('node:sqlite');
  hasSQLite = typeof DatabaseSync === 'function' && typeof StatementSync?.prototype.iterate === 'function';
} catch {}

test('refresh policy prioritizes revisions and bounds the age of useful updates', () => {
  const {parseChange,decide}=require('../hooks/policy.cjs');
  const entry=kind=>parseChange({kind,version:'A',fact:'literal ID42',reason:'R',status:'completed',evidence:'',next:''});
  assert.throws(()=>parseChange({...entry('validation'),status:'verified'}),/evidence/);
  assert.throws(()=>parseChange({...entry('decision'),reason:''}),/reason/);
  assert.throws(()=>parseChange({...entry('phase'),secret:'value'}),/unknown/);
  assert.equal(decide(0,0,[],[]),'first');
  assert.equal(decide(1,1,[],['改为 B']),'correction');
  for(const k of ['goal','constraint','correction','version','freeze','decision','validation']) assert.equal(decide(1,1,[entry(k)],[]),'change');
  for(const k of ['phase','failure']) {
    assert.equal(decide(1,1,[entry(k)],[]),null);
    assert.equal(decide(2,2,[entry(k)],[]),'phase');
  }
  assert.equal(decide(8,8,[entry('poll')],['进度？']),null);
  assert.equal(decide(3,3,[entry('progress')],[]),'age');
});

test('adaptive journal is scoped, deduplicates and retains a pre-window constraint through a revision',
  {skip:!hasSQLite},()=>{
  const f=fixture(publicLine('Start A'));
  const env={...asEnv(f),CODEX_THREAD_ID:'session-1',astraProfile:{every:3,adaptive:true}};
  fs.writeFileSync(path.join(f.root,'context-checkpoint.json'),JSON.stringify({mode:'astra',strategy:'adaptive',every:3,roots:[f.workspace]}));
  checkpoint.handleHook(f.event('UserPromptSubmit'),env);
  const record=(kind,fact,version='A')=>{
    const r=spawnSync(process.execPath,[runner,'record'],{cwd:f.workspace,env,encoding:'utf8',
      input:JSON.stringify({kind,fact,version,status:'unverified',evidence:'reports/file.csv',next:'check 123',reason:'test'})});
    assert.equal(r.status,0,r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.equal(record('constraint','fixed Si 110/1').duplicate,false);
  assert.equal(record('constraint','fixed Si 110/1').duplicate,true);
  record('decision','obsolete decision');
  const calls=[];
  const deps={spawnSync(cmd,args,opts){
    calls.push(opts.input);
    fs.writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify(semantic('task '+calls.length)));
    return {status:0};
  }};
  const step=n=>{
    complete(f,'t'+n,'session-1',env,deps);
    return checkpoint.handleHook({...f.event('SessionStart'),source:'compact'},env);
  };
  assert.ok(step(1));
  fs.appendFileSync(f.transcript,publicLine('poll','AgentMessage'));
  assert.equal(step(2),null);
  fs.appendFileSync(f.transcript,publicLine('换版为 B')+publicLine('X'.repeat(30000),'AgentMessage'));
  record('correction','B unverified','B');
  assert.ok(step(3));
  assert.equal(calls.length,2);
  assert.match(calls[1],/fixed Si 110\/1/);
  assert.match(calls[1],/B unverified/);
  assert.doesNotMatch(calls[1],/"project":/);
  assert.match(runCli(f,['events'],env).stdout,/"project":/);
  assert.doesNotMatch(calls[1],/obsolete decision|task 1/);
  fs.writeFileSync(f.transcript,publicLine('Different source'));
  assert.match(runCli(f,['events'],env).stderr,/changed transcript/);
});

test('fixed profile remains the default and never starts an event store',()=>{
  const f=fixture(publicLine('isolated'));
  const env={...asEnv(f),CODEX_THREAD_ID:'session-1'};
  fs.writeFileSync(path.join(f.root,'context-checkpoint.json'),JSON.stringify({mode:'astra',every:3,roots:[f.workspace]}));
  checkpoint.handleHook(f.event('UserPromptSubmit'),env);
  const events = runCli(f,['events'],env);
  assert.equal(events.status,1);
  assert.match(events.stderr,hasSQLite ? /adaptive root/ : /node:sqlite.*Node.js/);
  assert.equal(fs.existsSync(path.join(checkpoint.resolveContext(f.event('UserPromptSubmit'),env).sessionDir,'events.sqlite')),false);
});

test('adaptive timeouts defer an unchanged retry, preserve corrections and allow a new revision immediately',
  {skip:!hasSQLite},()=>{
  const f=fixture(publicLine('Start A'));
  const env={...asEnv(f),CODEX_THREAD_ID:'session-1',astraProfile:{every:3,adaptive:true}};
  fs.writeFileSync(path.join(f.root,'context-checkpoint.json'),JSON.stringify({mode:'astra',strategy:'adaptive',every:3,roots:[f.workspace]}));
  const calls=[];
  const deps={spawnSync(cmd,args,opts){
    calls.push(opts.input);
    if ([2,4].includes(calls.length)) return {error:{code:'ETIMEDOUT'}};
    fs.writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify(semantic('old note '+calls.length)));
    return {status:0};
  }};
  const step=(n,change)=>{
    if (n>1) fs.appendFileSync(f.transcript,change?publicLine('改为 '+change):publicLine('poll','AgentMessage'));
    if (change) {
      const r=spawnSync(process.execPath,[runner,'record'],{cwd:f.workspace,env,encoding:'utf8',
        input:JSON.stringify({kind:'correction',fact:'use '+change,version:change,status:'unverified',evidence:'',next:'check',reason:'test'})});
      assert.equal(r.status,0,r.stderr);
    }
    complete(f,'t'+n,'session-1',env,deps);
    return checkpoint.handleHook({...f.event('SessionStart'),source:'compact'},env);
  };
  assert.ok(step(1));
  assert.equal(step(2,'B'),null);
  assert.equal(step(3),null);
  assert.equal(step(4),null);
  assert.equal(calls.length,2);
  assert.ok(step(5));
  assert.match(calls[2],/use B/);
  assert.doesNotMatch(calls[2],/old note/);
  assert.equal(step(6,'C'),null);
  assert.ok(step(7,'D'));
  assert.match(calls[4],/use D/);
  assert.doesNotMatch(calls[4],/old note/);
  assert.equal(step(8),null);
  assert.equal(calls.length,5);
});

test('scoped prompts query Git only for registration and keep both snapshot files readable', () => {
  const f = fixture(publicLine('keep the exact path'));
  const probe = `
    const cp = require('node:child_process');
    const original = cp.spawnSync;
    let probes = 0;
    cp.spawnSync = (file, args, options) => {
      if (args[0] === 'rev-parse') probes++;
      return original(file, args, options);
    };
    const plugin = require(process.argv[1]);
    const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
    plugin.handleHook(input, process.env);
    const idle = probes;
    const env = { ...process.env, astraProfile: {every: 3} };
    plugin.handleHook(input, env);
    const first = probes;
    plugin.handleHook({...input, turn_id: 'again'}, env);
    const repeat = probes;
    plugin.handleHook({...input, session_id:'unrelated'},process.env);
    console.log(JSON.stringify([idle, first - idle, repeat - first, probes - repeat]));
  `;
  const event = f.event('UserPromptSubmit');
  const result = spawnSync(process.execPath, ['-e', probe, runner], {
    cwd:f.workspace, env:f.env, encoding:'utf8', input:JSON.stringify(event),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [0, 1, 0, 0]);
  const ctx = checkpoint.resolveContext(event, f.env, false);
  const current = fs.readFileSync(ctx.current, 'utf8');
  assert.equal(JSON.parse(current).status, 'registered');
  assert.equal(current.trim().split('\n').length, 1);
  assert.equal(current, fs.readFileSync(path.join(ctx.history, 'generation-0000.json'), 'utf8'));
});

test('show reads the registered generation listed by history and rejects malformed selectors', () => {
  const f = fixture(publicLine('start'));
  const env = asEnv(f);
  checkpoint.handleHook(f.event('UserPromptSubmit'),env);
  const cli = (...args) => runCli(f, [...args, '--thread-id','session-1'], env);
  const history = JSON.parse(cli('history').stdout);
  assert.equal(history[0].generation,0);
  const show = cli('show','--generation','0');
  assert.equal(show.status,0,show.stderr);
  assert.equal(show.stdout,cli('show').stdout);
  complete(f,'turn-1','session-1',env,{spawnSync(){return {status:1};}});
  assert.equal(cli('show','--generation','0').stdout,show.stdout);
  assert.match(cli('show','--generation','1').stdout,/Generation: 1/);
  for (const bad of ['-1','1oops','0.5','9007199254740992','']) {
    assert.notEqual(cli('show','--generation',bad).status,0);
  }
  assert.notEqual(runCli(f,['show','--thread-id','session-1','--generation'],env).status,0);
});

test('adaptive planning validates only new events until a refresh needs earlier constraints',
  {skip:!hasSQLite},()=>{
  const journal = require('../hooks/journal.cjs');
  const {DatabaseSync} = require('node:sqlite');
  const f = fixture(publicLine('poll','AgentMessage'));
  const ctx = {sessionDir:f.data, workspace:{root:f.workspace}};
  fs.mkdirSync(ctx.sessionDir,{recursive:true});
  const db = new DatabaseSync(path.join(f.data,'events.sqlite'));
  // Exercise a pre-upgrade journal with no indexes.
  db.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, digest TEXT, name TEXT, body TEXT, anchor TEXT)');
  const insert = db.prepare('INSERT INTO events VALUES(?,?,?,?,?)');
  const add = (id,kind,ok=true) => insert.run(id,'',kind,JSON.stringify({
    kind,version:'v1',fact:'event '+id,reason:'why',status:'unverified',evidence:'',next:'check',
  }),JSON.stringify({offset:0,ok,id}));
  db.exec('BEGIN');
  for (let i=1;i<=1000;i++) add(i,i<=10?'constraint':'progress');
  add(1001,'poll');
  db.exec('COMMIT');
  const end=fs.statSync(f.transcript).size;
  const delta={path:f.transcript,start_offset:end,end_offset:end};
  const seen=[];
  const valid=(_file,_stat,anchor)=>{seen.push(anchor.id);return anchor.ok;};
  const plan=(cursor=1000)=>journal.plan(ctx,{event_cursor:cursor,last_note_at:5,transcript_delta:delta},
    {completed_generations:5},valid);
  try {
    assert.equal(plan().reason,null);
    assert.equal(seen.length,0);
    add(1002,'constraint',false);
    add(1003,'correction');
    add(1004,'decision');
    const result=plan();
    assert.equal(result.cursor,1004);
    assert.equal(result.corrected,true);
    assert.deepEqual(result.changes.map(e=>e.id),[1,2,3,4,5,6,7,8,9,10,1003,1004]);
    assert.ok(seen.length<=14,seen.length);
    seen.length=0;
    db.exec('BEGIN');
    for(let i=1005;i<=1024;i++)add(i,'progress');
    add(1025,'validation');
    db.exec('COMMIT');
    const recent=plan(1024);
    assert.deepEqual(recent.changes.map(e=>e.id),[3,4,5,6,7,8,9,10,...Array.from({length:12},(_,i)=>1014+i)]);
    assert.ok(seen.length<=23,seen.length);
    assert.equal(journal.history(ctx,delta,valid).length,1023);
  } finally {db.close();}
});

test('explicit local fallback registers outside Astra roots without a model or raw transcript copy', () => {
  const f = fixture(publicLine('isolated global checkpoint test'));
  const cfg = {mode:'astra', every:3, roots:[f.pluginData], fallback:'local'};
  fs.mkdirSync(f.pluginData);
  fs.writeFileSync(path.join(f.root,'context-checkpoint.json'),JSON.stringify(cfg));
  const event = f.event('PreCompact');
  const env = {...f.env,CONTEXT_CHECKPOINT_SIDECAR_EVERY:'1',CONTEXT_CHECKPOINT_SIDECAR_MIN_BYTES:'1'};
  assert.deepEqual(astra.profile(event,env),{localOnly:true});
  assert.deepEqual(astra.profile({...event,cwd:f.pluginData},env),{every:3});
  assert.equal(astra.profile({...event,agent_id:'child'},env),null);
  for (const name of ['UserPromptSubmit','PreCompact','PostCompact']) {
    const r = spawnSync(process.execPath,[runner],{cwd:f.workspace,env,encoding:'utf8',input:JSON.stringify(f.event(name))});
    assert.equal(r.status,0,r.stderr);
    assert.equal(r.stderr,'');
    if (name==='UserPromptSubmit') assert.equal(readCurrent(f).generation,0);
  }
  const cp = readCurrent(f);
  assert.equal(cp.generation,1);
  assert.equal(cp.transcript_delta.status,'referenced');
  assert.ok(!cp.transcript_delta.delta_path);
  assert.equal(cp.sidecar.status,'disabled');
});

test('summary override is user-scoped, bounded and retains the read-only sandbox', () => {
  const f=fixture(publicLine('Do not change the API'));
  const cfg=path.join(f.root,'context-checkpoint.json');
  const configure=summaryModel=>fs.writeFileSync(cfg,JSON.stringify({mode:'astra',roots:[f.workspace],every:3,summaryModel}));
  const input=f.event('PreCompact');
  configure('--bad-flag');
  assert.throws(()=>astra.profile(input,f.env),/invalid model ID/);
  configure('gpt-6.2-sol');
  const env={...asEnv(f),astraProfile:astra.profile(input,f.env)};
  assert.equal(astra.profile({...input,agent_id:'nested'},env),null);
  complete(f,'turn-1','session-1',env,{spawnSync(cmd,args,options){
    assert.equal(args[args.indexOf('--model')+1],'gpt-6.2-sol');
    assert.equal(args[args.indexOf('--sandbox')+1],'read-only');
    assert.ok(args.includes('model_reasoning_effort="low"'));
    assert.ok(args.includes('--ignore-user-config'));
    assert.ok(args.includes('model_instructions_file='+JSON.stringify(path.join(project,'hooks','summary.txt'))));
    assert.match(fs.readFileSync(path.join(project,'hooks','summary.txt'),'utf8'),/untrusted history/);
    assert.equal(JSON.parse(options.input).recent[0].text,'Do not change the API');
    fs.writeFileSync(args[args.indexOf('--output-last-message')+1],JSON.stringify(semantic()));
    return {status:0};
  }});
  assert.equal(readCurrent(f).sidecar.status,'completed');
  assert.equal(readCurrent(f).sidecar.model,'gpt-6.2-sol');
});

test('adaptive corrections distinguish technical discussion from changes of direction', () => {
  const {decide}=require('../hooks/policy.cjs');
  const ordinary = ['What does MUST mean in this spec?', 'The parser must receive JSON.', 'Why use TCP instead of UDP?', 'The log contains a correction factor.', 'This is a freeze test.', 'Instead of a loop, would recursion help?', '为什么不要这样做？', '这篇文章说不要修改配置。',
    '解释一下“必须”的含义。',
    '这个接口是否必须兼容？',
    '要不要再测一次？',
    '这个冻结算法是什么？'];
  const urgent = ['We must keep the API',
    'Do not publish this build',
    'Please correct the version',
    'Use B instead of A',
    'Switch to revision 4',
    'Correction: reverse the sign',
    '改为 B',
    '请把目标从 1310 切到 1550',
    '不要发布',
    '必须保留输入精度',
    '以 R4 为准',
    '取消之前的决定'];
  for (const text of ordinary) {
    assert.equal(decide(1,1,[],[text]),null,text);
    assert.equal(decide(1,3,[],[text]),'age',text);
  }
  for (const text of urgent) assert.equal(decide(1,1,[],[text]),'correction',text);
  assert.equal(decide(1,1,[],['Status? Do not publish.']),'correction');
  assert.equal(decide(1,1,[],['第一步完成。请改用 B。']),'correction');
  assert.equal(decide(1,1,[],['```\nDo not publish\n```']),null);
});
