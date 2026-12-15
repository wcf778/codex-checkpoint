import fs from 'node:fs';
import manifest from './package.json' with { type: 'json' };
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

/** @typedef {ReturnType<typeof source>} Source */
/** @typedef {{id:string,offset:number,length:number}} Block */
/** @typedef {{line:number,text:string,id?:string}} Hit */
/** @typedef {{project:string,path:string,version:string,sha256:string,line:number,row:string}} Reference */

/** @param {string} value */
const hash = value => createHash('sha256').update(value).digest('hex');
const server = fileURLToPath(new URL('./node_modules/context-mode/server.mjs', import.meta.url));
/** @param {string} file @param {string} version */
function source(file, version) {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const config = JSON.parse(fs.readFileSync(path.join(home,'context-checkpoint.json'),'utf8'));
  const root = fs.realpathSync(process.cwd());
  if (!config.roots.some(/** @param {unknown} p */ p => typeof p==='string' && path.isAbsolute(p) && fs.existsSync(p) && fs.realpathSync(p) === root)) throw Error('unapproved root');
  if (!/^[\w.-]{1,64}$/.test(version) || typeof version !== 'string') throw Error('invalid version');
  const absolute = path.resolve(root,file);
  const relative = path.relative(root,absolute).split(path.sep).join('/');
  if (!/^outputs(?:_[^/]+)?\//.test(relative) || !/\.(csv|log|txt|md|rpt|tsv)$/i.test(relative)
    || /(?:^|\/)(?:\.|.*(?:secret|credential|transcript|checkpoint|token|password))/i.test(relative)
    || fs.realpathSync(absolute)!==absolute || !fs.statSync(absolute).isFile()) throw Error('not an approved output');
  const project = hash(root);
  const directory = path.join(home,'plugin-data','context-checkpoint','evidence',project);
  fs.mkdirSync(directory,{recursive:true, mode:0o700});
  return {absolute, directory, project, version, relative, stamp:stamp(fs.statSync(absolute,{bigint:true}))};
}

// Metadata detects concurrent writes and replacements. It never replaces hashing the source.
/** @param {fs.BigIntStats} stat */
function stamp(stat) {
  return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
}

/** @param {Source} s @param {number} [fd] */
function unchanged(s,fd) {
  if ((fd!==undefined && stamp(fs.fstatSync(fd,{bigint:true}))!==s.stamp) ||
      fs.realpathSync(s.absolute)!==s.absolute || stamp(fs.statSync(s.absolute,{bigint:true}))!==s.stamp) {
    throw Error('source changed');
  }
}

/** @param {Source} s @param {string} [query] @param {number} [target] @returns {{blocks:Map<string,Block>, hit?: Hit, sha256:string}} */
function scan(s, query, target) {
  const f = fs.openSync(s.absolute,'r');
  const buf = Buffer.alloc(65536);
  const digest = createHash('sha256');
  const decoder = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
  let rest = Buffer.alloc(0), line = 0;
  /** @type {Hit|undefined} */
  let hit;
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
  /** @param {Buffer} chunk */
  function add(chunk, newline = true) {
    const text = decoder.decode(chunk);
    if (chunk.length>65536 || text.includes('\0') || /(?:BEGIN .*PRIVATE KEY|authorization:\s*bearer|api[_-]?key\s*[:=]|\bsk-[a-z0-9_-]{20,})/i.test(text)) throw Error('sensitive or oversized record');
    line++;
    if (target) {
      if (line===target) hit={line,text};
      return;
    }
    if (bytes + chunk.length + 1 > 65536) flush();
    block+=text+'\n'; bytes+=chunk.length+Number(newline);
    if (!hit && query && text.includes(query)) hit={line,text};
  }
  try {
    unchanged(s,f);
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
    unchanged(s,f);
  } finally { fs.closeSync(f); }
  return {blocks, hit, sha256:digest.digest('hex')};
}

/** @param {Source} s */
async function connect(s) {
  const client = new Client({name:'checkpoint-evidence', version:manifest.version});
  /** @type {Record<string,string>} */
  const env = {HOME:s.directory,USERPROFILE:s.directory,PATH:process.env.PATH || ''};
  for (const k of ['SystemRoot','TMPDIR','TEMP','LANG']) if (process.env[k]) env[k]=process.env[k];
  await client.connect(new StdioClientTransport({command:process.execPath,args:[server,'--agent','codex'],cwd:s.directory,env,stderr:'pipe'}));
  return client;
}

/** @param {Client} client @param {string} name @param {Record<string,unknown>} args */
async function call(client,name,args) {
  const result = await client.callTool({name, arguments:args});
  if (result.isError) throw Error(name+' failed');
  if (!Array.isArray(result.content)) throw Error('invalid MCP response');
  return result.content.map(c=>typeof c?.text==='string' ? c.text : '').join('\n');
}

/** @param {string|undefined} result @param {string} id @param {string} query */
function verified(result,id,query) {
  if (!result) return false;
  const start=result.indexOf(id);
  return start>=0 && result.includes(query,start+id.length);
}

// A cached block ID only routes an MCP query. The local scan remains authoritative
// for the full digest, first literal occurrence and exact row returned to the caller.
/** @param {string} file @param {string} version @param {string} query */
export async function lookup(file,version,query) {
  if (typeof query!=='string' || !query.trim() || query.length>160 || /[\r\n]/.test(query)) throw Error('one literal query required');
  const s=source(file,version);
  const key=hash(JSON.stringify([s.project,version,s.relative,query]));
  const db=new DatabaseSync(path.join(s.directory,'chunks.sqlite'));
  /** @type {Client|undefined} */
  let client;
  let indexed=0, reused=0;
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS chunks (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS hints (key TEXT UNIQUE, block TEXT, digest TEXT)`);
    const hint=db.prepare('SELECT block,digest FROM hints WHERE key=?').get(key);
    /** @param {string} id */
    const search = id => {
      if (!client) throw Error('missing MCP connection');
      return call(client,'ctx_search',{queries:[query],source:id});
    };
    let candidate;
    if (hint && typeof hint.block==='string') {
      client=await connect(s);
      candidate=await search(hint.block);
    }
    const {blocks,hit,sha256}=scan(s,query);
    if (!hit?.id) throw Error('literal absent');
    const ref={project:s.project, path:s.relative, version, sha256, line:hit.line, row:hash(hit.text)};
    const text=hit.text.length<=1024 ? hit.text : undefined;
    if (hint && hint.digest===sha256 && hint.block===hit.id && verified(candidate,hit.id,query)) {
      return {ref,text,indexed:0,reused:blocks.size,unique:blocks.size};
    }
    client ??= await connect(s);
    const cached=db.prepare('SELECT id FROM chunks WHERE id=?');
    const store=db.prepare('INSERT OR IGNORE INTO chunks VALUES(?)');
    /** @param {Block|undefined} b */
    const index=async (b) => {
      if (!b || !client) throw Error('missing index block or connection');
      const f=fs.openSync(s.absolute,'r');
      let content;
      try {
        unchanged(s,f);
        const data=Buffer.alloc(b.length);
        if (fs.readSync(f,data,0,b.length,b.offset)!==b.length) throw Error('source changed');
        unchanged(s,f);
        content=data.toString('utf8');
        if (!content.endsWith('\n')) content+='\n';
        if (hash(JSON.stringify([s.project,version,s.relative,hash(content)]))!==b.id) throw Error('source changed');
      } finally {fs.closeSync(f);}
      await call(client,'ctx_index',{source:b.id,content});
      store.run(b.id); indexed++;
    };
    let hitReused=false;
    for (const b of blocks.values()) {
      if (cached.get(b.id)) {
        reused++;
        if (b.id===hit.id) hitReused=true;
      } else await index(b);
    }
    let found=hint?.block===hit.id ? candidate : await search(hit.id);
    if (!verified(found,hit.id,query) && hitReused) {
      // The upstream index may have been cleared independently of our local metadata.
      await index(blocks.get(hit.id));
      reused--;
      found=await search(hit.id);
    }
    if (!verified(found,hit.id,query)) throw Error('unverified MCP hit');
    unchanged(s);
    db.prepare('INSERT OR REPLACE INTO hints (key,block,digest) VALUES(?,?,?)').run(key,hit.id,sha256);
    db.exec('DELETE FROM hints WHERE rowid IN (SELECT rowid FROM hints ORDER BY rowid DESC LIMIT -1 OFFSET 256)');
    return {ref,text,indexed,reused,unique:blocks.size};
  } finally {db.close(); if (client) await client.close();}
}

/** @param {Reference} ref */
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
  if (op==='find') console.log(JSON.stringify(await lookup(args[0],args[1],args[2])));
  else if (op==='read') {
    const input=JSON.parse(fs.readFileSync(0,'utf8'));
    console.log(readEvidence(input.ref || input));
  }
  else throw Error('find <output> <version> <literal> | read < ref.json');
}
