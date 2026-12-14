import fs from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, mkdirSync, rmSync, readFileSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import cc from '../../hooks/context-checkpoint.cjs';
import {lookup,readEvidence} from './evidence.mjs';

test('index once, recover the reference and verify the original row', async t => {
  const tmp=mkdtempSync(path.join(os.tmpdir(),'checkpoint-'));
  const cwd=process.cwd(), previous=process.env.CODEX_HOME;
  t.after(()=>{
    process.chdir(cwd);
    if (previous) process.env.CODEX_HOME=previous; else delete process.env.CODEX_HOME;
    rmSync(tmp,{recursive:true,force:true});
  });
  process.env.CODEX_HOME=tmp;
  const repo=path.join(tmp,'project'), file='outputs/result.log';
  mkdirSync(path.join(repo,'outputs'),{recursive:true});
  process.chdir(repo);
  writeFileSync(path.join(tmp,'context-checkpoint.json'),JSON.stringify({mode:'astra',roots:[process.cwd()],every:3}));
  const record='TASK817 status=unverified value=-0.00420';
  const block=('P'.repeat(1023)+'\n').repeat(64);
  writeFileSync(file,block.repeat(16)+record+'\n');
  const a=await lookup(file,'v1','TASK817');
  assert.equal(a.text,record);
  assert.equal(a.ref.line,1025);
  assert.equal(a.indexed,2);
  let readBytes=0;
  const tracked=new Set();
  const {openSync,readSync,closeSync}=fs;
  let b;
  try {
    fs.openSync=(name,...args)=>{
      const fd=openSync(name,...args);
      if(name===path.resolve(file))tracked.add(fd);
      return fd;
    };
    fs.readSync=(fd,...args)=>{
      const n=readSync(fd,...args);
      if(tracked.has(fd))readBytes+=n;
      return n;
    };
    fs.closeSync=fd=>{tracked.delete(fd);return closeSync(fd);};
    b=await lookup(file,'v1','TASK817');
  } finally {Object.assign(fs,{openSync,readSync,closeSync});}
  assert.equal(readBytes,fs.statSync(file).size);
  assert.equal(b.indexed,0);
  assert.equal(b.reused,2);
  assert.deepEqual(a.ref,b.ref);
  const note=JSON.stringify(a.ref);
  const transcript=path.join(tmp,'rollout.jsonl');
  writeFileSync(transcript,'{"turn":1}\n');
  const env={...process.env,CONTEXT_CHECKPOINT_DATA_DIR:path.join(tmp,'state'),CONTEXT_CHECKPOINT_SIDECAR_EVERY:'0',CODEX_THREAD_ID:'fixture'};
  const event=hook_event_name=>({session_id:'fixture',turn_id:'1',cwd:process.cwd(),transcript_path:transcript,hook_event_name,trigger:'manual',source:'compact'});
  const loop=()=>{for(const h of ['PreCompact','PostCompact']) cc.handleHook(event(h),env);};
  loop();
  // Run the real CLI in a directory that has no MCP packages or adapter.
  for(const dir of ['hooks','schemas']) mkdirSync(path.join(tmp,dir));
  const root=fileURLToPath(new URL('../..',import.meta.url));
  for(const src of ['hooks/astra.cjs','hooks/context-checkpoint.cjs','hooks/contract.cjs','schemas/semantic-checkpoint.schema.json'])
    copyFileSync(path.join(root,src),path.join(tmp,src));
  const result=spawnSync(process.execPath,[path.join(tmp,'hooks/context-checkpoint.cjs'),'refresh'],{
    env, encoding:'utf8', input:JSON.stringify({...cc.emptySemantic(),goal:'Inspect TASK817',current_progress:[record,note],next_actions:['Read evidence']})
  });
  assert.equal(result.status,0,result.stderr);
  appendFileSync(transcript,'{"event":"next"}\n');
  loop();
  const payload=cc.handleHook(event('SessionStart'),env).hookSpecificOutput.additionalContext;
  const ref=JSON.parse(payload.split('\n').find(l=>l.startsWith('- {"project":')).slice(2));
  assert.equal(readEvidence(ref),record);
  assert.equal(cc.handleHook(event('SessionStart'),env),null);
  appendFileSync(file,'TASK818 additional result\n');
  assert.throws(()=>readEvidence(ref),/stale/);
  const c=await lookup(file,'v1','TASK818');
  assert.equal(c.indexed,1);
  assert.equal(c.reused,1);
  assert.equal((await lookup(file,'v2','TASK818')).indexed,2);
  writeFileSync('outputs/new.csv','\uFEFFid,value\r\nTEST999,0.09\r\n');
  assert.ok((await lookup('outputs/new.csv','v1','TEST999')).text.includes('0.09'));
  await assert.rejects(lookup('outputs/../rollout.jsonl','v1','x'),/approved/);
  await assert.rejects(lookup('outputs/secrets.log','v1','x'),/approved/);
  writeFileSync('outputs/unsafe.log','Authorization: Bearer abc\n');
  await assert.rejects(lookup('outputs/unsafe.log','v1','abc'),/sensitive/);
  assert.throws(()=>readEvidence({...c.ref,project:'another'}),/scope/);
  assert.throws(()=>readEvidence({...c.ref,line:2}),/row/);
  console.log(JSON.stringify({bytes:Buffer.byteLength(block)*16+record.length+1,first:a.indexed,repeat:b.indexed,readBytes,append:c.indexed,restored:record}));
});

test('cached searches revalidate changed files, first matches and independent read receipts', async t => {
  const tmp=mkdtempSync(path.join(os.tmpdir(),'checkpoint-stale-'));
  const cwd=process.cwd(), home=process.env.CODEX_HOME;
  t.after(()=>{
    process.chdir(cwd);
    if (home) process.env.CODEX_HOME=home; else delete process.env.CODEX_HOME;
    rmSync(tmp,{recursive:true,force:true});
  });
  process.chdir(tmp);
  process.env.CODEX_HOME=tmp;
  writeFileSync('context-checkpoint.json', JSON.stringify({roots:[process.cwd()]}));
  mkdirSync('outputs');
  const file='outputs/updated.log', find=()=>lookup(file,'r1','TASK817');
  const first='TASK817 value=-0.00420', next='TASK817 value=-0.00421';
  writeFileSync(file,first+'\n'+next);
  const a=await find();
  assert.equal(a.ref.line,1);
  const initial=fs.statSync(file);
  writeFileSync(file,next+'\n'+first);
  fs.utimesSync(file,initial.atime,initial.mtime);
  assert.throws(()=>readEvidence(a.ref),/stale/);
  const b=await find();
  assert.equal(b.text,next);
  assert.notEqual(b.ref.sha256,a.ref.sha256);
  writeFileSync('outputs/replacement.log','header\n'+next+'\n'+first);
  fs.renameSync('outputs/replacement.log',file);
  const c=await find();
  assert.equal(c.ref.line,2);
  assert.throws(()=>readEvidence(b.ref),/stale/);
  writeFileSync(file,'different\n');
  await assert.rejects(find(),/literal absent/);
  writeFileSync(file,first+'\nAuthorization: Bearer abc\n');
  await assert.rejects(find(),/sensitive/);
  writeFileSync(file,first+'\n');
  const read=fs.readSync;
  let changed=false;
  try {
    fs.readSync=(fd,...args)=>{
      const n=read(fd,...args);
      if (!changed && n>0 && fs.fstatSync(fd).ino===fs.statSync(file).ino) {
        changed=true;
        appendFileSync(file,'changed during scan\n');
      }
      return n;
    };
    await assert.rejects(find(),/source changed/);
    assert.ok(changed);
  } finally {fs.readSync=read;}
});
