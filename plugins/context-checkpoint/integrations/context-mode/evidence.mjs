import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const server = fileURLToPath(new URL('./node_modules/context-mode/server.mjs', import.meta.url));
function source(file, version) {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const config = JSON.parse(fs.readFileSync(path.join(home,'context-checkpoint.json'),'utf8'));
  const root = fs.realpathSync(process.cwd());
  if (!config.roots.some(p => path.isAbsolute(p) && fs.existsSync(p) && fs.realpathSync(p) === root)) throw Error('unapproved root');
  if (!/^[\w.-]{1,64}$/.test(version) || typeof version !== 'string') throw Error('invalid version');
  const absolute = path.resolve(root,file);
  const relative = path.relative(root,absolute).split(path.sep).join('/');
  if (!/^outputs(?:_[^/]+)?\//.test(relative) || !/\.(csv|log|txt|md|rpt|tsv)$/i.test(relative)
    || /(?:^|\/)(?:\.|.*(?:secret|credential|transcript|checkpoint|token|password))/i.test(relative)
    || fs.realpathSync(absolute)!==absolute || !fs.statSync(absolute).isFile()) throw Error('not an approved output');
  const project = hash(root);
  const directory = path.join(home,'plugin-data','context-checkpoint','evidence',project);
  fs.mkdirSync(directory,{recursive:true, mode:0o700});
  return {absolute, directory, project, version, relative};
}

function scan(s, query, target) {
  const f = fs.openSync(s.absolute,'r');
  const buf = Buffer.alloc(65536);
  const digest = createHash('sha256');
  let rest = Buffer.alloc(0), line = 0, hit;
  const blocks = new Map();
  let block = '', bytes = 0, offset = 0;
  function flush() {
    if (!block) return;
    const id = hash(JSON.stringify([s.project,s.version,s.relative,hash(block)]));
    if (!blocks.has(id)) blocks.set(id,{id, offset, length:bytes});
    offset+=bytes;
    if (hit && !hit.id) hit.id=id;
    block=''; bytes=0;
  }
  function add(chunk, newline = true) {
    const text = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(chunk);
    if (chunk.length>65536 || text.includes('\0') || /(?:BEGIN .*PRIVATE KEY|authorization:\s*bearer|api[_-]?key\s*[:=]|\bsk-[a-z0-9_-]{20,})/i.test(text)) throw Error('sensitive or oversized record');
    if (bytes + chunk.length + 1 > 65536) flush();
    line++;
    block+=text+'\n'; bytes+=chunk.length+Number(newline);
    if (!hit && (target ? line===target : text.includes(query))) hit={line,text};
  }
  try {
    for (;;) {
      const n = fs.readSync(f,buf,0,buf.length,null);
      if (!n) break;
      digest.update(buf.subarray(0,n));
      const data=Buffer.concat([rest,buf.subarray(0,n)]);
      let start=0, end;
      while ((end=data.indexOf(10,start))>=0) { add(data.subarray(start,end)); start=end+1; }
      rest=data.subarray(start);
      if (rest.length>65536) throw Error('oversized record');
    }
    if (rest.length) add(rest, false);
    flush();
  } finally { fs.closeSync(f); }
  return {blocks, hit, sha256:digest.digest('hex')};
}

async function connect(s) {
  const client = new Client({name:'checkpoint-evidence', version:'0.7.0'});
  const env = {HOME:s.directory,USERPROFILE:s.directory,PATH:process.env.PATH};
  for (const k of ['SystemRoot','TMPDIR','TEMP','LANG']) if (process.env[k]) env[k]=process.env[k];
  await client.connect(new StdioClientTransport({command:process.execPath,args:[server,'--agent','codex'],cwd:s.directory,env,stderr:'pipe'}));
  return client;
}

async function call(client,name,args) {
  const result = await client.callTool({name, arguments:args});
  if (result.isError) throw Error(name+' failed');
  return result.content.map(c=>c.text||'').join('\n');
}

// Validate the entire input before handing any part to the optional service.
export async function lookup(file,version,query) {
  if (typeof query!=='string' || !query.trim() || query.length>160 || /[\r\n]/.test(query)) throw Error('one literal query required');
  const s=source(file,version);
  const {blocks,hit,sha256}=scan(s,query);
  if (!hit) throw Error('literal absent');
  const db=new DatabaseSync(path.join(s.directory,'chunks.sqlite'));
  let client, indexed=0, reused=0;
  try {
    db.exec('CREATE TABLE IF NOT EXISTS chunks (id TEXT PRIMARY KEY)');
    client=await connect(s);
    const cached=db.prepare('SELECT id FROM chunks WHERE id=?');
    const store=db.prepare('INSERT OR IGNORE INTO chunks VALUES(?)');
    const index=async (b) => {
      const f=fs.openSync(s.absolute,'r');
      let content;
      try {
        const data=Buffer.alloc(b.length);
        if (fs.readSync(f,data,0,b.length,b.offset)!==b.length) throw Error('source changed');
        content=data.toString('utf8');
        if (!content.endsWith('\n')) content+='\n';
        if (hash(JSON.stringify([s.project,version,s.relative,hash(content)]))!==b.id) throw Error('source changed');
      } finally {fs.closeSync(f);}
      await call(client,'ctx_index',{source:b.id,content});
      store.run(b.id); indexed++;
    };
    for (const b of blocks.values()) {
      if (cached.get(b.id)) reused++;
      else await index(b);
    }
    const search=()=>call(client,'ctx_search',{queries:[query],source:hit.id});
    let found=await search();
    if (!found.includes(hit.id) && reused) {
      await index(blocks.get(hit.id)); reused--; found=await search();
    }
    if (!found.includes(hit.id) || !found.slice(found.indexOf(hit.id)).includes(query)) throw Error('unverified MCP hit');
    const ref={project:s.project, path:s.relative, version, sha256, line:hit.line, row:hash(hit.text)};
    const text=readEvidence(ref);
    return {ref, text:text.length<=1024?text:undefined, indexed,reused,unique:blocks.size};
  } finally {db.close(); if (client) await client.close();}
}

export function readEvidence(ref) {
  const s=source(ref.path,ref.version);
  if (ref.project!==s.project || !Number.isSafeInteger(ref.line) || ref.line<1) throw Error('invalid evidence scope');
  const {sha256,hit}=scan(s,undefined,ref.line);
  if (sha256!==ref.sha256) throw Error('stale evidence');
  const line=hit?.text;
  if (line===undefined || hash(line)!==ref.row) throw Error('invalid evidence row');
  return line;
}

if (process.argv[1]===fileURLToPath(import.meta.url)) {
  const [op,...args]=process.argv.slice(2);
  if (op==='find') console.log(JSON.stringify(await lookup(...args)));
  else if (op==='read') {
    const input=JSON.parse(fs.readFileSync(0,'utf8'));
    console.log(readEvidence(input.ref || input));
  }
  else throw Error('find <output> <version> <literal> | read < ref.json');
}
